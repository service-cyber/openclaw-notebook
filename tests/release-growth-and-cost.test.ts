/**
 * Release validation: synthetic growth and representative polling / worker / browser persistence
 * cost bounds.
 *
 * IMPORTANT: All measurements in this file run in-process against the synthetic
 * FakeRetainedKeyedStoreHost and fake-indexeddb. They are SYNTHETIC bounds and MUST NOT be
 * interpreted as real-network, real-SQLite, or live-Gateway performance.
 */
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { IDBFactory as FakeIDBFactory } from "fake-indexeddb";
import * as Y from "yjs";
import {
INITIAL_NOTEBOOK_EPOCH,
  NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES,
  NOTEBOOK_TOTAL_BUDGET_BYTES,
  KEYED_STORE_VALUE_MAX_BYTES,
  TEAM_NOTEBOOK_KEY,
  TEAM_TEXT_ROOT_NAME,
  serializedJsonByteLength,
  sha256BytesHex,
} from "../src/shared/protocol.js";
import {
  authorizeNotebookRequest,
  createStaticTeamMembershipGuard,
} from "../src/server/authority.js";
import { createTeamPresenceService } from "../src/server/presence.js";
import { createNotebookStorage } from "../src/server/storage.js";
import { createTeamNotebookService } from "../src/server/team.js";
import { createTeamCrdtWorker } from "../src/server/team-worker.js";
import { FakeRetainedKeyedStoreHost } from "./helpers/fake-v2-store.js";
import { createNotebookLocalStore } from "../src/browser/local-store.js";
import { createTeamNotebookProvider } from "../src/browser/team-provider.js";
import type { HostRpcClient } from "../src/browser/protocol-helpers.js";
import {
  TEST_TEAM_MEMBERS,
} from "./helpers/team-fixtures.js";

const ALEX_ID = TEST_TEAM_MEMBERS[0].profileId;
const MORGAN_ID = TEST_TEAM_MEMBERS[1].profileId;
const PRINT_METRICS = process.env.NOTEBOOK_PRINT_METRICS === "1";

async function makeTeamAuth(
  profileId: string,
  teamPolicy: ReturnType<typeof createStaticTeamMembershipGuard>,
) {
  return authorizeNotebookRequest({
    getAuthority: () => ({
      personProfileId: profileId,
      scopes: ["operator.read", "operator.write"],
      assertCurrent: () => {},
      revalidate: async () => {},
    }),
    requiredScope: "operator.write",
    scope: "team",
    teamPolicy,
  });
}

function captureDelta(doc: Y.Doc, fn: () => void): Uint8Array {
  let captured: Uint8Array | undefined;
  const handler = (u: Uint8Array) => {
    captured = new Uint8Array(u);
  };
  doc.on("update", handler);
  try {
    doc.transact(fn);
  } finally {
    doc.off("update", handler);
  }
  if (!captured) {
    throw new Error("Expected Yjs update delta");
  }
  return captured;
}

describe("Task 4 release validation — synthetic growth & representative cost bounds (NOT real-network/live-Gateway)", () => {
  it("measures repeated edit/delete/new-client growth across 150 cycles with compaction and verifies hard ceilings", async () => {
    const storeHost = new FakeRetainedKeyedStoreHost();
    const storage = createNotebookStorage({ openKeyedStoreV2: storeHost.openKeyedStoreV2 });
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    let nowMs = 1_765_100_000_000;
    const presence = createTeamPresenceService({ teamPolicy, now: () => nowMs });
    const worker = createTeamCrdtWorker();
    const service = createTeamNotebookService({
      storage,
      teamPolicy,
      presence,
      worker,
      now: () => nowMs,
      compactionJournalThreshold: 25,
    });

    try {
      const alexAuth = await makeTeamAuth(ALEX_ID, teamPolicy);
      await service.open(alexAuth);

      // Seed a baseline 4 KiB document and then run 150 edit+delete cycles from 150 DISTINCT
      // clientIDs (simulating repeated browser reloads / multi-client churn).
      let currentState: Uint8Array = new Uint8Array();
      const seedDoc = new Y.Doc({ gc: true });
      seedDoc.clientID = 10_000;
      const seedDelta = captureDelta(seedDoc, () => {
        seedDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "Base line.\n".repeat(360));
      });
      await service.push(alexAuth, {
        epoch: INITIAL_NOTEBOOK_EPOCH,
        operationId: "growth-seed",
        editorId: "ed-growth-seed",
        editorSeq: 1,
        clientId: seedDoc.clientID,
        updateBase64: Buffer.from(seedDelta).toString("base64"),
        updateSha256: sha256BytesHex(seedDelta),
      });
      currentState = Y.encodeStateAsUpdate(seedDoc);
      seedDoc.destroy();

      const cycles = 150;
      const pushDurationsMs: number[] = [];

      for (let i = 1; i <= cycles; i += 1) {
        nowMs += 2_000;
        // Fresh Y.Doc with distinct clientID every cycle (models NB2 reload behavior).
        const doc = new Y.Doc({ gc: true });
        doc.clientID = 20_000 + i;
        Y.applyUpdate(doc, currentState);
        const ytext = doc.getText(TEAM_TEXT_ROOT_NAME);

        // Insert 120 bytes and delete 120 bytes so visible text stays ~4 KiB while tombstones
        // and distinct Yjs clientIDs accumulate.
        const delta = captureDelta(doc, () => {
          const insertPos = Math.min(200, ytext.length);
          ytext.insert(insertPos, `edit-${String(i).padStart(4, "0")}-${"a".repeat(100)}\n`);
          const deletePos = Math.min(350, Math.max(0, ytext.length - 115));
          ytext.delete(deletePos, Math.min(111, ytext.length - deletePos));
        });
        currentState = Y.encodeStateAsUpdate(doc);
        const cid = doc.clientID;
        doc.destroy();

        const t0 = performance.now();
        const res = await service.push(alexAuth, {
          epoch: INITIAL_NOTEBOOK_EPOCH,
          operationId: `growth-op-${i}`,
          editorId: `ed-growth-${i % 12}`,
          editorSeq: Math.floor((i - 1) / 12) + 1,
          clientId: cid,
          updateBase64: Buffer.from(delta).toString("base64"),
          updateSha256: sha256BytesHex(delta),
        });
        pushDurationsMs.push(performance.now() - t0);
        expect(res.status).toBe("committed");
      }

      await service.compactNow(alexAuth);
      const manifest = await storage.lookupTeamManifest(alexAuth);
      expect(manifest).toBeDefined();

      const finalDoc = new Y.Doc({ gc: true });
      Y.applyUpdate(finalDoc, currentState);
      const stateVectorBytes = Y.encodeStateVector(finalDoc).byteLength;
      const visibleTextBytes = Buffer.byteLength(finalDoc.getText(TEAM_TEXT_ROOT_NAME).toString(), "utf8");
      finalDoc.destroy();

      const checkpointBytes = manifest!.checkpoint?.byteLength ?? 0;
      const manifestJsonBytes = serializedJsonByteLength(manifest!);
      const clientIdOwnerCount = Object.keys(manifest!.clientIdOwners).length;
      const accountedBytes = manifest!.accountedBytes;

      // Hard architectural & safety ceilings
      expect(checkpointBytes).toBeGreaterThan(0);
      expect(checkpointBytes).toBeLessThan(NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES);
      expect(manifestJsonBytes).toBeLessThanOrEqual(KEYED_STORE_VALUE_MAX_BYTES);
      expect(accountedBytes).toBeLessThan(NOTEBOOK_TOTAL_BUDGET_BYTES);
      expect(clientIdOwnerCount).toBeLessThanOrEqual(256);
      expect(clientIdOwnerCount).toBe(151);

      // Verify exact bounded tombstone/new-client growth ratio (150 cycles stays well under 64 KiB checkpoint!)
      expect(checkpointBytes).toBeLessThan(64 * 1024);
      expect(stateVectorBytes).toBeLessThan(4 * 1024);

      if (PRINT_METRICS) {
        const sorted = [...pushDurationsMs].sort((a, b) => a - b);
        const p50 = sorted[Math.floor(sorted.length * 0.5)]!;
        const p95 = sorted[Math.floor(sorted.length * 0.95)]!;
        process.stdout.write(
          `SYNTHETIC_GROWTH_METRICS (NOT real-network/live-Gateway): ${JSON.stringify({
            cycles,
            distinctClientIds: clientIdOwnerCount,
            visibleTextBytes,
            checkpointBytes,
            stateVectorBytes,
            manifestJsonBytes,
            accountedBytes,
            pushMsP50: Number(p50.toFixed(2)),
            pushMsP95: Number(p95.toFixed(2)),
            pushMsMax: Number(sorted[sorted.length - 1]!.toFixed(2)),
          })}\n`,
        );
      }
    } finally {
      await service.dispose();
      await worker.dispose();
    }
  });

  it("measures bounded representative polling, worker, and browser IndexedDB checkpoint write cost", async () => {
    const storeHost = new FakeRetainedKeyedStoreHost();
    const storage = createNotebookStorage({ openKeyedStoreV2: storeHost.openKeyedStoreV2 });
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    let nowMs = 1_765_200_000_000;
    const presence = createTeamPresenceService({ teamPolicy, now: () => nowMs });
    const worker = createTeamCrdtWorker();
    const service = createTeamNotebookService({
      storage,
      teamPolicy,
      presence,
      worker,
      now: () => nowMs,
    });

    try {
      const alexAuth = await makeTeamAuth(ALEX_ID, teamPolicy);
      const morganAuth = await makeTeamAuth(MORGAN_ID, teamPolicy);
      await service.open(alexAuth);

      // 1. Representative worker validateAndApply + materializeText cost across 4 KiB, 64 KiB, 240 KiB
      const workerSamples: Array<{
        textKiB: number;
        checkpointBytes: number;
        validateApplyMs: number;
        materializeMs: number;
      }> = [];

      for (const sizeKiB of [4, 64, 240]) {
        const doc = new Y.Doc({ gc: true });
        doc.clientID = 80_000 + sizeKiB;
        doc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "a".repeat(sizeKiB * 1024 - 16));
        const baseCheckpoint = Y.encodeStateAsUpdate(doc);
        const delta = captureDelta(doc, () => {
          doc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "hello ");
        });
        const cid = doc.clientID;
        doc.destroy();

        const tApply = performance.now();
        const applyRes = await worker.validateAndApply({
          baseCheckpoint,
          journalUpdates: [],
          candidateUpdate: delta,
          declaredClientId: cid,
          forbiddenClientIds: [],
          maxTextBytes: 256 * 1024,
          maxCheckpointBytes: NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES,
        });
        const validateApplyMs = performance.now() - tApply;

        const tMat = performance.now();
        const matRes = await worker.materializeText({
          baseCheckpoint,
          journalUpdates: [delta],
          maxTextBytes: 256 * 1024,
        });
        const materializeMs = performance.now() - tMat;

        expect(matRes.textBytes).toBe(sizeKiB * 1024 - 10);
        expect(validateApplyMs).toBeLessThan(2_000);
        expect(materializeMs).toBeLessThan(2_000);

        workerSamples.push({
          textKiB: sizeKiB,
          checkpointBytes: applyRes.checkpointBytesLength,
          validateApplyMs: Number(validateApplyMs.toFixed(2)),
          materializeMs: Number(materializeMs.toFixed(2)),
        });
      }

      // 2. Steady-state up_to_date polling cost (40 consecutive polls = 10s at 250ms cadence)
      const pollDurationsMs: number[] = [];
      let pollPayloadBytes = 0;
      for (let i = 0; i < 40; i += 1) {
        nowMs += 250;
        const t0 = performance.now();
        const pullRes = await service.pull(morganAuth, { sinceSeq: 0 });
        pollDurationsMs.push(performance.now() - t0);
        expect(pullRes.mode).toBe("up_to_date");
        pollPayloadBytes = serializedJsonByteLength(pullRes);
      }
      expect(pollPayloadBytes).toBeLessThan(2_048);

      // 3. Browser Team provider ACK + IndexedDB checkpoint persistence cost (D10 measurement)
      const idb = new FakeIDBFactory();
      const localStore = createNotebookLocalStore({ indexedDB: idb });
      const rpc: HostRpcClient = {
        request: async <T = unknown>(method: string, params: Record<string, unknown> = {}) => {
          if (method === "notebook.team.open") {
            return (await service.open(alexAuth)) as T;
          }
          if (method === "notebook.team.pull") {
            return (await service.pull(alexAuth, params as Parameters<typeof service.pull>[1])) as T;
          }
          if (method === "notebook.team.push") {
            return (await service.push(alexAuth, params as Parameters<typeof service.push>[1])) as T;
          }
          if (method === "notebook.team.presence.heartbeat") {
            return (await presence.heartbeat(
              alexAuth,
              params as Parameters<typeof presence.heartbeat>[1],
              INITIAL_NOTEBOOK_EPOCH,
            )) as T;
          }
          if (method === "notebook.team.presence.leave") {
            return (await presence.leave(
              alexAuth,
              params as Parameters<typeof presence.leave>[1],
              INITIAL_NOTEBOOK_EPOCH,
            )) as T;
          }
          throw new Error(`Unexpected RPC method: ${method}`);
        },
      };

      const owner = {
        gatewayScope: "https://synthetic.local",
        personProfileId: ALEX_ID,
        notebookKey: TEAM_NOTEBOOK_KEY,
        editorId: "alex-cost-measure",
      };
      const provider = createTeamNotebookProvider({
        rpc,
        localStore,
        owner,
        pullIntervalMs: 60_000,
        editBatchMs: 5,
        heartbeatIntervalMs: 60_000,
      });

      await provider.start();
      // Seed 64 KiB in Team notebook, then measure 10 incremental edit->seal->push->ACK cycles
      // (each ACK writes a full committedDoc checkpoint to IndexedDB).
      provider.doc.transact(() => {
        provider.ytext.insert(0, "Line content for synthetic browser persistence cost.\n".repeat(1200));
      });
      await provider.flushLocalEdits();
      await provider.pushOnce();

      const ackCycleMs: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        const t0 = performance.now();
        provider.doc.transact(() => {
          provider.ytext.insert(provider.ytext.length, `ack-${i}\n`);
        });
        await provider.flushLocalEdits();
        await provider.pushOnce();
        ackCycleMs.push(performance.now() - t0);
      }

      const persisted = await localStore.getTeamState(owner);
      const localCheckpointBytes = persisted.checkpoint?.stateUpdate.byteLength ?? 0;
      expect(localCheckpointBytes).toBeGreaterThan(60_000);
      expect(localCheckpointBytes).toBeLessThan(NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES);
      expect(persisted.outbox).toHaveLength(0);

      await provider.dispose();

      if (PRINT_METRICS) {
        const sortedPolls = [...pollDurationsMs].sort((a, b) => a - b);
        const sortedAcks = [...ackCycleMs].sort((a, b) => a - b);
        process.stdout.write(
          `SYNTHETIC_COST_METRICS (NOT real-network/live-Gateway): ${JSON.stringify({
            workerSamples,
            steadyUpToDatePoll: {
              samples: 40,
              payloadBytes: pollPayloadBytes,
              p50Ms: Number(sortedPolls[20]!.toFixed(2)),
              p95Ms: Number(sortedPolls[38]!.toFixed(2)),
            },
            browserAckIdbCheckpointAt64KiB: {
              samples: 10,
              persistedCheckpointBytes: localCheckpointBytes,
              p50Ms: Number(sortedAcks[5]!.toFixed(2)),
              p95Ms: Number(sortedAcks[9]!.toFixed(2)),
            },
          })}\n`,
        );
      }
    } finally {
      await service.dispose();
      await worker.dispose();
    }
  });
});
