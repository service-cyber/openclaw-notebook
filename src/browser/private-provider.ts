import type {
  PrivateConflictSnapshot,
  PrivateExportResult,
  PrivateGetResult,
  PrivateHistoryGetResult,
  PrivateHistoryListResult,
  PrivateRestoreResult,
  PrivateSaveResult,
} from "../shared/protocol.js";
import type {
  NotebookLocalStore,
  PendingPrivateRestoreOp,
  PrivateConflictView,
  PrivateDraftRecord,
  PrivateSentOp,
} from "./local-store.js";
import {
  DEFAULT_PAGE_ID,
  INITIAL_NOTEBOOK_EPOCH,
  NOTEBOOK_RPC_METHODS,
  NOTEBOOK_TEXT_MAX_BYTES,
  PRIVATE_CLEAN_REFRESH_MS,
  PRIVATE_DEBOUNCE_MS,
  PRIVATE_MAX_WAIT_MS,
  TEXT_WIRE_ENCODING,
  computeBackoffDelayMs,
  decodeUtf8TextBase64,
  encodeUtf8TextBase64,
  generateSafeId,
  parseRpcError,
  saveStatusLabel,
  sha256Utf8Hex,
  utf8ByteLength,
  type HostRpcClient,
  type SaveStatus,
  type SaveStatusSnapshot,
  type ScopedNotebookOwner,
} from "./protocol-helpers.js";

export type PendingPrivateRestoreSummary = Readonly<{
  historyId: string;
  expectedPreviewHash: string;
  epoch: number;
  baseRevision: number;
  createdAtMs: number;
}>;

export type PrivateHistoryDetail = Readonly<
  Omit<PrivateHistoryGetResult, "textEncoding" | "textBase64"> & {
    text: string;
  }
>;

export type PrivateExportDocument = Readonly<
  Omit<PrivateExportResult, "textEncoding" | "textBase64"> & {
    text: string;
  }
>;

export type PrivateProviderState = Readonly<{
  text: string;
  epoch: number;
  revision: number;
  contentHash: string;
  saveStatus: SaveStatusSnapshot;
  conflict: PrivateConflictView | null;
  pendingRestoreOp: PendingPrivateRestoreSummary | null;
  quarantinedText: string | null;
  quarantineReason: string | null;
  pageDeleted: boolean;
  online: boolean;
  visible: boolean;
}>;

export type PrivateProviderOptions = {
  rpc: HostRpcClient;
  localStore: NotebookLocalStore;
  owner: ScopedNotebookOwner;
  pageId?: string;
  debounceMs?: number;
  maxWaitMs?: number;
  cleanRefreshMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  random?: () => number;
  now?: () => number;
  initialOnline?: boolean;
  initialVisible?: boolean;
  onStateChange?: (state: PrivateProviderState) => void;
  onRemoteTextReplace?: (text: string) => void;
  onPageDeleted?: (pageId: string) => void;
};

export interface PrivateNotebookProvider {
  start(): Promise<PrivateProviderState>;
  getState(): PrivateProviderState;
  setLocalText(text: string): Promise<void>;
  flushNow(): Promise<void>;
  refreshIfClean(): Promise<boolean>;
  setOnline(online: boolean): void;
  setVisible(visible: boolean): void;
  resolveConflictKeepMine(): Promise<void>;
  resolveConflictAcceptServer(): Promise<void>;
  listHistory(limit?: number): Promise<PrivateHistoryListResult>;
  getHistory(historyId: string): Promise<PrivateHistoryDetail>;
  restoreHistory(historyId: string, expectedPreviewHash: string): Promise<PrivateRestoreResult>;
  retryPendingRestore(): Promise<PrivateRestoreResult>;
  exportServerText(): Promise<PrivateExportDocument>;
  exportLocalPendingText(): { filename: string; text: string };
  markPageDeleted(message: string): Promise<void>;
  dispose(): void;
}

function decodePrivateGet(remote: PrivateGetResult): Readonly<
  Omit<PrivateGetResult, "textEncoding" | "textBase64"> & { text: string }
> {
  const text = decodeUtf8TextBase64(
    remote.textBase64,
    remote.textBytes,
    remote.contentHash,
    "textBase64",
  );
  return {
    notebookKey: remote.notebookKey,
    scope: remote.scope,
    epoch: remote.epoch,
    revision: remote.revision,
    manifestSeq: remote.manifestSeq,
    text,
    textBytes: remote.textBytes,
    contentHash: remote.contentHash,
    updatedAtMs: remote.updatedAtMs,
    created: remote.created,
  };
}

function decodeConflictSnapshot(snap: PrivateConflictSnapshot): PrivateConflictView {
  const currentText = decodeUtf8TextBase64(
    snap.currentTextBase64,
    snap.currentTextBytes,
    snap.currentContentHash,
    "currentTextBase64",
  );
  return {
    notebookKey: snap.notebookKey,
    epoch: snap.epoch,
    currentRevision: snap.currentRevision,
    currentManifestSeq: snap.currentManifestSeq,
    currentContentHash: snap.currentContentHash,
    currentText,
    currentTextBytes: snap.currentTextBytes,
    updatedAtMs: snap.updatedAtMs,
  };
}

type LocalDraftState = {
  generation: number;
  epoch: number;
  baseRevision: number;
  text: string;
  contentHash: string;
};

type PendingRestoreCatchUp = Readonly<{
  replaceExpected: {
    operationId: string;
    editorSeq: number;
  };
  nextOp: PendingPrivateRestoreOp;
  serverLastAckSeq: number;
  preRestoreGen: number;
}>;

export function createPrivateNotebookProvider(
  options: PrivateProviderOptions,
): PrivateNotebookProvider {
  const debounceMs = options.debounceMs ?? PRIVATE_DEBOUNCE_MS;
  const maxWaitMs = options.maxWaitMs ?? PRIVATE_MAX_WAIT_MS;
  const cleanRefreshMs = options.cleanRefreshMs ?? PRIVATE_CLEAN_REFRESH_MS;
  const backoffBaseMs = options.backoffBaseMs ?? 500;
  const backoffMaxMs = options.backoffMaxMs ?? 15_000;
  const random = options.random ?? Math.random;
  const now = options.now ?? (() => Date.now());
  const pageId = options.pageId ?? DEFAULT_PAGE_ID;
  const pageParams = pageId !== DEFAULT_PAGE_ID ? { pageId } : {};

  let disposed = false;
  let online = options.initialOnline ?? true;
  let visible = options.initialVisible ?? true;
  let storageUnavailable = false;
  let pageDeleted = false;
  let pageDeletedPromise: Promise<void> | null = null;

  let text = "";
  let epoch = INITIAL_NOTEBOOK_EPOCH;
  let revision = 0;
  let contentHash = sha256Utf8Hex("");

  let localGeneration = 0;
  let localCommittedGeneration = 0;
  let ackedGeneration = 0;
  let lastConfirmedSaveAtMs: number | undefined;
  // Durable acknowledged editor sequence (restored from IDB; advanced ONLY on committed receipt).
  let lastAcceptedEditorSeq = 0;
  // Distinct latest locally authored draft vs immutable in-flight/uncertain sent operation!
  let latestDraft: LocalDraftState | null = null;
  let sentOp: PrivateSentOp | null = null;
  let pendingRestoreOp: PendingPrivateRestoreOp | null = null;
  let pendingRestoreCatchUp: PendingRestoreCatchUp | null = null;

  let conflict: PrivateConflictView | null = null;
  let quarantinedText: string | null = null;
  let quarantineReason: string | null = null;
  let failureErrorCode: string | undefined;
  let failureErrorMessage: string | undefined;
  let maintenanceRequired = false;
  let backoffAttempt = 0;

  let saveInFlight: Promise<void> | null = null;
  let restoreInFlight = false;
  let refreshInFlight: Promise<boolean> | null = null;
  let resetting = false;
  let resetInFlight: Promise<void> | null = null;
  let resetGeneration = 0;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;

  function buildSaveStatus(): SaveStatusSnapshot {
    const isDirty =
      localGeneration > ackedGeneration ||
      sentOp !== null ||
      latestDraft !== null ||
      pendingRestoreOp !== null;
    let status: SaveStatus;

    if (quarantinedText !== null || conflict !== null || storageUnavailable || pageDeleted) {
      status = "failed";
    } else if (!isDirty) {
      status = "server";
    } else if (localCommittedGeneration < localGeneration) {
      status = "saving-locally";
    } else if (!online) {
      status = "offline-device";
    } else if (
      failureErrorCode !== undefined &&
      !maintenanceRequired &&
      failureErrorCode !== "NETWORK_ERROR" &&
      failureErrorCode !== "STORAGE_OUTCOME_UNKNOWN" &&
      failureErrorCode !== "SERVER_CAPACITY_EXCEEDED" &&
      failureErrorCode !== "WORKER_TIMEOUT"
    ) {
      status = "failed";
    } else {
      status = "device-syncing";
    }

    return {
      status,
      label: saveStatusLabel(status),
      generation: localGeneration,
      localCommittedGeneration,
      ackedGeneration,
      pendingCount: isDirty ? 1 : 0,
      ...(lastConfirmedSaveAtMs !== undefined ? { lastConfirmedSaveAtMs } : {}),
      ...(failureErrorCode !== undefined ? { errorCode: failureErrorCode } : {}),
      ...(failureErrorMessage !== undefined ? { errorMessage: failureErrorMessage } : {}),
      ...(maintenanceRequired ? { maintenanceRequired: true } : {}),
      ...(status === "failed" || storageUnavailable || quarantinedText !== null
        ? { exportRequired: true }
        : {}),
      ...(storageUnavailable ? { storageUnavailable: true } : {}),
      ...(quarantinedText !== null ? { quarantined: true } : {}),
      ...(conflict !== null ? { conflictActive: true } : {}),
    };
  }

  function snapshotState(): PrivateProviderState {
    return {
      text,
      epoch,
      revision,
      contentHash,
      saveStatus: buildSaveStatus(),
      conflict,
      pendingRestoreOp:
        pendingRestoreOp !== null
          ? {
              historyId: pendingRestoreOp.historyId,
              expectedPreviewHash: pendingRestoreOp.expectedPreviewHash,
              epoch: pendingRestoreOp.epoch,
              baseRevision: pendingRestoreOp.baseRevision,
              createdAtMs: pendingRestoreOp.createdAtMs,
            }
          : null,
      quarantinedText,
      quarantineReason,
      pageDeleted,
      online,
      visible,
    };
  }

  async function handlePageDeleted(message: string): Promise<void> {
    if (pageDeletedPromise !== null) {
      await pageDeletedPromise;
      return;
    }
    pageDeleted = true;
    sentOp = null;
    pendingRestoreOp = null;
    pendingRestoreCatchUp = null;
    failureErrorCode = "PAGE_DELETED";
    failureErrorMessage = message;
    clearSaveTimers();
    clearRefreshTimer();
    const hasUnsaved = localGeneration > ackedGeneration || latestDraft !== null;
    const run = (async () => {
      if (hasUnsaved && text.length > 0) {
        quarantinedText = text;
        quarantineReason = "PAGE_DELETED";
        if (!storageUnavailable) {
          await options.localStore
            .quarantinePrivateDraft(options.owner, "PAGE_DELETED", text)
            .catch(() => {});
        }
      } else if (!storageUnavailable) {
        await options.localStore.clearPrivateDraftForce(options.owner).catch(() => {});
      }
      latestDraft = null;
      emitState();
      options.onPageDeleted?.(pageId);
    })();
    pageDeletedPromise = run;
    await run;
  }

  function emitState(): void {
    if (!disposed) {
      options.onStateChange?.(snapshotState());
    }
  }

  function clearSaveTimers(): void {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function clearRefreshTimer(): void {
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  }

  function scheduleCleanRefresh(): void {
    clearRefreshTimer();
    if (disposed || resetting || !visible || !online || quarantinedText !== null || pendingRestoreOp !== null || pageDeleted) {
      return;
    }
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refreshIfClean().finally(() => {
        scheduleCleanRefresh();
      });
    }, cleanRefreshMs);
  }

  function scheduleDebouncedSave(): void {
    if (disposed || resetting || !online || conflict !== null || quarantinedText !== null || pendingRestoreOp !== null || pageDeleted) {
      return;
    }
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (maxWaitTimer !== null) {
        clearTimeout(maxWaitTimer);
        maxWaitTimer = null;
      }
      void flushNow();
    }, debounceMs);

    if (maxWaitTimer === null) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        if (debounceTimer !== null) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        void flushNow();
      }, maxWaitMs);
    }
  }

  function scheduleRetrySave(retryAfterMs?: number): void {
    if (disposed || resetting || !online || conflict !== null || quarantinedText !== null || pendingRestoreOp !== null || pageDeleted) {
      return;
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
    }
    const delay = computeBackoffDelayMs(backoffAttempt, {
      baseMs: backoffBaseMs,
      maxMs: backoffMaxMs,
      random,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
    backoffAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flushNow();
    }, delay);
  }

  async function persistLatestDraft(
    draft: LocalDraftState,
    conflictSnapshot?: PrivateConflictView,
  ): Promise<boolean> {
    try {
      await options.localStore.savePrivateDraft(options.owner, {
        epoch: draft.epoch,
        baseRevision: draft.baseRevision,
        localGeneration: draft.generation,
        text: draft.text,
        contentHash: draft.contentHash,
        operationId: `draft-gen-${draft.generation}`,
        editorSeq: lastAcceptedEditorSeq + 1,
        ...(conflictSnapshot !== undefined ? { conflictServerSnapshot: conflictSnapshot } : {}),
      });
      storageUnavailable = false;
      localCommittedGeneration = Math.max(localCommittedGeneration, draft.generation);
      return true;
    } catch (error) {
      storageUnavailable = true;
      failureErrorCode = "STORAGE_WRITE_FAILED";
      failureErrorMessage =
        error instanceof Error ? error.message : "Local device storage write failed";
      return false;
    }
  }

  async function executeSaveAttempt(): Promise<void> {
    if (
      disposed ||
      resetting ||
      !online ||
      conflict !== null ||
      quarantinedText !== null ||
      pendingRestoreOp !== null ||
      pageDeleted
    ) {
      return;
    }
    const opResetGen = resetGeneration;

    // 1. If an immutable sentOp is still uncertain, ALWAYS retry that EXACT sentOp first!
    // Never replace or repackage an uncertain sentOp with newer keystrokes.
    const wasFreshSentOp = sentOp === null;
    if (sentOp === null) {
      if (latestDraft === null || localGeneration <= ackedGeneration) {
        return;
      }
      const bytes = utf8ByteLength(latestDraft.text);
      if (bytes > NOTEBOOK_TEXT_MAX_BYTES) {
        failureErrorCode = "BUDGET_EXCEEDED";
        failureErrorMessage = `Notebook text (${bytes} B) exceeds ${NOTEBOOK_TEXT_MAX_BYTES}-byte UTF-8 limit`;
        emitState();
        return;
      }
      const nextOp: PrivateSentOp = {
        generation: latestDraft.generation,
        operationId: generateSafeId("priv"),
        editorSeq: lastAcceptedEditorSeq + 1,
        epoch: latestDraft.epoch,
        baseRevision: latestDraft.baseRevision,
        text: latestDraft.text,
        contentHash: latestDraft.contentHash,
      };
      // Persist sentOp durably BEFORE network send so crash/reload replays exact operationId!
      if (!storageUnavailable) {
        try {
          await options.localStore.savePrivateSentOp(
            options.owner,
            nextOp,
            lastAcceptedEditorSeq,
          );
        } catch (error) {
          if (disposed || resetGeneration !== opResetGen) {
            return;
          }
          storageUnavailable = true;
          failureErrorCode = "STORAGE_WRITE_FAILED";
          failureErrorMessage =
            error instanceof Error ? error.message : "Local device storage write failed";
          emitState();
          return;
        }
      }
      if (disposed || resetGeneration !== opResetGen) {
        return;
      }
      sentOp = nextOp;
    }

    const attemptOp: PrivateSentOp = { ...sentOp };

    try {
      const result = await options.rpc.request<PrivateSaveResult>(
        NOTEBOOK_RPC_METHODS.privateSave,
        {
          ...pageParams,
          epoch: attemptOp.epoch,
          baseRevision: attemptOp.baseRevision,
          textEncoding: TEXT_WIRE_ENCODING,
          textBase64: encodeUtf8TextBase64(attemptOp.text),
          contentHash: attemptOp.contentHash,
          operationId: attemptOp.operationId,
          editorId: options.owner.editorId,
          editorSeq: attemptOp.editorSeq,
        },
      );
      if (disposed || resetGeneration !== opResetGen) {
        return;
      }

      backoffAttempt = 0;
      failureErrorCode = undefined;
      failureErrorMessage = undefined;
      maintenanceRequired = false;

      if (result.status === "conflict") {
        // Definite non-commit: clear sentOp WITHOUT advancing lastAcceptedEditorSeq!
        sentOp = null;
        if (!storageUnavailable) {
          await options.localStore
            .clearPrivateSentOpWithoutAck(options.owner, attemptOp.operationId)
            .catch(() => {});
        }
        if (disposed || resetGeneration !== opResetGen) {
          return;
        }
        const decodedConflict = decodeConflictSnapshot(result.conflict);
        conflict = decodedConflict;
        revision = decodedConflict.currentRevision;
        epoch = decodedConflict.epoch;
        if (latestDraft) {
          await persistLatestDraft(latestDraft, decodedConflict);
        }
        emitState();
        return;
      }

      // Verify receipt matches exact operation identity, sequence, and content hash.
      if (
        result.receipt.operationId !== attemptOp.operationId ||
        result.receipt.contentHash !== attemptOp.contentHash ||
        result.receipt.editorSeq !== attemptOp.editorSeq
      ) {
        sentOp = null;
        if (!storageUnavailable) {
          await options.localStore
            .clearPrivateSentOpWithoutAck(options.owner, attemptOp.operationId)
            .catch(() => {});
        }
        failureErrorCode = "HASH_MISMATCH";
        failureErrorMessage = "Server receipt did not match submitted operation";
        emitState();
        return;
      }

      // Definite committed receipt: advance durable sequence and clear sentOp!
      revision = result.receipt.revision;
      epoch = result.receipt.epoch;
      if (typeof result.receipt.committedAtMs === "number" && result.receipt.committedAtMs > 0) {
        lastConfirmedSaveAtMs = result.receipt.committedAtMs;
      }
      lastAcceptedEditorSeq = Math.max(lastAcceptedEditorSeq, attemptOp.editorSeq);
      ackedGeneration = Math.max(ackedGeneration, attemptOp.generation);
      sentOp = null;

      if (!storageUnavailable) {
        await options.localStore
          .commitPrivateAck(options.owner, {
            operationId: attemptOp.operationId,
            editorSeq: attemptOp.editorSeq,
            localGeneration: attemptOp.generation,
          })
          .catch(() => {});
      }

      if (localGeneration <= attemptOp.generation) {
        latestDraft = null;
        contentHash = attemptOp.contentHash;
      } else if (latestDraft !== null) {
        // Newer draft was authored while attemptOp was in flight/retrying:
        // preserve it intact, rebase onto the committed revision, and schedule next save!
        latestDraft = {
          ...latestDraft,
          baseRevision: revision,
          epoch,
        };
        if (!storageUnavailable) {
          await persistLatestDraft(latestDraft);
        }
      }

      emitState();

      if (localGeneration > ackedGeneration && latestDraft !== null && online) {
        scheduleDebouncedSave();
      }
    } catch (error) {
      if (disposed || resetGeneration !== opResetGen) {
        return;
      }
      const parsed = parseRpcError(error);

      if (parsed.isAuthError) {
        // Keep sentOp persisted in case original user re-authenticates; quarantine locally.
        quarantinedText = text;
        quarantineReason = parsed.code;
        failureErrorCode = parsed.code;
        failureErrorMessage = parsed.message;
        clearSaveTimers();
        clearRefreshTimer();
        emitState();
        return;
      }

      if (parsed.isPageDeleted) {
        await handlePageDeleted(parsed.message);
        return;
      }

      if (parsed.isUnknownStorageOutcome) {
        // Reconcile reachability with storage owner first, then retry EXACT immutable sentOp
        // so server returns an authoritative receipt or definite conflict (never guess seq!).
        failureErrorCode = parsed.code;
        failureErrorMessage = parsed.message;
        emitState();
        try {
          await options.rpc.request<PrivateGetResult>(NOTEBOOK_RPC_METHODS.privateGet, { ...pageParams });
        } catch {
          // Will retry with backoff below.
        }
        scheduleRetrySave(parsed.retryAfterMs);
        return;
      }

      if (parsed.isCapacityOrTimeout || parsed.isNetworkError || parsed.retryable) {
        // Uncertain outcome: keep sentOp IMMUTABLE in memory & IDB and retry with backoff!
        failureErrorCode = parsed.code;
        failureErrorMessage = parsed.message;
        maintenanceRequired = parsed.isMaintenanceRequired;
        emitState();
        scheduleRetrySave(parsed.retryAfterMs);
        return;
      }

      // Safe ledger catch-up ONLY for a brand-new op (never an uncertain retry) if IDB was
      // evicted while sessionStorage retained editorId and server reports authoritative lastAckSeq.
      const serverLastAckSeq = parsed.details?.lastAckSeq;
      if (
        wasFreshSentOp &&
        parsed.code === "SEQUENCE_CONFLICT" &&
        typeof serverLastAckSeq === "number" &&
        Number.isSafeInteger(serverLastAckSeq) &&
        serverLastAckSeq >= attemptOp.editorSeq
      ) {
        lastAcceptedEditorSeq = serverLastAckSeq;
        sentOp = null;
        if (!storageUnavailable) {
          await options.localStore
            .clearPrivateSentOpWithoutAck(options.owner, attemptOp.operationId)
            .catch(() => {});
        }
        await executeSaveAttempt();
        return;
      }

      // Definite permanent server rejection: clear sentOp WITHOUT advancing lastAcceptedEditorSeq!
      sentOp = null;
      if (!storageUnavailable) {
        await options.localStore
          .clearPrivateSentOpWithoutAck(options.owner, attemptOp.operationId)
          .catch(() => {});
      }
      failureErrorCode = parsed.code;
      failureErrorMessage = parsed.message;
      if (parsed.code === "EPOCH_MISMATCH") {
        quarantinedText = text;
        quarantineReason = parsed.code;
      }
      clearSaveTimers();
      emitState();
    }
  }

  async function flushNow(): Promise<void> {
    if (disposed || resetting) {
      return;
    }
    if (saveInFlight !== null) {
      await saveInFlight;
      return;
    }
    const run = executeSaveAttempt().finally(() => {
      if (saveInFlight === run) {
        saveInFlight = null;
      }
    });
    saveInFlight = run;
    await run;
  }

  async function refreshIfClean(): Promise<boolean> {
    if (
      disposed ||
      resetting ||
      !online ||
      !visible ||
      quarantinedText !== null ||
      conflict !== null ||
      restoreInFlight ||
      pendingRestoreOp !== null ||
      localGeneration > ackedGeneration ||
      latestDraft !== null ||
      sentOp !== null
    ) {
      return false;
    }
    if (refreshInFlight !== null) {
      return refreshInFlight;
    }
    const opResetGen = resetGeneration;

    const run = (async (): Promise<boolean> => {
      try {
        const rawRemote = await options.rpc.request<PrivateGetResult>(
          NOTEBOOK_RPC_METHODS.privateGet,
          { ...pageParams },
        );
        if (disposed || resetGeneration !== opResetGen) {
          return false;
        }
        const remote = decodePrivateGet(rawRemote);
        // Recheck cleanliness AFTER await: a dirty draft is NEVER replaced by refresh!
        if (
          resetting ||
          restoreInFlight ||
          pendingRestoreOp !== null ||
          localGeneration > ackedGeneration ||
          latestDraft !== null ||
          sentOp !== null ||
          conflict !== null
        ) {
          return false;
        }
        const prevConfirmedAtMs = lastConfirmedSaveAtMs;
        if (typeof remote.updatedAtMs === "number" && remote.updatedAtMs > 0) {
          lastConfirmedSaveAtMs = remote.updatedAtMs;
        }
        const clearedStaleError =
          failureErrorCode !== undefined &&
          conflict === null &&
          quarantinedText === null &&
          !storageUnavailable &&
          !pageDeleted;
        if (clearedStaleError) {
          failureErrorCode = undefined;
          failureErrorMessage = undefined;
          maintenanceRequired = false;
        }
        const changed =
          remote.revision !== revision ||
          remote.epoch !== epoch ||
          remote.contentHash !== contentHash;
        if (changed) {
          epoch = remote.epoch;
          revision = remote.revision;
          text = remote.text;
          contentHash = remote.contentHash;
          options.onRemoteTextReplace?.(remote.text);
          emitState();
        } else if (clearedStaleError || lastConfirmedSaveAtMs !== prevConfirmedAtMs) {
          emitState();
        }
        return changed;
      } catch (error) {
        if (disposed || resetGeneration !== opResetGen) {
          return false;
        }
        const parsed = parseRpcError(error);
        if (parsed.isPageDeleted) {
          await handlePageDeleted(parsed.message);
          return false;
        }
        if (parsed.isAuthError) {
          quarantinedText = text;
          quarantineReason = parsed.code;
          failureErrorCode = parsed.code;
          failureErrorMessage = parsed.message;
          clearSaveTimers();
          clearRefreshTimer();
          emitState();
        }
        return false;
      }
    })().finally(() => {
      if (refreshInFlight === run) {
        refreshInFlight = null;
      }
    });

    refreshInFlight = run;
    return run;
  }

  async function persistPendingRestoreReplacement(
    replaceExpected: { operationId: string; editorSeq: number },
    nextOp: PendingPrivateRestoreOp,
    serverLastAckSeq: number,
  ): Promise<void> {
    try {
      await options.localStore.savePrivatePendingRestoreOp(
        options.owner,
        nextOp,
        serverLastAckSeq,
        replaceExpected,
      );
    } catch (persistError) {
      if (!disposed) {
        storageUnavailable = true;
        failureErrorCode = "STORAGE_WRITE_FAILED";
        failureErrorMessage =
          persistError instanceof Error
            ? persistError.message
            : "Local device storage write failed";
        emitState();
      }
      throw persistError;
    }
    if (disposed) {
      return;
    }
    storageUnavailable = false;
    lastAcceptedEditorSeq = Math.max(lastAcceptedEditorSeq, serverLastAckSeq);
    pendingRestoreOp = nextOp;
    failureErrorCode = undefined;
    failureErrorMessage = undefined;
    maintenanceRequired = false;
    emitState();
  }

  async function executeRestoreAttempt(
    op: PendingPrivateRestoreOp,
    preRestoreGen: number,
  ): Promise<PrivateRestoreResult> {
    restoreInFlight = true;
    let activeOp = op;
    let effectivePreRestoreGen = preRestoreGen;

    const sendRestoreOp = async (
      targetOp: PendingPrivateRestoreOp,
    ): Promise<PrivateRestoreResult> => {
      const result = await options.rpc.request<PrivateRestoreResult>(
        NOTEBOOK_RPC_METHODS.privateRestore,
        {
          ...pageParams,
          epoch: targetOp.epoch,
          baseRevision: targetOp.baseRevision,
          historyId: targetOp.historyId,
          expectedPreviewHash: targetOp.expectedPreviewHash,
          operationId: targetOp.operationId,
          editorId: options.owner.editorId,
          editorSeq: targetOp.editorSeq,
        },
      );

      if (result.status === "conflict") {
        // Definite non-commit: clear pendingRestoreOp WITHOUT advancing lastAcceptedEditorSeq!
        pendingRestoreOp = null;
        pendingRestoreCatchUp = null;
        if (!storageUnavailable) {
          await options.localStore
            .clearPrivatePendingRestoreOpWithoutAck(options.owner, targetOp.operationId)
            .catch(() => {});
        }
        if (!disposed) {
          const decodedConflict = decodeConflictSnapshot(result.conflict);
          if (localGeneration > effectivePreRestoreGen || latestDraft !== null) {
            conflict = decodedConflict;
            revision = decodedConflict.currentRevision;
            epoch = decodedConflict.epoch;
            if (latestDraft && !storageUnavailable) {
              await persistLatestDraft(latestDraft, decodedConflict);
            }
          }
          emitState();
        }
        return result;
      }

      // Definite committed receipt: advance durable sequence and clear pendingRestoreOp!
      lastAcceptedEditorSeq = Math.max(lastAcceptedEditorSeq, targetOp.editorSeq);
      if (typeof result.receipt.committedAtMs === "number" && result.receipt.committedAtMs > 0) {
        lastConfirmedSaveAtMs = result.receipt.committedAtMs;
      }
      pendingRestoreOp = null;
      pendingRestoreCatchUp = null;
      if (!storageUnavailable) {
        await options.localStore
          .commitPrivateRestoreAck(options.owner, {
            operationId: targetOp.operationId,
            editorSeq: targetOp.editorSeq,
          })
          .catch(() => {});
      }

      let remote: ReturnType<typeof decodePrivateGet>;
      try {
        const rawRemote = await options.rpc.request<PrivateGetResult>(
          NOTEBOOK_RPC_METHODS.privateGet,
          { ...pageParams },
        );
        if (disposed) {
          return result;
        }
        remote = decodePrivateGet(rawRemote);
      } catch {
        // Restore is already committed & acknowledged; next clean refresh will pull updated text.
        if (!disposed) {
          emitState();
        }
        return result;
      }

      // F4 concurrent-draft guard: if user typed while restore RPC was in flight or pending,
      // NEVER wipe the concurrent draft — surface BOTH via non-destructive conflict!
      if (localGeneration > effectivePreRestoreGen || latestDraft !== null) {
        conflict = {
          notebookKey: remote.notebookKey,
          epoch: remote.epoch,
          currentRevision: remote.revision,
          currentManifestSeq: remote.manifestSeq,
          currentContentHash: remote.contentHash,
          currentText: remote.text,
          currentTextBytes: remote.textBytes,
          updatedAtMs: remote.updatedAtMs,
        };
        revision = remote.revision;
        epoch = remote.epoch;
        failureErrorCode = undefined;
        failureErrorMessage = undefined;
        if (latestDraft && !storageUnavailable) {
          await persistLatestDraft(latestDraft, conflict);
        }
        emitState();
        return result;
      }

      epoch = remote.epoch;
      revision = remote.revision;
      if (typeof remote.updatedAtMs === "number" && remote.updatedAtMs > 0) {
        lastConfirmedSaveAtMs = remote.updatedAtMs;
      }
      text = remote.text;
      contentHash = remote.contentHash;
      latestDraft = null;
      conflict = null;
      failureErrorCode = undefined;
      failureErrorMessage = undefined;
      maintenanceRequired = false;
      localGeneration += 1;
      localCommittedGeneration = localGeneration;
      ackedGeneration = localGeneration;
      options.onRemoteTextReplace?.(text);
      emitState();
      return result;
    };

    try {
      // If a previous catch-up replacement failed to persist durably, commit it atomically
      // in IndexedDB BEFORE sending any catch-up RPC.
      if (
        pendingRestoreCatchUp !== null &&
        pendingRestoreCatchUp.replaceExpected.operationId === activeOp.operationId &&
        pendingRestoreCatchUp.replaceExpected.editorSeq === activeOp.editorSeq
      ) {
        const stagedCatchUp = pendingRestoreCatchUp;
        await persistPendingRestoreReplacement(
          stagedCatchUp.replaceExpected,
          stagedCatchUp.nextOp,
          stagedCatchUp.serverLastAckSeq,
        );
        if (disposed) {
          throw new Error("Private notebook provider was disposed");
        }
        pendingRestoreCatchUp = null;
        activeOp = stagedCatchUp.nextOp;
        effectivePreRestoreGen = Math.min(effectivePreRestoreGen, stagedCatchUp.preRestoreGen);
      }

      return await sendRestoreOp(activeOp);
    } catch (error) {
      if (disposed) {
        throw error;
      }
      // Storage failure while persisting a staged catch-up replacement already failed closed
      // before any RPC was sent; preserve pendingRestoreOp & catch-up state for retry.
      if (
        pendingRestoreCatchUp !== null &&
        pendingRestoreCatchUp.replaceExpected.operationId === activeOp.operationId &&
        pendingRestoreCatchUp.replaceExpected.editorSeq === activeOp.editorSeq
      ) {
        throw error;
      }

      const parsed = parseRpcError(error);
      // Safe ledger catch-up on definite SEQUENCE_CONFLICT with an authoritative lastAckSeq:
      // the server checks committed operationIds first, so SEQUENCE_CONFLICT for this exact
      // durable tuple proves it did not commit (fresh or reloaded) and permits conditional
      // durable replacement before sending the catch-up RPC.
      const serverLastAckSeq = parsed.details?.lastAckSeq;
      if (
        parsed.code === "SEQUENCE_CONFLICT" &&
        typeof serverLastAckSeq === "number" &&
        Number.isSafeInteger(serverLastAckSeq) &&
        serverLastAckSeq >= activeOp.editorSeq
      ) {
        const replaceExpected = {
          operationId: activeOp.operationId,
          editorSeq: activeOp.editorSeq,
        };
        const reconciledOp: PendingPrivateRestoreOp = {
          ...activeOp,
          operationId: generateSafeId("priv-restore"),
          editorSeq: serverLastAckSeq + 1,
        };
        // F3 durability: atomically replace the rejected tuple in IndexedDB BEFORE sending!
        // Never suppress storage errors and never send an unpersisted catch-up tuple.
        pendingRestoreCatchUp = {
          replaceExpected,
          nextOp: reconciledOp,
          serverLastAckSeq,
          preRestoreGen: effectivePreRestoreGen,
        };
        await persistPendingRestoreReplacement(replaceExpected, reconciledOp, serverLastAckSeq);
        if (disposed) {
          throw new Error("Private notebook provider was disposed", { cause: error });
        }
        pendingRestoreCatchUp = null;

        try {
          return await sendRestoreOp(reconciledOp);
        } catch (retryError) {
          if (disposed) {
            throw retryError;
          }
          const retryParsed = parseRpcError(retryError);
          const retryUncertain =
            retryParsed.isNetworkError ||
            retryParsed.isUnknownStorageOutcome ||
            retryParsed.isCapacityOrTimeout ||
            retryParsed.retryable ||
            retryParsed.isAuthError;
          if (!retryUncertain) {
            pendingRestoreOp = null;
            if (!storageUnavailable) {
              await options.localStore
                .clearPrivatePendingRestoreOpWithoutAck(options.owner, reconciledOp.operationId)
                .catch(() => {});
            }
            emitState();
          } else {
            failureErrorCode = retryParsed.code;
            failureErrorMessage = retryParsed.message;
            maintenanceRequired = retryParsed.isMaintenanceRequired;
            emitState();
          }
          throw retryError;
        }
      }

      const isUncertain =
        parsed.isNetworkError ||
        parsed.isUnknownStorageOutcome ||
        parsed.isCapacityOrTimeout ||
        parsed.retryable ||
        parsed.isAuthError;
      if (!isUncertain) {
        // Definite server rejection (e.g. NOT_FOUND, HASH_MISMATCH, EPOCH_MISMATCH):
        // clear pendingRestoreOp WITHOUT advancing lastAcceptedEditorSeq!
        pendingRestoreOp = null;
        pendingRestoreCatchUp = null;
        if (!storageUnavailable) {
          await options.localStore
            .clearPrivatePendingRestoreOpWithoutAck(options.owner, activeOp.operationId)
            .catch(() => {});
        }
        emitState();
      } else {
        // Uncertain outcome: keep pendingRestoreOp IMMUTABLE in memory & IndexedDB for exact retry!
        failureErrorCode = parsed.code;
        failureErrorMessage = parsed.message;
        maintenanceRequired = parsed.isMaintenanceRequired;
        emitState();
      }
      throw error;
    } finally {
      restoreInFlight = false;
    }
  }

  return {
    async start(): Promise<PrivateProviderState> {
      // 1. Open LocalStore and restore durable ledger (lastAcceptedEditorSeq + sentOp) and draft BEFORE network!
      let restoredDraft: PrivateDraftRecord | null = null;
      try {
        await options.localStore.open();
        const saved = await options.localStore.getPrivateState(options.owner);
        restoredDraft = saved.draft;
        if (saved.meta !== null) {
          lastAcceptedEditorSeq = Math.max(
            lastAcceptedEditorSeq,
            saved.meta.lastAcceptedEditorSeq,
          );
          sentOp = saved.meta.sentOp;
          pendingRestoreOp = saved.meta.pendingRestoreOp ?? null;
        }
      } catch (error) {
        storageUnavailable = true;
        failureErrorCode = "STORAGE_UNAVAILABLE";
        failureErrorMessage =
          error instanceof Error ? error.message : "Local browser storage is unavailable";
      }

      if (restoredDraft !== null) {
        text = restoredDraft.text;
        epoch = restoredDraft.epoch;
        revision = restoredDraft.baseRevision;
        contentHash = restoredDraft.contentHash;
        localGeneration = restoredDraft.localGeneration;
        localCommittedGeneration = restoredDraft.localGeneration;
        ackedGeneration = Math.max(0, restoredDraft.localGeneration - 1);
        conflict = restoredDraft.conflictServerSnapshot ?? null;
        latestDraft = {
          generation: restoredDraft.localGeneration,
          epoch: restoredDraft.epoch,
          baseRevision: restoredDraft.baseRevision,
          text: restoredDraft.text,
          contentHash: restoredDraft.contentHash,
        };
      } else if (sentOp !== null) {
        // Crash occurred with an uncertain sentOp still pending -> restore its text & generation.
        text = sentOp.text;
        epoch = sentOp.epoch;
        revision = sentOp.baseRevision;
        contentHash = sentOp.contentHash;
        localGeneration = sentOp.generation;
        localCommittedGeneration = sentOp.generation;
        ackedGeneration = Math.max(0, sentOp.generation - 1);
      }

      // 2. Reconcile with server when online.
      if (online) {
        let reconciledPendingRestore = false;
        if (pendingRestoreOp !== null) {
          try {
            const res = await executeRestoreAttempt(pendingRestoreOp, localGeneration);
            if (res.status === "committed") {
              reconciledPendingRestore = true;
            }
          } catch {
            // Uncertain or storage-write failure leaves pendingRestoreOp intact; definite failure already cleared it.
          }
          if (disposed) {
            return snapshotState();
          }
        }

        if (pendingRestoreOp !== null) {
          // Restore outcome still uncertain: do NOT start competing saves or overwrite state.
        } else if (sentOp !== null) {
          // Replay the EXACT immutable uncertain sentOp first so we get an authoritative receipt
          // or definite conflict rather than guessing editorSeq from a contentHash match!
          await flushNow();
          if (disposed) {
            return snapshotState();
          }
        } else if (!reconciledPendingRestore) {
          try {
            const rawRemote = await options.rpc.request<PrivateGetResult>(
              NOTEBOOK_RPC_METHODS.privateGet,
              { ...pageParams },
            );
            if (disposed) {
              return snapshotState();
            }
            const remote = decodePrivateGet(rawRemote);
            if (typeof remote.updatedAtMs === "number" && remote.updatedAtMs > 0) {
              lastConfirmedSaveAtMs = remote.updatedAtMs;
            }

            if (restoredDraft === null) {
              epoch = remote.epoch;
              revision = remote.revision;
              text = remote.text;
              contentHash = remote.contentHash;
            } else if (remote.epoch !== restoredDraft.epoch) {
              quarantinedText = restoredDraft.text;
              quarantineReason = "EPOCH_MISMATCH";
              failureErrorCode = "EPOCH_MISMATCH";
              failureErrorMessage = "Notebook epoch changed; export pending draft before resyncing";
            } else if (remote.revision > restoredDraft.baseRevision) {
              // Competing server revision exists -> preserve BOTH drafts in conflict state!
              conflict = {
                notebookKey: remote.notebookKey,
                epoch: remote.epoch,
                currentRevision: remote.revision,
                currentManifestSeq: remote.manifestSeq,
                currentContentHash: remote.contentHash,
                currentText: remote.text,
                currentTextBytes: remote.textBytes,
                updatedAtMs: remote.updatedAtMs,
              };
              revision = remote.revision;
              if (latestDraft && !storageUnavailable) {
                await persistLatestDraft(latestDraft, conflict);
              }
            } else if (conflict === null) {
              // Server is still at baseRevision -> schedule flush of restored local draft.
              scheduleDebouncedSave();
            }
          } catch (error) {
            if (disposed) {
              return snapshotState();
            }
            const parsed = parseRpcError(error);
            if (parsed.isPageDeleted) {
              await handlePageDeleted(parsed.message);
            } else if (parsed.isAuthError) {
              quarantinedText = restoredDraft ? restoredDraft.text : null;
              quarantineReason = parsed.code;
              failureErrorCode = parsed.code;
              failureErrorMessage = parsed.message;
            } else {
              failureErrorCode = parsed.code;
              failureErrorMessage = parsed.message;
              maintenanceRequired = parsed.isMaintenanceRequired;
            }
          }
        }
      }

      emitState();
      scheduleCleanRefresh();
      return snapshotState();
    },

    getState(): PrivateProviderState {
      return snapshotState();
    },

    async setLocalText(nextText: string): Promise<void> {
      if (disposed || resetting) {
        return;
      }
      const opResetGen = resetGeneration;
      text = nextText;
      const hash = sha256Utf8Hex(nextText);
      contentHash = hash;
      localGeneration += 1;
      const gen = localGeneration;

      if (pageDeleted) {
        // Page is already deleted on the server: never write back into privateDrafts or attempt saves!
        // Keep the latest user text durably preserved in quarantineExports if non-empty.
        quarantinedText = nextText.length > 0 ? nextText : null;
        quarantineReason = quarantinedText !== null ? "PAGE_DELETED" : quarantineReason;
        emitState();
        if (!storageUnavailable && nextText.length > 0) {
          await options.localStore
            .quarantinePrivateDraft(options.owner, "PAGE_DELETED", nextText)
            .catch(() => {});
        }
        return;
      }

      // Update latestDraft ONLY — NEVER overwrite or mutate an in-flight/uncertain sentOp
      // or an unreconciled pendingRestoreOp!
      const draft: LocalDraftState = {
        generation: gen,
        epoch,
        baseRevision: revision,
        text: nextText,
        contentHash: hash,
      };
      latestDraft = draft;

      if (
        quarantinedText === null &&
        conflict === null &&
        pendingRestoreOp === null &&
        !storageUnavailable
      ) {
        failureErrorCode = undefined;
        failureErrorMessage = undefined;
        maintenanceRequired = false;
      }
      emitState();

      // Persist durably to IndexedDB (resolves ONLY on tx.oncomplete).
      const persisted = await persistLatestDraft(draft, conflict ?? undefined);
      if (disposed || resetGeneration !== opResetGen) {
        return;
      }
      emitState();

      if (
        persisted &&
        online &&
        !resetting &&
        conflict === null &&
        quarantinedText === null &&
        pendingRestoreOp === null
      ) {
        scheduleDebouncedSave();
      }
    },

    flushNow,
    refreshIfClean,

    setOnline(nextOnline: boolean): void {
      if (disposed || online === nextOnline) {
        return;
      }
      online = nextOnline;
      if (!online) {
        clearSaveTimers();
        clearRefreshTimer();
      } else if (!resetting) {
        backoffAttempt = 0;
        if (pendingRestoreOp !== null && quarantinedText === null && !restoreInFlight) {
          void executeRestoreAttempt(pendingRestoreOp, localGeneration).catch(() => {});
        } else if (
          (localGeneration > ackedGeneration || sentOp !== null || latestDraft !== null) &&
          conflict === null &&
          quarantinedText === null
        ) {
          void flushNow();
        } else {
          void refreshIfClean();
        }
        scheduleCleanRefresh();
      }
      emitState();
    },

    setVisible(nextVisible: boolean): void {
      if (disposed || visible === nextVisible) {
        return;
      }
      visible = nextVisible;
      if (!visible) {
        clearRefreshTimer();
      } else if (!resetting) {
        if (
          online &&
          localGeneration === ackedGeneration &&
          latestDraft === null &&
          sentOp === null &&
          pendingRestoreOp === null &&
          conflict === null
        ) {
          void refreshIfClean();
        }
        scheduleCleanRefresh();
      }
      emitState();
    },

    async resolveConflictKeepMine(): Promise<void> {
      if (disposed || resetting || conflict === null || pendingRestoreOp !== null) {
        return;
      }
      const targetRevision = conflict.currentRevision;
      const targetEpoch = conflict.epoch;
      conflict = null;
      revision = targetRevision;
      epoch = targetEpoch;
      localGeneration += 1;
      const draft: LocalDraftState = {
        generation: localGeneration,
        epoch: targetEpoch,
        baseRevision: targetRevision,
        text,
        contentHash: sha256Utf8Hex(text),
      };
      latestDraft = draft;
      failureErrorCode = undefined;
      failureErrorMessage = undefined;
      await persistLatestDraft(draft);
      emitState();
      await flushNow();
    },

    async resolveConflictAcceptServer(): Promise<void> {
      if (disposed || conflict === null) {
        return;
      }
      if (resetInFlight !== null) {
        await resetInFlight;
        return;
      }

      const run = (async (): Promise<void> => {
        const serverSnap = conflict;
        if (!serverSnap) {
          return;
        }
        // Fence new typing, timers, late ACKs, and clean refreshes while durable clear is in flight!
        resetting = true;
        resetGeneration += 1;
        clearSaveTimers();
        clearRefreshTimer();
        emitState();

        const pendingWork: Promise<unknown>[] = [];
        if (saveInFlight !== null) {
          pendingWork.push(saveInFlight);
        }
        if (refreshInFlight !== null) {
          pendingWork.push(refreshInFlight);
        }
        if (pendingWork.length > 0) {
          await Promise.allSettled(pendingWork);
        }
        if (disposed) {
          return;
        }

        // F2 fail-closed atomicity: commit durable clear BEFORE mutating in-memory state or swapping text!
        try {
          await options.localStore.clearPrivateDraftForce(options.owner);
        } catch {
          if (disposed) {
            return;
          }
          storageUnavailable = true;
          failureErrorCode = "STORAGE_UNAVAILABLE";
          failureErrorMessage =
            "Could not clear local browser draft while accepting server version. Your local draft was NOT discarded; export your text before closing or reloading.";
          emitState();
          return;
        }
        if (disposed) {
          return;
        }

        conflict = null;
        epoch = serverSnap.epoch;
        revision = serverSnap.currentRevision;
        if (typeof serverSnap.updatedAtMs === "number" && serverSnap.updatedAtMs > 0) {
          lastConfirmedSaveAtMs = serverSnap.updatedAtMs;
        }
        text = serverSnap.currentText;
        contentHash = serverSnap.currentContentHash;
        latestDraft = null;
        sentOp = null;
        storageUnavailable = false;
        localGeneration += 1;
        localCommittedGeneration = localGeneration;
        ackedGeneration = localGeneration;
        failureErrorCode = undefined;
        failureErrorMessage = undefined;
        maintenanceRequired = false;
        options.onRemoteTextReplace?.(text);
        emitState();
      })().finally(() => {
        resetting = false;
        if (resetInFlight === run) {
          resetInFlight = null;
        }
        if (!disposed && conflict === null && online && visible) {
          scheduleCleanRefresh();
        }
      });

      resetInFlight = run;
      await run;
    },

    async listHistory(limit?: number): Promise<PrivateHistoryListResult> {
      return options.rpc.request<PrivateHistoryListResult>(
        NOTEBOOK_RPC_METHODS.privateHistoryList,
        limit !== undefined ? { ...pageParams, limit } : { ...pageParams },
      );
    },

    async getHistory(historyId: string): Promise<PrivateHistoryDetail> {
      const raw = await options.rpc.request<PrivateHistoryGetResult>(
        NOTEBOOK_RPC_METHODS.privateHistoryGet,
        { ...pageParams, historyId },
      );
      const decodedText = decodeUtf8TextBase64(
        raw.textBase64,
        raw.textBytes,
        raw.contentHash,
        "textBase64",
      );
      return {
        notebookKey: raw.notebookKey,
        epoch: raw.epoch,
        entry: raw.entry,
        text: decodedText,
        textBytes: raw.textBytes,
        contentHash: raw.contentHash,
      };
    },

    async restoreHistory(
      historyId: string,
      expectedPreviewHash: string,
    ): Promise<PrivateRestoreResult> {
      if (disposed || resetting || restoreInFlight || saveInFlight !== null) {
        throw {
          code: "CONFLICT",
          message: "Another save, restore, or reset is currently in progress",
          retryable: true,
        };
      }

      // F3: If a previous restore has an uncertain outcome, retry ONLY that exact immutable op!
      if (pendingRestoreOp !== null) {
        if (
          pendingRestoreOp.historyId === historyId &&
          pendingRestoreOp.expectedPreviewHash === expectedPreviewHash &&
          pendingRestoreOp.epoch === epoch
        ) {
          return executeRestoreAttempt(pendingRestoreOp, localGeneration);
        }
        throw {
          code: "CONFLICT",
          message:
            "A previous restore attempt has an uncertain outcome; retry or reconcile that restore first",
          retryable: true,
          details: {
            reason: "pending_restore_op",
            pendingHistoryId: pendingRestoreOp.historyId,
          },
        };
      }

      // F4 guard: refuse brand-new restore whenever ANY unsaved/in-flight/conflicted draft exists!
      if (
        localGeneration > ackedGeneration ||
        latestDraft !== null ||
        sentOp !== null ||
        conflict !== null
      ) {
        throw {
          code: "CONFLICT",
          message:
            "Unsaved local draft is pending; wait for autosave or export your draft before restoring history",
          retryable: false,
          details: {
            reason: "pending_local_draft",
            pendingGeneration: localGeneration,
            ackedGeneration,
          },
        };
      }

      const preRestoreGen = localGeneration;
      const op: PendingPrivateRestoreOp = {
        operationId: generateSafeId("priv-restore"),
        editorSeq: lastAcceptedEditorSeq + 1,
        epoch,
        baseRevision: revision,
        historyId,
        expectedPreviewHash,
        createdAtMs: now(),
      };

      // F3 durability: persist immutable pendingRestoreOp BEFORE sending network RPC!
      try {
        await options.localStore.savePrivatePendingRestoreOp(
          options.owner,
          op,
          lastAcceptedEditorSeq,
        );
      } catch (error) {
        storageUnavailable = true;
        failureErrorCode = "STORAGE_WRITE_FAILED";
        failureErrorMessage =
          error instanceof Error ? error.message : "Local device storage write failed";
        emitState();
        throw error;
      }

      storageUnavailable = false;
      pendingRestoreOp = op;
      emitState();
      return executeRestoreAttempt(op, preRestoreGen);
    },

    async retryPendingRestore(): Promise<PrivateRestoreResult> {
      if (pendingRestoreOp === null) {
        throw {
          code: "NOT_FOUND",
          message: "No pending restore operation to reconcile",
          retryable: false,
        };
      }
      if (disposed || resetting || restoreInFlight || saveInFlight !== null) {
        throw {
          code: "CONFLICT",
          message: "Another save, restore, or reset is currently in progress",
          retryable: true,
        };
      }
      return executeRestoreAttempt(pendingRestoreOp, localGeneration);
    },

    async exportServerText(): Promise<PrivateExportDocument> {
      const raw = await options.rpc.request<PrivateExportResult>(
        NOTEBOOK_RPC_METHODS.privateExport,
        { ...pageParams },
      );
      const decodedText = decodeUtf8TextBase64(
        raw.textBase64,
        raw.textBytes,
        raw.contentHash,
        "textBase64",
      );
      return {
        notebookKey: raw.notebookKey,
        epoch: raw.epoch,
        revision: raw.revision,
        contentHash: raw.contentHash,
        filename: raw.filename,
        mimeType: raw.mimeType,
        text: decodedText,
        textBytes: raw.textBytes,
        exportedAtMs: raw.exportedAtMs,
      };
    },

    exportLocalPendingText(): { filename: string; text: string } {
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
      return {
        filename: `my-notebook-local-${stamp}.txt`,
        text: quarantinedText ?? text,
      };
    },

    async markPageDeleted(message: string): Promise<void> {
      await handlePageDeleted(message);
    },

    dispose(): void {
      disposed = true;
      clearSaveTimers();
      clearRefreshTimer();
    },
  };
}
