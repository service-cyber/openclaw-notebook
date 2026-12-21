import { createHash } from "node:crypto";
import { hasSqliteWorkerOutcomeUnknown } from "openclaw/plugin-sdk/sqlite-runtime";
import {
  KEYED_STORE_VALUE_MAX_BYTES,
  NOTEBOOK_BUDGET_HEADROOM_BYTES,
  NOTEBOOK_CHECKPOINT_CHUNK_MAX_BYTES,
  NOTEBOOK_TOTAL_BUDGET_BYTES,
  NotebookError,
  pageIndexKeyForRoot,
  serializedJsonByteLength,
  type CommittedReceipt,
  type HistoryEntryReason,
  type Ink,
  type NotebookPageMeta,
  type NotebookScope,
} from "../shared/protocol.js";
import type { NotebookAuthority, StoreActionAuthority } from "./authority.js";

export const MANIFEST_STORE_NAMESPACE = "notebook-manifests";
export const CHUNK_STORE_NAMESPACE = "notebook-chunks";
export const PAGE_INDEX_STORE_NAMESPACE = "notebook-page-indexes";
export const UNREAD_STORE_NAMESPACE = "notebook-unread";
export const TEAM_INK_STORE_NAMESPACE = "notebook-team-inks";
export const PAGE_INDEX_STORE_MAX_ENTRIES = 10_000;

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export type KeyedStoreCompareIntent<T> =
  | { operation: "update"; action: "set"; value: T; ttlMs?: number }
  | { operation: "update" | "delete"; action: "keep" }
  | { operation: "delete"; action: "delete" };

export type KeyedStoreObservation<T> = {
  value: T | undefined;
  comparison: string;
};

export type KeyedStoreCompareResult<T> =
  | { status: "applied" | "unchanged" }
  | { status: "conflict"; current: KeyedStoreObservation<T> };

export type KeyedStoreComparisonCondition = {
  namespace: string;
  key: string;
  comparison: string;
};

export type KeyedStoreEntry<T> = {
  key: string;
  value: T;
  createdAt: number;
  expiresAt?: number;
};

export type KeyedStoreKeyRange = {
  keyStartInclusive: string;
  keyEndExclusive: string;
  limit: number;
  order?: "asc" | "desc";
};

export type KeyedStoreLookupResult<T> =
  | { ok: true; value: T | undefined }
  | { ok: false; error: Error };

export type RetainedKeyedStoreV2<T> = {
  observe(key: string): Promise<KeyedStoreObservation<T>>;
  compareAndApply(
    key: string,
    comparison: string,
    intent: KeyedStoreCompareIntent<T>,
    options?: { conditions: readonly KeyedStoreComparisonCondition[] },
  ): Promise<KeyedStoreCompareResult<T>>;
  register(
    key: string,
    value: T,
    opts?: { ttlMs?: number; assertCurrent?: () => void },
  ): Promise<void>;
  registerIfAbsent(key: string, value: T, opts?: { ttlMs?: number }): Promise<boolean>;
  lookup(key: string): Promise<T | undefined>;
  lookupMany(keys: readonly string[]): Promise<Array<KeyedStoreLookupResult<T>>>;
  delete(key: string, opts?: { assertCurrent?: () => void; signal?: AbortSignal }): Promise<boolean>;
  entriesInKeyRange(range: KeyedStoreKeyRange): Promise<KeyedStoreEntry<T>[]>;
};

export type OpenKeyedStoreV2Options =
  | {
      namespace: string;
      retention: "retained";
    }
  | {
      namespace: string;
      retention?: "bounded";
      maxEntries: number;
      overflowPolicy?: "evict-oldest" | "reject-new";
      defaultTtlMs?: number;
    };

export type OpenRetainedKeyedStoreV2Fn = <T>(
  options: OpenKeyedStoreV2Options,
  authority?: StoreActionAuthority,
) => RetainedKeyedStoreV2<T>;

export type NotebookChunkKind =
  | "private-text"
  | "history-text"
  | "team-checkpoint"
  | "team-update";

export type NotebookChunkRecord = Readonly<{
  schemaVersion: 1;
  notebookKey: string;
  generation: string;
  kind: NotebookChunkKind;
  partIndex: number;
  partCount: number;
  encoding: "utf8-base64" | "binary-base64";
  data: string;
  partByteLength: number;
  partSha256: string;
  totalByteLength: number;
  totalSha256: string;
  createdAtMs: number;
}>;

export type ChunkRef = Readonly<{
  key: string;
  partIndex: number;
  partCount: number;
  partByteLength: number;
  partSha256: string;
  storedJsonBytes: number;
}>;

export type StoredHistoryRoot = Readonly<{
  historyId: string;
  revision: number;
  manifestSeq: number;
  contentHash: string;
  textBytes: number;
  createdAtMs: number;
  /** Server timestamp when this revision stopped being the live head; omitted while current. */
  supersededAtMs?: number;
  submitterProfileIds: readonly string[];
  reason: HistoryEntryReason;
  restoredFromHistoryId?: string;
  chunks: readonly ChunkRef[];
}>;

export type EditorReceiptLedger = Readonly<{
  editorId: string;
  lastAckSeq: number;
  lastOperationId: string;
  lastContentHash: string;
  lastEpoch: number;
  lastRevision: number;
  lastManifestSeq: number;
  lastCommittedAtMs: number;
  lastSubmitterProfileId: string;
  recentReceipts: readonly CommittedReceipt[];
}>;

export type PrivateNotebookManifest = Readonly<{
  schemaVersion: 1;
  notebookKey: string;
  scope: "private";
  ownerProfileId: string;
  epoch: number;
  revision: number;
  manifestSeq: number;
  contentHash: string;
  textBytes: number;
  headChunks: readonly ChunkRef[];
  updatedAtMs: number;
  createdAtMs: number;
  lastHistorySampleAtMs: number;
  pendingHistorySubmitters: readonly string[];
  historyRoots: readonly StoredHistoryRoot[];
  editorLedgers: Readonly<Record<string, EditorReceiptLedger>>;
  accountedBytes: number;
}>;

export type TeamRecoveryOpMeta = Readonly<{
  historyId: string;
  previewHash: string;
  appendedBlockHash: string;
  recoveredByDisplayName: string;
  recoveredAtMs: number;
  historyCreatedAtMs: number;
}>;

export type TeamEditorReceiptLedger = Readonly<{
  editorId: string;
  ownerProfileId: string;
  lastAckSeq: number;
  acknowledgedFloor: number;
  lastOperationId: string;
  lastContentHash: string;
  lastEpoch: number;
  lastRevision: number;
  lastManifestSeq: number;
  lastCommittedAtMs: number;
  lastSubmitterProfileId: string;
  recentReceipts: readonly CommittedReceipt[];
  recoveryMetaByOpId?: Readonly<Record<string, TeamRecoveryOpMeta>>;
}>;

export type TeamCheckpointRef = Readonly<{
  checkpointSeq: number;
  byteLength: number;
  sha256: string;
  createdAtMs: number;
  chunks: readonly ChunkRef[];
}>;

export type TeamJournalEntryRef = Readonly<{
  seq: number;
  operationId: string;
  editorId: string;
  editorSeq: number;
  submitterProfileId: string;
  updateSha256: string;
  byteLength: number;
  committedAtMs: number;
  chunks: readonly ChunkRef[];
  kind: "edit" | "recovery";
  recoveredFromHistoryId?: string;
}>;

export type TeamNotebookManifest = Readonly<{
  schemaVersion: 1;
  notebookKey: string;
  scope: "team";
  epoch: number;
  manifestSeq: number;
  committedSeq: number;
  checkpoint: TeamCheckpointRef | null;
  journal: readonly TeamJournalEntryRef[];
  textBytes: number;
  contentHash: string;
  checkpointBytesEstimate: number;
  updatedAtMs: number;
  createdAtMs: number;
  lastHistorySampleAtMs: number;
  pendingHistorySubmitters: readonly string[];
  historyRoots: readonly StoredHistoryRoot[];
  editorLedgers: Readonly<Record<string, TeamEditorReceiptLedger>>;
  clientIdOwners: Readonly<Record<string, string>>;
  /** Per-author highest committedSeq of content-changing mutations on this page (post-rollout). */
  authorHighWaterSeq?: Readonly<Record<string, number>>;
  /** Durable pre-rollout committedSeq baseline captured atomically before post-rollout writes. */
  unreadBaselineSeq?: number;
  accountedBytes: number;
}>;

export type UnreadPageSeenCursor = Readonly<{
  epoch: number;
  sequence: number;
  updatedAtMs: number;
}>;

export type TeamUnreadPersonRecord = Readonly<{
  schemaVersion: 1;
  rootNotebookKey: string;
  personProfileId: string;
  notificationsEnabled?: boolean;
  seenByPageId: Readonly<Record<string, UnreadPageSeenCursor>>;
  updatedAtMs: number;
}>;

export type TeamUnreadRolloutBaselineEntry = Readonly<{
  epoch: number;
  baselineSeq: number;
}>;

export type TeamUnreadRolloutBaselineRecord = Readonly<{
  schemaVersion: 1;
  rootNotebookKey: string;
  establishedAtMs: number;
  pageBaselines: Readonly<Record<string, TeamUnreadRolloutBaselineEntry>>;
}>;

export type TeamInkPreferencesRecord = Readonly<{
  schemaVersion: 1;
  rootNotebookKey: string;
  inksByProfileId: Readonly<Record<string, Ink>>;
  updatedAtMs: number;
}>;

export type DeletedPageTombstone = Readonly<{
  pageId: string;
  deletedAtMs: number;
  deletedByProfileId: string;
  operationId?: string;
}>;

export type PageOperationReceipt = Readonly<{
  operationId: string;
  kind: "create" | "rename" | "delete";
  pageId: string;
  title?: string;
  performedAtMs: number;
  actorProfileId: string;
}>;

export type NotebookPageIndex = Readonly<{
  schemaVersion: 1;
  scope: NotebookScope;
  rootNotebookKey: string;
  ownerProfileId?: string;
  indexSeq: number;
  updatedAtMs: number;
  pages: readonly NotebookPageMeta[];
  deletedPages: Readonly<Record<string, DeletedPageTombstone>>;
  recentOps: readonly PageOperationReceipt[];
}>;

export type NotebookStorageOptions = {
  openKeyedStoreV2: OpenRetainedKeyedStoreV2Fn | undefined;
  maxValueBytes?: number;
  maxChunkRawBytes?: number;
  totalBudgetBytes?: number;
  budgetHeadroomBytes?: number;
};

export interface NotebookStorage {
  readonly maxValueBytes: number;
  readonly maxChunkRawBytes: number;
  readonly totalBudgetBytes: number;
  readonly budgetHeadroomBytes: number;
  assertWithinValueCap(value: unknown, label: string): number;
  withNotebookLock<T>(notebookKey: string, task: () => Promise<T>): Promise<T>;
  observePageIndex(
    authority: NotebookAuthority,
  ): Promise<KeyedStoreObservation<NotebookPageIndex>>;
  lookupPageIndex(authority: NotebookAuthority): Promise<NotebookPageIndex | undefined>;
  lookupLegacyPageIndex(authority: NotebookAuthority): Promise<NotebookPageIndex | undefined>;
  compareAndPublishPageIndex(
    authority: NotebookAuthority,
    comparison: string,
    index: NotebookPageIndex,
  ): Promise<KeyedStoreCompareResult<NotebookPageIndex>>;
  observeManifest(
    authority: NotebookAuthority,
  ): Promise<KeyedStoreObservation<PrivateNotebookManifest>>;
  lookupManifest(authority: NotebookAuthority): Promise<PrivateNotebookManifest | undefined>;
  compareAndPublishManifest(
    authority: NotebookAuthority,
    comparison: string,
    manifest: PrivateNotebookManifest,
    conditions?: readonly KeyedStoreComparisonCondition[],
  ): Promise<KeyedStoreCompareResult<PrivateNotebookManifest>>;
  observeTeamManifest(
    authority: NotebookAuthority,
  ): Promise<KeyedStoreObservation<TeamNotebookManifest>>;
  lookupTeamManifest(authority: NotebookAuthority): Promise<TeamNotebookManifest | undefined>;
  compareAndPublishTeamManifest(
    authority: NotebookAuthority,
    comparison: string,
    manifest: TeamNotebookManifest,
    conditions?: readonly KeyedStoreComparisonCondition[],
  ): Promise<KeyedStoreCompareResult<TeamNotebookManifest>>;
  observeUnreadPersonRecord(
    authority: NotebookAuthority,
  ): Promise<KeyedStoreObservation<TeamUnreadPersonRecord>>;
  lookupUnreadPersonRecord(
    authority: NotebookAuthority,
  ): Promise<TeamUnreadPersonRecord | undefined>;
  compareAndPublishUnreadPersonRecord(
    authority: NotebookAuthority,
    comparison: string,
    record: TeamUnreadPersonRecord,
  ): Promise<KeyedStoreCompareResult<TeamUnreadPersonRecord>>;
  observeUnreadRolloutBaseline(
    authority: NotebookAuthority,
  ): Promise<KeyedStoreObservation<TeamUnreadRolloutBaselineRecord>>;
  lookupUnreadRolloutBaseline(
    authority: NotebookAuthority,
  ): Promise<TeamUnreadRolloutBaselineRecord | undefined>;
  compareAndPublishUnreadRolloutBaseline(
    authority: NotebookAuthority,
    comparison: string,
    baseline: TeamUnreadRolloutBaselineRecord,
  ): Promise<KeyedStoreCompareResult<TeamUnreadRolloutBaselineRecord>>;
  observeTeamInkPreferences(
    authority: NotebookAuthority,
  ): Promise<KeyedStoreObservation<TeamInkPreferencesRecord>>;
  lookupTeamInkPreferences(
    authority: NotebookAuthority,
  ): Promise<TeamInkPreferencesRecord | undefined>;
  compareAndPublishTeamInkPreferences(
    authority: NotebookAuthority,
    comparison: string,
    record: TeamInkPreferencesRecord,
  ): Promise<KeyedStoreCompareResult<TeamInkPreferencesRecord>>;
  deleteManifest(authority: NotebookAuthority): Promise<boolean>;
  stageTextChunks(
    authority: NotebookAuthority,
    params: {
      generation: string;
      kind: NotebookChunkKind;
      text: string;
      createdAtMs: number;
    },
  ): Promise<{
    chunks: readonly ChunkRef[];
    textBytes: number;
    contentHash: string;
  }>;
  stageBinaryChunks(
    authority: NotebookAuthority,
    params: {
      generation: string;
      kind: NotebookChunkKind;
      bytes: Uint8Array;
      createdAtMs: number;
    },
  ): Promise<{
    chunks: readonly ChunkRef[];
    byteLength: number;
    sha256: string;
  }>;
  readVerifiedTextChunks(
    authority: NotebookAuthority,
    params: {
      chunks: readonly ChunkRef[];
      expectedTextBytes: number;
      expectedContentHash: string;
    },
  ): Promise<string>;
  readVerifiedBinaryChunks(
    authority: NotebookAuthority,
    params: {
      chunks: readonly ChunkRef[];
      expectedByteLength: number;
      expectedSha256: string;
    },
  ): Promise<Uint8Array>;
  readVerifiedChunkPartSlice(
    authority: NotebookAuthority,
    params: {
      chunks: readonly ChunkRef[];
      startPartIndex: number;
      maxParts: number;
      expectedTotalByteLength: number;
      expectedTotalSha256: string;
    },
  ): Promise<
    ReadonlyArray<{
      partIndex: number;
      partByteLength: number;
      partSha256: string;
      dataBase64: string;
    }>
  >;
  deleteUnreferencedChunks(
    authority: NotebookAuthority,
    chunkKeys: readonly string[],
  ): Promise<number>;
  listNotebookChunkKeys(
    authority: NotebookAuthority,
    limit: number,
  ): Promise<readonly string[]>;
}

const REQUIRED_V2_STORE_METHODS = [
  "observe",
  "compareAndApply",
  "register",
  "registerIfAbsent",
  "lookup",
  "lookupMany",
  "delete",
  "entriesInKeyRange",
] as const;

function sha256BufferHex(buffer: Uint8Array): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export function isUnknownStorageOutcomeError(error: unknown): boolean {
  if (hasSqliteWorkerOutcomeUnknown(error)) {
    return true;
  }
  const visited = new Set<unknown>();
  const stack: unknown[] = [error];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || current === null || visited.has(current)) {
      continue;
    }
    visited.add(current);
    if (typeof current === "object") {
      const record = current as {
        code?: unknown;
        outcomeUnknown?: unknown;
        cause?: unknown;
        errors?: unknown;
      };
      if (
        record.code === "outcome-unknown" ||
        record.code === "SQLITE_WORKER_OUTCOME_UNKNOWN" ||
        record.outcomeUnknown === true
      ) {
        return true;
      }
      if ("cause" in record && record.cause !== undefined) {
        stack.push(record.cause);
      }
      if (Array.isArray(record.errors)) {
        for (const inner of record.errors) {
          stack.push(inner);
        }
      }
    }
  }
  return false;
}

function classifyStorageError(error: unknown, operation: string, notebookKey: string): never {
  if (error instanceof NotebookError) {
    throw error;
  }
  if (isUnknownStorageOutcomeError(error)) {
    throw new NotebookError(
      "STORAGE_OUTCOME_UNKNOWN",
      "Storage mutation outcome is unknown; stop and reconcile with the storage owner before retrying.",
      {
        retryable: false,
        details: { operation, notebookKey },
        cause: error,
      },
    );
  }
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  if (code === "PLUGIN_STATE_CORRUPT") {
    throw new NotebookError("STORAGE_CORRUPT", "Stored notebook data is corrupt", {
      retryable: false,
      details: { operation, notebookKey },
      cause: error,
    });
  }
  if (code === "PLUGIN_STATE_LIMIT_EXCEEDED") {
    throw new NotebookError(
      "BUDGET_EXCEEDED",
      "Notebook record exceeds keyed-store serialized value limit",
      {
        retryable: false,
        details: { operation, notebookKey },
        cause: error,
      },
    );
  }
  throw new NotebookError("INTERNAL_ERROR", `Notebook storage ${operation} failed`, {
    retryable: false,
    details: { operation, notebookKey },
    cause: error,
  });
}

function assertRetainedV2StoreCapabilities<T>(
  store: unknown,
  namespace: string,
): RetainedKeyedStoreV2<T> {
  if (typeof store !== "object" || store === null) {
    throw new NotebookError(
      "STORAGE_CAPABILITY_MISSING",
      `Retained V2 keyed store for namespace "${namespace}" is unavailable`,
    );
  }
  const record = store as Record<string, unknown>;
  for (const method of REQUIRED_V2_STORE_METHODS) {
    if (typeof record[method] !== "function") {
      throw new NotebookError(
        "STORAGE_CAPABILITY_MISSING",
        `Retained V2 keyed store for namespace "${namespace}" is missing required capability "${method}"`,
        {
          details: { namespace, missingCapability: method },
        },
      );
    }
  }
  return store as RetainedKeyedStoreV2<T>;
}

function chunkKeyFor(notebookKey: string, generation: string, partIndex: number): string {
  const padded = String(partIndex).padStart(4, "0");
  return `${notebookKey}/c/${generation}/p${padded}`;
}

function isValidChunkRecord(value: unknown): value is NotebookChunkRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1 &&
    typeof r.notebookKey === "string" &&
    typeof r.generation === "string" &&
    typeof r.kind === "string" &&
    typeof r.partIndex === "number" &&
    Number.isSafeInteger(r.partIndex) &&
    r.partIndex >= 0 &&
    typeof r.partCount === "number" &&
    Number.isSafeInteger(r.partCount) &&
    r.partCount >= 1 &&
    (r.encoding === "utf8-base64" || r.encoding === "binary-base64") &&
    typeof r.data === "string" &&
    typeof r.partByteLength === "number" &&
    Number.isSafeInteger(r.partByteLength) &&
    r.partByteLength >= 0 &&
    typeof r.partSha256 === "string" &&
    typeof r.totalByteLength === "number" &&
    Number.isSafeInteger(r.totalByteLength) &&
    r.totalByteLength >= 0 &&
    typeof r.totalSha256 === "string" &&
    typeof r.createdAtMs === "number"
  );
}

export function createNotebookStorage(options: NotebookStorageOptions): NotebookStorage {
  if (typeof options.openKeyedStoreV2 !== "function") {
    throw new NotebookError(
      "STORAGE_CAPABILITY_MISSING",
      "Host openKeyedStoreV2 capability is required for durable notebook storage",
    );
  }
  const opener = options.openKeyedStoreV2;
  const maxValueBytes = options.maxValueBytes ?? KEYED_STORE_VALUE_MAX_BYTES;
  const maxChunkRawBytes = options.maxChunkRawBytes ?? NOTEBOOK_CHECKPOINT_CHUNK_MAX_BYTES;
  const totalBudgetBytes = options.totalBudgetBytes ?? NOTEBOOK_TOTAL_BUDGET_BYTES;
  const budgetHeadroomBytes = options.budgetHeadroomBytes ?? NOTEBOOK_BUDGET_HEADROOM_BYTES;

  if (maxValueBytes <= 0 || maxValueBytes > KEYED_STORE_VALUE_MAX_BYTES) {
    throw new NotebookError("INVALID_REQUEST", "Invalid maxValueBytes configuration");
  }
  if (maxChunkRawBytes <= 0) {
    throw new NotebookError("INVALID_REQUEST", "Invalid maxChunkRawBytes configuration");
  }
  if (totalBudgetBytes <= 0 || budgetHeadroomBytes < 0 || budgetHeadroomBytes >= totalBudgetBytes) {
    throw new NotebookError("INVALID_REQUEST", "Invalid notebook budget configuration");
  }

  const notebookLocks = new Map<string, Promise<void>>();

  function assertWithinValueCap(value: unknown, label: string): number {
    const serializedBytes = serializedJsonByteLength(value);
    if (serializedBytes > maxValueBytes) {
      throw new NotebookError(
        "BUDGET_EXCEEDED",
        `Serialized JSON value for ${label} (${serializedBytes} bytes) exceeds the ${maxValueBytes}-byte per-value limit`,
        {
          details: {
            label,
            serializedBytes,
            maxValueBytes,
          },
        },
      );
    }
    return serializedBytes;
  }

  function openNamespaceStore<T>(
    namespace: string,
    authority: NotebookAuthority,
  ): RetainedKeyedStoreV2<T> {
    authority.assertCurrent();
    const rawStore = opener<T>(
      {
        namespace,
        retention: "retained",
      },
      authority.toStoreAuthority(),
    );
    return assertRetainedV2StoreCapabilities<T>(rawStore, namespace);
  }

  function openPageIndexStore<T>(authority: NotebookAuthority): RetainedKeyedStoreV2<T> {
    authority.assertCurrent();
    const rawStore = opener<T>(
      {
        namespace: PAGE_INDEX_STORE_NAMESPACE,
        retention: "bounded",
        maxEntries: PAGE_INDEX_STORE_MAX_ENTRIES,
        overflowPolicy: "reject-new",
      },
      authority.toStoreAuthority(),
    );
    return assertRetainedV2StoreCapabilities<T>(rawStore, PAGE_INDEX_STORE_NAMESPACE);
  }

  async function withNotebookLock<T>(notebookKey: string, task: () => Promise<T>): Promise<T> {
    const previous = notebookLocks.get(notebookKey) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = previous.then(() => current);
    notebookLocks.set(notebookKey, tail);

    await previous;
    try {
      return await task();
    } finally {
      releaseCurrent();
      if (notebookLocks.get(notebookKey) === tail) {
        notebookLocks.delete(notebookKey);
      }
    }
  }

  return {
    maxValueBytes,
    maxChunkRawBytes,
    totalBudgetBytes,
    budgetHeadroomBytes,
    assertWithinValueCap,
    withNotebookLock,

    async observePageIndex(
      authority: NotebookAuthority,
    ): Promise<KeyedStoreObservation<NotebookPageIndex>> {
      const indexKey = pageIndexKeyForRoot(authority.rootNotebookKey);
      const store = openPageIndexStore<NotebookPageIndex>(authority);
      try {
        const obs = await store.observe(indexKey);
        authority.assertCurrent();
        return obs;
      } catch (error) {
        classifyStorageError(error, "observe-page-index", indexKey);
      }
    },

    async lookupPageIndex(authority: NotebookAuthority): Promise<NotebookPageIndex | undefined> {
      const indexKey = pageIndexKeyForRoot(authority.rootNotebookKey);
      const store = openPageIndexStore<NotebookPageIndex>(authority);
      try {
        const value = await store.lookup(indexKey);
        authority.assertCurrent();
        return value;
      } catch (error) {
        classifyStorageError(error, "lookup-page-index", indexKey);
      }
    },

    async lookupLegacyPageIndex(
      authority: NotebookAuthority,
    ): Promise<NotebookPageIndex | undefined> {
      const indexKey = pageIndexKeyForRoot(authority.rootNotebookKey);
      const store = openNamespaceStore<NotebookPageIndex>(MANIFEST_STORE_NAMESPACE, authority);
      try {
        const value = await store.lookup(indexKey);
        authority.assertCurrent();
        return value;
      } catch (error) {
        classifyStorageError(error, "lookup-legacy-page-index", indexKey);
      }
    },

    async compareAndPublishPageIndex(
      authority: NotebookAuthority,
      comparison: string,
      index: NotebookPageIndex,
    ): Promise<KeyedStoreCompareResult<NotebookPageIndex>> {
      const indexKey = pageIndexKeyForRoot(authority.rootNotebookKey);
      authority.assertCurrent();
      assertWithinValueCap(index, "page-index");
      const store = openPageIndexStore<NotebookPageIndex>(authority);
      try {
        const result = await store.compareAndApply(indexKey, comparison, {
          operation: "update",
          action: "set",
          value: index,
        });
        return result;
      } catch (error) {
        classifyStorageError(error, "compare-and-publish-page-index", indexKey);
      }
    },

    async observeManifest(
      authority: NotebookAuthority,
    ): Promise<KeyedStoreObservation<PrivateNotebookManifest>> {
      const store = openNamespaceStore<PrivateNotebookManifest>(
        MANIFEST_STORE_NAMESPACE,
        authority,
      );
      try {
        const obs = await store.observe(authority.notebookKey);
        authority.assertCurrent();
        return obs;
      } catch (error) {
        classifyStorageError(error, "observe-manifest", authority.notebookKey);
      }
    },

    async lookupManifest(
      authority: NotebookAuthority,
    ): Promise<PrivateNotebookManifest | undefined> {
      const store = openNamespaceStore<PrivateNotebookManifest>(
        MANIFEST_STORE_NAMESPACE,
        authority,
      );
      try {
        const value = await store.lookup(authority.notebookKey);
        authority.assertCurrent();
        return value;
      } catch (error) {
        classifyStorageError(error, "lookup-manifest", authority.notebookKey);
      }
    },

    async compareAndPublishManifest(
      authority: NotebookAuthority,
      comparison: string,
      manifest: PrivateNotebookManifest,
      conditions?: readonly KeyedStoreComparisonCondition[],
    ): Promise<KeyedStoreCompareResult<PrivateNotebookManifest>> {
      authority.assertCurrent();
      assertWithinValueCap(manifest, "manifest");
      const store = openNamespaceStore<PrivateNotebookManifest>(
        MANIFEST_STORE_NAMESPACE,
        authority,
      );
      try {
        const result = await store.compareAndApply(
          authority.notebookKey,
          comparison,
          {
            operation: "update",
            action: "set",
            value: manifest,
          },
          conditions && conditions.length > 0 ? { conditions } : undefined,
        );
        return result;
      } catch (error) {
        classifyStorageError(error, "compare-and-publish-manifest", authority.notebookKey);
      }
    },

    async observeTeamManifest(
      authority: NotebookAuthority,
    ): Promise<KeyedStoreObservation<TeamNotebookManifest>> {
      const store = openNamespaceStore<TeamNotebookManifest>(
        MANIFEST_STORE_NAMESPACE,
        authority,
      );
      try {
        const obs = await store.observe(authority.notebookKey);
        authority.assertCurrent();
        return obs;
      } catch (error) {
        classifyStorageError(error, "observe-team-manifest", authority.notebookKey);
      }
    },

    async lookupTeamManifest(
      authority: NotebookAuthority,
    ): Promise<TeamNotebookManifest | undefined> {
      const store = openNamespaceStore<TeamNotebookManifest>(
        MANIFEST_STORE_NAMESPACE,
        authority,
      );
      try {
        const value = await store.lookup(authority.notebookKey);
        authority.assertCurrent();
        return value;
      } catch (error) {
        classifyStorageError(error, "lookup-team-manifest", authority.notebookKey);
      }
    },

    async compareAndPublishTeamManifest(
      authority: NotebookAuthority,
      comparison: string,
      manifest: TeamNotebookManifest,
      conditions?: readonly KeyedStoreComparisonCondition[],
    ): Promise<KeyedStoreCompareResult<TeamNotebookManifest>> {
      authority.assertCurrent();
      assertWithinValueCap(manifest, "team-manifest");
      const store = openNamespaceStore<TeamNotebookManifest>(
        MANIFEST_STORE_NAMESPACE,
        authority,
      );
      try {
        const result = await store.compareAndApply(
          authority.notebookKey,
          comparison,
          {
            operation: "update",
            action: "set",
            value: manifest,
          },
          conditions && conditions.length > 0 ? { conditions } : undefined,
        );
        return result;
      } catch (error) {
        classifyStorageError(error, "compare-and-publish-team-manifest", authority.notebookKey);
      }
    },

    async observeUnreadPersonRecord(
      authority: NotebookAuthority,
    ): Promise<KeyedStoreObservation<TeamUnreadPersonRecord>> {
      const key = `${authority.rootNotebookKey}:user:${authority.context.personProfileId}`;
      const store = openNamespaceStore<TeamUnreadPersonRecord>(UNREAD_STORE_NAMESPACE, authority);
      try {
        const obs = await store.observe(key);
        authority.assertCurrent();
        return obs;
      } catch (error) {
        classifyStorageError(error, "observe-unread-person", key);
      }
    },

    async lookupUnreadPersonRecord(
      authority: NotebookAuthority,
    ): Promise<TeamUnreadPersonRecord | undefined> {
      const key = `${authority.rootNotebookKey}:user:${authority.context.personProfileId}`;
      const store = openNamespaceStore<TeamUnreadPersonRecord>(UNREAD_STORE_NAMESPACE, authority);
      try {
        const value = await store.lookup(key);
        authority.assertCurrent();
        return value;
      } catch (error) {
        classifyStorageError(error, "lookup-unread-person", key);
      }
    },

    async compareAndPublishUnreadPersonRecord(
      authority: NotebookAuthority,
      comparison: string,
      record: TeamUnreadPersonRecord,
    ): Promise<KeyedStoreCompareResult<TeamUnreadPersonRecord>> {
      const key = `${authority.rootNotebookKey}:user:${authority.context.personProfileId}`;
      authority.assertCurrent();
      assertWithinValueCap(record, "unread-person-record");
      const store = openNamespaceStore<TeamUnreadPersonRecord>(UNREAD_STORE_NAMESPACE, authority);
      try {
        return await store.compareAndApply(key, comparison, {
          operation: "update",
          action: "set",
          value: record,
        });
      } catch (error) {
        classifyStorageError(error, "compare-and-publish-unread-person", key);
      }
    },

    async observeUnreadRolloutBaseline(
      authority: NotebookAuthority,
    ): Promise<KeyedStoreObservation<TeamUnreadRolloutBaselineRecord>> {
      const key = `${authority.rootNotebookKey}:rollout-baseline`;
      const store = openNamespaceStore<TeamUnreadRolloutBaselineRecord>(
        UNREAD_STORE_NAMESPACE,
        authority,
      );
      try {
        const obs = await store.observe(key);
        authority.assertCurrent();
        return obs;
      } catch (error) {
        classifyStorageError(error, "observe-unread-baseline", key);
      }
    },

    async lookupUnreadRolloutBaseline(
      authority: NotebookAuthority,
    ): Promise<TeamUnreadRolloutBaselineRecord | undefined> {
      const key = `${authority.rootNotebookKey}:rollout-baseline`;
      const store = openNamespaceStore<TeamUnreadRolloutBaselineRecord>(
        UNREAD_STORE_NAMESPACE,
        authority,
      );
      try {
        const value = await store.lookup(key);
        authority.assertCurrent();
        return value;
      } catch (error) {
        classifyStorageError(error, "lookup-unread-baseline", key);
      }
    },

    async compareAndPublishUnreadRolloutBaseline(
      authority: NotebookAuthority,
      comparison: string,
      baseline: TeamUnreadRolloutBaselineRecord,
    ): Promise<KeyedStoreCompareResult<TeamUnreadRolloutBaselineRecord>> {
      const key = `${authority.rootNotebookKey}:rollout-baseline`;
      authority.assertCurrent();
      assertWithinValueCap(baseline, "unread-rollout-baseline");
      const store = openNamespaceStore<TeamUnreadRolloutBaselineRecord>(
        UNREAD_STORE_NAMESPACE,
        authority,
      );
      try {
        return await store.compareAndApply(key, comparison, {
          operation: "update",
          action: "set",
          value: baseline,
        });
      } catch (error) {
        classifyStorageError(error, "compare-and-publish-unread-baseline", key);
      }
    },

    async observeTeamInkPreferences(
      authority: NotebookAuthority,
    ): Promise<KeyedStoreObservation<TeamInkPreferencesRecord>> {
      const key = `${authority.rootNotebookKey}:inks`;
      const store = openNamespaceStore<TeamInkPreferencesRecord>(
        TEAM_INK_STORE_NAMESPACE,
        authority,
      );
      try {
        const obs = await store.observe(key);
        authority.assertCurrent();
        return obs;
      } catch (error) {
        classifyStorageError(error, "observe-team-inks", key);
      }
    },

    async lookupTeamInkPreferences(
      authority: NotebookAuthority,
    ): Promise<TeamInkPreferencesRecord | undefined> {
      const key = `${authority.rootNotebookKey}:inks`;
      const store = openNamespaceStore<TeamInkPreferencesRecord>(
        TEAM_INK_STORE_NAMESPACE,
        authority,
      );
      try {
        const value = await store.lookup(key);
        authority.assertCurrent();
        return value;
      } catch (error) {
        classifyStorageError(error, "lookup-team-inks", key);
      }
    },

    async compareAndPublishTeamInkPreferences(
      authority: NotebookAuthority,
      comparison: string,
      record: TeamInkPreferencesRecord,
    ): Promise<KeyedStoreCompareResult<TeamInkPreferencesRecord>> {
      const key = `${authority.rootNotebookKey}:inks`;
      authority.assertCurrent();
      assertWithinValueCap(record, "team-ink-preferences");
      const store = openNamespaceStore<TeamInkPreferencesRecord>(
        TEAM_INK_STORE_NAMESPACE,
        authority,
      );
      try {
        return await store.compareAndApply(key, comparison, {
          operation: "update",
          action: "set",
          value: record,
        });
      } catch (error) {
        classifyStorageError(error, "compare-and-publish-team-inks", key);
      }
    },

    async deleteManifest(authority: NotebookAuthority): Promise<boolean> {
      authority.assertCurrent();
      const store = openNamespaceStore<unknown>(MANIFEST_STORE_NAMESPACE, authority);
      try {
        return await store.delete(authority.notebookKey, {
          assertCurrent: () => authority.assertCurrent(),
        });
      } catch (error) {
        classifyStorageError(error, "delete-manifest", authority.notebookKey);
      }
    },

    async stageBinaryChunks(
      authority: NotebookAuthority,
      params: {
        generation: string;
        kind: NotebookChunkKind;
        bytes: Uint8Array;
        createdAtMs: number;
      },
    ): Promise<{
      chunks: readonly ChunkRef[];
      byteLength: number;
      sha256: string;
    }> {
      authority.assertCurrent();
      const rawBytes = Buffer.from(params.bytes.buffer, params.bytes.byteOffset, params.bytes.byteLength);
      const totalByteLength = rawBytes.byteLength;
      const totalSha256 = sha256BufferHex(rawBytes);

      const parts: Buffer[] = [];
      if (totalByteLength === 0) {
        parts.push(Buffer.alloc(0));
      } else {
        for (let offset = 0; offset < totalByteLength; offset += maxChunkRawBytes) {
          parts.push(rawBytes.subarray(offset, Math.min(offset + maxChunkRawBytes, totalByteLength)));
        }
      }

      const partCount = parts.length;
      const chunkStore = openNamespaceStore<NotebookChunkRecord>(CHUNK_STORE_NAMESPACE, authority);
      const stagedRefs: ChunkRef[] = [];

      for (let partIndex = 0; partIndex < partCount; partIndex += 1) {
        authority.assertCurrent();
        const partBuf = parts[partIndex]!;
        const partSha256 = sha256BufferHex(partBuf);
        const key = chunkKeyFor(authority.notebookKey, params.generation, partIndex);

        const record: NotebookChunkRecord = {
          schemaVersion: 1,
          notebookKey: authority.notebookKey,
          generation: params.generation,
          kind: params.kind,
          partIndex,
          partCount,
          encoding: "binary-base64",
          data: partBuf.toString("base64"),
          partByteLength: partBuf.byteLength,
          partSha256,
          totalByteLength,
          totalSha256,
          createdAtMs: params.createdAtMs,
        };

        const storedJsonBytes = assertWithinValueCap(record, `binary-chunk:${partIndex}`);

        try {
          const inserted = await chunkStore.registerIfAbsent(key, record);
          if (!inserted) {
            const existing = await chunkStore.lookup(key);
            if (
              !isValidChunkRecord(existing) ||
              existing.notebookKey !== record.notebookKey ||
              existing.partIndex !== record.partIndex ||
              existing.partCount !== record.partCount ||
              existing.partByteLength !== record.partByteLength ||
              existing.partSha256 !== record.partSha256 ||
              existing.totalByteLength !== record.totalByteLength ||
              existing.totalSha256 !== record.totalSha256
            ) {
              throw new NotebookError(
                "HASH_MISMATCH",
                "Existing staged binary chunk does not match operation content digest",
                {
                  details: { notebookKey: authority.notebookKey, partIndex },
                },
              );
            }
          }
        } catch (error) {
          classifyStorageError(error, "stage-binary-chunk", authority.notebookKey);
        }

        stagedRefs.push({
          key,
          partIndex,
          partCount,
          partByteLength: partBuf.byteLength,
          partSha256,
          storedJsonBytes,
        });
      }

      authority.assertCurrent();
      return {
        chunks: stagedRefs,
        byteLength: totalByteLength,
        sha256: totalSha256,
      };
    },

    async stageTextChunks(
      authority: NotebookAuthority,
      params: {
        generation: string;
        kind: NotebookChunkKind;
        text: string;
        createdAtMs: number;
      },
    ): Promise<{
      chunks: readonly ChunkRef[];
      textBytes: number;
      contentHash: string;
    }> {
      authority.assertCurrent();
      const rawBytes = Buffer.from(params.text, "utf8");
      const totalByteLength = rawBytes.byteLength;
      const totalSha256 = sha256BufferHex(rawBytes);

      const parts: Buffer[] = [];
      if (totalByteLength === 0) {
        parts.push(Buffer.alloc(0));
      } else {
        for (let offset = 0; offset < totalByteLength; offset += maxChunkRawBytes) {
          parts.push(rawBytes.subarray(offset, Math.min(offset + maxChunkRawBytes, totalByteLength)));
        }
      }

      const partCount = parts.length;
      const chunkStore = openNamespaceStore<NotebookChunkRecord>(CHUNK_STORE_NAMESPACE, authority);
      const stagedRefs: ChunkRef[] = [];

      for (let partIndex = 0; partIndex < partCount; partIndex += 1) {
        authority.assertCurrent();
        const partBuf = parts[partIndex]!;
        const partSha256 = sha256BufferHex(partBuf);
        const key = chunkKeyFor(authority.notebookKey, params.generation, partIndex);

        const record: NotebookChunkRecord = {
          schemaVersion: 1,
          notebookKey: authority.notebookKey,
          generation: params.generation,
          kind: params.kind,
          partIndex,
          partCount,
          encoding: "utf8-base64",
          data: partBuf.toString("base64"),
          partByteLength: partBuf.byteLength,
          partSha256,
          totalByteLength,
          totalSha256,
          createdAtMs: params.createdAtMs,
        };

        const storedJsonBytes = assertWithinValueCap(record, `chunk:${partIndex}`);

        try {
          const inserted = await chunkStore.registerIfAbsent(key, record);
          if (!inserted) {
            const existing = await chunkStore.lookup(key);
            if (
              !isValidChunkRecord(existing) ||
              existing.notebookKey !== record.notebookKey ||
              existing.partIndex !== record.partIndex ||
              existing.partCount !== record.partCount ||
              existing.partByteLength !== record.partByteLength ||
              existing.partSha256 !== record.partSha256 ||
              existing.totalByteLength !== record.totalByteLength ||
              existing.totalSha256 !== record.totalSha256
            ) {
              throw new NotebookError(
                "HASH_MISMATCH",
                "Existing staged chunk does not match operation content digest",
                {
                  details: { notebookKey: authority.notebookKey, partIndex },
                },
              );
            }
          }
        } catch (error) {
          classifyStorageError(error, "stage-chunk", authority.notebookKey);
        }

        stagedRefs.push({
          key,
          partIndex,
          partCount,
          partByteLength: partBuf.byteLength,
          partSha256,
          storedJsonBytes,
        });
      }

      authority.assertCurrent();
      return {
        chunks: stagedRefs,
        textBytes: totalByteLength,
        contentHash: totalSha256,
      };
    },

    async readVerifiedTextChunks(
      authority: NotebookAuthority,
      params: {
        chunks: readonly ChunkRef[];
        expectedTextBytes: number;
        expectedContentHash: string;
      },
    ): Promise<string> {
      authority.assertCurrent();
      if (!Array.isArray(params.chunks) || params.chunks.length === 0) {
        throw new NotebookError("STORAGE_CORRUPT", "Notebook manifest references zero chunks", {
          details: { notebookKey: authority.notebookKey },
        });
      }

      const expectedCount = params.chunks.length;
      const keys: string[] = [];
      for (let i = 0; i < expectedCount; i += 1) {
        const ref = params.chunks[i];
        if (!ref || ref.partIndex !== i || ref.partCount !== expectedCount) {
          throw new NotebookError(
            "STORAGE_CORRUPT",
            "Notebook manifest chunk sequence is inconsistent",
            {
              details: { notebookKey: authority.notebookKey, partIndex: i },
            },
          );
        }
        keys.push(ref.key);
      }

      const chunkStore = openNamespaceStore<NotebookChunkRecord>(CHUNK_STORE_NAMESPACE, authority);
      let results: Array<KeyedStoreLookupResult<NotebookChunkRecord>>;
      try {
        results = await chunkStore.lookupMany(keys);
      } catch (error) {
        classifyStorageError(error, "read-chunks", authority.notebookKey);
      }
      authority.assertCurrent();

      if (results.length !== expectedCount) {
        throw new NotebookError("STORAGE_CORRUPT", "Bulk chunk read returned unexpected length", {
          details: { notebookKey: authority.notebookKey },
        });
      }

      const decodedParts: Buffer[] = [];
      for (let i = 0; i < expectedCount; i += 1) {
        const lookupResult = results[i]!;
        if (!lookupResult.ok) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced notebook chunk is corrupt", {
            details: { notebookKey: authority.notebookKey, partIndex: i },
            cause: lookupResult.error,
          });
        }
        const record = lookupResult.value;
        const expectedRef = params.chunks[i]!;
        if (record === undefined || !isValidChunkRecord(record)) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced notebook chunk is missing or malformed", {
            details: { notebookKey: authority.notebookKey, partIndex: i },
          });
        }
        if (
          record.notebookKey !== authority.notebookKey ||
          record.partIndex !== i ||
          record.partCount !== expectedCount ||
          record.partByteLength !== expectedRef.partByteLength ||
          record.partSha256 !== expectedRef.partSha256 ||
          record.totalByteLength !== params.expectedTextBytes ||
          record.totalSha256 !== params.expectedContentHash
        ) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced notebook chunk metadata mismatch", {
            details: { notebookKey: authority.notebookKey, partIndex: i },
          });
        }
        if (record.data.length % 4 !== 0 || !BASE64_PATTERN.test(record.data)) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced notebook chunk has invalid base64", {
            details: { notebookKey: authority.notebookKey, partIndex: i },
          });
        }
        const decoded = Buffer.from(record.data, "base64");
        if (decoded.byteLength !== expectedRef.partByteLength) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced notebook chunk byte length mismatch", {
            details: { notebookKey: authority.notebookKey, partIndex: i },
          });
        }
        if (sha256BufferHex(decoded) !== expectedRef.partSha256) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced notebook chunk digest mismatch", {
            details: { notebookKey: authority.notebookKey, partIndex: i },
          });
        }
        decodedParts.push(decoded);
      }

      const combined = Buffer.concat(decodedParts);
      if (
        combined.byteLength !== params.expectedTextBytes ||
        sha256BufferHex(combined) !== params.expectedContentHash
      ) {
        throw new NotebookError(
          "STORAGE_CORRUPT",
          "Reassembled notebook payload failed integrity verification",
          {
            details: { notebookKey: authority.notebookKey },
          },
        );
      }

      try {
        return STRICT_UTF8_DECODER.decode(combined);
      } catch (cause) {
        throw new NotebookError(
          "STORAGE_CORRUPT",
          "Reassembled notebook payload is not valid UTF-8",
          {
            details: { notebookKey: authority.notebookKey },
            cause,
          },
        );
      }
    },

    async readVerifiedBinaryChunks(
      authority: NotebookAuthority,
      params: {
        chunks: readonly ChunkRef[];
        expectedByteLength: number;
        expectedSha256: string;
      },
    ): Promise<Uint8Array> {
      authority.assertCurrent();
      if (!Array.isArray(params.chunks) || params.chunks.length === 0) {
        throw new NotebookError("STORAGE_CORRUPT", "Notebook manifest references zero binary chunks", {
          details: { notebookKey: authority.notebookKey },
        });
      }

      const expectedCount = params.chunks.length;
      const keys: string[] = [];
      for (let i = 0; i < expectedCount; i += 1) {
        const ref = params.chunks[i];
        if (!ref || ref.partIndex !== i || ref.partCount !== expectedCount) {
          throw new NotebookError(
            "STORAGE_CORRUPT",
            "Notebook manifest binary chunk sequence is inconsistent",
            {
              details: { notebookKey: authority.notebookKey, partIndex: i },
            },
          );
        }
        keys.push(ref.key);
      }

      const chunkStore = openNamespaceStore<NotebookChunkRecord>(CHUNK_STORE_NAMESPACE, authority);
      let results: Array<KeyedStoreLookupResult<NotebookChunkRecord>>;
      try {
        results = await chunkStore.lookupMany(keys);
      } catch (error) {
        classifyStorageError(error, "read-binary-chunks", authority.notebookKey);
      }
      authority.assertCurrent();

      if (results.length !== expectedCount) {
        throw new NotebookError("STORAGE_CORRUPT", "Bulk binary chunk read returned unexpected length", {
          details: { notebookKey: authority.notebookKey },
        });
      }

      const decodedParts: Buffer[] = [];
      for (let i = 0; i < expectedCount; i += 1) {
        const lookupResult = results[i]!;
        if (!lookupResult.ok) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced binary chunk is corrupt", {
            details: { notebookKey: authority.notebookKey, partIndex: i },
            cause: lookupResult.error,
          });
        }
        const record = lookupResult.value;
        const expectedRef = params.chunks[i]!;
        if (record === undefined) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced binary chunk is missing", {
            details: {
              notebookKey: authority.notebookKey,
              partIndex: i,
              reason: "chunk_missing",
              chunkKey: expectedRef.key,
            },
          });
        }
        if (!isValidChunkRecord(record)) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced binary chunk is malformed", {
            details: { notebookKey: authority.notebookKey, partIndex: i },
          });
        }
        if (
          record.notebookKey !== authority.notebookKey ||
          record.partIndex !== i ||
          record.partCount !== expectedCount ||
          record.partByteLength !== expectedRef.partByteLength ||
          record.partSha256 !== expectedRef.partSha256 ||
          record.totalByteLength !== params.expectedByteLength ||
          record.totalSha256 !== params.expectedSha256
        ) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced binary chunk metadata mismatch", {
            details: { notebookKey: authority.notebookKey, partIndex: i },
          });
        }
        if (record.data.length % 4 !== 0 || !BASE64_PATTERN.test(record.data)) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced binary chunk has invalid base64", {
            details: { notebookKey: authority.notebookKey, partIndex: i },
          });
        }
        const decoded = Buffer.from(record.data, "base64");
        if (decoded.byteLength !== expectedRef.partByteLength) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced binary chunk byte length mismatch", {
            details: { notebookKey: authority.notebookKey, partIndex: i },
          });
        }
        if (sha256BufferHex(decoded) !== expectedRef.partSha256) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced binary chunk digest mismatch", {
            details: { notebookKey: authority.notebookKey, partIndex: i },
          });
        }
        decodedParts.push(decoded);
      }

      const combined = Buffer.concat(decodedParts);
      if (
        combined.byteLength !== params.expectedByteLength ||
        sha256BufferHex(combined) !== params.expectedSha256
      ) {
        throw new NotebookError(
          "STORAGE_CORRUPT",
          "Reassembled binary payload failed integrity verification",
          {
            details: { notebookKey: authority.notebookKey },
          },
        );
      }

      return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
    },

    async readVerifiedChunkPartSlice(
      authority: NotebookAuthority,
      params: {
        chunks: readonly ChunkRef[];
        startPartIndex: number;
        maxParts: number;
        expectedTotalByteLength: number;
        expectedTotalSha256: string;
      },
    ): Promise<
      ReadonlyArray<{
        partIndex: number;
        partByteLength: number;
        partSha256: string;
        dataBase64: string;
      }>
    > {
      authority.assertCurrent();
      const totalParts = params.chunks.length;
      if (totalParts === 0 || params.startPartIndex < 0 || params.startPartIndex >= totalParts) {
        throw new NotebookError("STORAGE_CORRUPT", "Invalid chunk slice range", {
          details: { notebookKey: authority.notebookKey, startPartIndex: params.startPartIndex },
        });
      }
      const endExclusive = Math.min(totalParts, params.startPartIndex + Math.max(1, params.maxParts));
      const sliceRefs = params.chunks.slice(params.startPartIndex, endExclusive);
      const keys = sliceRefs.map((ref) => ref.key);

      const chunkStore = openNamespaceStore<NotebookChunkRecord>(CHUNK_STORE_NAMESPACE, authority);
      let results: Array<KeyedStoreLookupResult<NotebookChunkRecord>>;
      try {
        results = await chunkStore.lookupMany(keys);
      } catch (error) {
        classifyStorageError(error, "read-chunk-part-slice", authority.notebookKey);
      }
      authority.assertCurrent();

      if (results.length !== sliceRefs.length) {
        throw new NotebookError("STORAGE_CORRUPT", "Chunk slice lookup returned unexpected length", {
          details: { notebookKey: authority.notebookKey },
        });
      }

      const output: Array<{
        partIndex: number;
        partByteLength: number;
        partSha256: string;
        dataBase64: string;
      }> = [];

      for (let i = 0; i < sliceRefs.length; i += 1) {
        const expectedRef = sliceRefs[i]!;
        const expectedPartIndex = params.startPartIndex + i;
        const lookupResult = results[i]!;
        if (!lookupResult.ok) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced chunk part is corrupt", {
            details: { notebookKey: authority.notebookKey, partIndex: expectedPartIndex },
            cause: lookupResult.error,
          });
        }
        const record = lookupResult.value;
        if (record === undefined) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced chunk part is missing", {
            details: {
              notebookKey: authority.notebookKey,
              partIndex: expectedPartIndex,
              reason: "chunk_missing",
              chunkKey: expectedRef.key,
            },
          });
        }
        if (!isValidChunkRecord(record)) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced chunk part is malformed", {
            details: { notebookKey: authority.notebookKey, partIndex: expectedPartIndex },
          });
        }
        if (
          record.notebookKey !== authority.notebookKey ||
          record.partIndex !== expectedPartIndex ||
          record.partCount !== totalParts ||
          record.partByteLength !== expectedRef.partByteLength ||
          record.partSha256 !== expectedRef.partSha256 ||
          record.totalByteLength !== params.expectedTotalByteLength ||
          record.totalSha256 !== params.expectedTotalSha256
        ) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced chunk part metadata mismatch", {
            details: { notebookKey: authority.notebookKey, partIndex: expectedPartIndex },
          });
        }
        if (record.data.length % 4 !== 0 || !BASE64_PATTERN.test(record.data)) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced chunk part has invalid base64", {
            details: { notebookKey: authority.notebookKey, partIndex: expectedPartIndex },
          });
        }
        const decoded = Buffer.from(record.data, "base64");
        if (
          decoded.byteLength !== expectedRef.partByteLength ||
          sha256BufferHex(decoded) !== expectedRef.partSha256
        ) {
          throw new NotebookError("STORAGE_CORRUPT", "Referenced chunk part integrity check failed", {
            details: { notebookKey: authority.notebookKey, partIndex: expectedPartIndex },
          });
        }
        output.push({
          partIndex: expectedPartIndex,
          partByteLength: record.partByteLength,
          partSha256: record.partSha256,
          dataBase64: record.data,
        });
      }

      return output;
    },

    async deleteUnreferencedChunks(
      authority: NotebookAuthority,
      chunkKeys: readonly string[],
    ): Promise<number> {
      if (chunkKeys.length === 0) {
        return 0;
      }
      authority.assertCurrent();
      const chunkStore = openNamespaceStore<NotebookChunkRecord>(CHUNK_STORE_NAMESPACE, authority);
      let deleted = 0;
      for (const key of chunkKeys) {
        if (!key.startsWith(`${authority.notebookKey}/c/`)) {
          continue;
        }
        try {
          authority.assertCurrent();
          const removed = await chunkStore.delete(key, {
            assertCurrent: () => authority.assertCurrent(),
          });
          if (removed) {
            deleted += 1;
          }
        } catch (error) {
          if (isUnknownStorageOutcomeError(error)) {
            // Stop further cleanup immediately on unknown outcome; never blind-retry deletes.
            break;
          }
          if (error instanceof NotebookError && (error.code === "UNAUTHORIZED" || error.code === "FORBIDDEN")) {
            // Stop further cleanup when authority is revoked.
            break;
          }
          // Non-fatal best-effort cleanup of already-unreferenced orphans.
        }
      }
      return deleted;
    },

    async listNotebookChunkKeys(
      authority: NotebookAuthority,
      limit: number,
    ): Promise<readonly string[]> {
      authority.assertCurrent();
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new NotebookError("INVALID_REQUEST", "limit must be a positive safe integer");
      }
      const chunkStore = openNamespaceStore<NotebookChunkRecord>(CHUNK_STORE_NAMESPACE, authority);
      const prefix = `${authority.notebookKey}/c/`;
      try {
        const entries = await chunkStore.entriesInKeyRange({
          keyStartInclusive: prefix,
          keyEndExclusive: `${prefix}\uffff`,
          limit,
          order: "asc",
        });
        authority.assertCurrent();
        return entries.map((entry) => entry.key);
      } catch (error) {
        classifyStorageError(error, "list-chunks", authority.notebookKey);
      }
    },
  };
}
