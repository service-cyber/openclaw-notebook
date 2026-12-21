import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  authorizeNotebookRequest,
  createStaticTeamMembershipGuard,
  type NotebookAuthority,
} from "../src/server/authority.js";
import { createTeamPresenceService } from "../src/server/presence.js";
import { createNotebookStorage, type TeamNotebookManifest } from "../src/server/storage.js";
import { createTeamCrdtWorker, type TeamCrdtWorker } from "../src/server/team-worker.js";
import { createTeamNotebookService, type TeamNotebookService } from "../src/server/team.js";
import {
INITIAL_NOTEBOOK_EPOCH,
  NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES,
  NOTEBOOK_TEAM_UPDATE_MAX_BYTES,
  NOTEBOOK_TEXT_MAX_BYTES,
  NotebookError,
  TEAM_NOTEBOOK_KEY,
  TEAM_TEXT_ROOT_NAME,
  decodeUtf8TextBase64,
  parseTeamPushParams,
  sha256BytesHex,
  sha256Utf8Hex,
} from "../src/shared/protocol.js";
import { FakeRetainedKeyedStoreHost } from "./helpers/fake-v2-store.js";
import {
  buildFragmentedNearCeilingCheckpoint,
  TEST_ALEX_PROFILE_ID,
  TEST_TEAM_MEMBERS,
} from "./helpers/team-fixtures.js";

function wireText(res: { textBase64: string; textBytes: number; contentHash: string }): string {
  return decodeUtf8TextBase64(res.textBase64, {
    expectedTextBytes: res.textBytes,
    expectedContentHash: res.contentHash,
  }).text;
}

const ALEX_ID = TEST_ALEX_PROFILE_ID;

const workersToDispose: TeamCrdtWorker[] = [];
const servicesToDispose: TeamNotebookService[] = [];

afterEach(async () => {
  while (servicesToDispose.length > 0) {
    await servicesToDispose.pop()!.dispose();
  }
  while (workersToDispose.length > 0) {
    await workersToDispose.pop()!.dispose();
  }
});

async function makeAlexAuth(): Promise<NotebookAuthority> {
  return authorizeNotebookRequest({
    teamPolicy: createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS),
    scope: "team",
    requiredScope: "operator.write",
    getAuthority: () => ({
      personProfileId: ALEX_ID,
      scopes: ["operator.read", "operator.write"],
      assertCurrent: vi.fn(),
      revalidate: vi.fn(async () => undefined),
    }),
  });
}

async function expectNotebookError(
  promise: Promise<unknown>,
  code: NotebookError["code"],
): Promise<NotebookError> {
  try {
    await promise;
    throw new Error(`Expected NotebookError(${code}) but resolved`);
  } catch (error) {
    expect(error).toBeInstanceOf(NotebookError);
    const err = error as NotebookError;
    expect(err.code).toBe(code);
    return err;
  }
}

function encodeUpdate(update: Uint8Array): { updateBase64: string; updateSha256: string } {
  return {
    updateBase64: Buffer.from(update).toString("base64"),
    updateSha256: sha256BytesHex(update),
  };
}

describe("Team CRDT adversarial validation, worker deadline, and budget limits", () => {
  it("rejects malformed CRDT bytes, formatting, embeds, non-Y.Text same-name roots, other roots, and dependency gaps with zero mutation", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const presence = createTeamPresenceService({ teamPolicy });
    const service = createTeamNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      teamPolicy,
      presence,
    });
    servicesToDispose.push(service);

    const auth = await makeAlexAuth();

    // Seed valid live document
    const validDoc = new Y.Doc();
    validDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "Clean live note");
    const seed = Y.encodeStateAsUpdate(validDoc);
    await service.push(auth, {
      epoch: 1,
      operationId: "seed-1",
      editorId: "ed-1",
      editorSeq: 1,
      ...encodeUpdate(seed),
    });

    // Build adversarial updates
    // 1. Truncated / corrupt binary
    const corruptBytes = new Uint8Array([0xff, 0xff, 0xff, 0x80, 0x01]);
    // 2. Valid update from a fresh client with trailing garbage bytes
    const trailingDoc = new Y.Doc();
    trailingDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "valid prefix");
    const trailingSeed = Y.encodeStateAsUpdate(trailingDoc);
    const trailingBytes = new Uint8Array(trailingSeed.length + 5);
    trailingBytes.set(trailingSeed);
    trailingBytes.set([0xde, 0xad, 0xbe, 0xef, 0x01], trailingSeed.length);
    // 3. Formatting attributes (bold)
    const fmtDoc = new Y.Doc();
    fmtDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "Styled", { bold: true });
    const fmtUpdate = Y.encodeStateAsUpdate(fmtDoc);
    // 4. Embedded object
    const embedDoc = new Y.Doc();
    embedDoc.getText(TEAM_TEXT_ROOT_NAME).insertEmbed(0, { image: "https://evil.example/x.png" });
    const embedUpdate = Y.encodeStateAsUpdate(embedDoc);
    // 5. Other root Y.Text("other")
    const otherTextDoc = new Y.Doc();
    otherTextDoc.getText("other").insert(0, "hidden channel");
    const otherTextUpdate = Y.encodeStateAsUpdate(otherTextDoc);
    // 6. Other root Y.Map("secret")
    const otherMapDoc = new Y.Doc();
    otherMapDoc.getMap("secret").set("k", "v");
    const otherMapUpdate = Y.encodeStateAsUpdate(otherMapDoc);
    // 7. Same-name non-Y.Text root: Y.Array("content")
    const arrayRootDoc = new Y.Doc();
    arrayRootDoc.getArray(TEAM_TEXT_ROOT_NAME).insert(0, ["not-a-ytext"]);
    const arrayRootUpdate = Y.encodeStateAsUpdate(arrayRootDoc);
    // 8. Same-name non-Y.Text root: Y.XmlFragment("content")
    const xmlRootDoc = new Y.Doc();
    xmlRootDoc.getXmlFragment(TEAM_TEXT_ROOT_NAME).insert(0, [new Y.XmlElement("script")]);
    const xmlRootUpdate = Y.encodeStateAsUpdate(xmlRootDoc);

    const invalidCases: Array<[string, Uint8Array]> = [
      ["corrupt", corruptBytes],
      ["trailing", trailingBytes],
      ["format", fmtUpdate],
      ["embed", embedUpdate],
      ["other-text-root", otherTextUpdate],
      ["other-map-root", otherMapUpdate],
      ["array-same-name", arrayRootUpdate],
      ["xml-same-name", xmlRootUpdate],
    ];

    for (const [label, badBytes] of invalidCases) {
      await expectNotebookError(
        service.push(auth, {
          epoch: 1,
          operationId: `bad-${label}`,
          editorId: `ed-bad-${label}`,
          editorSeq: 1,
          ...encodeUpdate(badBytes),
        }),
        "INVALID_CRDT_UPDATE",
      );
    }

    // 9. Dependency gap attack: missing predecessor clock (pendingStructs)
    const gapDoc = new Y.Doc();
    const gapUpdates: Uint8Array[] = [];
    gapDoc.on("update", (u) => gapUpdates.push(u));
    gapDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "missing-first");
    gapDoc.getText(TEAM_TEXT_ROOT_NAME).insert(13, "orphan-second");
    await expectNotebookError(
      service.push(auth, {
        epoch: 1,
        operationId: "bad-pending-struct",
        editorId: "ed-gap-1",
        editorSeq: 1,
        ...encodeUpdate(gapUpdates[1]!),
      }),
      "DEPENDENCY_GAP",
    );

    // 10. Pending DeleteSet attack: deleting unseen future item
    const delGapDoc = new Y.Doc();
    const delUpdates: Uint8Array[] = [];
    delGapDoc.on("update", (u) => delUpdates.push(u));
    delGapDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "never-sent");
    delGapDoc.getText(TEAM_TEXT_ROOT_NAME).delete(0, 10);
    await expectNotebookError(
      service.push(auth, {
        epoch: 1,
        operationId: "bad-pending-ds",
        editorId: "ed-gap-2",
        editorSeq: 1,
        ...encodeUpdate(delUpdates[1]!),
      }),
      "DEPENDENCY_GAP",
    );

    // Verify ZERO mutation of live document!
    const exported = await service.exportText(auth);
    expect(exported.committedSeq).toBe(1);
    expect(wireText(exported)).toBe("Clean live note");
  });

  it("enforces bounded worker deadline without blocking the main event loop and recovers cleanly on next call", async () => {
    const worker = createTeamCrdtWorker({ defaultDeadlineMs: 120 });
    workersToDispose.push(worker);

    const d = new Y.Doc();
    d.getText(TEAM_TEXT_ROOT_NAME).insert(0, "hello");
    const validUpdate = Y.encodeStateAsUpdate(d);

    // Measure main-thread event loop liveness while worker executes a CPU stall exceeding deadlineMs
    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
    }, 10);

    try {
      await expectNotebookError(
        worker.validateAndApply({
          baseCheckpoint: null,
          journalUpdates: [],
          candidateUpdate: validUpdate,
          deadlineMs: 80,
          testBusyLoopMs: 2_000,
        }),
        "WORKER_TIMEOUT",
      );
    } finally {
      clearInterval(interval);
    }

    // Main loop MUST have remained responsive while the isolated worker stalled!
    expect(ticks).toBeGreaterThanOrEqual(2);

    // Subsequent valid request spawns a fresh worker and succeeds cleanly!
    const ok = await worker.validateAndApply({
      baseCheckpoint: null,
      journalUpdates: [],
      candidateUpdate: validUpdate,
      deadlineMs: 2_000,
    });
    expect(ok.afterText).toBe("hello");
  });

  it("enforces decoded update limit (256 KiB), visible text limit (256 KiB), binary checkpoint growth despite short text, and total durable budget with headroom", async () => {
    // 1. Wire parser rejects decoded update > 256 KiB BEFORE touching worker
    const oversizedBytes = new Uint8Array(NOTEBOOK_TEAM_UPDATE_MAX_BYTES + 1);
    expect(() =>
      parseTeamPushParams({
        epoch: 1,
        operationId: "oversized-upd",
        editorId: "ed-1",
        editorSeq: 1,
        updateBase64: Buffer.from(oversizedBytes).toString("base64"),
        updateSha256: sha256BytesHex(oversizedBytes),
      }),
    ).toThrow(NotebookError);

    // 2. Visible text > 256 KiB UTF-8 rejected by worker across cumulative edits
    const host = new FakeRetainedKeyedStoreHost();
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const presence = createTeamPresenceService({ teamPolicy });
    const service = createTeamNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      teamPolicy,
      presence,
    });
    servicesToDispose.push(service);
    const auth = await makeAlexAuth();

    const doc = new Y.Doc();
    const chunk150k = "a".repeat(150 * 1024);
    const uA = (() => {
      let out: Uint8Array = new Uint8Array();
      doc.on("update", (u) => {
        out = u;
      });
      doc.getText(TEAM_TEXT_ROOT_NAME).insert(0, chunk150k);
      return out;
    })();
    await service.push(auth, {
      epoch: 1,
      operationId: "text-150k",
      editorId: "ed-size",
      editorSeq: 1,
      ...encodeUpdate(uA),
    });

    const uB = (() => {
      let out: Uint8Array = new Uint8Array();
      doc.on("update", (u) => {
        out = u;
      });
      doc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "b".repeat(NOTEBOOK_TEXT_MAX_BYTES - 140 * 1024));
      return out;
    })();
    await expectNotebookError(
      service.push(auth, {
        epoch: 1,
        operationId: "text-overflow",
        editorId: "ed-size",
        editorSeq: 2,
        ...encodeUpdate(uB),
      }),
      "BUDGET_EXCEEDED",
    );
    expect((await service.exportText(auth)).textBytes).toBe(150 * 1024);

    // 3. Binary CRDT state growth despite SHORT visible text (many distinct clients inserting & deleting)
    const hostGrowth = new FakeRetainedKeyedStoreHost();
    const growthService = createTeamNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: hostGrowth.openKeyedStoreV2 }),
      teamPolicy,
      presence: createTeamPresenceService({ teamPolicy }),
      maxCheckpointBytes: 400, // low ceiling to prove binary-growth enforcement when visible text is tiny!
    });
    servicesToDispose.push(growthService);

    const sharedMirror = new Y.Doc();
    let hitBinaryLimit = false;
    for (let i = 1; i <= 80; i += 1) {
      const ephemeralClient = new Y.Doc();
      Y.applyUpdate(ephemeralClient, Y.encodeStateAsUpdate(sharedMirror));
      const t = ephemeralClient.getText(TEAM_TEXT_ROOT_NAME);
      const localUpdates: Uint8Array[] = [];
      ephemeralClient.on("update", (u) => localUpdates.push(u));
      t.insert(0, `c${i}`);
      if (t.length > 4) {
        t.delete(4, t.length - 4);
      }
      const merged = Y.mergeUpdates(localUpdates);
      try {
        await growthService.push(auth, {
          epoch: 1,
          operationId: `churn-${i}`,
          editorId: `ed-churn-${i}`,
          editorSeq: 1,
          ...encodeUpdate(merged),
        });
        Y.applyUpdate(sharedMirror, merged);
      } catch (err) {
        expect(err).toBeInstanceOf(NotebookError);
        expect((err as NotebookError).code).toBe("BUDGET_EXCEEDED");
        hitBinaryLimit = true;
        break;
      }
    }
    expect(hitBinaryLimit).toBe(true);
    // Visible text is tiny (<= 4 bytes), yet binary growth stopped safely and accepted state remains exportable!
    const growthExport = await growthService.exportText(auth);
    expect(growthExport.textBytes).toBeLessThanOrEqual(4);

    // 4. Retained total durable budget with reserved headroom rejects cleanly without losing accepted data
    const hostBudget = new FakeRetainedKeyedStoreHost();
    const budgetService = createTeamNotebookService({
      storage: createNotebookStorage({
        openKeyedStoreV2: hostBudget.openKeyedStoreV2,
        totalBudgetBytes: 12_000,
        budgetHeadroomBytes: 4_000,
      }),
      teamPolicy,
      presence: createTeamPresenceService({ teamPolicy }),
    });
    servicesToDispose.push(budgetService);

    const smallDoc = new Y.Doc();
    const uSmall = (() => {
      let out: Uint8Array = new Uint8Array();
      smallDoc.on("update", (u) => {
        out = u;
      });
      smallDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "Accepted small team note");
      return out;
    })();
    await budgetService.push(auth, {
      epoch: 1,
      operationId: "budget-ok",
      editorId: "ed-budget",
      editorSeq: 1,
      ...encodeUpdate(uSmall),
    });

    const uTooBig = (() => {
      let out: Uint8Array = new Uint8Array();
      smallDoc.on("update", (u) => {
        out = u;
      });
      smallDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "Z".repeat(7_000));
      return out;
    })();
    await expectNotebookError(
      budgetService.push(auth, {
        epoch: 1,
        operationId: "budget-exceeded",
        editorId: "ed-budget",
        editorSeq: 2,
        ...encodeUpdate(uTooBig),
      }),
      "BUDGET_EXCEEDED",
    );

    expect(wireText(await budgetService.exportText(auth))).toBe("Accepted small team note");
  });

  it("supports fragmented high-struct checkpoints near the declared 8 MiB ceiling across worker validateAndApply, compact, materializeText, push, and export", async () => {
    // Actual near-8 MiB fragmented checkpoint (within 256 KiB text cap, >1,000,000 structs; no tiny-limit mock!)
    const fixture = buildFragmentedNearCeilingCheckpoint({
      targetBytes: Math.floor(7.6 * 1024 * 1024),
      liveTextBytes: 240_000,
    });
    expect(fixture.checkpoint.byteLength).toBeGreaterThanOrEqual(7.5 * 1024 * 1024);
    expect(fixture.checkpoint.byteLength).toBeLessThan(NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES);
    expect(fixture.textBytes).toBe(240_000);
    expect(fixture.structCount).toBeGreaterThan(1_000_000);

    // 1. Default isolated bounded worker handles validateAndApply, compact, and materializeText near 8 MiB
    const worker = createTeamCrdtWorker();
    workersToDispose.push(worker);

    const candidateDoc = new Y.Doc();
    candidateDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "NEAR_CEILING_EDIT ");
    const candidateUpdate = Y.encodeStateAsUpdate(candidateDoc);

    const applied = await worker.validateAndApply({
      baseCheckpoint: fixture.checkpoint,
      journalUpdates: [],
      candidateUpdate,
      maxTextBytes: NOTEBOOK_TEXT_MAX_BYTES,
      maxCheckpointBytes: NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES,
    });
    expect(applied.afterTextBytes).toBe(240_000 + Buffer.byteLength("NEAR_CEILING_EDIT ", "utf8"));
    expect(applied.afterText.startsWith("NEAR_CEILING_EDIT ") || applied.afterText.includes("NEAR_CEILING_EDIT ")).toBe(true);
    expect(applied.checkpointBytesLength).toBeLessThanOrEqual(NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES);

    const compacted = await worker.compact({
      baseCheckpoint: fixture.checkpoint,
      journalUpdates: [candidateUpdate],
      maxTextBytes: NOTEBOOK_TEXT_MAX_BYTES,
      maxCheckpointBytes: NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES,
    });
    expect(compacted.checkpointBytes.byteLength).toBeLessThanOrEqual(NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES);
    expect(compacted.textBytes).toBe(applied.afterTextBytes);

    const materialized = await worker.materializeText({
      baseCheckpoint: compacted.checkpointBytes,
      journalUpdates: [],
      maxTextBytes: NOTEBOOK_TEXT_MAX_BYTES,
    });
    expect(materialized.textBytes).toBe(applied.afterTextBytes);
    expect(materialized.contentHash).toBe(applied.afterContentHash);

    // 2. Full TeamNotebookService push + exportText on a manifest seeded with the ~7.6 MiB checkpoint
    const host = new FakeRetainedKeyedStoreHost();
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const storage = createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 });
    const service = createTeamNotebookService({
      storage,
      teamPolicy,
      presence: createTeamPresenceService({ teamPolicy }),
      worker,
      compactionJournalThreshold: 100,
    });
    servicesToDispose.push(service);
    const auth = await makeAlexAuth();

    const stagedCkpt = await storage.stageBinaryChunks(auth, {
      generation: "ckpt-near-8m",
      kind: "team-checkpoint",
      bytes: fixture.checkpoint,
      createdAtMs: 1_700_000_000_000,
    });
    const baseText = "x".repeat(240_000);
    const baseManifest: TeamNotebookManifest = {
      schemaVersion: 1,
      notebookKey: TEAM_NOTEBOOK_KEY,
      scope: "team",
      epoch: INITIAL_NOTEBOOK_EPOCH,
      manifestSeq: 1,
      committedSeq: 10,
      checkpoint: {
        checkpointSeq: 10,
        byteLength: stagedCkpt.byteLength,
        sha256: stagedCkpt.sha256,
        createdAtMs: 1_700_000_000_000,
        chunks: stagedCkpt.chunks,
      },
      journal: [],
      textBytes: 240_000,
      contentHash: sha256Utf8Hex(baseText),
      checkpointBytesEstimate: stagedCkpt.byteLength,
      updatedAtMs: 1_700_000_000_000,
      createdAtMs: 1_700_000_000_000,
      lastHistorySampleAtMs: 0,
      pendingHistorySubmitters: [],
      historyRoots: [],
      editorLedgers: {},
      clientIdOwners: {},
      accountedBytes: stagedCkpt.chunks.reduce((s, c) => s + c.storedJsonBytes, 0) + 2_048,
    };
    const obs = await storage.observeTeamManifest(auth);
    const published = await storage.compareAndPublishTeamManifest(auth, obs.comparison, baseManifest);
    expect(published.status).toBe("applied");

    const pushRes = await service.push(auth, {
      epoch: 1,
      operationId: "near-ceiling-op-1",
      editorId: "ed-ceiling",
      editorSeq: 1,
      clientId: candidateDoc.clientID,
      ...encodeUpdate(candidateUpdate),
    });
    expect(pushRes.status).toBe("committed");
    expect(pushRes.committedSeq).toBe(11);

    const exported = await service.exportText(auth);
    expect(exported.committedSeq).toBe(11);
    expect(exported.textBytes).toBe(applied.afterTextBytes);
    expect(wireText(exported)).toContain("NEAR_CEILING_EDIT ");
  }, 30_000);

  it("classifies worker OOM as retryable SERVER_CAPACITY_EXCEEDED (never INVALID_CRDT_UPDATE), recovers cleanly, and preserves export fallback", async () => {
    const fixture = buildFragmentedNearCeilingCheckpoint({
      targetBytes: Math.floor(4.5 * 1024 * 1024),
      liveTextBytes: 120_000,
      baseClientId: 90_000,
    });
    expect(fixture.checkpoint.byteLength).toBeGreaterThanOrEqual(4.4 * 1024 * 1024);

    // Deliberately tight-heap worker (64 MiB) reproduces worker OOM cleanly
    const tightWorker = createTeamCrdtWorker({
      maxOldGenerationSizeMb: 64,
      maxYoungGenerationSizeMb: 16,
    });
    workersToDispose.push(tightWorker);

    const smallDoc = new Y.Doc();
    smallDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "small valid edit");
    const smallUpdate = Y.encodeStateAsUpdate(smallDoc);

    let oomErr: NotebookError | undefined;
    try {
      await tightWorker.validateAndApply({
        baseCheckpoint: fixture.checkpoint,
        journalUpdates: [],
        candidateUpdate: smallUpdate,
      });
    } catch (err) {
      oomErr = err as NotebookError;
    }
    expect(oomErr).toBeInstanceOf(NotebookError);
    expect(oomErr!.code).toBe("SERVER_CAPACITY_EXCEEDED");
    expect(oomErr!.code).not.toBe("INVALID_CRDT_UPDATE");
    expect(oomErr!.retryable).toBe(true);
    expect((oomErr!.details as { reason?: string } | undefined)?.reason).toBe("worker_oom");

    // Materialize also classifies OOM as SERVER_CAPACITY_EXCEEDED, not INVALID_CRDT_UPDATE
    let matErr: NotebookError | undefined;
    try {
      await tightWorker.materializeText({
        baseCheckpoint: fixture.checkpoint,
        journalUpdates: [],
      });
    } catch (err) {
      matErr = err as NotebookError;
    }
    expect(matErr).toBeInstanceOf(NotebookError);
    expect(matErr!.code).toBe("SERVER_CAPACITY_EXCEEDED");
    expect(matErr!.retryable).toBe(true);

    // Worker recovers cleanly on subsequent valid request (fresh worker spawned)
    const recovered = await tightWorker.validateAndApply({
      baseCheckpoint: null,
      journalUpdates: [],
      candidateUpdate: smallUpdate,
    });
    expect(recovered.afterText).toBe("small valid edit");

    // Service exportText with tightWorker preserves export via verified current history root fallback
    const host = new FakeRetainedKeyedStoreHost();
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const storage = createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 });
    const service = createTeamNotebookService({
      storage,
      teamPolicy,
      presence: createTeamPresenceService({ teamPolicy }),
      worker: tightWorker,
    });
    servicesToDispose.push(service);
    const auth = await makeAlexAuth();

    const stagedCkpt = await storage.stageBinaryChunks(auth, {
      generation: "ckpt-oom-fallback",
      kind: "team-checkpoint",
      bytes: fixture.checkpoint,
      createdAtMs: 1_700_000_000_000,
    });
    const exactText = "x".repeat(120_000);
    const stagedHist = await storage.stageTextChunks(auth, {
      generation: "hist-oom-fallback",
      kind: "history-text",
      text: exactText,
      createdAtMs: 1_700_000_000_000,
    });
    const manifest: TeamNotebookManifest = {
      schemaVersion: 1,
      notebookKey: TEAM_NOTEBOOK_KEY,
      scope: "team",
      epoch: INITIAL_NOTEBOOK_EPOCH,
      manifestSeq: 1,
      committedSeq: 10,
      checkpoint: {
        checkpointSeq: 10,
        byteLength: stagedCkpt.byteLength,
        sha256: stagedCkpt.sha256,
        createdAtMs: 1_700_000_000_000,
        chunks: stagedCkpt.chunks,
      },
      journal: [],
      textBytes: stagedHist.textBytes,
      contentHash: stagedHist.contentHash,
      checkpointBytesEstimate: stagedCkpt.byteLength,
      updatedAtMs: 1_700_000_000_000,
      createdAtMs: 1_700_000_000_000,
      lastHistorySampleAtMs: 1_700_000_000_000,
      pendingHistorySubmitters: [],
      historyRoots: [
        {
          historyId: "th-1-current",
          revision: 10,
          manifestSeq: 1,
          contentHash: stagedHist.contentHash,
          textBytes: stagedHist.textBytes,
          createdAtMs: 1_700_000_000_000,
          submitterProfileIds: [ALEX_ID],
          reason: "sampled",
          chunks: stagedHist.chunks,
        },
      ],
      editorLedgers: {},
      clientIdOwners: {},
      accountedBytes:
        stagedCkpt.chunks.reduce((s, c) => s + c.storedJsonBytes, 0) +
        stagedHist.chunks.reduce((s, c) => s + c.storedJsonBytes, 0) +
        2_048,
    };
    const obs = await storage.observeTeamManifest(auth);
    await storage.compareAndPublishTeamManifest(auth, obs.comparison, manifest);

    const exported = await service.exportText(auth);
    expect(exported.committedSeq).toBe(10);
    expect(wireText(exported)).toBe(exactText);
    expect(exported.contentHash).toBe(stagedHist.contentHash);
  }, 30_000);
});
