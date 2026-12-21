import { describe, expect, it, vi } from "vitest";
import { SqliteWorkerError } from "openclaw/plugin-sdk/sqlite-runtime";
import { authorizeNotebookRequest, type NotebookAuthority } from "../src/server/authority.js";
import {
  createNotebookStorage,
  isUnknownStorageOutcomeError,
  type OpenRetainedKeyedStoreV2Fn,
  type PrivateNotebookManifest,
  type RetainedKeyedStoreV2,
} from "../src/server/storage.js";
import {
  KEYED_STORE_VALUE_MAX_BYTES,
  NOTEBOOK_TEXT_MAX_BYTES,
  NotebookError,
  sha256Utf8Hex,
} from "../src/shared/protocol.js";
import { FakeRetainedKeyedStoreHost } from "./helpers/fake-v2-store.js";
import {
  TEST_ALEX_PROFILE_ID,
} from "./helpers/team-fixtures.js";

const ALEX_ID = TEST_ALEX_PROFILE_ID;

async function makePrivateAuthority(
  personProfileId = ALEX_ID,
  options?: { isRevoked?: () => boolean },
): Promise<NotebookAuthority> {
  const assertCurrent = vi.fn(() => {
    if (options?.isRevoked?.()) {
      throw new Error("Authority revoked");
    }
  });
  return authorizeNotebookRequest({
    scope: "private",
    requiredScope: "operator.write",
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

describe("server/storage", () => {
  it("fails closed when openKeyedStoreV2 or required V2 capabilities are missing", async () => {
    expect(() => createNotebookStorage({ openKeyedStoreV2: undefined })).toThrow(NotebookError);
    try {
      createNotebookStorage({ openKeyedStoreV2: undefined });
    } catch (error) {
      expect((error as NotebookError).code).toBe("STORAGE_CAPABILITY_MISSING");
    }

    const host = new FakeRetainedKeyedStoreHost();
    const missingCaps = ["observe", "compareAndApply", "lookupMany", "entriesInKeyRange"] as const;

    for (const missingCap of missingCaps) {
      const degradedOpener: OpenRetainedKeyedStoreV2Fn = (opts, auth) => {
        const realStore = host.openKeyedStoreV2(opts, auth);
        const copy = { ...realStore } as Record<string, unknown>;
        delete copy[missingCap];
        return copy as unknown as RetainedKeyedStoreV2<never>;
      };

      const storage = createNotebookStorage({ openKeyedStoreV2: degradedOpener });
      const auth = await makePrivateAuthority();
      await expectNotebookError(storage.observeManifest(auth), "STORAGE_CAPABILITY_MISSING");
    }
  });

  it("opens retained V2 stores with live revocable authority and enforces final commit admission", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const storage = createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 });
    let revoked = false;
    const auth = await makePrivateAuthority(ALEX_ID, { isRevoked: () => revoked });

    const staged = await storage.stageTextChunks(auth, {
      generation: "op-1",
      kind: "private-text",
      text: "hello",
      createdAtMs: 1_700_000_000_000,
    });
    const observed = await storage.observeManifest(auth);

    // Revoke right before final commit admission inside compareAndApply
    host.onBeforeCompareAndApply(async (ctx) => {
      revoked = true;
      return ctx.commit();
    });

    const manifest: PrivateNotebookManifest = {
      schemaVersion: 1,
      notebookKey: auth.notebookKey,
      scope: "private",
      ownerProfileId: ALEX_ID,
      epoch: 1,
      revision: 1,
      manifestSeq: 1,
      contentHash: staged.contentHash,
      textBytes: staged.textBytes,
      headChunks: staged.chunks,
      updatedAtMs: 1_700_000_000_000,
      createdAtMs: 1_700_000_000_000,
      lastHistorySampleAtMs: 1_700_000_000_000,
      pendingHistorySubmitters: [],
      historyRoots: [],
      editorLedgers: {},
      accountedBytes: 1024,
    };

    await expectNotebookError(
      storage.compareAndPublishManifest(auth, observed.comparison, manifest),
      "UNAUTHORIZED",
    );

    // Manifest must NOT have been committed on revocation!
    expect(host.readRaw("notebook-manifests", auth.notebookKey)).toBeUndefined();
    expect(host.stats.openCalls.every((c) => c.retention === "retained" && c.hasAuthority)).toBe(
      true,
    );
  });

  it("enforces final serialized UTF-8 JSON 1 MiB value cap including Unicode escaping overhead", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const storage = createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 });

    // 200,000 NUL characters are only 200 KB in UTF-8, but JSON.stringify escapes each
    // as "\\u0000" (6 bytes), yielding ~1.2 MB > 1 MiB value cap!
    const heavilyEscapedString = "\u0000".repeat(200_000);
    expect(Buffer.byteLength(heavilyEscapedString, "utf8")).toBe(200_000);
    expect(Buffer.byteLength(JSON.stringify({ payload: heavilyEscapedString }), "utf8")).toBeGreaterThan(
      KEYED_STORE_VALUE_MAX_BYTES,
    );

    expect(() => storage.assertWithinValueCap({ payload: heavilyEscapedString }, "test")).toThrow(
      NotebookError,
    );
    try {
      storage.assertWithinValueCap({ payload: heavilyEscapedString }, "test");
    } catch (error) {
      expect((error as NotebookError).code).toBe("BUDGET_EXCEEDED");
    }

    // Now test staging a full 256 KiB UTF-8 document of worst-case escapable Unicode
    // (NUL, quotes, backslashes, emoji, CJK): chunking + base64 keeps every stored JSON
    // value strictly <= 1 MiB and round-trips losslessly.
    const auth = await makePrivateAuthority();
    const prefix = '👨‍👩‍👧‍👦 日本語 "quoted" \\backslash\\ \t\r\n https://example.com/?a=1&b=2 ';
    const remainingBytes = NOTEBOOK_TEXT_MAX_BYTES - Buffer.byteLength(prefix, "utf8");
    const worstCaseText = prefix + "\u0000".repeat(remainingBytes);
    expect(Buffer.byteLength(worstCaseText, "utf8")).toBe(NOTEBOOK_TEXT_MAX_BYTES);

    const staged = await storage.stageTextChunks(auth, {
      generation: "op-unicode-256k",
      kind: "private-text",
      text: worstCaseText,
      createdAtMs: 1_700_000_000_000,
    });
    expect(staged.chunks.length).toBeGreaterThanOrEqual(1);
    for (const chunk of staged.chunks) {
      expect(chunk.storedJsonBytes).toBeLessThanOrEqual(KEYED_STORE_VALUE_MAX_BYTES);
    }

    const roundTrip = await storage.readVerifiedTextChunks(auth, {
      chunks: staged.chunks,
      expectedTextBytes: staged.textBytes,
      expectedContentHash: staged.contentHash,
    });
    expect(roundTrip).toBe(worstCaseText);
    expect(sha256Utf8Hex(roundTrip)).toBe(staged.contentHash);
  });

  it("splits payloads exceeding maxChunkRawBytes into verified multi-part chunks", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const storage = createNotebookStorage({
      openKeyedStoreV2: host.openKeyedStoreV2,
      maxChunkRawBytes: 32,
    });
    const auth = await makePrivateAuthority();
    const text = "Line 1 🚀\n  Line 2 日本語\nLine 3 https://notebook.example.test/notes?id=42\nLine 4!";

    const staged = await storage.stageTextChunks(auth, {
      generation: "op-multipart",
      kind: "private-text",
      text,
      createdAtMs: 1_700_000_000_000,
    });

    expect(staged.chunks.length).toBeGreaterThan(2);
    expect(staged.chunks.map((c) => c.partIndex)).toEqual(
      staged.chunks.map((_, idx) => idx),
    );
    expect(staged.chunks.every((c) => c.partCount === staged.chunks.length)).toBe(true);

    const restored = await storage.readVerifiedTextChunks(auth, {
      chunks: staged.chunks,
      expectedTextBytes: staged.textBytes,
      expectedContentHash: staged.contentHash,
    });
    expect(restored).toBe(text);

    const listedKeys = await storage.listNotebookChunkKeys(auth, 100);
    expect(listedKeys).toEqual(staged.chunks.map((c) => c.key).sort());
  });

  it("fails closed on missing, corrupt JSON, or tampered chunks without empty fallback", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const storage = createNotebookStorage({
      openKeyedStoreV2: host.openKeyedStoreV2,
      maxChunkRawBytes: 16,
    });
    const auth = await makePrivateAuthority();
    const text = "Sensitive durable notebook content that must never degrade to empty.";

    const staged = await storage.stageTextChunks(auth, {
      generation: "op-corrupt-test",
      kind: "private-text",
      text,
      createdAtMs: 1_700_000_000_000,
    });
    const secondKey = staged.chunks[1]!.key;

    // Case 1: Tampered payload bytes (digest mismatch)
    host.tamperRaw<Record<string, unknown>>("notebook-chunks", secondKey, (chunk) => ({
      ...chunk,
      data: Buffer.from("tampered-bytes!!", "utf8").toString("base64"),
    }));
    await expectNotebookError(
      storage.readVerifiedTextChunks(auth, {
        chunks: staged.chunks,
        expectedTextBytes: staged.textBytes,
        expectedContentHash: staged.contentHash,
      }),
      "STORAGE_CORRUPT",
    );

    // Case 2: Corrupt JSON stored in keyed store (lookupMany returns ok:false)
    host.injectCorruptRaw("notebook-chunks", secondKey, "{not-valid-json");
    await expectNotebookError(
      storage.readVerifiedTextChunks(auth, {
        chunks: staged.chunks,
        expectedTextBytes: staged.textBytes,
        expectedContentHash: staged.contentHash,
      }),
      "STORAGE_CORRUPT",
    );

    // Case 3: Missing chunk (deleted from store)
    host.deleteRaw("notebook-chunks", secondKey);
    await expectNotebookError(
      storage.readVerifiedTextChunks(auth, {
        chunks: staged.chunks,
        expectedTextBytes: staged.textBytes,
        expectedContentHash: staged.contentHash,
      }),
      "STORAGE_CORRUPT",
    );
  });

  it("classifies unknown native worker outcomes and stops without blind retry", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    const storage = createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 });
    const auth = await makePrivateAuthority();

    const workerErr = new SqliteWorkerError("worker pipe dropped mid-commit", "outcome-unknown");
    expect(isUnknownStorageOutcomeError(workerErr)).toBe(true);
    expect(isUnknownStorageOutcomeError(new Error("wrapped", { cause: workerErr }))).toBe(true);
    expect(isUnknownStorageOutcomeError(new Error("ordinary failure"))).toBe(false);

    const staged = await storage.stageTextChunks(auth, {
      generation: "op-unknown",
      kind: "private-text",
      text: "uncertain write",
      createdAtMs: 1_700_000_000_000,
    });
    const observed = await storage.observeManifest(auth);

    host.onBeforeCompareAndApply(async () => {
      throw workerErr;
    });

    const manifest: PrivateNotebookManifest = {
      schemaVersion: 1,
      notebookKey: auth.notebookKey,
      scope: "private",
      ownerProfileId: ALEX_ID,
      epoch: 1,
      revision: 1,
      manifestSeq: 1,
      contentHash: staged.contentHash,
      textBytes: staged.textBytes,
      headChunks: staged.chunks,
      updatedAtMs: 1_700_000_000_000,
      createdAtMs: 1_700_000_000_000,
      lastHistorySampleAtMs: 1_700_000_000_000,
      pendingHistorySubmitters: [],
      historyRoots: [],
      editorLedgers: {},
      accountedBytes: 1024,
    };

    const err = await expectNotebookError(
      storage.compareAndPublishManifest(auth, observed.comparison, manifest),
      "STORAGE_OUTCOME_UNKNOWN",
    );
    expect(err.retryable).toBe(false);
    // Must not blind-retry compareAndApply!
    expect(host.stats.compareAndApplyCalls).toBe(1);
    // Staged chunks must remain untouched when outcome is unknown.
    expect(host.listKeysRaw("notebook-chunks")).toEqual(staged.chunks.map((c) => c.key));
  });
});
