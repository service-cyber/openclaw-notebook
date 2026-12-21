import { describe, expect, it, vi } from "vitest";
import { SqliteWorkerError } from "openclaw/plugin-sdk/sqlite-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/core";
import type { GatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import { registerNotebookPlugin } from "../src/index.js";
import { authorizeNotebookRequest, type NotebookAuthority } from "../src/server/authority.js";
import { createNotebookStorage } from "../src/server/storage.js";
import { createPrivateNotebookService } from "../src/server/private.js";
import {
  HISTORY_MAX_PREVIOUS_ENTRIES,
  HISTORY_RETENTION_MS,
  HISTORY_SAMPLE_INTERVAL_MS,
  INITIAL_NOTEBOOK_EPOCH,
  NOTEBOOK_RPC_METHODS,
  NOTEBOOK_TEXT_MAX_BYTES,
  NotebookError,
  TEXT_WIRE_ENCODING,
  decodeUtf8TextBase64,
  sha256Utf8Hex,
} from "../src/shared/protocol.js";
import { FakeRetainedKeyedStoreHost } from "./helpers/fake-v2-store.js";
import {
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

function wireConflictText(snap: {
  currentTextBase64: string;
  currentTextBytes: number;
  currentContentHash: string;
}): string {
  return decodeUtf8TextBase64(snap.currentTextBase64, {
    field: "currentTextBase64",
    expectedTextBytes: snap.currentTextBytes,
    expectedContentHash: snap.currentContentHash,
  }).text;
}

const ALEX_ID = TEST_ALEX_PROFILE_ID;
const MORGAN_ID = TEST_MORGAN_PROFILE_ID;

async function makeAuth(
  personProfileId: string,
  requiredScope: "operator.read" | "operator.write" = "operator.write",
  options?: { isRevoked?: () => boolean },
): Promise<NotebookAuthority> {
  const assertCurrent = vi.fn(() => {
    if (options?.isRevoked?.()) {
      throw new Error("Revoked");
    }
  });
  return authorizeNotebookRequest({
    scope: "private",
    requiredScope,
    getAuthority: () => ({
      personProfileId,
      scopes: ["operator.read", "operator.write"],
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
    const notebookErr = error as NotebookError;
    expect(notebookErr.code).toBe(code);
    return notebookErr;
  }
}

describe("server/private", () => {
  it("idempotently initializes private notebook on first open including concurrent first-open dedupe", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    let nowMs = 1_700_000_000_000;
    const serviceA = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => nowMs,
    });
    // Separate service instance simulates two concurrent workers/processes racing on first open.
    const serviceB = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => nowMs + 10,
    });

    const authA = await makeAuth(ALEX_ID, "operator.read");
    const authB = await makeAuth(ALEX_ID, "operator.read");

    let firstCallerPaused = false;
    let releaseFirstCaller!: () => void;
    const firstCallerGate = new Promise<void>((resolve) => {
      releaseFirstCaller = resolve;
    });
    let firstHitReady!: () => void;
    const firstHitSignal = new Promise<void>((resolve) => {
      firstHitReady = resolve;
    });

    host.onBeforeCompareAndApply(async (ctx) => {
      if (!firstCallerPaused) {
        firstCallerPaused = true;
        firstHitReady();
        await firstCallerGate;
      }
      return ctx.commit();
    });

    const openA = serviceA.get(authA);
    await firstHitSignal;
    // Service B runs to completion and commits initial manifest while A is paused pre-CAS.
    const resultB = await serviceB.get(authB);
    releaseFirstCaller();
    const resultA = await openA;

    expect(resultB.created).toBe(true);
    expect(resultA.created).toBe(false);
    expect(resultA.notebookKey).toBe(`private:${ALEX_ID}`);
    expect(resultB.notebookKey).toBe(`private:${ALEX_ID}`);
    expect(resultA.epoch).toBe(INITIAL_NOTEBOOK_EPOCH);
    expect(resultA.revision).toBe(0);
    expect(resultA.manifestSeq).toBe(resultB.manifestSeq);
    expect(wireText(resultA)).toBe("");

    // Subsequent open sees existing notebook cleanly.
    host.onBeforeCompareAndApply(undefined);
    nowMs += 5_000;
    const again = await serviceA.get(await makeAuth(ALEX_ID, "operator.read"));
    expect(again.created).toBe(false);
    expect(again.revision).toBe(0);
  });

  it("isolates private notebooks by owner and preserves Unicode, IME, indentation, and literal URLs", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const storage = createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 });
    const service = createPrivateNotebookService({ storage, now: () => 1_700_000_000_000 });

    const alexAuth = await makeAuth(ALEX_ID);
    const morganAuth = await makeAuth(MORGAN_ID);

    await service.get(alexAuth);
    await service.get(morganAuth);

    const richPlainText =
      "  Indentation preserved\n\tTab + emoji 👨‍👩‍👧‍👦🚀\nIME: かな漢字\nURL: https://notebook.example.test/notes?a=1&b=2\n<script>not html</script>\r\n";

    const saveRes = await service.save(alexAuth, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      baseRevision: 0,
      text: richPlainText,
      contentHash: sha256Utf8Hex(richPlainText),
      operationId: "op-alex-1",
      editorId: "ed-alex-1",
      editorSeq: 1,
    });
    expect(saveRes.status).toBe("committed");
    if (saveRes.status === "committed") {
      expect(saveRes.replayed).toBe(false);
      expect(saveRes.receipt.revision).toBe(1);
      expect(saveRes.receipt.manifestSeq).toBe(2);
      expect(saveRes.receipt.contentHash).toBe(sha256Utf8Hex(richPlainText));
      expect(saveRes.receipt.editorSeq).toBe(1);
      expect(saveRes.receipt.submitterProfileId).toBe(ALEX_ID);
    }

    const alexDoc = await service.get(alexAuth);
    expect(wireText(alexDoc)).toBe(richPlainText);
    expect(alexDoc.revision).toBe(1);

    // Morgan's private notebook remains completely separate and empty.
    const morganDoc = await service.get(morganAuth);
    expect(wireText(morganDoc)).toBe("");
    expect(morganDoc.revision).toBe(0);

    // Oversized text (> 256 KiB UTF-8) rejected cleanly.
    const oversized = "a".repeat(NOTEBOOK_TEXT_MAX_BYTES + 1);
    await expectNotebookError(
      service.save(alexAuth, {
        epoch: INITIAL_NOTEBOOK_EPOCH,
        baseRevision: 1,
        text: oversized,
        contentHash: sha256Utf8Hex(oversized),
        operationId: "op-alex-oversize",
        editorId: "ed-alex-1",
        editorSeq: 2,
      }),
      "BUDGET_EXCEEDED",
    );
  });

  it("preserves conflicts on concurrent CAS saves without overwriting competing drafts", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const serviceA = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => 1_700_000_000_000,
    });
    const serviceB = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => 1_700_000_000_500,
    });

    const auth = await makeAuth(ALEX_ID);
    await serviceA.get(auth);

    const draftA = "Device A draft";
    const draftB = "Device B competing draft";

    // True CAS race: Device A stages & reaches compareAndApply, pauses while Device B commits first.
    let paused = false;
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let reachedA!: () => void;
    const hitA = new Promise<void>((resolve) => {
      reachedA = resolve;
    });

    host.onBeforeCompareAndApply(async (ctx) => {
      if (!paused) {
        paused = true;
        reachedA();
        await gateA;
      }
      return ctx.commit();
    });

    const saveAPromise = serviceA.save(auth, {
      epoch: 1,
      baseRevision: 0,
      text: draftA,
      contentHash: sha256Utf8Hex(draftA),
      operationId: "op-devA-1",
      editorId: "device-A",
      editorSeq: 1,
    });
    await hitA;

    const resB = await serviceB.save(auth, {
      epoch: 1,
      baseRevision: 0,
      text: draftB,
      contentHash: sha256Utf8Hex(draftB),
      operationId: "op-devB-1",
      editorId: "device-B",
      editorSeq: 1,
    });
    releaseA();
    const resA = await saveAPromise;

    expect(resB.status).toBe("committed");
    expect(resA.status).toBe("conflict");
    if (resA.status === "conflict") {
      expect(resA.conflict.currentRevision).toBe(1);
      expect(wireConflictText(resA.conflict)).toBe(draftB);
      expect(resA.conflict.currentContentHash).toBe(sha256Utf8Hex(draftB));
    }

    // Stored document preserves Device B's committed draft intact.
    host.onBeforeCompareAndApply(undefined);
    const current = await serviceA.get(auth);
    expect(wireText(current)).toBe(draftB);
    expect(current.revision).toBe(1);
  });

  it("rejects hash mismatches, sequence gaps, stale sequences, operation ID reuse with different bytes, and epoch mismatch", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const service = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => 1_700_000_000_000,
    });
    const auth = await makeAuth(ALEX_ID);
    await service.get(auth);

    // Hash mismatch
    await expectNotebookError(
      service.save(auth, {
        epoch: 1,
        baseRevision: 0,
        text: "actual text",
        contentHash: sha256Utf8Hex("different text"),
        operationId: "op-bad-hash",
        editorId: "ed-1",
        editorSeq: 1,
      }),
      "HASH_MISMATCH",
    );

    // Sequence gap on brand new editor (must start at 1)
    await expectNotebookError(
      service.save(auth, {
        epoch: 1,
        baseRevision: 0,
        text: "gap",
        contentHash: sha256Utf8Hex("gap"),
        operationId: "op-gap-0",
        editorId: "ed-1",
        editorSeq: 2,
      }),
      "SEQUENCE_GAP",
    );

    // Valid commit seq 1
    const firstText = "first committed";
    const first = await service.save(auth, {
      epoch: 1,
      baseRevision: 0,
      text: firstText,
      contentHash: sha256Utf8Hex(firstText),
      operationId: "op-1",
      editorId: "ed-1",
      editorSeq: 1,
    });
    expect(first.status).toBe("committed");

    // Sequence gap after seq 1 (jumping to seq 3)
    await expectNotebookError(
      service.save(auth, {
        epoch: 1,
        baseRevision: 1,
        text: "skip seq 2",
        contentHash: sha256Utf8Hex("skip seq 2"),
        operationId: "op-3",
        editorId: "ed-1",
        editorSeq: 3,
      }),
      "SEQUENCE_GAP",
    );

    // Reusing committed operationId with DIFFERENT bytes/hash
    await expectNotebookError(
      service.save(auth, {
        epoch: 1,
        baseRevision: 0,
        text: "mutated payload",
        contentHash: sha256Utf8Hex("mutated payload"),
        operationId: "op-1",
        editorId: "ed-1",
        editorSeq: 1,
      }),
      "HASH_MISMATCH",
    );

    // Stale editorSeq (1) with a brand new operationId
    await expectNotebookError(
      service.save(auth, {
        epoch: 1,
        baseRevision: 1,
        text: "stale seq",
        contentHash: sha256Utf8Hex("stale seq"),
        operationId: "op-new-for-old-seq",
        editorId: "ed-1",
        editorSeq: 1,
      }),
      "SEQUENCE_CONFLICT",
    );

    // Wrong epoch
    await expectNotebookError(
      service.save(auth, {
        epoch: 2,
        baseRevision: 1,
        text: "wrong epoch",
        contentHash: sha256Utf8Hex("wrong epoch"),
        operationId: "op-2",
        editorId: "ed-1",
        editorSeq: 2,
      }),
      "EPOCH_MISMATCH",
    );
  });

  it("handles exact retry after lost ack and crashes both before and after manifest publication", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const service = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => 1_700_000_000_000,
    });
    const auth = await makeAuth(ALEX_ID);
    await service.get(auth);

    // 1. Crash BEFORE manifest publication: chunks staged, manifest CAS fails before commit.
    const text1 = "crash before manifest";
    host.onBeforeCompareAndApply(async () => {
      throw new Error("Simulated process crash before manifest commit");
    });

    await expect(
      service.save(auth, {
        epoch: 1,
        baseRevision: 0,
        text: text1,
        contentHash: sha256Utf8Hex(text1),
        operationId: "op-crash-before",
        editorId: "ed-1",
        editorSeq: 1,
      }),
    ).rejects.toThrow();

    // Manifest is still at revision 0 (staged orphan chunk is NOT authoritative!).
    host.onBeforeCompareAndApply(undefined);
    const afterCrashBefore = await service.get(auth);
    expect(afterCrashBefore.revision).toBe(0);
    expect(wireText(afterCrashBefore)).toBe("");

    // Retrying the exact same operation after crash-before-manifest commits cleanly.
    const retryAfterBefore = await service.save(auth, {
      epoch: 1,
      baseRevision: 0,
      text: text1,
      contentHash: sha256Utf8Hex(text1),
      operationId: "op-crash-before",
      editorId: "ed-1",
      editorSeq: 1,
    });
    expect(retryAfterBefore.status).toBe("committed");
    if (retryAfterBefore.status === "committed") {
      expect(retryAfterBefore.replayed).toBe(false);
      expect(retryAfterBefore.receipt.revision).toBe(1);
    }

    // 2. Crash AFTER manifest publication before ack reaches client!
    const text2 = "crash after manifest before ack";
    host.onBeforeCompareAndApply(async (ctx) => {
      const committed = ctx.commit();
      expect(committed.status).toBe("applied");
      throw new Error("Simulated network drop after manifest committed");
    });

    await expect(
      service.save(auth, {
        epoch: 1,
        baseRevision: 1,
        text: text2,
        contentHash: sha256Utf8Hex(text2),
        operationId: "op-crash-after",
        editorId: "ed-1",
        editorSeq: 2,
      }),
    ).rejects.toThrow();

    host.onBeforeCompareAndApply(undefined);

    // Exact retry with same operationId + bytes/hash returns exact committed receipt (replayed: true).
    const retryAfterAckLoss = await service.save(auth, {
      epoch: 1,
      baseRevision: 1,
      text: text2,
      contentHash: sha256Utf8Hex(text2),
      operationId: "op-crash-after",
      editorId: "ed-1",
      editorSeq: 2,
    });
    expect(retryAfterAckLoss.status).toBe("committed");
    if (retryAfterAckLoss.status === "committed") {
      expect(retryAfterAckLoss.replayed).toBe(true);
      expect(retryAfterAckLoss.receipt.operationId).toBe("op-crash-after");
      expect(retryAfterAckLoss.receipt.revision).toBe(2);
      expect(retryAfterAckLoss.receipt.editorSeq).toBe(2);
      expect(retryAfterAckLoss.receipt.contentHash).toBe(sha256Utf8Hex(text2));
    }

    // Revision was NOT incremented twice.
    const doc = await service.get(auth);
    expect(doc.revision).toBe(2);
    expect(wireText(doc)).toBe(text2);
  });

  it("stops without blind retry or orphan deletion on uncertain native store outcome", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const service = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => 1_700_000_000_000,
    });
    const auth = await makeAuth(ALEX_ID);
    await service.get(auth);

    const compareCallsBefore = host.stats.compareAndApplyCalls;
    const deleteCallsBefore = host.stats.deleteCalls;
    host.onBeforeCompareAndApply(async () => {
      throw new SqliteWorkerError("native commit status unknown", "outcome-unknown");
    });

    const text = "uncertain native save";
    const err = await expectNotebookError(
      service.save(auth, {
        epoch: 1,
        baseRevision: 0,
        text,
        contentHash: sha256Utf8Hex(text),
        operationId: "op-uncertain",
        editorId: "ed-1",
        editorSeq: 1,
      }),
      "STORAGE_OUTCOME_UNKNOWN",
    );
    expect(err.retryable).toBe(false);
    expect(host.stats.compareAndApplyCalls).toBe(compareCallsBefore + 1);
    expect(host.stats.deleteCalls).toBe(deleteCallsBefore);
  });

  it("fails closed when referenced head or history chunks are missing or corrupt", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const service = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => 1_700_000_000_000,
    });
    const auth = await makeAuth(ALEX_ID);
    await service.get(auth);

    const text = "Durable note";
    await service.save(auth, {
      epoch: 1,
      baseRevision: 0,
      text,
      contentHash: sha256Utf8Hex(text),
      operationId: "op-1",
      editorId: "ed-1",
      editorSeq: 1,
    });

    const chunkKeys = host.listKeysRaw("notebook-chunks");
    const headKey = chunkKeys.find((k) => k.includes("op-1"))!;
    host.deleteRaw("notebook-chunks", headKey);

    await expectNotebookError(service.get(auth), "STORAGE_CORRUPT");
    await expectNotebookError(service.exportText(auth), "STORAGE_CORRUPT");
  });

  it("enforces bounded sampled history, 30-day/50-previous retention, current-head CAS restore, and export", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    let nowMs = 1_700_000_000_000;
    const service = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => nowMs,
    });
    const auth = await makeAuth(ALEX_ID);
    await service.get(auth);

    // Save 1 at t=0 -> creates sampled history entry 1
    let rev = 0;
    let seq = 0;
    const saveNext = async (text: string, opId: string) => {
      seq += 1;
      const res = await service.save(auth, {
        epoch: 1,
        baseRevision: rev,
        text,
        contentHash: sha256Utf8Hex(text),
        operationId: opId,
        editorId: "ed-1",
        editorSeq: seq,
      });
      expect(res.status).toBe("committed");
      rev += 1;
      return res;
    };

    await saveNext("v1", "op-v1");
    // Save 2 at t=+10s (< 60s) -> must NOT create a second sampled entry
    nowMs += 10_000;
    await saveNext("v2 within minute", "op-v2");

    let list = await service.listHistory(auth);
    expect(list.entries).toHaveLength(1);
    expect(list.entries[0]!.revision).toBe(1);

    // Save 3 at t=+65s (>= 60s from last sample) -> creates sampled entry 2
    nowMs += HISTORY_SAMPLE_INTERVAL_MS;
    await saveNext("v3 after minute", "op-v3");

    list = await service.listHistory(auth);
    expect(list.entries).toHaveLength(2);
    const v1Entry = list.entries.find((e) => e.revision === 1)!;

    // Preview historical entry
    const preview = await service.getHistory(auth, { historyId: v1Entry.historyId });
    expect(wireText(preview)).toBe("v1");
    expect(preview.contentHash).toBe(sha256Utf8Hex("v1"));

    // Restore with stale baseRevision aborts with conflict (non-destructive)
    seq += 1;
    const staleRestore = await service.restore(auth, {
      epoch: 1,
      baseRevision: rev - 1,
      historyId: v1Entry.historyId,
      expectedPreviewHash: preview.contentHash,
      operationId: "op-restore-stale",
      editorId: "ed-1",
      editorSeq: seq,
    });
    expect(staleRestore.status).toBe("conflict");
    // Sequence was NOT consumed by a conflict, so reuse seq for valid restore!

    // Restore with wrong preview hash rejects
    await expectNotebookError(
      service.restore(auth, {
        epoch: 1,
        baseRevision: rev,
        historyId: v1Entry.historyId,
        expectedPreviewHash: sha256Utf8Hex("wrong preview"),
        operationId: "op-restore-bad-preview",
        editorId: "ed-1",
        editorSeq: seq,
      }),
      "HASH_MISMATCH",
    );

    // Valid current-head CAS restore creates new revision + deliberate "restore" history entry
    nowMs += 5_000;
    const restored = await service.restore(auth, {
      epoch: 1,
      baseRevision: rev,
      historyId: v1Entry.historyId,
      expectedPreviewHash: preview.contentHash,
      operationId: "op-restore-1",
      editorId: "ed-1",
      editorSeq: seq,
    });
    expect(restored.status).toBe("committed");
    if (restored.status === "committed") {
      expect(restored.restoredFromHistoryId).toBe(v1Entry.historyId);
      expect(restored.receipt.revision).toBe(rev + 1);
    }
    rev += 1;

    // Prior history is preserved, and deliberate restore entry was added even within <60s!
    list = await service.listHistory(auth);
    expect(list.entries.length).toBeGreaterThanOrEqual(3);
    expect(list.entries[0]!.reason).toBe("restore");
    expect(list.entries[0]!.restoredFromHistoryId).toBe(v1Entry.historyId);
    // The head that existed immediately before restore ("v3 after minute") is also preserved!
    const preRestoreEntry = list.entries.find((e) => e.revision === 3);
    expect(preRestoreEntry).toBeDefined();
    const preRestorePreview = await service.getHistory(auth, {
      historyId: preRestoreEntry!.historyId,
    });
    expect(wireText(preRestorePreview)).toBe("v3 after minute");

    // Export returns exact restored UTF-8 text
    const exported = await service.exportText(auth);
    expect(wireText(exported)).toBe("v1");
    expect(exported.revision).toBe(rev);
    expect(exported.mimeType).toBe("text/plain; charset=utf-8");
    expect(exported.filename.endsWith(".txt")).toBe(true);

    // Retention cap: create 55 more sampled entries spaced >1 minute apart (within 30 days)
    for (let i = 0; i < 55; i += 1) {
      nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
      await saveNext(`sampled-${i}`, `op-sample-${i}`);
    }
    list = await service.listHistory(auth);
    // Current + at most 50 previous = 51 max
    expect(list.entries.length).toBeLessThanOrEqual(HISTORY_MAX_PREVIOUS_ENTRIES + 1);

    // 30-day retention expiry: advance clock past 30 days and save again.
    // Older superseded entries (>30d since supersession) are pruned, while the
    // just-superseded live head ("sampled-54") MUST remain recoverable!
    nowMs += HISTORY_RETENTION_MS + 60_000;
    await saveNext("after-30-days", "op-after-30d");
    list = await service.listHistory(auth);
    const recoveredLastLive = list.entries.find((e) => e.revision === rev - 1);
    expect(recoveredLastLive).toBeDefined();
    const recoveredLastLiveText = await service.getHistory(auth, {
      historyId: recoveredLastLive!.historyId,
    });
    expect(wireText(recoveredLastLiveText)).toBe("sampled-54");
    // All entries superseded >30 days ago were pruned (only recent entries remain)
    expect(list.entries.length).toBeLessThanOrEqual(2);
  });

  it("preserves the settled prior head for recovery across a 1-day idle gap when overwritten by a single autosave", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    let nowMs = 1_700_000_000_000;
    const service = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => nowMs,
    });
    const auth = await makeAuth(ALEX_ID);
    await service.get(auth);

    // Save 1 at t=0
    await service.save(auth, {
      epoch: 1,
      baseRevision: 0,
      text: "v1 draft",
      contentHash: sha256Utf8Hex("v1 draft"),
      operationId: "op-day-1",
      editorId: "ed-1",
      editorSeq: 1,
    });

    // Save 2 at t=+10s (within 60s sampling window): becomes the settled end-of-session head
    nowMs += 10_000;
    await service.save(auth, {
      epoch: 1,
      baseRevision: 1,
      text: "FINAL settled note",
      contentHash: sha256Utf8Hex("FINAL settled note"),
      operationId: "op-day-2",
      editorId: "ed-1",
      editorSeq: 2,
    });

    // One day later: accidental select-all delete saved as ""
    nowMs += 24 * 60 * 60 * 1000;
    await service.save(auth, {
      epoch: 1,
      baseRevision: 2,
      text: "",
      contentHash: sha256Utf8Hex(""),
      operationId: "op-day-3",
      editorId: "ed-1",
      editorSeq: 3,
    });

    const history = await service.listHistory(auth);
    const texts = await Promise.all(
      history.entries.map(async (entry) => wireText(await service.getHistory(auth, { historyId: entry.historyId }))),
    );
    expect(texts).toContain("FINAL settled note");
    expect(texts).toContain("v1 draft");
    // Settled prior head must be restorable back to current document!
    const settledEntry = history.entries.find((e) => e.revision === 2)!;
    const restored = await service.restore(auth, {
      epoch: 1,
      baseRevision: 3,
      historyId: settledEntry.historyId,
      expectedPreviewHash: sha256Utf8Hex("FINAL settled note"),
      operationId: "op-day-restore",
      editorId: "ed-1",
      editorSeq: 4,
    });
    expect(restored.status).toBe("committed");
    expect(wireText(await service.get(auth))).toBe("FINAL settled note");
  });

  it("preserves the settled prior head across a 31-day idle gap while pruning older superseded entries", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    let nowMs = 1_700_000_000_000;
    const service = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => nowMs,
    });
    const auth = await makeAuth(ALEX_ID);
    await service.get(auth);

    // Case A: rapid 10s final edit, then 31-day idle gap, then accidental delete
    await service.save(auth, {
      epoch: 1,
      baseRevision: 0,
      text: "v1 draft",
      contentHash: sha256Utf8Hex("v1 draft"),
      operationId: "op-31d-1",
      editorId: "ed-1",
      editorSeq: 1,
    });

    nowMs += 10_000;
    await service.save(auth, {
      epoch: 1,
      baseRevision: 1,
      text: "FINAL settled note",
      contentHash: sha256Utf8Hex("FINAL settled note"),
      operationId: "op-31d-2",
      editorId: "ed-1",
      editorSeq: 2,
    });

    nowMs += 31 * 24 * 60 * 60 * 1000;
    await service.save(auth, {
      epoch: 1,
      baseRevision: 2,
      text: "",
      contentHash: sha256Utf8Hex(""),
      operationId: "op-31d-3",
      editorId: "ed-1",
      editorSeq: 3,
    });

    const historyA = await service.listHistory(auth);
    const textsA = await Promise.all(
      historyA.entries.map(async (entry) => wireText(await service.getHistory(auth, { historyId: entry.historyId }))),
    );
    // "FINAL settled note" was live until just now -> MUST be preserved!
    expect(textsA).toContain("FINAL settled note");
    // "v1 draft" was superseded 31 days ago -> MUST be pruned!
    expect(textsA).not.toContain("v1 draft");

    // Case B: single sampled save, then 31-day idle gap, then accidental delete (for Morgan's notebook)
    const morganAuth = await makeAuth(MORGAN_ID);
    let morganNow = 1_700_000_000_000;
    const morganService = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => morganNow,
    });
    await morganService.get(morganAuth);
    await morganService.save(morganAuth, {
      epoch: 1,
      baseRevision: 0,
      text: "Morgan single live note",
      contentHash: sha256Utf8Hex("Morgan single live note"),
      operationId: "op-morgan-1",
      editorId: "ed-morgan",
      editorSeq: 1,
    });

    morganNow += 31 * 24 * 60 * 60 * 1000;
    await morganService.save(morganAuth, {
      epoch: 1,
      baseRevision: 1,
      text: "",
      contentHash: sha256Utf8Hex(""),
      operationId: "op-morgan-2",
      editorId: "ed-morgan",
      editorSeq: 2,
    });

    const historyB = await morganService.listHistory(morganAuth);
    const textsB = await Promise.all(
      historyB.entries.map(async (entry) => wireText(await morganService.getHistory(morganAuth, { historyId: entry.historyId }))),
    );
    expect(textsB).toContain("Morgan single live note");
  });

  it("enforces durable per-notebook byte budget with reserved headroom without discarding accepted state", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const storage = createNotebookStorage({
      openKeyedStoreV2: host.openKeyedStoreV2,
      totalBudgetBytes: 12_000,
      budgetHeadroomBytes: 4_000,
    });
    let nowMs = 1_700_000_000_000;
    const service = createPrivateNotebookService({ storage, now: () => nowMs });
    const auth = await makeAuth(ALEX_ID);
    await service.get(auth);

    const small = "Small accepted note";
    const ok = await service.save(auth, {
      epoch: 1,
      baseRevision: 0,
      text: small,
      contentHash: sha256Utf8Hex(small),
      operationId: "op-ok",
      editorId: "ed-1",
      editorSeq: 1,
    });
    expect(ok.status).toBe("committed");

    // Next save exceeds usable budget (8,000 bytes)
    nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
    const tooLargeForRemainingBudget = "x".repeat(6_500);
    await expectNotebookError(
      service.save(auth, {
        epoch: 1,
        baseRevision: 1,
        text: tooLargeForRemainingBudget,
        contentHash: sha256Utf8Hex(tooLargeForRemainingBudget),
        operationId: "op-over-budget",
        editorId: "ed-1",
        editorSeq: 2,
      }),
      "BUDGET_EXCEEDED",
    );

    // Previously accepted state must remain intact and readable.
    const current = await service.get(auth);
    expect(current.revision).toBe(1);
    expect(wireText(current)).toBe(small);
  });

  it("registers authenticated Gateway RPCs without shared caching or tools and wires Team RPCs with membership guards", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const registered = new Map<
      string,
      {
        handler: (opts: GatewayRequestHandlerOptions) => unknown;
        opts?: Record<string, unknown>;
      }
    >();
    const registerTool = vi.fn();

    let currentAuthority: GatewayRequestAuthorityV1 | undefined;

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
      now: () => 1_700_000_000_000,
    });

    // No agent tools registered; no shared-response caching on any RPC.
    expect(registerTool).not.toHaveBeenCalled();
    for (const method of Object.values(NOTEBOOK_RPC_METHODS)) {
      const entry = registered.get(method);
      expect(entry, `Expected method ${method} to be registered`).toBeDefined();
      expect(entry?.opts?.profileAccess).toBe("required");
      expect(entry?.opts?.shareKey).toBeUndefined();
      expect(["operator.read", "operator.write"]).toContain(entry?.opts?.scope);
    }

    const invokeRpc = async (
      method: string,
      params: Record<string, unknown>,
    ): Promise<{ ok: boolean; payload?: unknown; error?: { code: string; message: string } }> => {
      const entry = registered.get(method)!;
      let response:
        | { ok: boolean; payload?: unknown; error?: { code: string; message: string } }
        | undefined;
      await entry.handler({
        params,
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
      if (!response) {
        throw new Error(`RPC ${method} did not call respond()`);
      }
      return response;
    };

    // Unauthenticated call fails closed
    currentAuthority = undefined;
    const unauth = await invokeRpc(NOTEBOOK_RPC_METHODS.privateGet, {});
    expect(unauth.ok).toBe(false);
    expect(unauth.error?.code).toBe("UNAUTHORIZED");

    // Authenticated Alex opens session & private notebook via registered RPC
    currentAuthority = {
      personProfileId: ALEX_ID,
      scopes: ["operator.read", "operator.write"],
      assertCurrent: vi.fn(),
      revalidate: vi.fn(async () => undefined),
    };

    const sessionRes = await invokeRpc(NOTEBOOK_RPC_METHODS.sessionOpen, {});
    expect(sessionRes.ok).toBe(true);
    expect(sessionRes.payload).toMatchObject({
      personProfileId: ALEX_ID,
      privateNotebookKey: `private:${ALEX_ID}`,
      team: {
        authorized: true,
        implemented: true,
        displayName: "Alex",
      },
    });

    const openRes = await invokeRpc(NOTEBOOK_RPC_METHODS.privateGet, {});
    expect(openRes.ok).toBe(true);
    expect(openRes.payload).toMatchObject({
      notebookKey: `private:${ALEX_ID}`,
      revision: 0,
      textEncoding: TEXT_WIRE_ENCODING,
      textBase64: "",
      textBytes: 0,
      created: true,
    });

    const saveText = "Saved through registered Gateway RPC";
    const saveRes = await invokeRpc(NOTEBOOK_RPC_METHODS.privateSave, {
      epoch: 1,
      baseRevision: 0,
      text: saveText,
      contentHash: sha256Utf8Hex(saveText),
      operationId: "rpc-op-1",
      editorId: "rpc-editor-1",
      editorSeq: 1,
    });
    expect(saveRes.ok).toBe(true);
    expect(saveRes.payload).toMatchObject({
      status: "committed",
      replayed: false,
      receipt: {
        operationId: "rpc-op-1",
        revision: 1,
        editorSeq: 1,
      },
    });

    // Authorized Team member calling Team RPC succeeds cleanly
    const teamRes = await invokeRpc(NOTEBOOK_RPC_METHODS.teamOpen, {});
    expect(teamRes.ok).toBe(true);
    expect(teamRes.payload).toMatchObject({
      notebookKey: "team:default",
      scope: "team",
      epoch: 1,
      committedSeq: 0,
      member: { displayName: "Alex" },
    });

    // Non-member calling Team RPC still fails authorization (FORBIDDEN)
    currentAuthority = {
      personProfileId: "profile-outsider-001",
      scopes: ["operator.read", "operator.write"],
      assertCurrent: vi.fn(),
      revalidate: vi.fn(async () => undefined),
    };
    const outsiderTeamRes = await invokeRpc(NOTEBOOK_RPC_METHODS.teamOpen, {});
    expect(outsiderTeamRes.ok).toBe(false);
    expect(outsiderTeamRes.error?.code).toBe("FORBIDDEN");

    // Prototype-key editorId or operationId is rejected at RPC parser boundary
    currentAuthority = {
      personProfileId: ALEX_ID,
      scopes: ["operator.read", "operator.write"],
      assertCurrent: vi.fn(),
      revalidate: vi.fn(async () => undefined),
    };
    for (const badId of ["constructor", "__proto__", "toString"]) {
      const protoRes = await invokeRpc(NOTEBOOK_RPC_METHODS.privateSave, {
        epoch: 1,
        baseRevision: 1,
        text: "proto test",
        contentHash: sha256Utf8Hex("proto test"),
        operationId: "rpc-op-proto",
        editorId: badId,
        editorSeq: 1,
      });
      expect(protoRes.ok).toBe(false);
      expect(protoRes.error?.code).toBe("INVALID_REQUEST");
    }

    // Cross-editor reuse of an already-committed operationId fails with HASH_MISMATCH
    const crossEditorReuse = await invokeRpc(NOTEBOOK_RPC_METHODS.privateSave, {
      epoch: 1,
      baseRevision: 1,
      text: saveText,
      contentHash: sha256Utf8Hex(saveText),
      operationId: "rpc-op-1",
      editorId: "rpc-editor-different",
      editorSeq: 1,
    });
    expect(crossEditorReuse.ok).toBe(false);
    expect(crossEditorReuse.error?.code).toBe("HASH_MISMATCH");

    // Revocation between read and disclosure fails closed without returning private text
    let revalidateCount = 0;
    currentAuthority = {
      personProfileId: ALEX_ID,
      scopes: ["operator.read"],
      assertCurrent: vi.fn(() => {
        if (revalidateCount >= 2) {
          throw new Error("Revoked before disclosure");
        }
      }),
      revalidate: vi.fn(async () => {
        revalidateCount += 1;
        if (revalidateCount >= 3) {
          throw new Error("Revoked before disclosure");
        }
      }),
    };
    const revokedRead = await invokeRpc(NOTEBOOK_RPC_METHODS.privateGet, {});
    expect(revokedRead.ok).toBe(false);
    expect(revokedRead.error?.code).toBe("UNAUTHORIZED");
    expect(revokedRead.payload).toBeUndefined();
  });
});
