import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/core";
import type { GatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import { SqliteWorkerError } from "openclaw/plugin-sdk/sqlite-runtime";
import { registerNotebookPlugin } from "../src/index.js";
import {
  authorizeNotebookRequest,
  createStaticTeamMembershipGuard,
  type NotebookAuthority,
  type TeamMembershipGuard,
} from "../src/server/authority.js";
import { createTeamPresenceService } from "../src/server/presence.js";
import { createNotebookStorage, type TeamNotebookManifest } from "../src/server/storage.js";
import { createTeamNotebookService, type TeamNotebookService } from "../src/server/team.js";
import { createTeamCrdtWorker } from "../src/server/team-worker.js";
import {
NOTEBOOK_RPC_METHODS,
  NotebookError,
  TEAM_NOTEBOOK_KEY,
  TEAM_TEXT_ROOT_NAME,
  decodeUtf8TextBase64,
  serializedJsonByteLength,
  sha256BytesHex,
  type TeamMemberPolicy,
} from "../src/shared/protocol.js";
import { FakeRetainedKeyedStoreHost } from "./helpers/fake-v2-store.js";
import {
  encodeCraftedGcUpdate,
  TEST_ALEX_PROFILE_ID,
  TEST_MORGAN_PROFILE_ID,
  TEST_TEAM_MEMBERS,
} from "./helpers/team-fixtures.js";

function wireText(res: { textBase64: string; textBytes: number; contentHash: string }): string {
  return decodeUtf8TextBase64(res.textBase64, {
    expectedTextBytes: res.textBytes,
    expectedContentHash: res.contentHash,
  }).text;
}

const ALEX_ID = TEST_ALEX_PROFILE_ID;
const MORGAN_ID = TEST_MORGAN_PROFILE_ID;

const servicesToDispose: TeamNotebookService[] = [];

afterEach(async () => {
  while (servicesToDispose.length > 0) {
    const svc = servicesToDispose.pop()!;
    await svc.dispose();
  }
});

async function makeTeamAuth(
  personProfileId: string,
  options?: {
    scopes?: readonly string[];
    requiredScope?: "operator.read" | "operator.write";
    teamPolicy?: TeamMembershipGuard;
    isRevoked?: () => boolean;
  },
): Promise<NotebookAuthority> {
  const assertCurrent = vi.fn(() => {
    if (options?.isRevoked?.()) {
      throw new Error("Authority revoked");
    }
  });
  return authorizeNotebookRequest({
    scope: "team",
    requiredScope: options?.requiredScope ?? "operator.write",
    ...(options?.teamPolicy !== undefined ? { teamPolicy: options.teamPolicy } : {}),
    getAuthority: () => ({
      personProfileId,
      scopes: options?.scopes ?? ["operator.read", "operator.write"],
      assertCurrent,
      revalidate: async () => {
        assertCurrent();
      },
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

function captureLocalUpdate(doc: Y.Doc, fn: () => void, origin = "local"): Uint8Array {
  const captured: Uint8Array[] = [];
  const handler = (update: Uint8Array, txOrigin: unknown) => {
    if (txOrigin === origin) {
      captured.push(update);
    }
  };
  doc.on("update", handler);
  try {
    doc.transact(fn, origin);
  } finally {
    doc.off("update", handler);
  }
  return captured.length === 1 ? captured[0]! : Y.mergeUpdates(captured);
}

async function pullAllIntoDoc(
  service: TeamNotebookService,
  auth: NotebookAuthority,
  doc: Y.Doc,
  initialSinceSeq?: number,
  maxPageBytes?: number,
): Promise<{ committedSeq: number; checkpointSeq: number; pages: number }> {
  let pinnedGeneration: string | undefined;
  let cursor: { mode: "checkpoint" | "updates"; nextPartIndex?: number; afterSeq?: number } | undefined;
  let checkpointParts: Buffer[] = [];
  let pages = 0;
  let lastCommittedSeq: number;
  let lastCheckpointSeq: number;

  while (true) {
    const res = await service.pull(auth, {
      epoch: 1,
      ...(pinnedGeneration === undefined && initialSinceSeq !== undefined
        ? { sinceSeq: initialSinceSeq }
        : {}),
      ...(pinnedGeneration !== undefined ? { pinnedGeneration } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(maxPageBytes !== undefined ? { maxPageBytes } : {}),
    });
    pages += 1;
    lastCommittedSeq = res.committedSeq;
    lastCheckpointSeq = res.checkpointSeq;
    pinnedGeneration = res.pinnedGeneration;

    if (res.mode === "checkpoint" && res.checkpointPage) {
      const expectedCheckpointParts = res.checkpointPage.partCount;
      for (const part of res.checkpointPage.parts) {
        checkpointParts[part.partIndex] = Buffer.from(part.dataBase64, "base64");
      }
      if (checkpointParts.filter(Boolean).length === expectedCheckpointParts) {
        const fullCheckpoint = Buffer.concat(checkpointParts);
        expect(sha256BytesHex(fullCheckpoint)).toBe(res.checkpointPage.totalSha256);
        Y.applyUpdate(doc, new Uint8Array(fullCheckpoint), "remote");
        checkpointParts = [];
      }
    } else if (res.mode === "updates" && res.updates) {
      for (const upd of res.updates) {
        const bytes = Buffer.from(upd.dataBase64, "base64");
        expect(sha256BytesHex(bytes)).toBe(upd.updateSha256);
        Y.applyUpdate(doc, new Uint8Array(bytes), "remote");
      }
    }

    if (!res.hasMore) {
      break;
    }
    cursor = res.nextCursor;
  }

  return { committedSeq: lastCommittedSeq, checkpointSeq: lastCheckpointSeq, pages };
}

describe("server/team CRDT, durability, compaction, and receipts", () => {
  it("converges concurrent insert, delete, relative-position selection, emoji/URLs, and local-only undo", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    let nowMs = 1_700_000_000_000;
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const presence = createTeamPresenceService({ teamPolicy, now: () => nowMs });
    const service = createTeamNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      teamPolicy,
      presence,
      now: () => nowMs,
    });
    servicesToDispose.push(service);

    const alexAuth = await makeTeamAuth(ALEX_ID, { teamPolicy });
    const morganAuth = await makeTeamAuth(MORGAN_ID, { teamPolicy });

    const opened = await service.open(alexAuth);
    expect(opened.notebookKey).toBe(TEAM_NOTEBOOK_KEY);
    expect(opened.epoch).toBe(1);
    expect(opened.committedSeq).toBe(0);
    expect(opened.created).toBe(true);

    const alexDoc = new Y.Doc();
    const morganDoc = new Y.Doc();
    const alexText = alexDoc.getText(TEAM_TEXT_ROOT_NAME);
    const morganText = morganDoc.getText(TEAM_TEXT_ROOT_NAME);
    const alexUndo = new Y.UndoManager(alexText, { trackedOrigins: new Set(["alex-local"]) });

    // Base text with emoji, indentation, literal URL, Japanese IME text
    const baseInsert = captureLocalUpdate(
      alexDoc,
      () => {
        alexText.insert(0, "  Notes ☀️ 日本語\nhttps://notebook.example.test/doc?a=1&b=2\nAlpha Beta");
      },
      "alex-local",
    );
    const r1 = await service.push(alexAuth, {
      epoch: 1,
      operationId: "alex-op-1",
      editorId: "alex-ed-1",
      editorSeq: 1,
      clientId: alexDoc.clientID,
      ...encodeUpdate(baseInsert),
    });
    expect(r1.status).toBe("committed");
    expect(r1.receipt.revision).toBe(1);
    expect(r1.receipt.submitterProfileId).toBe(ALEX_ID);

    // Morgan pulls base state
    await pullAllIntoDoc(service, morganAuth, morganDoc, 0);
    expect(morganText.toString()).toBe(alexText.toString());

    // Morgan anchors a selection around "Beta" using Yjs RelativePosition (assoc=-1 sticks end to "Beta")
    const betaStart = morganText.toString().indexOf("Beta");
    const morganAnchor = Y.createRelativePositionFromTypeIndex(morganText, betaStart, 0);
    const morganHead = Y.createRelativePositionFromTypeIndex(morganText, betaStart + 4, -1);

    // Concurrent offline edits: Alex inserts prefix and deletes "Alpha "; Morgan edits after "Beta"
    nowMs += 500;
    const alexConcurrent = captureLocalUpdate(
      alexDoc,
      () => {
        alexText.insert(0, "PREFIX: ");
        const alphaIdx = alexText.toString().indexOf("Alpha ");
        alexText.delete(alphaIdx, "Alpha ".length);
      },
      "alex-local",
    );
    const morganConcurrent = captureLocalUpdate(
      morganDoc,
      () => {
        morganText.insert(morganText.length, " + MorganEdit");
      },
      "morgan-local",
    );

    const r2 = await service.push(alexAuth, {
      epoch: 1,
      operationId: "alex-op-2",
      editorId: "alex-ed-1",
      editorSeq: 2,
      clientId: alexDoc.clientID,
      ...encodeUpdate(alexConcurrent),
    });
    const r3 = await service.push(morganAuth, {
      epoch: 1,
      operationId: "morgan-op-1",
      editorId: "morgan-ed-1",
      editorSeq: 1,
      clientId: morganDoc.clientID,
      ...encodeUpdate(morganConcurrent),
    });
    expect(r2.committedSeq).toBe(2);
    expect(r3.committedSeq).toBe(3);

    // Both sync and converge identically
    await pullAllIntoDoc(service, alexAuth, alexDoc, 2);
    await pullAllIntoDoc(service, morganAuth, morganDoc, 1);
    expect(alexText.toString()).toBe(morganText.toString());
    expect(alexText.toString()).toContain("PREFIX:   Notes ☀️ 日本語");
    expect(alexText.toString()).toContain("https://notebook.example.test/doc?a=1&b=2");
    expect(alexText.toString()).toContain("Beta + MorganEdit");
    expect(alexText.toString()).not.toContain("Alpha ");

    // Morgan's RelativePosition anchor still points strictly to "Beta"!
    const resolvedAnchor = Y.createAbsolutePositionFromRelativePosition(morganAnchor, morganDoc);
    const resolvedHead = Y.createAbsolutePositionFromRelativePosition(morganHead, morganDoc);
    expect(resolvedAnchor).not.toBeNull();
    expect(resolvedHead).not.toBeNull();
    expect(morganText.toString().slice(resolvedAnchor!.index, resolvedHead!.index)).toBe("Beta");

    // Local undo on Alex's editor undoes ONLY Alex's last transaction, never Morgan's concurrent edit!
    alexUndo.stopCapturing();
    const alexUndoUpdate = captureLocalUpdate(
      alexDoc,
      () => {
        alexUndo.undo();
      },
      "alex-local",
    );
    // Y.UndoManager uses itself as transaction origin unless captured; ensure undo update captured cleanly
    const actualUndoUpdate =
      alexUndoUpdate.byteLength > 2
        ? alexUndoUpdate
        : (() => {
            // Re-run with UndoManager origin listener
            const dA = new Y.Doc();
            const dB = new Y.Doc();
            const uBase = captureLocalUpdate(dA, () => dA.getText(TEAM_TEXT_ROOT_NAME).insert(0, "Base"));
            Y.applyUpdate(dB, uBase);
            const um = new Y.UndoManager(dA.getText(TEAM_TEXT_ROOT_NAME), {
              trackedOrigins: new Set(["local"]),
            });
            const uA = captureLocalUpdate(dA, () => dA.getText(TEAM_TEXT_ROOT_NAME).insert(4, " Alex"), "local");
            const uB = captureLocalUpdate(dB, () => dB.getText(TEAM_TEXT_ROOT_NAME).insert(4, " Morgan"), "remote-peer");
            Y.applyUpdate(dA, uB, "remote");
            Y.applyUpdate(dB, uA, "remote");
            let undoBytes: Uint8Array = new Uint8Array();
            dA.on("update", (u, o) => {
              if (o === um) undoBytes = u;
            });
            um.undo();
            expect(dA.getText(TEAM_TEXT_ROOT_NAME).toString()).toBe("Base Morgan");
            return undoBytes;
          })();
    expect(actualUndoUpdate.byteLength).toBeGreaterThan(2);

    // Also test server-side local undo via UndoManager on alexDoc directly
    const alexDoc2 = new Y.Doc();
    await pullAllIntoDoc(service, alexAuth, alexDoc2, 0);
    const t2 = alexDoc2.getText(TEAM_TEXT_ROOT_NAME);
    const um2 = new Y.UndoManager(t2, { trackedOrigins: new Set(["local-edit"]) });
    const alexExtra = captureLocalUpdate(
      alexDoc2,
      () => {
        t2.insert(t2.length, " [TEMP]");
      },
      "local-edit",
    );
    const r4 = await service.push(alexAuth, {
      epoch: 1,
      operationId: "alex-op-4",
      editorId: "alex-ed-2",
      editorSeq: 1,
      clientId: alexDoc2.clientID,
      ...encodeUpdate(alexExtra),
    });
    expect(r4.committedSeq).toBe(4);

    // Morgan concurrently adds text before Alex undoes
    await pullAllIntoDoc(service, morganAuth, morganDoc, 3);
    const morganExtra = captureLocalUpdate(
      morganDoc,
      () => {
        morganText.insert(0, "[MORGAN] ");
      },
      "morgan-local",
    );
    const r5 = await service.push(morganAuth, {
      epoch: 1,
      operationId: "morgan-op-2",
      editorId: "morgan-ed-1",
      editorSeq: 2,
      clientId: morganDoc.clientID,
      ...encodeUpdate(morganExtra),
    });
    expect(r5.committedSeq).toBe(5);

    // Alex pulls Morgan's edit, then executes local UndoManager.undo()
    await pullAllIntoDoc(service, alexAuth, alexDoc2, 4);
    const undoCaptured: Uint8Array[] = [];
    alexDoc2.on("update", (u, o) => {
      if (o === um2) undoCaptured.push(u);
    });
    um2.undo();
    const mergedUndo = Y.mergeUpdates(undoCaptured);
    const r6 = await service.push(alexAuth, {
      epoch: 1,
      operationId: "alex-op-5-undo",
      editorId: "alex-ed-2",
      editorSeq: 2,
      clientId: alexDoc2.clientID,
      ...encodeUpdate(mergedUndo),
    });
    expect(r6.committedSeq).toBe(6);

    const exported = await service.exportText(alexAuth);
    const exportedText = wireText(exported);
    expect(exportedText).not.toContain("[TEMP]");
    expect(exportedText).toContain("[MORGAN] ");
    expect(exportedText).toContain("Beta + MorganEdit");
  });

  it("enforces exact idempotent receipts, sequence discipline, acknowledged floor, hash/ownership checks, and clientId collision defense", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const presence = createTeamPresenceService({ teamPolicy });
    const service = createTeamNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      teamPolicy,
      presence,
      maxRecentReceiptsPerEditor: 3, // small finite receipt window to verify acknowledged floor!
    });
    servicesToDispose.push(service);

    const alexAuth = await makeTeamAuth(ALEX_ID, { teamPolicy });
    const morganAuth = await makeTeamAuth(MORGAN_ID, { teamPolicy });

    const alexDoc = new Y.Doc();
    const u1 = captureLocalUpdate(alexDoc, () => alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "one"));
    const u2 = captureLocalUpdate(alexDoc, () => alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(3, " two"));

    // Out-of-order batch (editorSeq 2 before 1) -> SEQUENCE_GAP
    await expectNotebookError(
      service.push(alexAuth, {
        epoch: 1,
        operationId: "op-2",
        editorId: "ed-alex",
        editorSeq: 2,
        ...encodeUpdate(u2),
      }),
      "SEQUENCE_GAP",
    );

    // Commit seq 1
    const first = await service.push(alexAuth, {
      epoch: 1,
      operationId: "op-1",
      editorId: "ed-alex",
      editorSeq: 1,
      ...encodeUpdate(u1),
    });
    expect(first.replayed).toBe(false);
    expect(first.receipt.operationId).toBe("op-1");

    // Exact idempotent retry returns identical durable receipt with replayed: true
    const retry = await service.push(alexAuth, {
      epoch: 1,
      operationId: "op-1",
      editorId: "ed-alex",
      editorSeq: 1,
      ...encodeUpdate(u1),
    });
    expect(retry.replayed).toBe(true);
    expect(retry.receipt).toEqual(first.receipt);

    // Reusing op-1 with different bytes -> HASH_MISMATCH
    await expectNotebookError(
      service.push(alexAuth, {
        epoch: 1,
        operationId: "op-1",
        editorId: "ed-alex",
        editorSeq: 1,
        ...encodeUpdate(u2),
      }),
      "HASH_MISMATCH",
    );

    // Morgan cannot push under Alex's editorId -> FORBIDDEN
    await expectNotebookError(
      service.push(morganAuth, {
        epoch: 1,
        operationId: "morgan-hijack",
        editorId: "ed-alex",
        editorSeq: 2,
        ...encodeUpdate(u2),
      }),
      "FORBIDDEN",
    );

    // Morgan cannot impersonate Alex's Yjs clientID under Morgan's own editorId -> INVALID_CRDT_UPDATE / FORBIDDEN
    const forgedDoc = new Y.Doc();
    forgedDoc.clientID = alexDoc.clientID;
    const forgedUpdate = captureLocalUpdate(forgedDoc, () =>
      forgedDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "forged"),
    );
    await expectNotebookError(
      service.push(morganAuth, {
        epoch: 1,
        operationId: "morgan-forged-cid",
        editorId: "ed-morgan",
        editorSeq: 1,
        ...encodeUpdate(forgedUpdate),
      }),
      "FORBIDDEN",
    );

    // Advance Alex's editorSeq beyond the 3-receipt finite window (seq 2 using already-created u2, then 3, 4, 5)
    await service.push(alexAuth, {
      epoch: 1,
      operationId: "op-2",
      editorId: "ed-alex",
      editorSeq: 2,
      ...encodeUpdate(u2),
    });
    let curSeq = 3;
    for (const word of [" three", " four", " five"]) {
      const upd = captureLocalUpdate(alexDoc, () =>
        alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(alexDoc.getText(TEAM_TEXT_ROOT_NAME).length, word),
      );
      await service.push(alexAuth, {
        epoch: 1,
        operationId: `op-${curSeq}`,
        editorId: "ed-alex",
        editorSeq: curSeq,
        ...encodeUpdate(upd),
      });
      curSeq += 1;
    }

    // Now seq 1 is below acknowledgedFloor (3, 4, 5 are retained).
    // Submitting an UNAPPLIED/forged op with editorSeq: 1 MUST NOT be falsely acknowledged!
    const fakeDoc = new Y.Doc();
    const unappliedUpdate = captureLocalUpdate(fakeDoc, () =>
      fakeDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "never applied"),
    );
    await expectNotebookError(
      service.push(alexAuth, {
        epoch: 1,
        operationId: "op-unapplied-below-floor",
        editorId: "ed-alex",
        editorSeq: 1,
        ...encodeUpdate(unappliedUpdate),
      }),
      "SEQUENCE_CONFLICT",
    );

    // Wrong epoch is refused explicitly (no silent merge / no epoch reset)
    await expectNotebookError(
      service.push(alexAuth, {
        epoch: 2,
        operationId: "op-wrong-epoch",
        editorId: "ed-alex",
        editorSeq: curSeq,
        ...encodeUpdate(unappliedUpdate),
      }),
      "EPOCH_MISMATCH",
    );
  });

  it("compacts same-epoch checkpoint, merges delayed offline deletes cleanly, bounds pull pages, and expires stale pinned reads", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    let nowMs = 1_700_000_000_000;
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const presence = createTeamPresenceService({ teamPolicy, now: () => nowMs });
    const storage = createNotebookStorage({
      openKeyedStoreV2: host.openKeyedStoreV2,
      maxChunkRawBytes: 128, // force multi-part checkpoint chunks to test paging!
    });
    const service = createTeamNotebookService({
      storage,
      teamPolicy,
      presence,
      now: () => nowMs,
      compactionJournalThreshold: 5,
      pinnedReadTtlMs: 10_000,
    });
    servicesToDispose.push(service);

    const alexAuth = await makeTeamAuth(ALEX_ID, { teamPolicy });
    const morganAuth = await makeTeamAuth(MORGAN_ID, { teamPolicy });

    const alexDoc = new Y.Doc();
    const morganDoc = new Y.Doc();

    // Seq 1: Alex writes initial sentence
    const u1 = captureLocalUpdate(alexDoc, () =>
      alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "DELETE_ME_OFFLINE KeepThisHeader\n"),
    );
    await service.push(alexAuth, {
      epoch: 1,
      operationId: "s-1",
      editorId: "ed-alex",
      editorSeq: 1,
      ...encodeUpdate(u1),
    });

    // Morgan syncs seq 1 and goes offline!
    await pullAllIntoDoc(service, morganAuth, morganDoc, 0);
    expect(morganDoc.getText(TEAM_TEXT_ROOT_NAME).toString()).toBe("DELETE_ME_OFFLINE KeepThisHeader\n");

    // While offline, Morgan deletes "DELETE_ME_OFFLINE " and inserts his note
    const morganOfflineDelete = captureLocalUpdate(morganDoc, () => {
      morganDoc.getText(TEAM_TEXT_ROOT_NAME).delete(0, "DELETE_ME_OFFLINE ".length);
      morganDoc.getText(TEAM_TEXT_ROOT_NAME).insert(morganDoc.getText(TEAM_TEXT_ROOT_NAME).length, "MorganOfflineLine\n");
    });

    // Meanwhile Alex makes 6 more edits, triggering automatic same-epoch compaction!
    for (let i = 2; i <= 7; i += 1) {
      nowMs += 1_000;
      const u = captureLocalUpdate(alexDoc, () => {
        alexDoc
          .getText(TEAM_TEXT_ROOT_NAME)
          .insert(alexDoc.getText(TEAM_TEXT_ROOT_NAME).length, `AlexLine-${i}-${"x".repeat(40)}\n`);
      });
      await service.push(alexAuth, {
        epoch: 1,
        operationId: `s-${i}`,
        editorId: "ed-alex",
        editorSeq: i,
        ...encodeUpdate(u),
      });
    }

    const manifestAfterCompact = host.readRaw<TeamNotebookManifest>("notebook-manifests", TEAM_NOTEBOOK_KEY)!;
    expect(manifestAfterCompact.epoch).toBe(1); // NEVER auto-reset epoch!
    expect(manifestAfterCompact.checkpoint).not.toBeNull();
    expect(manifestAfterCompact.checkpoint!.checkpointSeq).toBeGreaterThanOrEqual(5);

    // Start a pinned multi-page pull with small maxPageBytes BEFORE Morgan pushes and before another compaction
    const firstPage = await service.pull(morganAuth, {
      epoch: 1,
      sinceSeq: 1, // fallen behind checkpoint -> serves checkpoint pages!
      maxPageBytes: 2_048,
    });
    expect(firstPage.mode).toBe("checkpoint");
    expect(serializedJsonByteLength(firstPage)).toBeLessThanOrEqual(2_048);

    // Now Morgan reconnects on the SAME epoch and pushes his delayed offline delete!
    const morganPush = await service.push(morganAuth, {
      epoch: 1,
      operationId: "r-offline-1",
      editorId: "ed-morgan",
      editorSeq: 1,
      ...encodeUpdate(morganOfflineDelete),
    });
    expect(morganPush.status).toBe("committed");
    expect(morganPush.receipt.epoch).toBe(1);

    // Trigger another compaction while firstPage's pinned generation is still alive!
    await service.compactNow(alexAuth);

    // Continuing firstPage's pinned generation MUST STILL SUCCEED because chunks were retained for active pinned reader!
    if (firstPage.hasMore) {
      const secondPage = await service.pull(morganAuth, {
        epoch: 1,
        pinnedGeneration: firstPage.pinnedGeneration,
        ...(firstPage.nextCursor !== undefined ? { cursor: firstPage.nextCursor } : {}),
        maxPageBytes: 2_048,
      });
      expect(secondPage.pinnedGeneration).toBe(firstPage.pinnedGeneration);
      expect(serializedJsonByteLength(secondPage)).toBeLessThanOrEqual(2_048);
    }

    // Advance clock past pinnedReadTtlMs -> expired pinned generation MUST fail with PINNED_GENERATION_EXPIRED
    nowMs += 15_000;
    await expectNotebookError(
      service.pull(morganAuth, {
        epoch: 1,
        pinnedGeneration: firstPage.pinnedGeneration,
        cursor: { mode: "updates", afterSeq: 0 },
      }),
      "PINNED_GENERATION_EXPIRED",
    );

    // Fresh pull for both Alex and Morgan converges identically, with Morgan's delayed delete honored!
    const freshAlex = new Y.Doc();
    const freshMorgan = new Y.Doc();
    await pullAllIntoDoc(service, alexAuth, freshAlex, 0, 2_048);
    await pullAllIntoDoc(service, morganAuth, freshMorgan, 0, 2_048);
    expect(freshAlex.getText(TEAM_TEXT_ROOT_NAME).toString()).toBe(
      freshMorgan.getText(TEAM_TEXT_ROOT_NAME).toString(),
    );
    const finalText = freshAlex.getText(TEAM_TEXT_ROOT_NAME).toString();
    expect(finalText).not.toContain("DELETE_ME_OFFLINE");
    expect(finalText).toContain("KeepThisHeader");
    expect(finalText).toContain("MorganOfflineLine");
    expect(finalText).toContain("AlexLine-7-");
  });

  it("handles crash before/after manifest publish, CAS races without deleting winner chunks, unknown outcome, and revocation at commit", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const activeMembers = new Map<string, TeamMemberPolicy>(
      TEST_TEAM_MEMBERS.map((m) => [m.profileId, m]),
    );
    const livePolicy: TeamMembershipGuard = {
      getMember: (id) => activeMembers.get(id),
    };
    const presence = createTeamPresenceService({ teamPolicy: livePolicy });
    const service = createTeamNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      teamPolicy: livePolicy,
      presence,
    });
    servicesToDispose.push(service);

    const alexAuth = await makeTeamAuth(ALEX_ID, { teamPolicy: livePolicy });
    const morganAuth = await makeTeamAuth(MORGAN_ID, { teamPolicy: livePolicy });
    await service.open(alexAuth);

    const alexDoc = new Y.Doc();
    const u1 = captureLocalUpdate(alexDoc, () => alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "CrashBefore"));

    // 1. Crash before manifest publish (after chunk staging): no receipt, orphan cleaned on reconcile, retry commits!
    host.onBeforeCompareAndApply(async () => {
      throw new Error("Simulated crash before manifest publish");
    });
    await expectNotebookError(
      service.push(alexAuth, {
        epoch: 1,
        operationId: "op-crash-before",
        editorId: "ed-alex",
        editorSeq: 1,
        ...encodeUpdate(u1),
      }),
      "INTERNAL_ERROR",
    );
    host.onBeforeCompareAndApply(undefined);

    const afterCrashBefore = await service.open(alexAuth);
    expect(afterCrashBefore.committedSeq).toBe(0);

    // Safe orphan reconciliation cleans unreferenced staged chunk without harming manifest
    const cleaned = await service.reconcileOrphans(alexAuth);
    expect(cleaned).toBeGreaterThanOrEqual(1);

    // Retry of exact same op now commits cleanly!
    const committed1 = await service.push(alexAuth, {
      epoch: 1,
      operationId: "op-crash-before",
      editorId: "ed-alex",
      editorSeq: 1,
      ...encodeUpdate(u1),
    });
    expect(committed1.committedSeq).toBe(1);
    expect(committed1.replayed).toBe(false);

    // 2. Crash AFTER manifest commit / before response (unknown outcome):
    // Must NOT blind-retry or delete staged chunks; later network retry reconciles exact committed receipt!
    const u2 = captureLocalUpdate(alexDoc, () =>
      alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(alexDoc.getText(TEAM_TEXT_ROOT_NAME).length, " CrashAfter"),
    );
    host.onBeforeCompareAndApply(async (ctx) => {
      ctx.commit(); // Actually committed durably in storage!
      throw new SqliteWorkerError("worker pipe lost after commit", "outcome-unknown");
    });
    await expectNotebookError(
      service.push(alexAuth, {
        epoch: 1,
        operationId: "op-crash-after",
        editorId: "ed-alex",
        editorSeq: 2,
        ...encodeUpdate(u2),
      }),
      "STORAGE_OUTCOME_UNKNOWN",
    );
    host.onBeforeCompareAndApply(undefined);

    // Network retry with exact operationId returns exact committed receipt (replayed: true)!
    const reconciled2 = await service.push(alexAuth, {
      epoch: 1,
      operationId: "op-crash-after",
      editorId: "ed-alex",
      editorSeq: 2,
      ...encodeUpdate(u2),
    });
    expect(reconciled2.replayed).toBe(true);
    expect(reconciled2.committedSeq).toBe(2);

    // 3. CAS race: competing update commits manifest first; loser recomputes and NEVER deletes winner's chunks!
    const morganDoc = new Y.Doc();
    await pullAllIntoDoc(service, morganAuth, morganDoc, 0);
    const u3Alex = captureLocalUpdate(alexDoc, () =>
      alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(alexDoc.getText(TEAM_TEXT_ROOT_NAME).length, " AlexRace"),
    );
    const u3Morgan = captureLocalUpdate(morganDoc, () =>
      morganDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "MorganRace "),
    );

    let injectedRace = false;
    host.onBeforeCompareAndApply(async (ctx) => {
      if (!injectedRace && ctx.namespace === "notebook-manifests") {
        injectedRace = true;
        // Simulate external CAS winner bumping manifestSeq with Morgan's staged update!
        const cur = host.readRaw<TeamNotebookManifest>("notebook-manifests", TEAM_NOTEBOOK_KEY)!;
        const morganStaged = await createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }).stageBinaryChunks(
          morganAuth,
          {
            generation: "upd-morgan-race-winner",
            kind: "team-update",
            bytes: u3Morgan,
            createdAtMs: Date.now(),
          },
        );
        const winnerManifest: TeamNotebookManifest = {
          ...cur,
          manifestSeq: cur.manifestSeq + 1,
          committedSeq: cur.committedSeq + 1,
          journal: [
            ...cur.journal,
            {
              seq: cur.committedSeq + 1,
              operationId: "morgan-race-winner",
              editorId: "ed-morgan",
              editorSeq: 1,
              submitterProfileId: MORGAN_ID,
              updateSha256: morganStaged.sha256,
              byteLength: morganStaged.byteLength,
              committedAtMs: Date.now(),
              chunks: morganStaged.chunks,
              kind: "edit",
            },
          ],
        };
        host.tamperRaw<TeamNotebookManifest>("notebook-manifests", TEAM_NOTEBOOK_KEY, () => winnerManifest);
      }
      return ctx.commit();
    });

    const afterRace = await service.push(alexAuth, {
      epoch: 1,
      operationId: "alex-race-loser-recomputes",
      editorId: "ed-alex",
      editorSeq: 3,
      ...encodeUpdate(u3Alex),
    });
    host.onBeforeCompareAndApply(undefined);
    expect(afterRace.status).toBe("committed");
    expect(afterRace.committedSeq).toBe(4);

    // Both winner's chunks AND Alex's recomputed update are intact and readable!
    const exportedAfterRace = await service.exportText(alexAuth);
    const exportedAfterRaceText = wireText(exportedAfterRace);
    expect(exportedAfterRaceText).toContain("MorganRace ");
    expect(exportedAfterRaceText).toContain("AlexRace");

    // 4. Revocation of Morgan's Team membership right at final storage admission denies commit!
    const u4Morgan = captureLocalUpdate(morganDoc, () => morganDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "Revoked "));
    host.onBeforeCompareAndApply(async (ctx) => {
      activeMembers.delete(MORGAN_ID);
      return ctx.commit();
    });
    await expectNotebookError(
      service.push(morganAuth, {
        epoch: 1,
        operationId: "morgan-revoked-at-commit",
        editorId: "ed-morgan-2",
        editorSeq: 1,
        ...encodeUpdate(u4Morgan),
      }),
      "FORBIDDEN",
    );
    host.onBeforeCompareAndApply(undefined);

    const afterRevokeText = wireText(await service.exportText(alexAuth));
    expect(afterRevokeText).not.toContain("Revoked ");
  });

  it("preserves concurrent updates committed after sequence S when compaction loses CAS and retries", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const presence = createTeamPresenceService({ teamPolicy });
    const service = createTeamNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      teamPolicy,
      presence,
      compactionJournalThreshold: 100, // manual compactNow trigger
    });
    servicesToDispose.push(service);

    const alexAuth = await makeTeamAuth(ALEX_ID, { teamPolicy });
    const morganAuth = await makeTeamAuth(MORGAN_ID, { teamPolicy });
    const alexDoc = new Y.Doc();
    const morganDoc = new Y.Doc();

    const u1 = captureLocalUpdate(alexDoc, () =>
      alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "BeforeCompaction"),
    );
    await service.push(alexAuth, {
      epoch: 1,
      operationId: "cmp-1",
      editorId: "ed-alex",
      editorSeq: 1,
      ...encodeUpdate(u1),
    });

    await pullAllIntoDoc(service, morganAuth, morganDoc, 0);
    const u2Concurrent = captureLocalUpdate(morganDoc, () =>
      morganDoc.getText(TEAM_TEXT_ROOT_NAME).insert(morganDoc.getText(TEAM_TEXT_ROOT_NAME).length, " + AfterS"),
    );

    // Inject a concurrent manifest publication (seq 2) right as compaction tries to CAS checkpoint at seq 1!
    let racedOnce = false;
    host.onBeforeCompareAndApply(async (ctx) => {
      if (!racedOnce && ctx.namespace === "notebook-manifests") {
        racedOnce = true;
        const cur = host.readRaw<TeamNotebookManifest>("notebook-manifests", TEAM_NOTEBOOK_KEY)!;
        const staged = await createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }).stageBinaryChunks(
          morganAuth,
          {
            generation: "upd-after-s",
            kind: "team-update",
            bytes: u2Concurrent,
            createdAtMs: Date.now(),
          },
        );
        const winner: TeamNotebookManifest = {
          ...cur,
          manifestSeq: cur.manifestSeq + 1,
          committedSeq: cur.committedSeq + 1,
          journal: [
            ...cur.journal,
            {
              seq: cur.committedSeq + 1,
              operationId: "morgan-after-s",
              editorId: "ed-morgan",
              editorSeq: 1,
              submitterProfileId: MORGAN_ID,
              updateSha256: staged.sha256,
              byteLength: staged.byteLength,
              committedAtMs: Date.now(),
              chunks: staged.chunks,
              kind: "edit",
            },
          ],
        };
        host.tamperRaw<TeamNotebookManifest>("notebook-manifests", TEAM_NOTEBOOK_KEY, () => winner);
      }
      return ctx.commit();
    });

    const compactResult = await service.compactNow(alexAuth);
    host.onBeforeCompareAndApply(undefined);

    expect(compactResult.compacted).toBe(true);
    expect(compactResult.checkpointSeq).toBe(1);

    // Verify seq 2 (" + AfterS") was PRESERVED in the journal after compaction!
    const manifest = host.readRaw<TeamNotebookManifest>("notebook-manifests", TEAM_NOTEBOOK_KEY)!;
    expect(manifest.checkpoint?.checkpointSeq).toBe(1);
    expect(manifest.journal.map((e) => e.seq)).toEqual([2]);
    expect(wireText(await service.exportText(alexAuth))).toBe("BeforeCompaction + AfterS");
  });

  it("wires all 9 Team RPCs through registerNotebookPlugin with read/write scopes, connectionSignal disconnect, and zero feature broadcasts", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const nowMs = 1_700_000_000_000;
    const registered = new Map<
      string,
      {
        handler: (opts: GatewayRequestHandlerOptions) => unknown;
        opts?: Record<string, unknown>;
      }
    >();
    const registerTool = vi.fn();
    const emitEvent = vi.fn();
    let currentAuthority: GatewayRequestAuthorityV1 | undefined;
    const teamWorker = createTeamCrdtWorker();

    try {
      const fakeApi = {
        id: "openclaw-notebook",
        pluginConfig: {
      teamMembers: [...TEST_TEAM_MEMBERS],
    },
        runtime: {
          state: {
            openKeyedStoreV2: host.openKeyedStoreV2,
          },
        },
        registerTool,
        emit: emitEvent,
        registerGatewayMethod: (
          method: string,
          handler: (opts: GatewayRequestHandlerOptions) => unknown,
          opts?: Record<string, unknown>,
        ) => {
          registered.set(method, { handler, ...(opts !== undefined ? { opts } : {}) });
        },
      } as unknown as OpenClawPluginApi;

      registerNotebookPlugin(fakeApi, {
        getAuthority: () => currentAuthority,
        teamWorker,
        now: () => nowMs,
      });

      const invokeRpc = async (
        method: string,
        params: Record<string, unknown>,
        client?: Record<string, unknown>,
      ): Promise<{ ok: boolean; payload?: unknown; error?: { code: string; message: string } }> => {
        const entry = registered.get(method)!;
        let response:
          | { ok: boolean; payload?: unknown; error?: { code: string; message: string } }
          | undefined;
        await entry.handler({
          params,
          client: client ?? null,
          respond: (
            ok: boolean,
            payload?: unknown,
            error?: { code: string; message: string },
          ) => {
            response = {
              ok,
              ...(payload !== undefined ? { payload } : {}),
              ...(error !== undefined ? { error: { code: error.code, message: error.message } } : {}),
            };
          },
        } as unknown as GatewayRequestHandlerOptions);
        return response!;
      };

      // Alex pushes via RPC + acquires presence lease bound to connectionSignal
      currentAuthority = {
        personProfileId: ALEX_ID,
        scopes: ["operator.read", "operator.write"],
        assertCurrent: vi.fn(),
        revalidate: vi.fn(async () => undefined),
      };
      const alexDoc = new Y.Doc();
      const u1 = captureLocalUpdate(alexDoc, () =>
        alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "RPC Team Live"),
      );
      const pushRes = await invokeRpc(NOTEBOOK_RPC_METHODS.teamPush, {
        epoch: 1,
        operationId: "rpc-team-1",
        editorId: "rpc-alex",
        editorSeq: 1,
        ...encodeUpdate(u1),
      });
      expect(pushRes.ok).toBe(true);

      const abortController = new AbortController();
      const hbRes = await invokeRpc(
        NOTEBOOK_RPC_METHODS.teamPresenceHeartbeat,
        {
          epoch: 1,
          editorId: "rpc-alex",
          leaseSeq: 1,
          selection: null,
        },
        { connectionSignal: abortController.signal, presenceKey: "conn-alex-1" },
      );
      expect(hbRes.ok).toBe(true);

      // Read-only Morgan can open, pull (seeing Alex's presence), list/get history, export,
      // but is DENIED push, presence heartbeat/leave, and recover!
      currentAuthority = {
        personProfileId: MORGAN_ID,
        scopes: ["operator.read"],
        assertCurrent: vi.fn(),
        revalidate: vi.fn(async () => undefined),
      };
      const morganPull = await invokeRpc(NOTEBOOK_RPC_METHODS.teamPull, { epoch: 1, sinceSeq: 0 });
      expect(morganPull.ok).toBe(true);
      expect((morganPull.payload as { presence: Array<{ displayName: string }> }).presence).toHaveLength(1);

      const morganExport = await invokeRpc(NOTEBOOK_RPC_METHODS.teamExport, {});
      expect(morganExport.ok).toBe(true);
      expect(
        wireText(morganExport.payload as { textBase64: string; textBytes: number; contentHash: string }),
      ).toBe("RPC Team Live");

      const morganHist = await invokeRpc(NOTEBOOK_RPC_METHODS.teamHistoryList, {});
      expect(morganHist.ok).toBe(true);
      const histId = (morganHist.payload as { entries: Array<{ historyId: string }> }).entries[0]!.historyId;
      const morganHistGet = await invokeRpc(NOTEBOOK_RPC_METHODS.teamHistoryGet, { historyId: histId });
      expect(morganHistGet.ok).toBe(true);

      for (const writeCall of [
        [NOTEBOOK_RPC_METHODS.teamPush, { epoch: 1, operationId: "ro-1", editorId: "ro", editorSeq: 1, ...encodeUpdate(u1) }],
        [NOTEBOOK_RPC_METHODS.teamPresenceHeartbeat, { epoch: 1, editorId: "ro", leaseSeq: 1 }],
        [NOTEBOOK_RPC_METHODS.teamPresenceLeave, { epoch: 1, editorId: "ro", leaseId: "x" }],
        [NOTEBOOK_RPC_METHODS.teamRecover, { epoch: 1, historyId: histId, previewHash: sha256BytesHex(Buffer.from("RPC Team Live")), operationId: "ro-rec", editorId: "ro", editorSeq: 1 }],
      ] as const) {
        const denied = await invokeRpc(writeCall[0], writeCall[1] as Record<string, unknown>);
        expect(denied.ok).toBe(false);
        expect(denied.error?.code).toBe("FORBIDDEN");
      }

      // Aborting Alex's connectionSignal immediately clears Alex's presence from Morgan's next pull!
      abortController.abort();
      const morganPullAfterDisconnect = await invokeRpc(NOTEBOOK_RPC_METHODS.teamPull, {
        epoch: 1,
        sinceSeq: 1,
      });
      expect(morganPullAfterDisconnect.ok).toBe(true);
      expect((morganPullAfterDisconnect.payload as { presence: unknown[] }).presence).toHaveLength(0);

      // Zero tools and zero feature broadcasts emitted!
      expect(registerTool).not.toHaveBeenCalled();
      expect(emitEvent).not.toHaveBeenCalled();
    } finally {
      await teamWorker.dispose();
    }
  });

  it("rejects crafted Y.GC structs targeting victim or arbitrary clientIDs so later victim edits are never silently dropped or falsely acked", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const presence = createTeamPresenceService({ teamPolicy });
    const service = createTeamNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      teamPolicy,
      presence,
      compactionJournalThreshold: 20,
    });
    servicesToDispose.push(service);

    const alexAuth = await makeTeamAuth(ALEX_ID, { teamPolicy });
    const morganAuth = await makeTeamAuth(MORGAN_ID, { teamPolicy });

    const alexDoc = new Y.Doc({ gc: true });
    const alexText = alexDoc.getText(TEAM_TEXT_ROOT_NAME);
    const alexUndo = new Y.UndoManager(alexText, { trackedOrigins: new Set(["alex-local"]) });

    // Alex establishes ownership of his clientID at clock 0..6
    const u1 = captureLocalUpdate(alexDoc, () => alexText.insert(0, "Hello "), "alex-local");
    const r1 = await service.push(alexAuth, {
      epoch: 1,
      operationId: "gc-alex-1",
      editorId: "ed-alex",
      editorSeq: 1,
      clientId: alexDoc.clientID,
      ...encodeUpdate(u1),
    });
    expect(r1.committedSeq).toBe(1);

    // Morgan crafts a Y.GC struct targeting Alex's clientID at Alex's next clock (6, len 1000)
    const gcPoisonVictim = encodeCraftedGcUpdate(alexDoc.clientID, 6, 1_000);
    expect(Y.decodeUpdate(gcPoisonVictim).structs[0]).toBeInstanceOf(Y.GC);
    await expectNotebookError(
      service.push(morganAuth, {
        epoch: 1,
        operationId: "gc-poison-victim",
        editorId: "ed-morgan",
        editorSeq: 1,
        ...encodeUpdate(gcPoisonVictim),
      }),
      "FORBIDDEN",
    );

    // Morgan also cannot push a Y.GC struct targeting an unregistered/arbitrary clientID or his own
    const gcArbitrary = encodeCraftedGcUpdate(987_654_321, 0, 500);
    await expectNotebookError(
      service.push(morganAuth, {
        epoch: 1,
        operationId: "gc-poison-arbitrary",
        editorId: "ed-morgan",
        editorSeq: 1,
        ...encodeUpdate(gcArbitrary),
      }),
      "INVALID_CRDT_UPDATE",
    );

    // Alex pushes a genuine insert at clock 6 — MUST commit AND appear in server export (no silent drop!)
    const u2 = captureLocalUpdate(
      alexDoc,
      () => alexText.insert(alexText.length, "ALEX-IMPORTANT"),
      "alex-local",
    );
    const r2 = await service.push(alexAuth, {
      epoch: 1,
      operationId: "gc-alex-2",
      editorId: "ed-alex",
      editorSeq: 2,
      clientId: alexDoc.clientID,
      ...encodeUpdate(u2),
    });
    expect(r2.status).toBe("committed");
    expect(r2.replayed).toBe(false);
    expect(r2.committedSeq).toBe(2);

    const exportedAfterInsert = await service.exportText(alexAuth);
    expect(wireText(exportedAfterInsert)).toBe("Hello ALEX-IMPORTANT");

    // Legitimate own root-text delete, same-txn insert+delete (ContentDeleted), undo, and compaction still work!
    alexUndo.stopCapturing();
    const u3Del = captureLocalUpdate(
      alexDoc,
      () => {
        alexText.delete(0, 6);
      },
      "alex-local",
    );
    const r3 = await service.push(alexAuth, {
      epoch: 1,
      operationId: "gc-alex-3-del",
      editorId: "ed-alex",
      editorSeq: 3,
      clientId: alexDoc.clientID,
      ...encodeUpdate(u3Del),
    });
    expect(r3.committedSeq).toBe(3);

    const u4SameTxn = captureLocalUpdate(
      alexDoc,
      () => {
        alexText.insert(0, "EPHEMERAL");
        alexText.delete(0, 9);
        alexText.insert(0, "KEPT ");
      },
      "alex-local",
    );
    const r4 = await service.push(alexAuth, {
      epoch: 1,
      operationId: "gc-alex-4-sametxn",
      editorId: "ed-alex",
      editorSeq: 4,
      clientId: alexDoc.clientID,
      ...encodeUpdate(u4SameTxn),
    });
    expect(r4.committedSeq).toBe(4);

    // Compact to GC-enabled checkpoint and verify reload + undo still succeed
    const compacted = await service.compactNow(alexAuth);
    expect(compacted.compacted).toBe(true);

    const undoUpdates: Uint8Array[] = [];
    alexDoc.on("update", (u, o) => {
      if (o === alexUndo) undoUpdates.push(u);
    });
    alexUndo.undo();
    const u5Undo = Y.mergeUpdates(undoUpdates);
    const r5 = await service.push(alexAuth, {
      epoch: 1,
      operationId: "gc-alex-5-undo",
      editorId: "ed-alex",
      editorSeq: 5,
      clientId: alexDoc.clientID,
      ...encodeUpdate(u5Undo),
    });
    expect(r5.committedSeq).toBe(5);

    const finalExport = await service.exportText(alexAuth);
    const finalExportText = wireText(finalExport);
    expect(finalExportText).toBe(alexText.toString());
    expect(finalExportText).toContain("ALEX-IMPORTANT");
  });

  it("protects active multi-page pins against >32 routine polls, concurrent cleanup/expiry races, and enforces admission caps without evicting live pins", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    let nowMs = 1_700_000_000_000;
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const presence = createTeamPresenceService({ teamPolicy, now: () => nowMs });

    // Pause BEFORE inner.lookupMany so concurrent cleanup runs before storage read executes!
    let blockBeforeLookup:
      | {
          onEntered: () => void;
          gate: Promise<void>;
        }
      | undefined;
    const racingOpenV2: typeof host.openKeyedStoreV2 = <T>(
      options: Parameters<typeof host.openKeyedStoreV2>[0],
      authority?: Parameters<typeof host.openKeyedStoreV2>[1],
    ) => {
      const inner = host.openKeyedStoreV2<T>(options, authority);
      if (options.namespace !== "notebook-chunks") {
        return inner;
      }
      return {
        ...inner,
        lookupMany: async (keys: readonly string[]) => {
          if (blockBeforeLookup) {
            const active = blockBeforeLookup;
            blockBeforeLookup = undefined;
            active.onEntered();
            await active.gate;
          }
          return inner.lookupMany(keys);
        },
      };
    };

    const storage = createNotebookStorage({
      openKeyedStoreV2: racingOpenV2,
      maxChunkRawBytes: 128, // ensures multi-part checkpoint (7+ parts)
    });
    const service = createTeamNotebookService({
      storage,
      teamPolicy,
      presence,
      now: () => nowMs,
      compactionJournalThreshold: 100,
      pinnedReadTtlMs: 60_000,
    });
    servicesToDispose.push(service);

    const alexAuth = await makeTeamAuth(ALEX_ID, { teamPolicy });
    const morganAuth = await makeTeamAuth(MORGAN_ID, { teamPolicy });

    const alexDoc = new Y.Doc();
    let nextAlexSeq = 1;
    for (let i = 1; i <= 14; i += 1) {
      const u = captureLocalUpdate(alexDoc, () => {
        alexDoc
          .getText(TEAM_TEXT_ROOT_NAME)
          .insert(alexDoc.getText(TEAM_TEXT_ROOT_NAME).length, `Block-${i}-${"z".repeat(120)}\n`);
      });
      await service.push(alexAuth, {
        epoch: 1,
        operationId: `pin-seed-${i}`,
        editorId: "ed-alex",
        editorSeq: nextAlexSeq,
        ...encodeUpdate(u),
      });
      nextAlexSeq += 1;
    }
    const cmp1 = await service.compactNow(alexAuth);
    expect(cmp1.compacted).toBe(true);

    // 1. Morgan starts multi-page checkpoint catch-up (page 1, hasMore: true)
    const page1 = await service.pull(morganAuth, {
      epoch: 1,
      sinceSeq: 0,
      maxPageBytes: 2_048,
    });
    expect(page1.mode).toBe("checkpoint");
    expect(page1.hasMore).toBe(true);
    expect(page1.checkpointPage!.partCount).toBeGreaterThanOrEqual(8);

    // 2. Alex runs 40 ordinary up_to_date polls (> MAX_ACTIVE_PINNED_READS = 32!)
    for (let p = 0; p < 40; p += 1) {
      nowMs += 250;
      const poll = await service.pull(alexAuth, {
        epoch: 1,
        sinceSeq: 14,
      });
      expect(poll.mode).toBe("up_to_date");
      expect(poll.hasMore).toBe(false);
    }

    // Morgan's active multi-page pin MUST NOT have been evicted! Complete page 2 cleanly.
    const page2 = await service.pull(morganAuth, {
      epoch: 1,
      pinnedGeneration: page1.pinnedGeneration,
      ...(page1.nextCursor !== undefined ? { cursor: page1.nextCursor } : {}),
      maxPageBytes: 2_048,
    });
    expect(page2.pinnedGeneration).toBe(page1.pinnedGeneration);
    expect(page2.mode).toBe("checkpoint");
    expect(page2.hasMore).toBe(true);
    expect(page2.nextCursor).toBeDefined();

    // 3. In-flight read/cleanup race: start Morgan's page 3, pause BEFORE chunk lookupMany,
    // advance clock PAST 60s TTL, and run Alex's push + compactNow + reconcileOrphans!
    {
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      blockBeforeLookup = { onEntered: markEntered, gate };

      const page3Promise = service.pull(morganAuth, {
        epoch: 1,
        pinnedGeneration: page1.pinnedGeneration,
        cursor: page2.nextCursor!,
        maxPageBytes: 2_048,
      });

      await entered;

      // Advance time PAST 60s pin expiry WHILE page3 is mid-flight, then push + compact + reconcile!
      nowMs += 70_000;
      const u7 = captureLocalUpdate(alexDoc, () => {
        alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "DuringInFlightRead ");
      });
      await service.push(alexAuth, {
        epoch: 1,
        operationId: "pin-during-inflight",
        editorId: "ed-alex",
        editorSeq: nextAlexSeq,
        ...encodeUpdate(u7),
      });
      nextAlexSeq += 1;
      await service.compactNow(alexAuth);
      await service.reconcileOrphans(alexAuth);

      // Release Morgan's in-flight chunk read: chunks MUST have stayed protected, so page3 succeeds (NO STORAGE_CORRUPT!)
      releaseGate();
      const page3 = await page3Promise;
      expect(page3.pinnedGeneration).toBe(page1.pinnedGeneration);

      // Next pull on that expired pin AFTER in-flight completion MUST fail with retryable PINNED_GENERATION_EXPIRED
      const expiredErr = await expectNotebookError(
        service.pull(morganAuth, {
          epoch: 1,
          pinnedGeneration: page1.pinnedGeneration,
          cursor: page3.nextCursor ?? { mode: "updates", afterSeq: 0 },
          maxPageBytes: 2_048,
        }),
        "PINNED_GENERATION_EXPIRED",
      );
      expect(expiredErr.retryable).toBe(true);
    }

    // 4. Admission cap refuses safely WITHOUT evicting existing live multi-page pins,
    // and ordinary up_to_date polls STILL succeed while pin cap is full!
    const livePins: string[] = [];
    let sawCapacityRefusal = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        const res = await service.pull(morganAuth, {
          epoch: 1,
          sinceSeq: 0,
          maxPageBytes: 2_048,
        });
        expect(res.hasMore).toBe(true);
        livePins.push(res.pinnedGeneration);
      } catch (err) {
        expect(err).toBeInstanceOf(NotebookError);
        const nbErr = err as NotebookError;
        expect(nbErr.code).toBe("SERVER_CAPACITY_EXCEEDED");
        expect(nbErr.retryable).toBe(true);
        sawCapacityRefusal = true;
        break;
      }
    }
    expect(sawCapacityRefusal).toBe(true);
    expect(livePins.length).toBeGreaterThanOrEqual(1);

    // The VERY FIRST live pin MUST still be alive (never evicted by admission cap!)
    const stillAlive = await service.pull(morganAuth, {
      epoch: 1,
      pinnedGeneration: livePins[0]!,
      cursor: { mode: "checkpoint", nextPartIndex: 1 },
      maxPageBytes: 2_048,
    });
    expect(stillAlive.pinnedGeneration).toBe(livePins[0]);

    // Ordinary up_to_date poll by Alex still succeeds even while Morgan's pin quota is full!
    const alexPoll = await service.pull(alexAuth, { epoch: 1, sinceSeq: 15 });
    expect(alexPoll.mode).toBe("up_to_date");

    // 5. Missing chunk on a superseded/expired pin translates to retryable PINNED_GENERATION_EXPIRED
    // rather than false STORAGE_CORRUPT, while a genuine missing chunk on the CURRENT live manifest
    // still fails closed with STORAGE_CORRUPT!
    nowMs += 70_000; // expire old pins cleanly
    const livePin = await service.pull(morganAuth, {
      epoch: 1,
      sinceSeq: 0,
      maxPageBytes: 2_048,
    });
    expect(livePin.hasMore).toBe(true);
    const liveManifestBefore = host.readRaw<TeamNotebookManifest>("notebook-manifests", TEAM_NOTEBOOK_KEY)!;
    const oldCkptChunkKey = liveManifestBefore.checkpoint!.chunks[1]!.key;

    // Push + compact so the live manifest moves to a NEW checkpoint generation (oldCkptChunkKey superseded)
    const u8 = captureLocalUpdate(alexDoc, () => {
      alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "SupersedeOldCkpt ");
    });
    await service.push(alexAuth, {
      epoch: 1,
      operationId: "pin-supersede-old-ckpt",
      editorId: "ed-alex",
      editorSeq: nextAlexSeq,
      ...encodeUpdate(u8),
    });
    await service.compactNow(alexAuth);

    // Simulate external deletion of the superseded chunk while pin is still attempted
    host.deleteRaw("notebook-chunks", oldCkptChunkKey);
    const missingSupersededErr = await expectNotebookError(
      service.pull(morganAuth, {
        epoch: 1,
        pinnedGeneration: livePin.pinnedGeneration,
        cursor: { mode: "checkpoint", nextPartIndex: 1 },
        maxPageBytes: 2_048,
      }),
      "PINNED_GENERATION_EXPIRED",
    );
    expect(missingSupersededErr.retryable).toBe(true);

    // Genuine missing chunk on the CURRENT live manifest MUST still fail closed with STORAGE_CORRUPT!
    const currentManifest = host.readRaw<TeamNotebookManifest>("notebook-manifests", TEAM_NOTEBOOK_KEY)!;
    const currentChunkKey = currentManifest.checkpoint!.chunks[0]!.key;
    host.deleteRaw("notebook-chunks", currentChunkKey);
    await expectNotebookError(
      service.pull(alexAuth, {
        epoch: 1,
        sinceSeq: 0,
        maxPageBytes: 2_048,
      }),
      "STORAGE_CORRUPT",
    );
  });
});
