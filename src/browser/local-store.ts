import * as Y from "yjs";
import {
  TEAM_TEXT_ROOT_NAME,
  generateSafeId,
  notebookKeyForPage,
  type PendingExportBundle,
  type ScopedNotebookOwner,
} from "./protocol-helpers.js";

const DEFAULT_DB_NAME = "openclaw-notebook-local-v1";
const DB_VERSION = 2;
export const DEFAULT_QUARANTINE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days bounded retention

const STORE_PRIVATE_DRAFTS = "privateDrafts";
const STORE_PRIVATE_STATE = "privateState";
const STORE_TEAM_CHECKPOINTS = "teamCheckpoints";
const STORE_TEAM_OUTBOX = "teamOutbox";
const STORE_TEAM_RECOVERY_STATE = "teamRecoveryState";
const STORE_QUARANTINE_EXPORTS = "quarantineExports";
const STORE_UI_PREFS = "uiPrefs";

export type PrivateConflictView = Readonly<{
  notebookKey: string;
  epoch: number;
  currentRevision: number;
  currentManifestSeq: number;
  currentContentHash: string;
  currentText: string;
  currentTextBytes: number;
  updatedAtMs: number;
}>;

export type PrivateDraftRecord = Readonly<{
  recordKey: string;
  gatewayScope: string;
  personProfileId: string;
  notebookKey: string;
  editorId: string;
  epoch: number;
  baseRevision: number;
  localGeneration: number;
  text: string;
  contentHash: string;
  operationId: string;
  editorSeq: number;
  updatedAtMs: number;
  conflictServerSnapshot?: PrivateConflictView;
}>;

export type PrivateSentOp = Readonly<{
  generation: number;
  operationId: string;
  editorSeq: number;
  epoch: number;
  baseRevision: number;
  text: string;
  contentHash: string;
}>;

export type PendingPrivateRestoreOp = Readonly<{
  operationId: string;
  editorSeq: number;
  epoch: number;
  baseRevision: number;
  historyId: string;
  expectedPreviewHash: string;
  createdAtMs: number;
}>;

export type PrivateEditorMetaRecord = Readonly<{
  recordKey: string;
  gatewayScope: string;
  personProfileId: string;
  notebookKey: string;
  editorId: string;
  lastAcceptedEditorSeq: number;
  sentOp: PrivateSentOp | null;
  pendingRestoreOp?: PendingPrivateRestoreOp | null;
  updatedAtMs: number;
}>;

export type TeamCheckpointRecord = Readonly<{
  recordKey: string;
  gatewayScope: string;
  personProfileId: string;
  notebookKey: string;
  editorId: string;
  epoch: number;
  committedSeq: number;
  checkpointSeq: number;
  stateUpdate: Uint8Array;
  clientId: number;
  nextEditorSeq: number;
  acknowledgedGeneration: number;
  updatedAtMs: number;
}>;

export type TeamOutboxOpRecord = Readonly<{
  opRecordKey: string;
  gatewayScope: string;
  personProfileId: string;
  notebookKey: string;
  editorId: string;
  epoch: number;
  operationId: string;
  editorSeq: number;
  localGeneration: number;
  clientId: number;
  updateBytes: Uint8Array;
  updateBase64: string;
  updateSha256: string;
  createdAtMs: number;
  status: "pending" | "quarantined";
  quarantineReason?: string;
}>;

export type PendingTeamRecoveryOp = Readonly<{
  historyId: string;
  previewHash: string;
  epoch: number;
  operationId: string;
  editorId: string;
  editorSeq: number;
  createdAtMs: number;
}>;

export type TeamRecoveryStateRecord = Readonly<{
  recordKey: string;
  gatewayScope: string;
  personProfileId: string;
  notebookKey: string;
  editorId: string;
  lastAcceptedRecoverySeq: number;
  pendingOp: PendingTeamRecoveryOp | null;
  updatedAtMs: number;
}>;

export type PageViewStateEntry = Readonly<{
  selection?: { anchor: number; head: number };
  scrollTop?: number;
}>;

export type CachedPageSummary = Readonly<{
  pageId: string;
  title: string;
  isDefault: boolean;
}>;

export type NotebookUiPrefsRecord = Readonly<{
  prefKey: string;
  gatewayScope: string;
  personProfileId: string;
  lastTab: "private" | "team";
  privateSelection?: { anchor: number; head: number };
  privateScrollTop?: number;
  teamSelection?: { anchor: number; head: number };
  teamScrollTop?: number;
  privatePaneCount?: 1 | 2 | 3;
  privateOpenPageIds?: readonly string[];
  privateFocusedPane?: number;
  privateCachedPages?: readonly CachedPageSummary[];
  teamPaneCount?: 1 | 2 | 3;
  teamOpenPageIds?: readonly string[];
  teamFocusedPane?: number;
  teamCachedPages?: readonly CachedPageSummary[];
  pageViewState?: Readonly<Record<string, PageViewStateEntry>>;
  updatedAtMs: number;
}>;

export type QuarantineExportRecord = Readonly<{
  quarantineId: string;
  gatewayScope: string;
  personProfileId: string;
  notebookKey: string;
  editorId: string;
  scope: "private" | "team";
  reason: string;
  text: string;
  pendingOpCount: number;
  createdAtMs: number;
  expiresAtMs: number;
}>;

export type LocalStoreOptions = {
  dbName?: string;
  indexedDB?: IDBFactory | null;
  now?: () => number;
  quarantineRetentionMs?: number;
};

export interface NotebookLocalStore {
  readonly available: boolean;
  open(): Promise<void>;
  close(): void;

  // Private draft & durable ledger state
  getPrivateDraft(owner: ScopedNotebookOwner): Promise<PrivateDraftRecord | null>;
  getPrivateState(owner: ScopedNotebookOwner): Promise<{
    draft: PrivateDraftRecord | null;
    meta: PrivateEditorMetaRecord | null;
  }>;
  savePrivateDraft(
    owner: ScopedNotebookOwner,
    draft: Omit<
      PrivateDraftRecord,
      "recordKey" | "gatewayScope" | "personProfileId" | "notebookKey" | "editorId" | "updatedAtMs"
    >,
  ): Promise<PrivateDraftRecord>;
  savePrivateSentOp(
    owner: ScopedNotebookOwner,
    sentOp: PrivateSentOp,
    lastAcceptedEditorSeq: number,
  ): Promise<PrivateEditorMetaRecord>;
  commitPrivateAck(
    owner: ScopedNotebookOwner,
    ack: {
      operationId: string;
      editorSeq: number;
      localGeneration: number;
    },
  ): Promise<{ clearedDraft: boolean; lastAcceptedEditorSeq: number }>;
  clearPrivateSentOpWithoutAck(
    owner: ScopedNotebookOwner,
    expectedOperationId: string,
  ): Promise<void>;
  savePrivatePendingRestoreOp(
    owner: ScopedNotebookOwner,
    pendingRestoreOp: PendingPrivateRestoreOp,
    lastAcceptedEditorSeq: number,
    replaceExpected?: {
      operationId: string;
      editorSeq: number;
    },
  ): Promise<PrivateEditorMetaRecord>;
  commitPrivateRestoreAck(
    owner: ScopedNotebookOwner,
    ack: {
      operationId: string;
      editorSeq: number;
    },
  ): Promise<PrivateEditorMetaRecord>;
  clearPrivatePendingRestoreOpWithoutAck(
    owner: ScopedNotebookOwner,
    expectedOperationId: string,
  ): Promise<void>;
  clearPrivateDraftIfExact(
    owner: ScopedNotebookOwner,
    expectedGeneration: number,
    expectedOperationId: string,
  ): Promise<boolean>;
  clearPrivateDraftForce(owner: ScopedNotebookOwner): Promise<void>;
  quarantinePrivateDraft(
    owner: ScopedNotebookOwner,
    reason: string,
    exportedText: string,
  ): Promise<QuarantineExportRecord>;

  // Team checkpoint, outbox, and durable recovery ledger
  getTeamState(owner: ScopedNotebookOwner): Promise<{
    checkpoint: TeamCheckpointRecord | null;
    outbox: readonly TeamOutboxOpRecord[];
  }>;
  appendTeamOutboxOp(
    owner: ScopedNotebookOwner,
    op: Omit<
      TeamOutboxOpRecord,
      | "opRecordKey"
      | "gatewayScope"
      | "personProfileId"
      | "notebookKey"
      | "editorId"
      | "createdAtMs"
      | "status"
    >,
    checkpointMeta?: {
      epoch: number;
      committedSeq?: number;
      checkpointSeq?: number;
      clientId: number;
      nextEditorSeq: number;
      acknowledgedGeneration: number;
      stateUpdate?: Uint8Array;
    },
  ): Promise<TeamOutboxOpRecord>;
  ackTeamOutboxOp(
    owner: ScopedNotebookOwner,
    ack: {
      editorSeq: number;
      operationId: string;
      updateSha256: string;
      localGeneration: number;
      committedSeq: number;
      checkpointSeq: number;
      stateUpdate?: Uint8Array;
      stateCommittedSeq?: number;
      stateCheckpointSeq?: number;
    },
  ): Promise<{ cleared: boolean; remainingCount: number }>;
  compactTeamCheckpoint(
    owner: ScopedNotebookOwner,
    checkpoint: Omit<
      TeamCheckpointRecord,
      "recordKey" | "gatewayScope" | "personProfileId" | "notebookKey" | "editorId" | "updatedAtMs"
    >,
  ): Promise<{ checkpoint: TeamCheckpointRecord; preservedOutboxCount: number }>;
  quarantineTeamOutbox(
    owner: ScopedNotebookOwner,
    reason: string,
    exportedText: string,
    options?: { clearEditorState?: boolean },
  ): Promise<QuarantineExportRecord>;
  clearTeamEditorState(owner: ScopedNotebookOwner): Promise<void>;

  getTeamRecoveryState(owner: ScopedNotebookOwner): Promise<TeamRecoveryStateRecord | null>;
  saveTeamRecoveryPendingOp(
    owner: ScopedNotebookOwner,
    pendingOp: PendingTeamRecoveryOp,
    lastAcceptedRecoverySeq: number,
  ): Promise<TeamRecoveryStateRecord>;
  commitTeamRecoveryAck(
    owner: ScopedNotebookOwner,
    ack: { operationId: string; editorSeq: number },
  ): Promise<TeamRecoveryStateRecord>;
  clearTeamRecoveryPendingOp(
    owner: ScopedNotebookOwner,
    expectedOperationId: string,
  ): Promise<void>;

  // Account-level isolation, bounded owner-only recovery, and cache cleanup
  listAccountsWithData(gatewayScope: string): Promise<readonly string[]>;
  hasPendingForAccount(gatewayScope: string, personProfileId: string): Promise<boolean>;
  hasPendingForScope(
    gatewayScope: string,
    personProfileId: string,
    scope: "private" | "team",
  ): Promise<boolean>;
  quarantineMissingPagesForScope(params: {
    gatewayScope: string;
    personProfileId: string;
    scope: "private" | "team";
    rootNotebookKey: string;
    activePageIds: readonly string[];
  }): Promise<readonly QuarantineExportRecord[]>;
  exportPendingForAccount(
    gatewayScope: string,
    personProfileId: string,
    reason: string,
  ): Promise<PendingExportBundle>;
  quarantineAndClearAccount(
    gatewayScope: string,
    personProfileId: string,
    reason: string,
  ): Promise<PendingExportBundle>;
  listOwnerRecoveryExports(
    gatewayScope: string,
    personProfileId: string,
  ): Promise<readonly QuarantineExportRecord[]>;
  deleteQuarantineExports(
    gatewayScope: string,
    personProfileId: string,
    quarantineIds: readonly string[],
  ): Promise<number>;
  pruneExpiredQuarantineExports(gatewayScope: string): Promise<number>;

  // Local non-authoritative UI prefs
  getUiPrefs(gatewayScope: string, personProfileId: string): Promise<NotebookUiPrefsRecord | null>;
  saveUiPrefs(
    gatewayScope: string,
    personProfileId: string,
    patch: Partial<
      Pick<
        NotebookUiPrefsRecord,
        | "lastTab"
        | "privateSelection"
        | "privateScrollTop"
        | "teamSelection"
        | "teamScrollTop"
        | "privatePaneCount"
        | "privateOpenPageIds"
        | "privateFocusedPane"
        | "privateCachedPages"
        | "teamPaneCount"
        | "teamOpenPageIds"
        | "teamFocusedPane"
        | "teamCachedPages"
        | "pageViewState"
      >
    >,
  ): Promise<NotebookUiPrefsRecord>;
}

function samePendingPrivateRestoreOp(
  a: PendingPrivateRestoreOp,
  b: PendingPrivateRestoreOp,
): boolean {
  return (
    a.operationId === b.operationId &&
    a.editorSeq === b.editorSeq &&
    a.epoch === b.epoch &&
    a.baseRevision === b.baseRevision &&
    a.historyId === b.historyId &&
    a.expectedPreviewHash === b.expectedPreviewHash
  );
}

function ownerRecordKey(owner: ScopedNotebookOwner): string {
  return [
    encodeURIComponent(owner.gatewayScope),
    encodeURIComponent(owner.personProfileId),
    encodeURIComponent(owner.notebookKey),
    encodeURIComponent(owner.editorId),
  ].join("::");
}

function opRecordKey(owner: ScopedNotebookOwner, editorSeq: number): string {
  return `${ownerRecordKey(owner)}::${String(editorSeq).padStart(12, "0")}`;
}

function prefRecordKey(gatewayScope: string, personProfileId: string): string {
  return `${encodeURIComponent(gatewayScope)}::${encodeURIComponent(personProfileId)}`;
}

function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }
  return new Uint8Array(0);
}

function normalizeError(error: unknown, fallback: string): Error {
  if (error instanceof Error) {
    return error;
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    const msg = String((error as { message: unknown }).message);
    const err = new Error(msg || fallback);
    if ("name" in error && typeof (error as { name: unknown }).name === "string") {
      err.name = (error as { name: string }).name;
    }
    return err;
  }
  return new Error(fallback);
}

function requestAsPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(normalizeError(request.error, "IndexedDB request failed"));
  });
}

function reconstructTeamPendingText(
  checkpoint: TeamCheckpointRecord | undefined,
  ops: readonly TeamOutboxOpRecord[],
): string {
  const doc = new Y.Doc({ gc: true });
  try {
    if (checkpoint && checkpoint.stateUpdate.byteLength > 0) {
      try {
        Y.applyUpdate(doc, toUint8Array(checkpoint.stateUpdate));
      } catch {
        // Best-effort reconstruction from remaining ops if checkpoint bytes were corrupt.
      }
    }
    const sorted = [...ops].sort((a, b) => a.editorSeq - b.editorSeq);
    for (const op of sorted) {
      try {
        Y.applyUpdate(doc, toUint8Array(op.updateBytes));
      } catch {
        // Continue applying any remaining valid updates.
      }
    }
    return doc.getText(TEAM_TEXT_ROOT_NAME).toString();
  } finally {
    doc.destroy();
  }
}

export function createNotebookLocalStore(options: LocalStoreOptions = {}): NotebookLocalStore {
  const dbName = options.dbName ?? DEFAULT_DB_NAME;
  const now = options.now ?? (() => Date.now());
  const quarantineRetentionMs = options.quarantineRetentionMs ?? DEFAULT_QUARANTINE_RETENTION_MS;
  const idbFactory: IDBFactory | null =
    options.indexedDB !== undefined
      ? options.indexedDB
      : typeof globalThis.indexedDB !== "undefined"
        ? globalThis.indexedDB
        : null;

  let db: IDBDatabase | null = null;
  let openPromise: Promise<IDBDatabase> | null = null;
  let isAvailable = idbFactory !== null;

  async function ensureDb(): Promise<IDBDatabase> {
    if (db !== null) {
      return db;
    }
    if (!idbFactory) {
      isAvailable = false;
      throw new Error("IndexedDB is unavailable in this browser context");
    }
    if (openPromise !== null) {
      return openPromise;
    }

    openPromise = new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = idbFactory.open(dbName, DB_VERSION);
      } catch (error) {
        isAvailable = false;
        openPromise = null;
        reject(normalizeError(error, "Failed to open IndexedDB"));
        return;
      }

      request.onupgradeneeded = () => {
        const upgradeDb = request.result;
        const ensureAccountIndexedStore = (name: string, keyPath: string) => {
          if (!upgradeDb.objectStoreNames.contains(name)) {
            const store = upgradeDb.createObjectStore(name, { keyPath });
            store.createIndex("byGatewayAccount", ["gatewayScope", "personProfileId"], {
              unique: false,
            });
            store.createIndex("byGateway", "gatewayScope", { unique: false });
          }
        };

        ensureAccountIndexedStore(STORE_PRIVATE_DRAFTS, "recordKey");
        ensureAccountIndexedStore(STORE_PRIVATE_STATE, "recordKey");
        ensureAccountIndexedStore(STORE_TEAM_CHECKPOINTS, "recordKey");
        ensureAccountIndexedStore(STORE_TEAM_RECOVERY_STATE, "recordKey");
        ensureAccountIndexedStore(STORE_UI_PREFS, "prefKey");

        if (!upgradeDb.objectStoreNames.contains(STORE_TEAM_OUTBOX)) {
          const store = upgradeDb.createObjectStore(STORE_TEAM_OUTBOX, {
            keyPath: "opRecordKey",
          });
          store.createIndex(
            "byOwner",
            ["gatewayScope", "personProfileId", "notebookKey", "editorId"],
            { unique: false },
          );
          store.createIndex("byGatewayAccount", ["gatewayScope", "personProfileId"], {
            unique: false,
          });
          store.createIndex("byGateway", "gatewayScope", { unique: false });
        }

        if (!upgradeDb.objectStoreNames.contains(STORE_QUARANTINE_EXPORTS)) {
          const store = upgradeDb.createObjectStore(STORE_QUARANTINE_EXPORTS, {
            keyPath: "quarantineId",
          });
          store.createIndex("byGateway", "gatewayScope", { unique: false });
          store.createIndex("byGatewayAccount", ["gatewayScope", "personProfileId"], {
            unique: false,
          });
        } else {
          const tx = request.transaction;
          if (tx) {
            const qStore = tx.objectStore(STORE_QUARANTINE_EXPORTS);
            if (!qStore.indexNames.contains("byGatewayAccount")) {
              qStore.createIndex("byGatewayAccount", ["gatewayScope", "personProfileId"], {
                unique: false,
              });
            }
          }
        }
      };

      request.onsuccess = () => {
        db = request.result;
        isAvailable = true;
        db.onversionchange = () => {
          db?.close();
          db = null;
          openPromise = null;
        };
        resolve(db);
      };

      request.onerror = () => {
        isAvailable = false;
        openPromise = null;
        reject(normalizeError(request.error, "IndexedDB open denied or failed"));
      };

      request.onblocked = () => {
        isAvailable = false;
        openPromise = null;
        reject(new Error("IndexedDB open blocked by another tab"));
      };
    });

    return openPromise;
  }

  /**
   * Executes an IndexedDB transaction and resolves STRICTLY inside tx.oncomplete,
   * NEVER on inner IDBRequest.onsuccess. Rejects on tx.onabort or tx.onerror.
   */
  async function runTx<T>(
    storeNames: readonly string[],
    mode: IDBTransactionMode,
    work: (tx: IDBTransaction, setResult: (value: T) => void) => void,
  ): Promise<T> {
    const database = await ensureDb();
    return new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = database.transaction([...storeNames], mode);
      } catch (error) {
        reject(normalizeError(error, "Failed to start IndexedDB transaction"));
        return;
      }

      let hasResult = false;
      let capturedResult: T | undefined;
      let settled = false;

      const fail = (error: unknown, fallback: string) => {
        if (settled) {
          return;
        }
        settled = true;
        reject(normalizeError(error, fallback));
      };

      tx.oncomplete = () => {
        if (settled) {
          return;
        }
        settled = true;
        resolve((hasResult ? capturedResult : undefined) as T);
      };

      tx.onabort = () => {
        fail(tx.error, "IndexedDB transaction aborted before commit");
      };

      tx.onerror = () => {
        fail(tx.error, "IndexedDB transaction failed");
      };

      try {
        work(tx, (value: T) => {
          hasResult = true;
          capturedResult = value;
        });
      } catch (error) {
        try {
          tx.abort();
        } catch {
          // Ignore secondary abort errors
        }
        fail(error, "IndexedDB transaction work threw synchronously");
      }
    });
  }

  async function readAllByIndex<T>(
    storeName: string,
    indexName: string,
    key: IDBValidKey,
  ): Promise<T[]> {
    const database = await ensureDb();
    const tx = database.transaction([storeName], "readonly");
    const store = tx.objectStore(storeName);
    const index = store.index(indexName);
    const items = await requestAsPromise<T[]>(index.getAll(key));
    return items ?? [];
  }

  return {
    get available(): boolean {
      return isAvailable;
    },

    async open(): Promise<void> {
      await ensureDb();
    },

    close(): void {
      if (db !== null) {
        db.close();
        db = null;
      }
      openPromise = null;
    },

    async getPrivateDraft(owner: ScopedNotebookOwner): Promise<PrivateDraftRecord | null> {
      const database = await ensureDb();
      const tx = database.transaction([STORE_PRIVATE_DRAFTS], "readonly");
      const result = await requestAsPromise<PrivateDraftRecord | undefined>(
        tx.objectStore(STORE_PRIVATE_DRAFTS).get(ownerRecordKey(owner)),
      );
      return result ?? null;
    },

    async getPrivateState(owner: ScopedNotebookOwner) {
      const database = await ensureDb();
      const key = ownerRecordKey(owner);
      const tx = database.transaction([STORE_PRIVATE_DRAFTS, STORE_PRIVATE_STATE], "readonly");
      const [draft, meta] = await Promise.all([
        requestAsPromise<PrivateDraftRecord | undefined>(
          tx.objectStore(STORE_PRIVATE_DRAFTS).get(key),
        ),
        requestAsPromise<PrivateEditorMetaRecord | undefined>(
          tx.objectStore(STORE_PRIVATE_STATE).get(key),
        ),
      ]);
      return {
        draft: draft ?? null,
        meta: meta ?? null,
      };
    },

    async savePrivateDraft(owner, draft): Promise<PrivateDraftRecord> {
      const record: PrivateDraftRecord = {
        recordKey: ownerRecordKey(owner),
        gatewayScope: owner.gatewayScope,
        personProfileId: owner.personProfileId,
        notebookKey: owner.notebookKey,
        editorId: owner.editorId,
        epoch: draft.epoch,
        baseRevision: draft.baseRevision,
        localGeneration: draft.localGeneration,
        text: draft.text,
        contentHash: draft.contentHash,
        operationId: draft.operationId,
        editorSeq: draft.editorSeq,
        updatedAtMs: now(),
        ...(draft.conflictServerSnapshot !== undefined
          ? { conflictServerSnapshot: draft.conflictServerSnapshot }
          : {}),
      };

      return runTx<PrivateDraftRecord>([STORE_PRIVATE_DRAFTS], "readwrite", (tx, setResult) => {
        tx.objectStore(STORE_PRIVATE_DRAFTS).put(record);
        setResult(record);
      });
    },

    async savePrivateSentOp(
      owner,
      sentOp,
      lastAcceptedEditorSeq,
    ): Promise<PrivateEditorMetaRecord> {
      const key = ownerRecordKey(owner);
      return runTx<PrivateEditorMetaRecord>(
        [STORE_PRIVATE_STATE],
        "readwrite",
        (tx, setResult) => {
          const store = tx.objectStore(STORE_PRIVATE_STATE);
          const req = store.get(key);
          req.onsuccess = () => {
            const prev = req.result as PrivateEditorMetaRecord | undefined;
            const next: PrivateEditorMetaRecord = {
              recordKey: key,
              gatewayScope: owner.gatewayScope,
              personProfileId: owner.personProfileId,
              notebookKey: owner.notebookKey,
              editorId: owner.editorId,
              lastAcceptedEditorSeq: Math.max(
                prev?.lastAcceptedEditorSeq ?? 0,
                lastAcceptedEditorSeq,
              ),
              sentOp: { ...sentOp },
              pendingRestoreOp: prev?.pendingRestoreOp ?? null,
              updatedAtMs: now(),
            };
            store.put(next);
            setResult(next);
          };
        },
      );
    },

    async commitPrivateAck(
      owner,
      ack,
    ): Promise<{ clearedDraft: boolean; lastAcceptedEditorSeq: number }> {
      const key = ownerRecordKey(owner);
      return runTx<{ clearedDraft: boolean; lastAcceptedEditorSeq: number }>(
        [STORE_PRIVATE_STATE, STORE_PRIVATE_DRAFTS],
        "readwrite",
        (tx, setResult) => {
          const stateStore = tx.objectStore(STORE_PRIVATE_STATE);
          const draftStore = tx.objectStore(STORE_PRIVATE_DRAFTS);

          const stateReq = stateStore.get(key);
          stateReq.onsuccess = () => {
            const prev = stateReq.result as PrivateEditorMetaRecord | undefined;
            const nextAckSeq = Math.max(prev?.lastAcceptedEditorSeq ?? 0, ack.editorSeq);
            const nextSentOp =
              prev?.sentOp && prev.sentOp.operationId !== ack.operationId ? prev.sentOp : null;
            const nextState: PrivateEditorMetaRecord = {
              recordKey: key,
              gatewayScope: owner.gatewayScope,
              personProfileId: owner.personProfileId,
              notebookKey: owner.notebookKey,
              editorId: owner.editorId,
              lastAcceptedEditorSeq: nextAckSeq,
              sentOp: nextSentOp,
              pendingRestoreOp: prev?.pendingRestoreOp ?? null,
              updatedAtMs: now(),
            };
            stateStore.put(nextState);

            const draftReq = draftStore.get(key);
            draftReq.onsuccess = () => {
              const existing = draftReq.result as PrivateDraftRecord | undefined;
              // Clear draft ONLY when no newer local generation was authored!
              if (existing && existing.localGeneration <= ack.localGeneration) {
                draftStore.delete(key);
                setResult({ clearedDraft: true, lastAcceptedEditorSeq: nextAckSeq });
              } else {
                setResult({ clearedDraft: false, lastAcceptedEditorSeq: nextAckSeq });
              }
            };
          };
        },
      );
    },

    async clearPrivateSentOpWithoutAck(owner, expectedOperationId): Promise<void> {
      const key = ownerRecordKey(owner);
      await runTx<void>([STORE_PRIVATE_STATE], "readwrite", (tx) => {
        const store = tx.objectStore(STORE_PRIVATE_STATE);
        const req = store.get(key);
        req.onsuccess = () => {
          const prev = req.result as PrivateEditorMetaRecord | undefined;
          if (prev && prev.sentOp?.operationId === expectedOperationId) {
            store.put({
              ...prev,
              sentOp: null,
              updatedAtMs: now(),
            });
          }
        };
      });
    },

    async savePrivatePendingRestoreOp(
      owner,
      pendingRestoreOp,
      lastAcceptedEditorSeq,
      replaceExpected,
    ): Promise<PrivateEditorMetaRecord> {
      const key = ownerRecordKey(owner);
      return runTx<PrivateEditorMetaRecord>(
        [STORE_PRIVATE_STATE],
        "readwrite",
        (tx, setResult) => {
          const store = tx.objectStore(STORE_PRIVATE_STATE);
          const req = store.get(key);
          req.onsuccess = () => {
            const prev = req.result as PrivateEditorMetaRecord | undefined;
            const prevOp = prev?.pendingRestoreOp ?? null;
            if (replaceExpected !== undefined) {
              if (
                prevOp === null ||
                prevOp.operationId !== replaceExpected.operationId ||
                prevOp.editorSeq !== replaceExpected.editorSeq
              ) {
                // Conditional replacement guard: atomically replace ONLY the expected rejected tuple.
                tx.abort();
                return;
              }
            } else if (prevOp !== null && !samePendingPrivateRestoreOp(prevOp, pendingRestoreOp)) {
              // Immutability invariant: never overwrite an unreconciled pending restore op!
              tx.abort();
              return;
            }
            const next: PrivateEditorMetaRecord = {
              recordKey: key,
              gatewayScope: owner.gatewayScope,
              personProfileId: owner.personProfileId,
              notebookKey: owner.notebookKey,
              editorId: owner.editorId,
              lastAcceptedEditorSeq: Math.max(
                prev?.lastAcceptedEditorSeq ?? 0,
                lastAcceptedEditorSeq,
              ),
              sentOp: prev?.sentOp ?? null,
              pendingRestoreOp: { ...pendingRestoreOp },
              updatedAtMs: now(),
            };
            store.put(next);
            setResult(next);
          };
        },
      );
    },

    async commitPrivateRestoreAck(owner, ack): Promise<PrivateEditorMetaRecord> {
      const key = ownerRecordKey(owner);
      return runTx<PrivateEditorMetaRecord>(
        [STORE_PRIVATE_STATE],
        "readwrite",
        (tx, setResult) => {
          const store = tx.objectStore(STORE_PRIVATE_STATE);
          const req = store.get(key);
          req.onsuccess = () => {
            const prev = req.result as PrivateEditorMetaRecord | undefined;
            const next: PrivateEditorMetaRecord = {
              recordKey: key,
              gatewayScope: owner.gatewayScope,
              personProfileId: owner.personProfileId,
              notebookKey: owner.notebookKey,
              editorId: owner.editorId,
              lastAcceptedEditorSeq: Math.max(
                prev?.lastAcceptedEditorSeq ?? 0,
                ack.editorSeq,
              ),
              sentOp: prev?.sentOp ?? null,
              pendingRestoreOp:
                prev?.pendingRestoreOp && prev.pendingRestoreOp.operationId !== ack.operationId
                  ? prev.pendingRestoreOp
                  : null,
              updatedAtMs: now(),
            };
            store.put(next);
            setResult(next);
          };
        },
      );
    },

    async clearPrivatePendingRestoreOpWithoutAck(owner, expectedOperationId): Promise<void> {
      const key = ownerRecordKey(owner);
      await runTx<void>([STORE_PRIVATE_STATE], "readwrite", (tx) => {
        const store = tx.objectStore(STORE_PRIVATE_STATE);
        const req = store.get(key);
        req.onsuccess = () => {
          const prev = req.result as PrivateEditorMetaRecord | undefined;
          if (prev && prev.pendingRestoreOp?.operationId === expectedOperationId) {
            store.put({
              ...prev,
              pendingRestoreOp: null,
              updatedAtMs: now(),
            });
          }
        };
      });
    },

    async clearPrivateDraftIfExact(
      owner,
      expectedGeneration,
      expectedOperationId,
    ): Promise<boolean> {
      const key = ownerRecordKey(owner);
      return runTx<boolean>([STORE_PRIVATE_DRAFTS], "readwrite", (tx, setResult) => {
        const store = tx.objectStore(STORE_PRIVATE_DRAFTS);
        const getReq = store.get(key);
        getReq.onsuccess = () => {
          const existing = getReq.result as PrivateDraftRecord | undefined;
          if (
            existing &&
            existing.localGeneration === expectedGeneration &&
            existing.operationId === expectedOperationId
          ) {
            store.delete(key);
            setResult(true);
          } else {
            setResult(false);
          }
        };
      });
    },

    async clearPrivateDraftForce(owner): Promise<void> {
      const key = ownerRecordKey(owner);
      await runTx<void>([STORE_PRIVATE_DRAFTS, STORE_PRIVATE_STATE], "readwrite", (tx) => {
        tx.objectStore(STORE_PRIVATE_DRAFTS).delete(key);
        const stateStore = tx.objectStore(STORE_PRIVATE_STATE);
        const req = stateStore.get(key);
        req.onsuccess = () => {
          const prev = req.result as PrivateEditorMetaRecord | undefined;
          if (prev && prev.sentOp !== null) {
            stateStore.put({
              ...prev,
              sentOp: null,
              updatedAtMs: now(),
            });
          }
        };
      });
    },

    async quarantinePrivateDraft(owner, reason, exportedText): Promise<QuarantineExportRecord> {
      const key = ownerRecordKey(owner);
      const createdAtMs = now();
      return runTx<QuarantineExportRecord>(
        [STORE_PRIVATE_DRAFTS, STORE_PRIVATE_STATE, STORE_QUARANTINE_EXPORTS],
        "readwrite",
        (tx, setResult) => {
          tx.objectStore(STORE_PRIVATE_DRAFTS).delete(key);
          tx.objectStore(STORE_PRIVATE_STATE).delete(key);
          const qStore = tx.objectStore(STORE_QUARANTINE_EXPORTS);
          const existingReq = qStore
            .index("byGatewayAccount")
            .getAll([owner.gatewayScope, owner.personProfileId]);
          existingReq.onsuccess = () => {
            const existingRows = (existingReq.result as QuarantineExportRecord[]) ?? [];
            const match = existingRows.find(
              (r) =>
                r.notebookKey === owner.notebookKey &&
                r.editorId === owner.editorId &&
                r.scope === "private" &&
                r.reason === reason,
            );
            const record: QuarantineExportRecord = {
              quarantineId: match?.quarantineId ?? generateSafeId("quarantine"),
              gatewayScope: owner.gatewayScope,
              personProfileId: owner.personProfileId,
              notebookKey: owner.notebookKey,
              editorId: owner.editorId,
              scope: "private",
              reason,
              text: exportedText,
              pendingOpCount: 1,
              createdAtMs,
              expiresAtMs: createdAtMs + quarantineRetentionMs,
            };
            qStore.put(record);
            setResult(record);
          };
        },
      );
    },

    async getTeamState(owner) {
      const database = await ensureDb();
      const tx = database.transaction([STORE_TEAM_CHECKPOINTS, STORE_TEAM_OUTBOX], "readonly");
      const checkpointReq = tx.objectStore(STORE_TEAM_CHECKPOINTS).get(ownerRecordKey(owner));
      const outboxReq = tx
        .objectStore(STORE_TEAM_OUTBOX)
        .index("byOwner")
        .getAll([owner.gatewayScope, owner.personProfileId, owner.notebookKey, owner.editorId]);
      const [rawCheckpoint, rawOutbox] = await Promise.all([
        requestAsPromise<TeamCheckpointRecord | undefined>(checkpointReq),
        requestAsPromise<TeamOutboxOpRecord[]>(outboxReq),
      ]);
      const checkpoint = rawCheckpoint
        ? {
            ...rawCheckpoint,
            stateUpdate: toUint8Array(rawCheckpoint.stateUpdate),
          }
        : null;
      const outbox = (rawOutbox ?? [])
        .map((op) => ({
          ...op,
          updateBytes: toUint8Array(op.updateBytes),
        }))
        .sort((a, b) => a.editorSeq - b.editorSeq);
      return { checkpoint, outbox };
    },

    async appendTeamOutboxOp(owner, op, checkpointMeta): Promise<TeamOutboxOpRecord> {
      const key = opRecordKey(owner, op.editorSeq);
      const record: TeamOutboxOpRecord = {
        opRecordKey: key,
        gatewayScope: owner.gatewayScope,
        personProfileId: owner.personProfileId,
        notebookKey: owner.notebookKey,
        editorId: owner.editorId,
        epoch: op.epoch,
        operationId: op.operationId,
        editorSeq: op.editorSeq,
        localGeneration: op.localGeneration,
        clientId: op.clientId,
        updateBytes: new Uint8Array(op.updateBytes),
        updateBase64: op.updateBase64,
        updateSha256: op.updateSha256,
        createdAtMs: now(),
        status: "pending",
      };

      const stores = checkpointMeta
        ? [STORE_TEAM_OUTBOX, STORE_TEAM_CHECKPOINTS]
        : [STORE_TEAM_OUTBOX];

      return runTx<TeamOutboxOpRecord>(stores, "readwrite", (tx, setResult) => {
        const outboxStore = tx.objectStore(STORE_TEAM_OUTBOX);
        // Check immutability: never overwrite an already-persisted op with different bytes/ID!
        const existingReq = outboxStore.get(key);
        existingReq.onsuccess = () => {
          const existing = existingReq.result as TeamOutboxOpRecord | undefined;
          if (existing) {
            if (
              existing.operationId !== record.operationId ||
              existing.updateSha256 !== record.updateSha256
            ) {
              tx.abort();
              return;
            }
            setResult({ ...existing, updateBytes: toUint8Array(existing.updateBytes) });
            return;
          }
          outboxStore.put(record);
          if (checkpointMeta) {
            const cpKey = ownerRecordKey(owner);
            const cpStore = tx.objectStore(STORE_TEAM_CHECKPOINTS);
            const cpReq = cpStore.get(cpKey);
            cpReq.onsuccess = () => {
              const prev = cpReq.result as TeamCheckpointRecord | undefined;
              // F2 invariant: NEVER advance committedSeq/checkpointSeq without a matching stateUpdate!
              const hasStateUpdate = checkpointMeta.stateUpdate !== undefined;
              const nextCp: TeamCheckpointRecord = {
                recordKey: cpKey,
                gatewayScope: owner.gatewayScope,
                personProfileId: owner.personProfileId,
                notebookKey: owner.notebookKey,
                editorId: owner.editorId,
                epoch: checkpointMeta.epoch,
                committedSeq:
                  hasStateUpdate && checkpointMeta.committedSeq !== undefined
                    ? checkpointMeta.committedSeq
                    : (prev?.committedSeq ?? 0),
                checkpointSeq:
                  hasStateUpdate && checkpointMeta.checkpointSeq !== undefined
                    ? checkpointMeta.checkpointSeq
                    : (prev?.checkpointSeq ?? 0),
                stateUpdate: hasStateUpdate
                  ? new Uint8Array(checkpointMeta.stateUpdate!)
                  : prev
                    ? toUint8Array(prev.stateUpdate)
                    : new Uint8Array(0),
                clientId: checkpointMeta.clientId,
                nextEditorSeq: checkpointMeta.nextEditorSeq,
                acknowledgedGeneration: checkpointMeta.acknowledgedGeneration,
                updatedAtMs: now(),
              };
              cpStore.put(nextCp);
            };
          }
          setResult(record);
        };
      });
    },

    async ackTeamOutboxOp(owner, ack): Promise<{ cleared: boolean; remainingCount: number }> {
      const targetKey = opRecordKey(owner, ack.editorSeq);
      const cpKey = ownerRecordKey(owner);

      return runTx<{ cleared: boolean; remainingCount: number }>(
        [STORE_TEAM_OUTBOX, STORE_TEAM_CHECKPOINTS],
        "readwrite",
        (tx, setResult) => {
          const outboxStore = tx.objectStore(STORE_TEAM_OUTBOX);
          const cpStore = tx.objectStore(STORE_TEAM_CHECKPOINTS);

          const getReq = outboxStore.get(targetKey);
          getReq.onsuccess = () => {
            const existing = getReq.result as TeamOutboxOpRecord | undefined;
            const matches =
              existing !== undefined &&
              existing.operationId === ack.operationId &&
              existing.updateSha256 === ack.updateSha256 &&
              existing.editorSeq === ack.editorSeq;

            if (matches) {
              outboxStore.delete(targetKey);
            }

            const cpReq = cpStore.get(cpKey);
            cpReq.onsuccess = () => {
              const prev = cpReq.result as TeamCheckpointRecord | undefined;
              if (prev) {
                // F2 invariant: NEVER advance committedSeq beyond what stateUpdate actually contains!
                // If caller supplies a fresh stateUpdate + its exact pulled stateCommittedSeq, persist
                // both atomically in this same transaction so own acked edits survive abrupt reload.
                const hasFreshState = ack.stateUpdate !== undefined;
                const updatedCp: TeamCheckpointRecord = {
                  ...prev,
                  stateUpdate: hasFreshState
                    ? new Uint8Array(ack.stateUpdate!)
                    : toUint8Array(prev.stateUpdate),
                  committedSeq:
                    hasFreshState && ack.stateCommittedSeq !== undefined
                      ? Math.max(prev.committedSeq, ack.stateCommittedSeq)
                      : prev.committedSeq,
                  checkpointSeq:
                    hasFreshState && ack.stateCheckpointSeq !== undefined
                      ? Math.max(prev.checkpointSeq, ack.stateCheckpointSeq)
                      : prev.checkpointSeq,
                  acknowledgedGeneration: Math.max(
                    prev.acknowledgedGeneration,
                    ack.localGeneration,
                  ),
                  updatedAtMs: now(),
                };
                cpStore.put(updatedCp);
              }

              const countReq = outboxStore
                .index("byOwner")
                .count([
                  owner.gatewayScope,
                  owner.personProfileId,
                  owner.notebookKey,
                  owner.editorId,
                ]);
              countReq.onsuccess = () => {
                setResult({ cleared: matches, remainingCount: countReq.result });
              };
            };
          };
        },
      );
    },

    async compactTeamCheckpoint(
      owner,
      checkpoint,
    ): Promise<{ checkpoint: TeamCheckpointRecord; preservedOutboxCount: number }> {
      const cpKey = ownerRecordKey(owner);
      const nextRecord: TeamCheckpointRecord = {
        recordKey: cpKey,
        gatewayScope: owner.gatewayScope,
        personProfileId: owner.personProfileId,
        notebookKey: owner.notebookKey,
        editorId: owner.editorId,
        epoch: checkpoint.epoch,
        committedSeq: checkpoint.committedSeq,
        checkpointSeq: checkpoint.checkpointSeq,
        stateUpdate: new Uint8Array(checkpoint.stateUpdate),
        clientId: checkpoint.clientId,
        nextEditorSeq: checkpoint.nextEditorSeq,
        acknowledgedGeneration: checkpoint.acknowledgedGeneration,
        updatedAtMs: now(),
      };

      // Transactionally update checkpoint while preserving EVERY unacked outbox operation!
      return runTx<{ checkpoint: TeamCheckpointRecord; preservedOutboxCount: number }>(
        [STORE_TEAM_CHECKPOINTS, STORE_TEAM_OUTBOX],
        "readwrite",
        (tx, setResult) => {
          const cpStore = tx.objectStore(STORE_TEAM_CHECKPOINTS);
          const outboxStore = tx.objectStore(STORE_TEAM_OUTBOX);
          cpStore.put(nextRecord);
          const countReq = outboxStore
            .index("byOwner")
            .count([owner.gatewayScope, owner.personProfileId, owner.notebookKey, owner.editorId]);
          countReq.onsuccess = () => {
            setResult({
              checkpoint: nextRecord,
              preservedOutboxCount: countReq.result,
            });
          };
        },
      );
    },

    async quarantineTeamOutbox(
      owner,
      reason,
      exportedText,
      opts,
    ): Promise<QuarantineExportRecord> {
      const createdAtMs = now();
      const clearEditorState = Boolean(opts?.clearEditorState);
      const cpKey = ownerRecordKey(owner);
      const stores = clearEditorState
        ? [
            STORE_TEAM_CHECKPOINTS,
            STORE_TEAM_OUTBOX,
            STORE_TEAM_RECOVERY_STATE,
            STORE_QUARANTINE_EXPORTS,
          ]
        : [STORE_TEAM_OUTBOX, STORE_QUARANTINE_EXPORTS];
      return runTx<QuarantineExportRecord>(stores, "readwrite", (tx, setResult) => {
        const outboxStore = tx.objectStore(STORE_TEAM_OUTBOX);
        const qStore = tx.objectStore(STORE_QUARANTINE_EXPORTS);
        const allReq = outboxStore
          .index("byOwner")
          .getAll([owner.gatewayScope, owner.personProfileId, owner.notebookKey, owner.editorId]);
        allReq.onsuccess = () => {
          const ops = (allReq.result as TeamOutboxOpRecord[]) ?? [];
          if (clearEditorState) {
            tx.objectStore(STORE_TEAM_CHECKPOINTS).delete(cpKey);
            tx.objectStore(STORE_TEAM_RECOVERY_STATE).delete(cpKey);
            for (const op of ops) {
              outboxStore.delete(op.opRecordKey);
            }
          } else {
            for (const op of ops) {
              outboxStore.put({
                ...op,
                status: "quarantined",
                quarantineReason: reason,
              });
            }
          }
          const existingReq = qStore
            .index("byGatewayAccount")
            .getAll([owner.gatewayScope, owner.personProfileId]);
          existingReq.onsuccess = () => {
            const existingRows = (existingReq.result as QuarantineExportRecord[]) ?? [];
            const match = existingRows.find(
              (r) =>
                r.notebookKey === owner.notebookKey &&
                r.editorId === owner.editorId &&
                r.scope === "team" &&
                r.reason === reason,
            );
            const record: QuarantineExportRecord = {
              quarantineId: match?.quarantineId ?? generateSafeId("quarantine"),
              gatewayScope: owner.gatewayScope,
              personProfileId: owner.personProfileId,
              notebookKey: owner.notebookKey,
              editorId: owner.editorId,
              scope: "team",
              reason,
              text: exportedText,
              pendingOpCount: Math.max(ops.length, match?.pendingOpCount ?? 0, 1),
              createdAtMs,
              expiresAtMs: createdAtMs + quarantineRetentionMs,
            };
            qStore.put(record);
            setResult(record);
          };
        };
      });
    },

    async clearTeamEditorState(owner): Promise<void> {
      const cpKey = ownerRecordKey(owner);
      await runTx<void>([STORE_TEAM_CHECKPOINTS, STORE_TEAM_OUTBOX], "readwrite", (tx) => {
        tx.objectStore(STORE_TEAM_CHECKPOINTS).delete(cpKey);
        const outboxStore = tx.objectStore(STORE_TEAM_OUTBOX);
        const keysReq = outboxStore
          .index("byOwner")
          .getAllKeys([
            owner.gatewayScope,
            owner.personProfileId,
            owner.notebookKey,
            owner.editorId,
          ]);
        keysReq.onsuccess = () => {
          for (const key of keysReq.result ?? []) {
            outboxStore.delete(key);
          }
        };
      });
    },

    async getTeamRecoveryState(owner): Promise<TeamRecoveryStateRecord | null> {
      const database = await ensureDb();
      const tx = database.transaction([STORE_TEAM_RECOVERY_STATE], "readonly");
      const result = await requestAsPromise<TeamRecoveryStateRecord | undefined>(
        tx.objectStore(STORE_TEAM_RECOVERY_STATE).get(ownerRecordKey(owner)),
      );
      return result ?? null;
    },

    async saveTeamRecoveryPendingOp(
      owner,
      pendingOp,
      lastAcceptedRecoverySeq,
    ): Promise<TeamRecoveryStateRecord> {
      const key = ownerRecordKey(owner);
      return runTx<TeamRecoveryStateRecord>(
        [STORE_TEAM_RECOVERY_STATE],
        "readwrite",
        (tx, setResult) => {
          const store = tx.objectStore(STORE_TEAM_RECOVERY_STATE);
          const req = store.get(key);
          req.onsuccess = () => {
            const prev = req.result as TeamRecoveryStateRecord | undefined;
            const next: TeamRecoveryStateRecord = {
              recordKey: key,
              gatewayScope: owner.gatewayScope,
              personProfileId: owner.personProfileId,
              notebookKey: owner.notebookKey,
              editorId: owner.editorId,
              lastAcceptedRecoverySeq: Math.max(
                prev?.lastAcceptedRecoverySeq ?? 0,
                lastAcceptedRecoverySeq,
              ),
              pendingOp: { ...pendingOp },
              updatedAtMs: now(),
            };
            store.put(next);
            setResult(next);
          };
        },
      );
    },

    async commitTeamRecoveryAck(owner, ack): Promise<TeamRecoveryStateRecord> {
      const key = ownerRecordKey(owner);
      return runTx<TeamRecoveryStateRecord>(
        [STORE_TEAM_RECOVERY_STATE],
        "readwrite",
        (tx, setResult) => {
          const store = tx.objectStore(STORE_TEAM_RECOVERY_STATE);
          const req = store.get(key);
          req.onsuccess = () => {
            const prev = req.result as TeamRecoveryStateRecord | undefined;
            const next: TeamRecoveryStateRecord = {
              recordKey: key,
              gatewayScope: owner.gatewayScope,
              personProfileId: owner.personProfileId,
              notebookKey: owner.notebookKey,
              editorId: owner.editorId,
              lastAcceptedRecoverySeq: Math.max(
                prev?.lastAcceptedRecoverySeq ?? 0,
                ack.editorSeq,
              ),
              pendingOp:
                prev?.pendingOp && prev.pendingOp.operationId !== ack.operationId
                  ? prev.pendingOp
                  : null,
              updatedAtMs: now(),
            };
            store.put(next);
            setResult(next);
          };
        },
      );
    },

    async clearTeamRecoveryPendingOp(owner, expectedOperationId): Promise<void> {
      const key = ownerRecordKey(owner);
      await runTx<void>([STORE_TEAM_RECOVERY_STATE], "readwrite", (tx) => {
        const store = tx.objectStore(STORE_TEAM_RECOVERY_STATE);
        const req = store.get(key);
        req.onsuccess = () => {
          const prev = req.result as TeamRecoveryStateRecord | undefined;
          if (prev && prev.pendingOp?.operationId === expectedOperationId) {
            store.put({
              ...prev,
              pendingOp: null,
              updatedAtMs: now(),
            });
          }
        };
      });
    },

    async listAccountsWithData(gatewayScope: string): Promise<readonly string[]> {
      const [drafts, privStates, checkpoints, outbox, recStates, prefs] = await Promise.all([
        readAllByIndex<PrivateDraftRecord>(STORE_PRIVATE_DRAFTS, "byGateway", gatewayScope),
        readAllByIndex<PrivateEditorMetaRecord>(STORE_PRIVATE_STATE, "byGateway", gatewayScope),
        readAllByIndex<TeamCheckpointRecord>(STORE_TEAM_CHECKPOINTS, "byGateway", gatewayScope),
        readAllByIndex<TeamOutboxOpRecord>(STORE_TEAM_OUTBOX, "byGateway", gatewayScope),
        readAllByIndex<TeamRecoveryStateRecord>(STORE_TEAM_RECOVERY_STATE, "byGateway", gatewayScope),
        readAllByIndex<NotebookUiPrefsRecord>(STORE_UI_PREFS, "byGateway", gatewayScope),
      ]);
      const accounts = new Set<string>();
      for (const r of drafts) accounts.add(r.personProfileId);
      for (const r of privStates) accounts.add(r.personProfileId);
      for (const r of checkpoints) accounts.add(r.personProfileId);
      for (const r of outbox) accounts.add(r.personProfileId);
      for (const r of recStates) accounts.add(r.personProfileId);
      for (const r of prefs) accounts.add(r.personProfileId);
      return [...accounts].sort();
    },

    async hasPendingForAccount(gatewayScope: string, personProfileId: string): Promise<boolean> {
      const [drafts, outbox] = await Promise.all([
        readAllByIndex<PrivateDraftRecord>(STORE_PRIVATE_DRAFTS, "byGatewayAccount", [
          gatewayScope,
          personProfileId,
        ]),
        readAllByIndex<TeamOutboxOpRecord>(STORE_TEAM_OUTBOX, "byGatewayAccount", [
          gatewayScope,
          personProfileId,
        ]),
      ]);
      return drafts.length > 0 || outbox.length > 0;
    },

    async hasPendingForScope(
      gatewayScope: string,
      personProfileId: string,
      scope: "private" | "team",
    ): Promise<boolean> {
      if (scope === "private") {
        const drafts = await readAllByIndex<PrivateDraftRecord>(
          STORE_PRIVATE_DRAFTS,
          "byGatewayAccount",
          [gatewayScope, personProfileId],
        );
        return drafts.length > 0;
      }
      const outbox = await readAllByIndex<TeamOutboxOpRecord>(
        STORE_TEAM_OUTBOX,
        "byGatewayAccount",
        [gatewayScope, personProfileId],
      );
      return outbox.length > 0;
    },

    async quarantineMissingPagesForScope(params): Promise<readonly QuarantineExportRecord[]> {
      const { gatewayScope, personProfileId, scope, rootNotebookKey, activePageIds } = params;
      const activeNotebookKeys = new Set(
        activePageIds.map((pid) => notebookKeyForPage(rootNotebookKey, pid)),
      );
      const belongsToScope = (notebookKey: string): boolean =>
        notebookKey === rootNotebookKey || notebookKey.startsWith(`${rootNotebookKey}:page:`);
      const accountKey: IDBValidKey = [gatewayScope, personProfileId];
      const createdAtMs = now();
      const expiresAtMs = createdAtMs + quarantineRetentionMs;

      if (scope === "private") {
        return runTx<readonly QuarantineExportRecord[]>(
          [STORE_PRIVATE_DRAFTS, STORE_PRIVATE_STATE, STORE_QUARANTINE_EXPORTS],
          "readwrite",
          (tx, setResult) => {
            const draftStore = tx.objectStore(STORE_PRIVATE_DRAFTS);
            const stateStore = tx.objectStore(STORE_PRIVATE_STATE);
            const qStore = tx.objectStore(STORE_QUARANTINE_EXPORTS);

            const draftsReq = draftStore.index("byGatewayAccount").getAll(accountKey);
            const statesReq = stateStore.index("byGatewayAccount").getAll(accountKey);
            const qReq = qStore.index("byGatewayAccount").getAll(accountKey);

            let drafts: PrivateDraftRecord[] | null = null;
            let states: PrivateEditorMetaRecord[] | null = null;
            let existingQ: QuarantineExportRecord[] | null = null;

            const finish = () => {
              if (!drafts || !states || !existingQ) {
                return;
              }
              const created: QuarantineExportRecord[] = [];
              for (const draft of drafts) {
                if (!belongsToScope(draft.notebookKey) || activeNotebookKeys.has(draft.notebookKey)) {
                  continue;
                }
                if (draft.text.length > 0) {
                  const match = existingQ.find(
                    (r) =>
                      r.notebookKey === draft.notebookKey &&
                      r.editorId === draft.editorId &&
                      r.scope === "private" &&
                      r.reason === "PAGE_DELETED",
                  );
                  const rec: QuarantineExportRecord = {
                    quarantineId: match?.quarantineId ?? generateSafeId("quarantine"),
                    gatewayScope,
                    personProfileId,
                    notebookKey: draft.notebookKey,
                    editorId: draft.editorId,
                    scope: "private",
                    reason: "PAGE_DELETED",
                    text: draft.text,
                    pendingOpCount: 1,
                    createdAtMs,
                    expiresAtMs,
                  };
                  qStore.put(rec);
                  created.push(rec);
                }
                draftStore.delete(draft.recordKey);
              }
              for (const st of states) {
                if (belongsToScope(st.notebookKey) && !activeNotebookKeys.has(st.notebookKey)) {
                  stateStore.delete(st.recordKey);
                }
              }
              setResult(created);
            };

            draftsReq.onsuccess = () => {
              drafts = (draftsReq.result as PrivateDraftRecord[]) ?? [];
              finish();
            };
            statesReq.onsuccess = () => {
              states = (statesReq.result as PrivateEditorMetaRecord[]) ?? [];
              finish();
            };
            qReq.onsuccess = () => {
              existingQ = (qReq.result as QuarantineExportRecord[]) ?? [];
              finish();
            };
          },
        );
      }

      return runTx<readonly QuarantineExportRecord[]>(
        [
          STORE_TEAM_CHECKPOINTS,
          STORE_TEAM_OUTBOX,
          STORE_TEAM_RECOVERY_STATE,
          STORE_QUARANTINE_EXPORTS,
        ],
        "readwrite",
        (tx, setResult) => {
          const cpStore = tx.objectStore(STORE_TEAM_CHECKPOINTS);
          const outboxStore = tx.objectStore(STORE_TEAM_OUTBOX);
          const recStore = tx.objectStore(STORE_TEAM_RECOVERY_STATE);
          const qStore = tx.objectStore(STORE_QUARANTINE_EXPORTS);

          const cpReq = cpStore.index("byGatewayAccount").getAll(accountKey);
          const outboxReq = outboxStore.index("byGatewayAccount").getAll(accountKey);
          const recReq = recStore.index("byGatewayAccount").getAll(accountKey);
          const qReq = qStore.index("byGatewayAccount").getAll(accountKey);

          let checkpoints: TeamCheckpointRecord[] | null = null;
          let outbox: TeamOutboxOpRecord[] | null = null;
          let recoveryStates: TeamRecoveryStateRecord[] | null = null;
          let existingQ: QuarantineExportRecord[] | null = null;

          const finish = () => {
            if (!checkpoints || !outbox || !recoveryStates || !existingQ) {
              return;
            }
            const cpByEditor = new Map<string, TeamCheckpointRecord>();
            for (const cp of checkpoints) {
              if (belongsToScope(cp.notebookKey) && !activeNotebookKeys.has(cp.notebookKey)) {
                cpByEditor.set(`${cp.notebookKey}::${cp.editorId}`, cp);
                cpStore.delete(cp.recordKey);
              }
            }
            const opsByEditor = new Map<string, TeamOutboxOpRecord[]>();
            for (const op of outbox) {
              if (!belongsToScope(op.notebookKey) || activeNotebookKeys.has(op.notebookKey)) {
                continue;
              }
              const key = `${op.notebookKey}::${op.editorId}`;
              const list = opsByEditor.get(key) ?? [];
              list.push(op);
              opsByEditor.set(key, list);
              outboxStore.delete(op.opRecordKey);
            }
            for (const rs of recoveryStates) {
              if (belongsToScope(rs.notebookKey) && !activeNotebookKeys.has(rs.notebookKey)) {
                recStore.delete(rs.recordKey);
              }
            }

            const created: QuarantineExportRecord[] = [];
            for (const [editorKey, ops] of opsByEditor.entries()) {
              const first = ops[0]!;
              const cp = cpByEditor.get(editorKey);
              const reconstructed = reconstructTeamPendingText(cp, ops);
              if (reconstructed.length === 0) {
                continue;
              }
              const match = existingQ.find(
                (r) =>
                  r.notebookKey === first.notebookKey &&
                  r.editorId === first.editorId &&
                  r.scope === "team" &&
                  r.reason === "PAGE_DELETED",
              );
              const rec: QuarantineExportRecord = {
                quarantineId: match?.quarantineId ?? generateSafeId("quarantine"),
                gatewayScope,
                personProfileId,
                notebookKey: first.notebookKey,
                editorId: first.editorId,
                scope: "team",
                reason: "PAGE_DELETED",
                text: reconstructed,
                pendingOpCount: ops.length,
                createdAtMs,
                expiresAtMs,
              };
              qStore.put(rec);
              created.push(rec);
            }
            setResult(created);
          };

          cpReq.onsuccess = () => {
            checkpoints = (cpReq.result as TeamCheckpointRecord[]) ?? [];
            finish();
          };
          outboxReq.onsuccess = () => {
            outbox = (outboxReq.result as TeamOutboxOpRecord[]) ?? [];
            finish();
          };
          recReq.onsuccess = () => {
            recoveryStates = (recReq.result as TeamRecoveryStateRecord[]) ?? [];
            finish();
          };
          qReq.onsuccess = () => {
            existingQ = (qReq.result as QuarantineExportRecord[]) ?? [];
            finish();
          };
        },
      );
    },

    async exportPendingForAccount(
      gatewayScope: string,
      personProfileId: string,
      reason: string,
    ): Promise<PendingExportBundle> {
      const [drafts, checkpoints, outbox] = await Promise.all([
        readAllByIndex<PrivateDraftRecord>(STORE_PRIVATE_DRAFTS, "byGatewayAccount", [
          gatewayScope,
          personProfileId,
        ]),
        readAllByIndex<TeamCheckpointRecord>(STORE_TEAM_CHECKPOINTS, "byGatewayAccount", [
          gatewayScope,
          personProfileId,
        ]),
        readAllByIndex<TeamOutboxOpRecord>(STORE_TEAM_OUTBOX, "byGatewayAccount", [
          gatewayScope,
          personProfileId,
        ]),
      ]);

      const timestamp = now();
      const items: Array<PendingExportBundle["items"][number]> = [];

      for (const draft of drafts) {
        items.push({
          scope: "private",
          notebookKey: draft.notebookKey,
          editorId: draft.editorId,
          pendingOpCount: 1,
          filename: `private-notebook-pending-${draft.editorId}.txt`,
          text: draft.text,
        });
      }

      const cpByEditor = new Map<string, TeamCheckpointRecord>();
      for (const cp of checkpoints) {
        cpByEditor.set(`${cp.notebookKey}::${cp.editorId}`, cp);
      }
      const opsByEditor = new Map<string, TeamOutboxOpRecord[]>();
      for (const op of outbox) {
        const key = `${op.notebookKey}::${op.editorId}`;
        const list = opsByEditor.get(key) ?? [];
        list.push(op);
        opsByEditor.set(key, list);
      }

      for (const [editorKey, ops] of opsByEditor.entries()) {
        const first = ops[0]!;
        const cp = cpByEditor.get(editorKey);
        const text = reconstructTeamPendingText(cp, ops);
        items.push({
          scope: "team",
          notebookKey: first.notebookKey,
          editorId: first.editorId,
          pendingOpCount: ops.length,
          filename: `team-notebook-pending-${first.editorId}.txt`,
          text,
        });
      }

      return {
        personProfileId,
        gatewayScope,
        reason,
        createdAtMs: timestamp,
        items,
      };
    },

    async quarantineAndClearAccount(
      gatewayScope: string,
      personProfileId: string,
      reason: string,
    ): Promise<PendingExportBundle> {
      const bundle = await this.exportPendingForAccount(gatewayScope, personProfileId, reason);
      const accountKey: IDBValidKey = [gatewayScope, personProfileId];
      const expiresAtMs = bundle.createdAtMs + quarantineRetentionMs;

      await runTx<void>(
        [
          STORE_PRIVATE_DRAFTS,
          STORE_PRIVATE_STATE,
          STORE_TEAM_CHECKPOINTS,
          STORE_TEAM_OUTBOX,
          STORE_TEAM_RECOVERY_STATE,
          STORE_UI_PREFS,
          STORE_QUARANTINE_EXPORTS,
        ],
        "readwrite",
        (tx) => {
          const qStore = tx.objectStore(STORE_QUARANTINE_EXPORTS);
          for (const item of bundle.items) {
            const qRecord: QuarantineExportRecord = {
              quarantineId: generateSafeId("quarantine"),
              gatewayScope,
              personProfileId,
              notebookKey: item.notebookKey,
              editorId: item.editorId,
              scope: item.scope,
              reason,
              text: item.text,
              pendingOpCount: item.pendingOpCount,
              createdAtMs: bundle.createdAtMs,
              expiresAtMs,
            };
            qStore.put(qRecord);
          }

          for (const storeName of [
            STORE_PRIVATE_DRAFTS,
            STORE_PRIVATE_STATE,
            STORE_TEAM_CHECKPOINTS,
            STORE_TEAM_OUTBOX,
            STORE_TEAM_RECOVERY_STATE,
            STORE_UI_PREFS,
          ]) {
            const store = tx.objectStore(storeName);
            const keysReq = store.index("byGatewayAccount").getAllKeys(accountKey);
            keysReq.onsuccess = () => {
              for (const k of keysReq.result ?? []) {
                store.delete(k);
              }
            };
          }
        },
      );

      return bundle;
    },

    async listOwnerRecoveryExports(
      gatewayScope: string,
      personProfileId: string,
    ): Promise<readonly QuarantineExportRecord[]> {
      const nowMs = now();
      const own = await readAllByIndex<QuarantineExportRecord>(
        STORE_QUARANTINE_EXPORTS,
        "byGatewayAccount",
        [gatewayScope, personProfileId],
      );
      const expiredIds: string[] = [];
      const active: QuarantineExportRecord[] = [];
      for (const rec of own) {
        if (rec.personProfileId !== personProfileId) {
          continue;
        }
        const expires = typeof rec.expiresAtMs === "number" ? rec.expiresAtMs : 0;
        if (expires <= nowMs) {
          expiredIds.push(rec.quarantineId);
        } else {
          active.push(rec);
        }
      }
      if (expiredIds.length > 0) {
        await this.deleteQuarantineExports(gatewayScope, personProfileId, expiredIds).catch(
          () => {},
        );
      }
      return active.sort((a, b) => b.createdAtMs - a.createdAtMs);
    },

    async deleteQuarantineExports(
      gatewayScope: string,
      personProfileId: string,
      quarantineIds: readonly string[],
    ): Promise<number> {
      if (quarantineIds.length === 0) {
        return 0;
      }
      return runTx<number>([STORE_QUARANTINE_EXPORTS], "readwrite", (tx, setResult) => {
        const store = tx.objectStore(STORE_QUARANTINE_EXPORTS);
        let deleted = 0;
        let remaining = quarantineIds.length;
        for (const id of quarantineIds) {
          const req = store.get(id);
          req.onsuccess = () => {
            const existing = req.result as QuarantineExportRecord | undefined;
            if (
              existing &&
              existing.gatewayScope === gatewayScope &&
              existing.personProfileId === personProfileId
            ) {
              store.delete(id);
              deleted += 1;
            }
            remaining -= 1;
            if (remaining === 0) {
              setResult(deleted);
            }
          };
        }
      });
    },

    async pruneExpiredQuarantineExports(gatewayScope: string): Promise<number> {
      const nowMs = now();
      return runTx<number>([STORE_QUARANTINE_EXPORTS], "readwrite", (tx, setResult) => {
        const store = tx.objectStore(STORE_QUARANTINE_EXPORTS);
        const allReq = store.index("byGateway").getAll(gatewayScope);
        allReq.onsuccess = () => {
          const rows = (allReq.result as QuarantineExportRecord[]) ?? [];
          let deleted = 0;
          for (const row of rows) {
            const expires = typeof row.expiresAtMs === "number" ? row.expiresAtMs : 0;
            if (expires <= nowMs) {
              store.delete(row.quarantineId);
              deleted += 1;
            }
          }
          setResult(deleted);
        };
      });
    },

    async getUiPrefs(
      gatewayScope: string,
      personProfileId: string,
    ): Promise<NotebookUiPrefsRecord | null> {
      const database = await ensureDb();
      const tx = database.transaction([STORE_UI_PREFS], "readonly");
      const result = await requestAsPromise<NotebookUiPrefsRecord | undefined>(
        tx.objectStore(STORE_UI_PREFS).get(prefRecordKey(gatewayScope, personProfileId)),
      );
      return result ?? null;
    },

    async saveUiPrefs(gatewayScope, personProfileId, patch): Promise<NotebookUiPrefsRecord> {
      const key = prefRecordKey(gatewayScope, personProfileId);
      return runTx<NotebookUiPrefsRecord>([STORE_UI_PREFS], "readwrite", (tx, setResult) => {
        const store = tx.objectStore(STORE_UI_PREFS);
        const req = store.get(key);
        req.onsuccess = () => {
          const prev = req.result as NotebookUiPrefsRecord | undefined;
          let mergedPageViewState: Record<string, PageViewStateEntry> | undefined =
            prev?.pageViewState ? { ...prev.pageViewState } : undefined;
          if (patch.pageViewState) {
            mergedPageViewState = { ...(mergedPageViewState ?? {}) };
            for (const [k, v] of Object.entries(patch.pageViewState)) {
              mergedPageViewState[k] = {
                ...(mergedPageViewState[k] ?? {}),
                ...v,
              };
            }
            const keys = Object.keys(mergedPageViewState);
            if (keys.length > 100) {
              for (const drop of keys.slice(0, keys.length - 100)) {
                delete mergedPageViewState[drop];
              }
            }
          }
          const next: NotebookUiPrefsRecord = {
            prefKey: key,
            gatewayScope,
            personProfileId,
            lastTab: patch.lastTab ?? prev?.lastTab ?? "private",
            ...(patch.privateSelection !== undefined
              ? { privateSelection: patch.privateSelection }
              : prev?.privateSelection !== undefined
                ? { privateSelection: prev.privateSelection }
                : {}),
            ...(patch.privateScrollTop !== undefined
              ? { privateScrollTop: patch.privateScrollTop }
              : prev?.privateScrollTop !== undefined
                ? { privateScrollTop: prev.privateScrollTop }
                : {}),
            ...(patch.teamSelection !== undefined
              ? { teamSelection: patch.teamSelection }
              : prev?.teamSelection !== undefined
                ? { teamSelection: prev.teamSelection }
                : {}),
            ...(patch.teamScrollTop !== undefined
              ? { teamScrollTop: patch.teamScrollTop }
              : prev?.teamScrollTop !== undefined
                ? { teamScrollTop: prev.teamScrollTop }
                : {}),
            ...(patch.privatePaneCount !== undefined
              ? { privatePaneCount: patch.privatePaneCount }
              : prev?.privatePaneCount !== undefined
                ? { privatePaneCount: prev.privatePaneCount }
                : {}),
            ...(patch.privateOpenPageIds !== undefined
              ? { privateOpenPageIds: patch.privateOpenPageIds }
              : prev?.privateOpenPageIds !== undefined
                ? { privateOpenPageIds: prev.privateOpenPageIds }
                : {}),
            ...(patch.privateFocusedPane !== undefined
              ? { privateFocusedPane: patch.privateFocusedPane }
              : prev?.privateFocusedPane !== undefined
                ? { privateFocusedPane: prev.privateFocusedPane }
                : {}),
            ...(patch.privateCachedPages !== undefined
              ? { privateCachedPages: patch.privateCachedPages.slice(0, 100) }
              : prev?.privateCachedPages !== undefined
                ? { privateCachedPages: prev.privateCachedPages }
                : {}),
            ...(patch.teamPaneCount !== undefined
              ? { teamPaneCount: patch.teamPaneCount }
              : prev?.teamPaneCount !== undefined
                ? { teamPaneCount: prev.teamPaneCount }
                : {}),
            ...(patch.teamOpenPageIds !== undefined
              ? { teamOpenPageIds: patch.teamOpenPageIds }
              : prev?.teamOpenPageIds !== undefined
                ? { teamOpenPageIds: prev.teamOpenPageIds }
                : {}),
            ...(patch.teamFocusedPane !== undefined
              ? { teamFocusedPane: patch.teamFocusedPane }
              : prev?.teamFocusedPane !== undefined
                ? { teamFocusedPane: prev.teamFocusedPane }
                : {}),
            ...(patch.teamCachedPages !== undefined
              ? { teamCachedPages: patch.teamCachedPages.slice(0, 100) }
              : prev?.teamCachedPages !== undefined
                ? { teamCachedPages: prev.teamCachedPages }
                : {}),
            ...(mergedPageViewState !== undefined ? { pageViewState: mergedPageViewState } : {}),
            updatedAtMs: now(),
          };
          store.put(next);
          setResult(next);
        };
      });
    },
  };
}
