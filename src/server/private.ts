import {
  DEFAULT_PAGE_ID,
  HISTORY_MAX_PREVIOUS_ENTRIES,
  HISTORY_RETENTION_DAYS,
  HISTORY_RETENTION_MS,
  HISTORY_SAMPLE_INTERVAL_MS,
  INITIAL_NOTEBOOK_EPOCH,
  NOTEBOOK_TEXT_MAX_BYTES,
  NotebookError,
  SHA256_HEX_PATTERN,
  TEXT_WIRE_ENCODING,
  assertSerializedRpcValueWithinBudget,
  decodeUtf8TextBase64,
  encodeUtf8TextBase64,
  sanitizeExportFilenameSlug,
  serializedJsonByteLength,
  sha256Utf8Hex,
  validateNotebookText,
  type CommittedReceipt,
  type HistoryEntrySummary,
  type PrivateConflictSnapshot,
  type PrivateExportParams,
  type PrivateExportResult,
  type PrivateGetParams,
  type PrivateGetResult,
  type PrivateHistoryGetParams,
  type PrivateHistoryGetResult,
  type PrivateHistoryListParams,
  type PrivateHistoryListResult,
  type PrivateRestoreParams,
  type PrivateRestoreResult,
  type PrivateSaveParams,
  type PrivateSaveResult,
} from "../shared/protocol.js";
import type { NotebookAuthority } from "./authority.js";
import { createNotebookPagesService, type NotebookPagesService } from "./pages.js";
import type {
  ChunkRef,
  EditorReceiptLedger,
  NotebookStorage,
  PrivateNotebookManifest,
  StoredHistoryRoot,
} from "./storage.js";

const MAX_RECENT_RECEIPTS_PER_EDITOR = 16;
const MAX_TRACKED_EDITORS = 64;
const MAX_INDEX_CAS_RETRIES = 4;

export type PrivateNotebookServiceOptions = {
  storage: NotebookStorage;
  pages?: NotebookPagesService;
  now?: () => number;
};

export interface PrivateNotebookService {
  get(authority: NotebookAuthority, params?: PrivateGetParams): Promise<PrivateGetResult>;
  save(authority: NotebookAuthority, params: PrivateSaveParams): Promise<PrivateSaveResult>;
  listHistory(
    authority: NotebookAuthority,
    params?: PrivateHistoryListParams,
  ): Promise<PrivateHistoryListResult>;
  getHistory(
    authority: NotebookAuthority,
    params: PrivateHistoryGetParams,
  ): Promise<PrivateHistoryGetResult>;
  restore(
    authority: NotebookAuthority,
    params: PrivateRestoreParams,
  ): Promise<PrivateRestoreResult>;
  exportText(
    authority: NotebookAuthority,
    params?: PrivateExportParams,
  ): Promise<PrivateExportResult>;
}

function assertPrivateAuthority(authority: NotebookAuthority): string {
  if (authority.scope !== "private" || !authority.ownerProfileId) {
    throw new NotebookError("FORBIDDEN", "Private notebook authority is required");
  }
  return authority.ownerProfileId;
}

function isValidChunkRef(ref: unknown): ref is ChunkRef {
  if (typeof ref !== "object" || ref === null) {
    return false;
  }
  const r = ref as Record<string, unknown>;
  return (
    typeof r.key === "string" &&
    r.key.length > 0 &&
    typeof r.partIndex === "number" &&
    Number.isSafeInteger(r.partIndex) &&
    r.partIndex >= 0 &&
    typeof r.partCount === "number" &&
    Number.isSafeInteger(r.partCount) &&
    r.partCount >= 1 &&
    typeof r.partByteLength === "number" &&
    Number.isSafeInteger(r.partByteLength) &&
    r.partByteLength >= 0 &&
    typeof r.partSha256 === "string" &&
    SHA256_HEX_PATTERN.test(r.partSha256) &&
    typeof r.storedJsonBytes === "number" &&
    Number.isSafeInteger(r.storedJsonBytes) &&
    r.storedJsonBytes >= 0
  );
}

function validatePrivateManifest(
  manifest: PrivateNotebookManifest | undefined,
  authority: NotebookAuthority,
): PrivateNotebookManifest {
  const ownerProfileId = assertPrivateAuthority(authority);
  if (
    !manifest ||
    manifest.schemaVersion !== 1 ||
    manifest.scope !== "private" ||
    manifest.notebookKey !== authority.notebookKey ||
    manifest.ownerProfileId !== ownerProfileId ||
    !Number.isSafeInteger(manifest.epoch) ||
    manifest.epoch < 1 ||
    !Number.isSafeInteger(manifest.revision) ||
    manifest.revision < 0 ||
    !Number.isSafeInteger(manifest.manifestSeq) ||
    manifest.manifestSeq < 1 ||
    !Number.isSafeInteger(manifest.textBytes) ||
    manifest.textBytes < 0 ||
    manifest.textBytes > NOTEBOOK_TEXT_MAX_BYTES ||
    typeof manifest.createdAtMs !== "number" ||
    typeof manifest.updatedAtMs !== "number" ||
    !SHA256_HEX_PATTERN.test(manifest.contentHash) ||
    !Array.isArray(manifest.headChunks) ||
    manifest.headChunks.length === 0 ||
    !manifest.headChunks.every(isValidChunkRef) ||
    !Array.isArray(manifest.historyRoots) ||
    typeof manifest.editorLedgers !== "object" ||
    manifest.editorLedgers === null
  ) {
    throw new NotebookError("STORAGE_CORRUPT", "Stored private notebook manifest is corrupt", {
      details: { notebookKey: authority.notebookKey },
    });
  }
  return manifest;
}

function collectReferencedChunkMap(
  headChunks: readonly ChunkRef[],
  historyRoots: readonly StoredHistoryRoot[],
): Map<string, number> {
  const referenced = new Map<string, number>();
  for (const ref of headChunks) {
    referenced.set(ref.key, ref.storedJsonBytes);
  }
  for (const root of historyRoots) {
    for (const ref of root.chunks) {
      referenced.set(ref.key, ref.storedJsonBytes);
    }
  }
  return referenced;
}

function computeAccountedBytes(
  manifestWithoutAccounted: Omit<PrivateNotebookManifest, "accountedBytes">,
): number {
  const referencedChunks = collectReferencedChunkMap(
    manifestWithoutAccounted.headChunks,
    manifestWithoutAccounted.historyRoots,
  );
  let chunkBytes = 0;
  for (const size of referencedChunks.values()) {
    chunkBytes += size;
  }
  const preliminary: PrivateNotebookManifest = {
    ...manifestWithoutAccounted,
    accountedBytes: chunkBytes,
  };
  const manifestBytes = serializedJsonByteLength(preliminary);
  return manifestBytes + chunkBytes;
}

function findCommittedOperation(
  manifest: PrivateNotebookManifest,
  operationId: string,
): CommittedReceipt | undefined {
  for (const ledger of Object.values(manifest.editorLedgers)) {
    for (const receipt of ledger.recentReceipts) {
      if (receipt.operationId === operationId) {
        return receipt;
      }
    }
    if (ledger.lastOperationId === operationId) {
      return {
        notebookKey: manifest.notebookKey,
        scope: "private",
        operationId: ledger.lastOperationId,
        contentHash: ledger.lastContentHash,
        editorId: ledger.editorId,
        editorSeq: ledger.lastAckSeq,
        epoch: ledger.lastEpoch,
        revision: ledger.lastRevision,
        manifestSeq: ledger.lastManifestSeq,
        committedAtMs: ledger.lastCommittedAtMs,
        submitterProfileId: ledger.lastSubmitterProfileId,
      };
    }
  }
  return undefined;
}

function matchExistingOperationOrThrow(
  existing: CommittedReceipt,
  expected: {
    editorId: string;
    editorSeq: number;
    epoch: number;
    contentHash: string;
    submitterProfileId: string;
  },
): CommittedReceipt {
  if (
    existing.editorId !== expected.editorId ||
    existing.editorSeq !== expected.editorSeq ||
    existing.epoch !== expected.epoch ||
    existing.contentHash !== expected.contentHash ||
    existing.submitterProfileId !== expected.submitterProfileId
  ) {
    throw new NotebookError(
      "HASH_MISMATCH",
      "Operation ID was already committed with different content or sequence metadata",
      {
        details: {
          operationId: existing.operationId,
        },
      },
    );
  }
  return existing;
}

function validateEditorSequence(
  manifest: PrivateNotebookManifest,
  editorId: string,
  editorSeq: number,
): void {
  const ledger = Object.hasOwn(manifest.editorLedgers, editorId)
    ? manifest.editorLedgers[editorId]
    : undefined;
  const lastAckSeq = ledger?.lastAckSeq ?? 0;
  const expectedNextSeq = lastAckSeq + 1;
  if (editorSeq > expectedNextSeq) {
    throw new NotebookError(
      "SEQUENCE_GAP",
      `Editor sequence gap: expected ${expectedNextSeq}, received ${editorSeq}`,
      {
        details: {
          editorId,
          expectedNextSeq,
          receivedSeq: editorSeq,
        },
      },
    );
  }
  if (editorSeq < expectedNextSeq) {
    throw new NotebookError(
      "SEQUENCE_CONFLICT",
      `Stale editor sequence ${editorSeq}; highest acknowledged sequence is ${lastAckSeq}`,
      {
        details: {
          editorId,
          lastAckSeq,
          receivedSeq: editorSeq,
        },
      },
    );
  }
}

function updateEditorLedgers(
  current: Readonly<Record<string, EditorReceiptLedger>>,
  receipt: CommittedReceipt,
): Record<string, EditorReceiptLedger> {
  const next: Record<string, EditorReceiptLedger> = { ...current };
  const prev = Object.hasOwn(next, receipt.editorId) ? next[receipt.editorId] : undefined;
  const recentReceipts = [...(prev?.recentReceipts ?? []), receipt].slice(
    -MAX_RECENT_RECEIPTS_PER_EDITOR,
  );

  next[receipt.editorId] = {
    editorId: receipt.editorId,
    lastAckSeq: receipt.editorSeq,
    lastOperationId: receipt.operationId,
    lastContentHash: receipt.contentHash,
    lastEpoch: receipt.epoch,
    lastRevision: receipt.revision,
    lastManifestSeq: receipt.manifestSeq,
    lastCommittedAtMs: receipt.committedAtMs,
    lastSubmitterProfileId: receipt.submitterProfileId,
    recentReceipts,
  };

  const editorIds = Object.keys(next);
  if (editorIds.length > MAX_TRACKED_EDITORS) {
    editorIds.sort((a, b) => (next[a]!.lastCommittedAtMs - next[b]!.lastCommittedAtMs));
    for (const staleId of editorIds.slice(0, editorIds.length - MAX_TRACKED_EDITORS)) {
      if (staleId !== receipt.editorId) {
        delete next[staleId];
      }
    }
  }
  return next;
}

function toHistorySummary(root: StoredHistoryRoot): HistoryEntrySummary {
  return {
    historyId: root.historyId,
    revision: root.revision,
    manifestSeq: root.manifestSeq,
    contentHash: root.contentHash,
    textBytes: root.textBytes,
    createdAtMs: root.createdAtMs,
    submitterProfileIds: root.submitterProfileIds,
    reason: root.reason,
    ...(root.restoredFromHistoryId !== undefined
      ? { restoredFromHistoryId: root.restoredFromHistoryId }
      : {}),
  };
}

function pruneHistoryRoots(
  roots: readonly StoredHistoryRoot[],
  nowMs: number,
): StoredHistoryRoot[] {
  const cutoffMs = nowMs - HISTORY_RETENTION_MS;
  const withinWindow = roots.filter((entry) => {
    const retentionClockMs =
      entry.supersededAtMs !== undefined ? entry.supersededAtMs : entry.createdAtMs;
    return retentionClockMs >= cutoffMs;
  });
  // Retain current (if present as the newest unsuperseded entry) plus up to 50 earlier entries.
  const hasCurrentEntry = withinWindow.length > 0 && withinWindow[0]!.supersededAtMs === undefined;
  const maxEntries = hasCurrentEntry
    ? HISTORY_MAX_PREVIOUS_ENTRIES + 1
    : HISTORY_MAX_PREVIOUS_ENTRIES;
  return withinWindow.slice(0, maxEntries);
}

function makeBoundedHistoryId(manifestSeq: number, suffix: string): string {
  const prefix = `h-${manifestSeq}-`;
  const maxSuffix = Math.max(1, 128 - prefix.length);
  return `${prefix}${suffix.slice(0, maxSuffix)}`;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

export function createPrivateNotebookService(
  options: PrivateNotebookServiceOptions,
): PrivateNotebookService {
  const { storage } = options;
  const now = options.now ?? (() => Date.now());
  const pages = options.pages ?? createNotebookPagesService({ storage, now });

  async function buildConflictSnapshot(
    authority: NotebookAuthority,
    manifest: PrivateNotebookManifest,
  ): Promise<PrivateConflictSnapshot> {
    const currentText = await storage.readVerifiedTextChunks(authority, {
      chunks: manifest.headChunks,
      expectedTextBytes: manifest.textBytes,
      expectedContentHash: manifest.contentHash,
    });
    const snapshot: PrivateConflictSnapshot = {
      notebookKey: manifest.notebookKey,
      epoch: manifest.epoch,
      currentRevision: manifest.revision,
      currentManifestSeq: manifest.manifestSeq,
      currentContentHash: manifest.contentHash,
      textEncoding: TEXT_WIRE_ENCODING,
      currentTextBase64: encodeUtf8TextBase64(currentText),
      currentTextBytes: manifest.textBytes,
      updatedAtMs: manifest.updatedAtMs,
    };
    assertSerializedRpcValueWithinBudget(snapshot, "private.conflict");
    return snapshot;
  }

  async function ensureInitializedLocked(
    authority: NotebookAuthority,
  ): Promise<{ manifest: PrivateNotebookManifest; created: boolean; pageTitle?: string }> {
    const ownerProfileId = assertPrivateAuthority(authority);
    for (let attempt = 0; attempt < MAX_INDEX_CAS_RETRIES; attempt += 1) {
      const { pageMeta, condition } = await pages.assertPageActiveWithCondition(authority);
      const existing = await storage.lookupManifest(authority);
      if (existing !== undefined) {
        return {
          manifest: validatePrivateManifest(existing, authority),
          created: false,
          ...(pageMeta?.title !== undefined ? { pageTitle: pageMeta.title } : {}),
        };
      }

      const obs = await storage.observeManifest(authority);
      if (obs.value !== undefined) {
        return {
          manifest: validatePrivateManifest(obs.value, authority),
          created: false,
          ...(pageMeta?.title !== undefined ? { pageTitle: pageMeta.title } : {}),
        };
      }

      const nowMs = now();
      const staged = await storage.stageTextChunks(authority, {
        generation: "init-v1",
        kind: "private-text",
        text: "",
        createdAtMs: nowMs,
      });

      const baseManifest: Omit<PrivateNotebookManifest, "accountedBytes"> = {
        schemaVersion: 1,
        notebookKey: authority.notebookKey,
        scope: "private",
        ownerProfileId,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        revision: 0,
        manifestSeq: 1,
        contentHash: staged.contentHash,
        textBytes: staged.textBytes,
        headChunks: staged.chunks,
        updatedAtMs: nowMs,
        createdAtMs: nowMs,
        lastHistorySampleAtMs: 0,
        pendingHistorySubmitters: [],
        historyRoots: [],
        editorLedgers: {},
      };
      const initialManifest: PrivateNotebookManifest = {
        ...baseManifest,
        accountedBytes: computeAccountedBytes(baseManifest),
      };

      authority.assertCurrent();
      const publishResult = await storage.compareAndPublishManifest(
        authority,
        obs.comparison,
        initialManifest,
        [condition],
      );

      if (publishResult.status === "applied") {
        return {
          manifest: initialManifest,
          created: true,
          ...(pageMeta?.title !== undefined ? { pageTitle: pageMeta.title } : {}),
        };
      }
      if (publishResult.status === "conflict") {
        // Re-check page index first: if page was deleted concurrently, clean staged chunks & reject!
        try {
          await pages.assertPageActiveWithCondition(authority);
        } catch (err) {
          await storage.deleteUnreferencedChunks(
            authority,
            staged.chunks.map((c) => c.key),
          );
          throw err;
        }
        if (publishResult.current.value !== undefined) {
          return {
            manifest: validatePrivateManifest(publishResult.current.value, authority),
            created: false,
            ...(pageMeta?.title !== undefined ? { pageTitle: pageMeta.title } : {}),
          };
        }
        // Page index changed (e.g. another page created/renamed), retry with fresh index condition.
        continue;
      }
      const reread = await storage.lookupManifest(authority);
      return {
        manifest: validatePrivateManifest(reread, authority),
        created: false,
        ...(pageMeta?.title !== undefined ? { pageTitle: pageMeta.title } : {}),
      };
    }

    throw new NotebookError(
      "CONFLICT",
      "Notebook initialization experienced concurrent metadata contention; retry shortly",
      { retryable: true },
    );
  }

  async function commitRevisionLocked(
    authority: NotebookAuthority,
    input: {
      epoch: number;
      baseRevision: number;
      text: string;
      contentHash: string;
      operationId: string;
      editorId: string;
      editorSeq: number;
      forceHistoryEntry: boolean;
      restoredFromHistoryId?: string;
    },
  ): Promise<
    | { status: "committed"; receipt: CommittedReceipt; replayed: boolean }
    | { status: "conflict"; conflict: PrivateConflictSnapshot }
  > {
    const ownerProfileId = assertPrivateAuthority(authority);
    await ensureInitializedLocked(authority);

    for (let attempt = 0; attempt < MAX_INDEX_CAS_RETRIES; attempt += 1) {
      const { condition } = await pages.assertPageActiveWithCondition(authority);
      const obs = await storage.observeManifest(authority);
      const currentManifest = validatePrivateManifest(obs.value, authority);

      // 1. Exact idempotent retry check BEFORE baseRevision check so retries after lost ack succeed.
      const existingOp = findCommittedOperation(currentManifest, input.operationId);
      if (existingOp !== undefined) {
        const matched = matchExistingOperationOrThrow(existingOp, {
          editorId: input.editorId,
          editorSeq: input.editorSeq,
          epoch: input.epoch,
          contentHash: input.contentHash,
          submitterProfileId: ownerProfileId,
        });
        await authority.revalidate();
        return { status: "committed", receipt: matched, replayed: true };
      }

      // 2. Epoch check
      if (input.epoch !== currentManifest.epoch) {
        throw new NotebookError(
          "EPOCH_MISMATCH",
          `Notebook epoch mismatch: expected ${currentManifest.epoch}, received ${input.epoch}`,
          {
            details: {
              expectedEpoch: currentManifest.epoch,
              receivedEpoch: input.epoch,
            },
          },
        );
      }

      // 3. Strict per-editor sequence discipline
      validateEditorSequence(currentManifest, input.editorId, input.editorSeq);

      // 4. Current-head CAS revision check (non-destructive conflict)
      if (input.baseRevision !== currentManifest.revision) {
        const conflict = await buildConflictSnapshot(authority, currentManifest);
        await authority.revalidate();
        return { status: "conflict", conflict };
      }

      // 5. Stage immutable text chunks BEFORE publishing manifest
      const nowMs = now();
      const staged = await storage.stageTextChunks(authority, {
        generation: input.operationId,
        kind: "private-text",
        text: input.text,
        createdAtMs: nowMs,
      });

      const nextRevision = currentManifest.revision + 1;
      const nextManifestSeq = currentManifest.manifestSeq + 1;
      const receipt: CommittedReceipt = {
        notebookKey: authority.notebookKey,
        scope: "private",
        operationId: input.operationId,
        contentHash: staged.contentHash,
        editorId: input.editorId,
        editorSeq: input.editorSeq,
        epoch: currentManifest.epoch,
        revision: nextRevision,
        manifestSeq: nextManifestSeq,
        committedAtMs: nowMs,
        submitterProfileId: ownerProfileId,
      };

      const textChanged = staged.contentHash !== currentManifest.contentHash;

      // Stamp supersededAtMs on an existing history root representing the prior live head
      // so 30-day retention measures time since a version stopped being the live document.
      const stampedHistoryRoots: StoredHistoryRoot[] = currentManifest.historyRoots.map((root) => {
        if (root.revision === currentManifest.revision && root.supersededAtMs === undefined) {
          return {
            ...root,
            supersededAtMs: nowMs,
          };
        }
        return root;
      });

      const hasUnsampledPriorHead =
        currentManifest.revision > 0 &&
        !stampedHistoryRoots.some((root) => root.revision === currentManifest.revision);

      const sampleDue =
        textChanged &&
        (stampedHistoryRoots.length === 0 ||
          nowMs - currentManifest.lastHistorySampleAtMs >= HISTORY_SAMPLE_INTERVAL_MS);

      let candidateHistoryRoots: StoredHistoryRoot[] = stampedHistoryRoots;
      let nextLastSampleAtMs = currentManifest.lastHistorySampleAtMs;
      let nextPendingSubmitters = textChanged
        ? uniqueStrings([...currentManifest.pendingHistorySubmitters, ownerProfileId])
        : [...currentManifest.pendingHistorySubmitters];

      const buildPriorHeadSnapshot = (): StoredHistoryRoot => ({
        historyId: makeBoundedHistoryId(
          currentManifest.manifestSeq,
          `rev${currentManifest.revision}`,
        ),
        revision: currentManifest.revision,
        manifestSeq: currentManifest.manifestSeq,
        contentHash: currentManifest.contentHash,
        textBytes: currentManifest.textBytes,
        createdAtMs: currentManifest.updatedAtMs,
        supersededAtMs: nowMs,
        submitterProfileIds:
          currentManifest.pendingHistorySubmitters.length > 0
            ? currentManifest.pendingHistorySubmitters
            : [ownerProfileId],
        reason: "sampled",
        chunks: currentManifest.headChunks,
      });

      if (input.forceHistoryEntry) {
        // Deliberate restore: preserve the head being replaced if unsampled, and record the restore.
        const prepended: StoredHistoryRoot[] = [
          {
            historyId: makeBoundedHistoryId(nextManifestSeq, input.operationId),
            revision: nextRevision,
            manifestSeq: nextManifestSeq,
            contentHash: staged.contentHash,
            textBytes: staged.textBytes,
            createdAtMs: nowMs,
            submitterProfileIds: [ownerProfileId],
            reason: "restore",
            ...(input.restoredFromHistoryId !== undefined
              ? { restoredFromHistoryId: input.restoredFromHistoryId }
              : {}),
            chunks: staged.chunks,
          },
        ];
        if (hasUnsampledPriorHead) {
          prepended.push(buildPriorHeadSnapshot());
        }
        candidateHistoryRoots = [...prepended, ...stampedHistoryRoots];
        nextPendingSubmitters = [];
      } else if (sampleDue) {
        if (hasUnsampledPriorHead) {
          // Capture the settled prior head being superseded (reusing its existing immutable chunks)
          // so one autosave after an idle gap never destroys the previous live text.
          candidateHistoryRoots = [buildPriorHeadSnapshot(), ...stampedHistoryRoots];
          nextPendingSubmitters = [ownerProfileId];
        } else {
          // First non-empty save or prior head was already recorded: sample the incoming revision.
          candidateHistoryRoots = [
            {
              historyId: makeBoundedHistoryId(nextManifestSeq, input.operationId),
              revision: nextRevision,
              manifestSeq: nextManifestSeq,
              contentHash: staged.contentHash,
              textBytes: staged.textBytes,
              createdAtMs: nowMs,
              submitterProfileIds: [ownerProfileId],
              reason: "sampled",
              chunks: staged.chunks,
            },
            ...stampedHistoryRoots,
          ];
          nextPendingSubmitters = [];
        }
        nextLastSampleAtMs = nowMs;
      }

      const nextHistoryRoots = pruneHistoryRoots(candidateHistoryRoots, nowMs);

      const nextLedgers = updateEditorLedgers(currentManifest.editorLedgers, receipt);
      const candidateBase: Omit<PrivateNotebookManifest, "accountedBytes"> = {
        schemaVersion: 1,
        notebookKey: authority.notebookKey,
        scope: "private",
        ownerProfileId,
        epoch: currentManifest.epoch,
        revision: nextRevision,
        manifestSeq: nextManifestSeq,
        contentHash: staged.contentHash,
        textBytes: staged.textBytes,
        headChunks: staged.chunks,
        updatedAtMs: nowMs,
        createdAtMs: currentManifest.createdAtMs,
        lastHistorySampleAtMs: nextLastSampleAtMs,
        pendingHistorySubmitters: nextPendingSubmitters,
        historyRoots: nextHistoryRoots,
        editorLedgers: nextLedgers,
      };

      const accountedBytes = computeAccountedBytes(candidateBase);
      const usableBudgetBytes = storage.totalBudgetBytes - storage.budgetHeadroomBytes;
      const oldReferenced = collectReferencedChunkMap(
        currentManifest.headChunks,
        currentManifest.historyRoots,
      );

      if (accountedBytes > usableBudgetBytes) {
        const newlyStagedOrphans = staged.chunks
          .map((c) => c.key)
          .filter((key) => !oldReferenced.has(key));
        await storage.deleteUnreferencedChunks(authority, newlyStagedOrphans);
        throw new NotebookError(
          "BUDGET_EXCEEDED",
          `Notebook storage budget exceeded (${accountedBytes} bytes > ${usableBudgetBytes} usable bytes; headroom reserved)`,
          {
            details: {
              accountedBytes,
              usableBudgetBytes,
              totalBudgetBytes: storage.totalBudgetBytes,
              budgetHeadroomBytes: storage.budgetHeadroomBytes,
            },
          },
        );
      }

      const nextManifest: PrivateNotebookManifest = {
        ...candidateBase,
        accountedBytes,
      };

      // Recheck live authority immediately before atomic manifest publication.
      authority.assertCurrent();
      const publishResult = await storage.compareAndPublishManifest(
        authority,
        obs.comparison,
        nextManifest,
        [condition],
      );

      if (publishResult.status === "conflict") {
        // First check whether the page was deleted concurrently: never resurrect deleted pages!
        try {
          await pages.assertPageActiveWithCondition(authority);
        } catch (err) {
          const orphanKeys = staged.chunks
            .map((c) => c.key)
            .filter((key) => !oldReferenced.has(key));
          await storage.deleteUnreferencedChunks(authority, orphanKeys);
          throw err;
        }

        if (publishResult.current.value === undefined) {
          const orphanKeys = staged.chunks
            .map((c) => c.key)
            .filter((key) => !oldReferenced.has(key));
          await storage.deleteUnreferencedChunks(authority, orphanKeys);
          throw new NotebookError("PAGE_DELETED", "This notebook page was deleted", {
            details: { pageId: authority.pageId, deleted: true },
          });
        }

        const competingManifest = validatePrivateManifest(publishResult.current.value, authority);
        // If manifest did not change (only unrelated page index metadata changed), retry with fresh index condition!
        if (competingManifest.manifestSeq === currentManifest.manifestSeq) {
          continue;
        }

        const competingRefs = collectReferencedChunkMap(
          competingManifest.headChunks,
          competingManifest.historyRoots,
        );
        const orphanKeys = staged.chunks
          .map((c) => c.key)
          .filter((key) => !competingRefs.has(key));
        await storage.deleteUnreferencedChunks(authority, orphanKeys);

        // Check if an identical concurrent retry already committed our exact operationId.
        const racedOp = findCommittedOperation(competingManifest, input.operationId);
        if (racedOp !== undefined) {
          const matched = matchExistingOperationOrThrow(racedOp, {
            editorId: input.editorId,
            editorSeq: input.editorSeq,
            epoch: input.epoch,
            contentHash: input.contentHash,
            submitterProfileId: ownerProfileId,
          });
          await authority.revalidate();
          return { status: "committed", receipt: matched, replayed: true };
        }

        const conflict = await buildConflictSnapshot(authority, competingManifest);
        await authority.revalidate();
        return { status: "conflict", conflict };
      }

      // Confirmed manifest publication: safely garbage-collect chunks no longer referenced.
      const nextReferenced = collectReferencedChunkMap(
        nextManifest.headChunks,
        nextManifest.historyRoots,
      );
      const obsoleteKeys: string[] = [];
      for (const oldKey of oldReferenced.keys()) {
        if (!nextReferenced.has(oldKey)) {
          obsoleteKeys.push(oldKey);
        }
      }
      await storage.deleteUnreferencedChunks(authority, obsoleteKeys);

      // Recheck authority before disclosing committed receipt.
      await authority.revalidate();
      return { status: "committed", receipt, replayed: false };
    }

    throw new NotebookError(
      "CONFLICT",
      "Notebook save experienced concurrent metadata contention; retry with the same operationId",
      { retryable: true },
    );
  }

  return {
    async get(authority: NotebookAuthority, _params?: PrivateGetParams): Promise<PrivateGetResult> {
      assertPrivateAuthority(authority);
      await authority.revalidate();

      return storage.withNotebookLock(authority.notebookKey, async () => {
        const { manifest, created } = await ensureInitializedLocked(authority);
        const text = await storage.readVerifiedTextChunks(authority, {
          chunks: manifest.headChunks,
          expectedTextBytes: manifest.textBytes,
          expectedContentHash: manifest.contentHash,
        });
        await authority.revalidate();
        const result: PrivateGetResult = {
          notebookKey: manifest.notebookKey,
          scope: "private",
          epoch: manifest.epoch,
          revision: manifest.revision,
          manifestSeq: manifest.manifestSeq,
          textEncoding: TEXT_WIRE_ENCODING,
          textBase64: encodeUtf8TextBase64(text),
          textBytes: manifest.textBytes,
          contentHash: manifest.contentHash,
          updatedAtMs: manifest.updatedAtMs,
          created,
        };
        assertSerializedRpcValueWithinBudget(result, "notebook.private.get result");
        return result;
      });
    },

    async save(authority: NotebookAuthority, params: PrivateSaveParams): Promise<PrivateSaveResult> {
      assertPrivateAuthority(authority);
      const { text } =
        params.textBase64 !== undefined
          ? decodeUtf8TextBase64(params.textBase64, { field: "textBase64" })
          : validateNotebookText(params.text);
      const actualHash = sha256Utf8Hex(text);
      if (actualHash !== params.contentHash) {
        throw new NotebookError(
          "HASH_MISMATCH",
          "Submitted contentHash does not match UTF-8 text digest",
        );
      }

      await authority.revalidate();
      return storage.withNotebookLock(authority.notebookKey, async () =>
        commitRevisionLocked(authority, {
          epoch: params.epoch,
          baseRevision: params.baseRevision,
          text,
          contentHash: params.contentHash,
          operationId: params.operationId,
          editorId: params.editorId,
          editorSeq: params.editorSeq,
          forceHistoryEntry: false,
        }),
      );
    },

    async listHistory(
      authority: NotebookAuthority,
      params?: PrivateHistoryListParams,
    ): Promise<PrivateHistoryListResult> {
      assertPrivateAuthority(authority);
      await authority.revalidate();

      return storage.withNotebookLock(authority.notebookKey, async () => {
        const { manifest } = await ensureInitializedLocked(authority);
        const limit = params?.limit ?? HISTORY_MAX_PREVIOUS_ENTRIES + 1;
        const entries = manifest.historyRoots.slice(0, limit).map(toHistorySummary);
        await authority.revalidate();
        return {
          notebookKey: manifest.notebookKey,
          epoch: manifest.epoch,
          currentRevision: manifest.revision,
          entries,
          retentionPolicy: {
            maxPreviousEntries: HISTORY_MAX_PREVIOUS_ENTRIES,
            retentionDays: HISTORY_RETENTION_DAYS,
            sampleIntervalMs: HISTORY_SAMPLE_INTERVAL_MS,
          },
        };
      });
    },

    async getHistory(
      authority: NotebookAuthority,
      params: PrivateHistoryGetParams,
    ): Promise<PrivateHistoryGetResult> {
      assertPrivateAuthority(authority);
      await authority.revalidate();

      return storage.withNotebookLock(authority.notebookKey, async () => {
        const { manifest } = await ensureInitializedLocked(authority);
        const target = manifest.historyRoots.find((entry) => entry.historyId === params.historyId);
        if (!target) {
          throw new NotebookError("NOT_FOUND", "Requested history entry was not found");
        }
        const text = await storage.readVerifiedTextChunks(authority, {
          chunks: target.chunks,
          expectedTextBytes: target.textBytes,
          expectedContentHash: target.contentHash,
        });
        await authority.revalidate();
        const result: PrivateHistoryGetResult = {
          notebookKey: manifest.notebookKey,
          epoch: manifest.epoch,
          entry: toHistorySummary(target),
          textEncoding: TEXT_WIRE_ENCODING,
          textBase64: encodeUtf8TextBase64(text),
          textBytes: target.textBytes,
          contentHash: target.contentHash,
        };
        assertSerializedRpcValueWithinBudget(result, "notebook.private.history.get result");
        return result;
      });
    },

    async restore(
      authority: NotebookAuthority,
      params: PrivateRestoreParams,
    ): Promise<PrivateRestoreResult> {
      const ownerProfileId = assertPrivateAuthority(authority);
      await authority.revalidate();

      return storage.withNotebookLock(authority.notebookKey, async () => {
        const { manifest } = await ensureInitializedLocked(authority);

        // Exact retry of already-committed restore operation returns its receipt idempotently.
        const existingOp = findCommittedOperation(manifest, params.operationId);
        if (existingOp !== undefined) {
          const matched = matchExistingOperationOrThrow(existingOp, {
            editorId: params.editorId,
            editorSeq: params.editorSeq,
            epoch: params.epoch,
            contentHash: params.expectedPreviewHash,
            submitterProfileId: ownerProfileId,
          });
          await authority.revalidate();
          return {
            status: "committed",
            receipt: matched,
            replayed: true,
            restoredFromHistoryId: params.historyId,
          };
        }

        const target = manifest.historyRoots.find((entry) => entry.historyId === params.historyId);
        if (!target) {
          throw new NotebookError("NOT_FOUND", "Requested history entry was not found");
        }
        if (target.contentHash !== params.expectedPreviewHash) {
          throw new NotebookError(
            "HASH_MISMATCH",
            "History preview digest does not match selected history entry",
          );
        }

        const restoredText = await storage.readVerifiedTextChunks(authority, {
          chunks: target.chunks,
          expectedTextBytes: target.textBytes,
          expectedContentHash: target.contentHash,
        });

        const result = await commitRevisionLocked(authority, {
          epoch: params.epoch,
          baseRevision: params.baseRevision,
          text: restoredText,
          contentHash: target.contentHash,
          operationId: params.operationId,
          editorId: params.editorId,
          editorSeq: params.editorSeq,
          forceHistoryEntry: true,
          restoredFromHistoryId: target.historyId,
        });

        if (result.status === "conflict") {
          return result;
        }
        return {
          status: "committed",
          receipt: result.receipt,
          replayed: result.replayed,
          restoredFromHistoryId: target.historyId,
        };
      });
    },

    async exportText(
      authority: NotebookAuthority,
      _params?: PrivateExportParams,
    ): Promise<PrivateExportResult> {
      assertPrivateAuthority(authority);
      await authority.revalidate();

      return storage.withNotebookLock(authority.notebookKey, async () => {
        const { manifest, pageTitle } = await ensureInitializedLocked(authority);
        const text = await storage.readVerifiedTextChunks(authority, {
          chunks: manifest.headChunks,
          expectedTextBytes: manifest.textBytes,
          expectedContentHash: manifest.contentHash,
        });
        await authority.revalidate();
        const exportedAtMs = now();
        const prefix =
          authority.pageId === DEFAULT_PAGE_ID && (!pageTitle || pageTitle === "Main")
            ? "my-notebook"
            : sanitizeExportFilenameSlug(pageTitle, `my-notebook-${authority.pageId}`);
        const result: PrivateExportResult = {
          notebookKey: manifest.notebookKey,
          epoch: manifest.epoch,
          revision: manifest.revision,
          contentHash: manifest.contentHash,
          filename: `${prefix}-rev-${manifest.revision}.txt`,
          mimeType: "text/plain; charset=utf-8",
          textEncoding: TEXT_WIRE_ENCODING,
          textBase64: encodeUtf8TextBase64(text),
          textBytes: manifest.textBytes,
          exportedAtMs,
        };
        assertSerializedRpcValueWithinBudget(result, "notebook.private.export result");
        return result;
      });
    },
  };
}
