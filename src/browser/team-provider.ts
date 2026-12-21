import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import {
  createTeamAwarenessAdapter,
  type TeamAwarenessAdapter,
} from "../shared/presence-awareness.js";
import type {
  Ink,
  SanitizedTeamPresence,
  TeamBudgetSnapshot,
  TeamExportResult,
  TeamHistoryGetResult,
  TeamHistoryListResult,
  TeamInkMemberInfo,
  TeamInksGetResult,
  TeamInksSetResult,
  TeamOpenResult,
  TeamPresenceHeartbeatResult,
  TeamPresenceLeaveResult,
  TeamPresenceSelection,
  TeamPullCursor,
  TeamPullResult,
  TeamPushResult,
  TeamRecoverResult,
} from "../shared/protocol.js";
import type {
  NotebookLocalStore,
  PendingTeamRecoveryOp,
  TeamOutboxOpRecord,
} from "./local-store.js";
import {
  DEFAULT_PAGE_ID,
  INITIAL_NOTEBOOK_EPOCH,
  NOTEBOOK_RPC_METHODS,
  NOTEBOOK_TEAM_UPDATE_MAX_BYTES,
  TEAM_CURSOR_MIN_INTERVAL_MS,
  TEAM_EDIT_BATCH_MS,
  TEAM_HEARTBEAT_INTERVAL_MS,
  TEAM_INKS_REFRESH_INTERVAL_MS,
  TEAM_PULL_INTERVAL_MS,
  TEAM_TEXT_ROOT_NAME,
  base64ToBytes,
  bytesToBase64,
  computeBackoffDelayMs,
  decodeUtf8TextBase64,
  generateSafeId,
  isValidInk,
  isValidTeamAuthorKey,
  parseRpcError,
  saveStatusLabel,
  sha256BytesHex,
  teamAuthorKeyForProfile,
  type HostRpcClient,
  type SaveStatus,
  type SaveStatusSnapshot,
  type ScopedNotebookOwner,
} from "./protocol-helpers.js";

export type TeamHistoryDetail = Readonly<
  Omit<TeamHistoryGetResult, "textEncoding" | "textBase64"> & {
    text: string;
  }
>;

export type TeamExportDocument = Readonly<
  Omit<TeamExportResult, "textEncoding" | "textBase64"> & {
    text: string;
  }
>;

export const TEAM_REMOTE_ORIGIN = Symbol("openclaw-notebook-team-remote");
export const TEAM_RESTORE_ORIGIN = Symbol("openclaw-notebook-team-restore");

export type PendingTeamRecoverySummary = Readonly<{
  historyId: string;
  previewHash: string;
  epoch: number;
  createdAtMs: number;
}>;

export type TeamProviderState = Readonly<{
  epoch: number;
  committedSeq: number;
  checkpointSeq: number;
  /** Latest committed server revision verified and applied to this provider's live Y.Doc. */
  appliedServerRevision: Readonly<{ epoch: number; sequence: number }> | null;
  saveStatus: SaveStatusSnapshot;
  presence: readonly SanitizedTeamPresence[];
  member: Readonly<{ displayName: string; color: string; authorKey?: string }> | null;
  inks: Readonly<Record<string, Ink>>;
  inkMembers: readonly TeamInkMemberInfo[];
  myAuthorKey: string;
  myInk: Ink;
  inksSyncedAtMs: number;
  budget: TeamBudgetSnapshot | null;
  lastServerSyncMs: number | null;
  quarantinedText: string | null;
  quarantineReason: string | null;
  pageDeleted: boolean;
  pendingRecoveryOp: PendingTeamRecoverySummary | null;
  chainStopped: boolean;
  online: boolean;
  visible: boolean;
  resyncing: boolean;
}>;

export type TeamProviderOptions = {
  rpc: HostRpcClient;
  localStore: NotebookLocalStore;
  owner: ScopedNotebookOwner;
  pageId?: string;
  pullIntervalMs?: number;
  editBatchMs?: number;
  cursorMinIntervalMs?: number;
  heartbeatIntervalMs?: number;
  inksRefreshIntervalMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  maxPageBytes?: number;
  compactEveryAcks?: number;
  random?: () => number;
  now?: () => number;
  initialOnline?: boolean;
  initialVisible?: boolean;
  autoPushOnStart?: boolean;
  onStateChange?: (state: TeamProviderState) => void;
  onDocReplaced?: (doc: Y.Doc, ytext: Y.Text, awareness: Awareness) => void;
  onPageDeleted?: (pageId: string) => void;
};

export interface TeamNotebookProvider {
  readonly doc: Y.Doc;
  readonly ytext: Y.Text;
  readonly awareness: Awareness;
  start(): Promise<TeamProviderState>;
  getState(): TeamProviderState;
  getText(): string;
  flushLocalEdits(): Promise<void>;
  pullOnce(): Promise<void>;
  pushOnce(): Promise<void>;
  refreshInks(): Promise<void>;
  setMyInk(ink: Ink): Promise<TeamInksSetResult>;
  applyInksSnapshot(res: TeamInksGetResult): void;
  compactLocalCheckpoint(): Promise<{ preservedOutboxCount: number }>;
  reportLocalSelection(selection: TeamPresenceSelection | null): void;
  setOnline(online: boolean): void;
  setVisible(visible: boolean): void;
  resyncFreshFromServer(): Promise<TeamProviderState>;
  listHistory(limit?: number): Promise<TeamHistoryListResult>;
  getHistory(historyId: string): Promise<TeamHistoryDetail>;
  recoverHistory(historyId: string, previewHash: string): Promise<TeamRecoverResult>;
  retryPendingRecovery(): Promise<TeamRecoverResult>;
  exportServerText(): Promise<TeamExportDocument>;
  exportLocalPendingText(): { filename: string; text: string };
  markPageDeleted(message: string): Promise<void>;
  dispose(): Promise<void>;
}

type ActivePinnedPull = {
  pinnedGeneration: string;
  cursor: TeamPullCursor;
  checkpointMeta?: {
    checkpointSeq: number;
    totalByteLength: number;
    totalSha256: string;
    partCount: number;
  };
  checkpointParts: Map<number, Uint8Array>;
};

export function createTeamNotebookProvider(options: TeamProviderOptions): TeamNotebookProvider {
  const pullIntervalMs = options.pullIntervalMs ?? TEAM_PULL_INTERVAL_MS;
  const editBatchMs = options.editBatchMs ?? TEAM_EDIT_BATCH_MS;
  const cursorMinIntervalMs = options.cursorMinIntervalMs ?? TEAM_CURSOR_MIN_INTERVAL_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? TEAM_HEARTBEAT_INTERVAL_MS;
  const inksRefreshIntervalMs = options.inksRefreshIntervalMs ?? TEAM_INKS_REFRESH_INTERVAL_MS;
  const backoffBaseMs = options.backoffBaseMs ?? 250;
  const backoffMaxMs = options.backoffMaxMs ?? 10_000;
  const compactEveryAcks = options.compactEveryAcks ?? 16;
  const random = options.random ?? Math.random;
  const now = options.now ?? (() => Date.now());
  const pageId = options.pageId ?? DEFAULT_PAGE_ID;
  const pageParams = pageId !== DEFAULT_PAGE_ID ? { pageId } : {};

  let doc = new Y.Doc({ gc: true });
  // Pure server-accepted causal shadow doc: receives ONLY persisted checkpoints, verified server
  // pull checkpoints/updates, and own server-acknowledged op bytes. NEVER contains buffered,
  // sealing, oversized/rejected, or unacked local structs (root invariant closing N1, NB1, NB2).
  let committedDoc = new Y.Doc({ gc: true });
  let ytext = doc.getText(TEAM_TEXT_ROOT_NAME);
  let awareness = new Awareness(doc);
  let awarenessAdapter: TeamAwarenessAdapter = createTeamAwarenessAdapter(awareness);

  let disposed = false;
  let started = false;
  let online = options.initialOnline ?? true;
  let visible = options.initialVisible ?? true;
  let resyncing = false;
  let resetting = false;
  let resetInFlight: Promise<TeamProviderState> | null = null;
  let resetGeneration = 0;
  let storageUnavailable = false;

  let epoch = INITIAL_NOTEBOOK_EPOCH;
  let committedSeq = 0;
  let checkpointSeq = 0;
  let appliedServerRevision: Readonly<{ epoch: number; sequence: number }> | null = null;
  let lastAcceptedEditorSeq = 0;
  let nextEditorSeq = 1;
  let lastAcceptedRecoverySeq = 0;
  let pendingRecoveryOp: PendingTeamRecoveryOp | null = null;
  let acksSinceCompaction = 0;

  let localGeneration = 0;
  let localCommittedGeneration = 0;
  let ackedGeneration = 0;

  // Buffered unsealed local Yjs updates (only merged BEFORE sealing into an immutable outbox op).
  const bufferedLocalUpdates: Uint8Array[] = [];
  let bufferedGeneration = 0;
  // Ordered durable outbox operations awaiting server receipts.
  let pendingOutbox: TeamOutboxOpRecord[] = [];
  // Active multi-page pinned pull (ONLY present when hasMore === true).
  let activePin: ActivePinnedPull | null = null;

  let presence: readonly SanitizedTeamPresence[] = [];
  let member: Readonly<{ displayName: string; color: string; authorKey?: string }> | null = null;
  let inks: Readonly<Record<string, Ink>> = {};
  let inkMembers: readonly TeamInkMemberInfo[] = [];
  let myAuthorKey: string = teamAuthorKeyForProfile(options.owner.personProfileId);
  let myInk: Ink = "default";
  let lastInksSignature = "";
  let lastInksRefreshMs = 0;
  let inksRefreshInFlight: Promise<void> | null = null;
  let budget: TeamBudgetSnapshot | null = null;
  let lastServerSyncMs: number | null = null;
  let lastConfirmedSaveAtMs: number | undefined;
  let leaseId: string | undefined;
  let leaseSeq = 0;
  let latestLocalSelection: TeamPresenceSelection | null = null;
  let lastCursorSentMs = 0;
  let cursorDirty = false;

  let quarantinedText: string | null = null;
  let quarantineReason: string | null = null;
  let pageDeleted = false;
  let pageDeletedPromise: Promise<void> | null = null;
  let chainStopped = false;
  let failureErrorCode: string | undefined;
  let failureErrorMessage: string | undefined;
  let maintenanceRequired = false;
  let pushBackoffAttempt = 0;
  let pullBackoffAttempt = 0;
  let dependencyGapRetries = 0;

  // Single-request-per-lane serialization handles
  let pullInFlight: Promise<void> | null = null;
  let pushInFlight: Promise<void> | null = null;
  let presenceInFlight: Promise<void> | null = null;
  let sealInFlight: Promise<void> | null = null;

  // Timers
  let batchTimer: ReturnType<typeof setTimeout> | null = null;
  let pullTimer: ReturnType<typeof setTimeout> | null = null;
  let pushRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let cursorThrottleTimer: ReturnType<typeof setTimeout> | null = null;

  function buildSaveStatus(): SaveStatusSnapshot {
    const hasBuffered = bufferedLocalUpdates.length > 0;
    const pendingCount = pendingOutbox.length + (hasBuffered ? 1 : 0);
    const hasUnacked = localGeneration > ackedGeneration || pendingCount > 0;

    let status: SaveStatus;
    if (chainStopped || quarantinedText !== null || storageUnavailable || pageDeleted) {
      status = "failed";
    } else if (!hasUnacked) {
      status = "server";
    } else if (hasBuffered || localCommittedGeneration < localGeneration) {
      status = "saving-locally";
    } else if (!online) {
      status = "offline-device";
    } else {
      status = "device-syncing";
    }

    return {
      status,
      label: saveStatusLabel(status),
      generation: localGeneration,
      localCommittedGeneration,
      ackedGeneration,
      pendingCount,
      ...(lastConfirmedSaveAtMs !== undefined ? { lastConfirmedSaveAtMs } : {}),
      ...(failureErrorCode !== undefined ? { errorCode: failureErrorCode } : {}),
      ...(failureErrorMessage !== undefined ? { errorMessage: failureErrorMessage } : {}),
      ...(maintenanceRequired ? { maintenanceRequired: true } : {}),
      ...(status === "failed" || maintenanceRequired || storageUnavailable
        ? { exportRequired: true }
        : {}),
      ...(storageUnavailable ? { storageUnavailable: true } : {}),
      ...(quarantinedText !== null ? { quarantined: true } : {}),
    };
  }

  function snapshotState(): TeamProviderState {
    return {
      epoch,
      committedSeq,
      checkpointSeq,
      appliedServerRevision,
      saveStatus: buildSaveStatus(),
      presence,
      member,
      inks,
      inkMembers,
      myAuthorKey,
      myInk,
      inksSyncedAtMs: lastInksRefreshMs,
      budget,
      lastServerSyncMs,
      quarantinedText,
      quarantineReason,
      pageDeleted,
      pendingRecoveryOp:
        pendingRecoveryOp !== null
          ? {
              historyId: pendingRecoveryOp.historyId,
              previewHash: pendingRecoveryOp.previewHash,
              epoch: pendingRecoveryOp.epoch,
              createdAtMs: pendingRecoveryOp.createdAtMs,
            }
          : null,
      chainStopped,
      online,
      visible,
      resyncing,
    };
  }

  function emitState(): void {
    if (!disposed) {
      options.onStateChange?.(snapshotState());
    }
  }

  function clearAllTimers(): void {
    if (batchTimer !== null) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
    if (pullTimer !== null) {
      clearTimeout(pullTimer);
      pullTimer = null;
    }
    if (pushRetryTimer !== null) {
      clearTimeout(pushRetryTimer);
      pushRetryTimer = null;
    }
    if (heartbeatTimer !== null) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (cursorThrottleTimer !== null) {
      clearTimeout(cursorThrottleTimer);
      cursorThrottleTimer = null;
    }
  }

  function applyInksResult(res: TeamInksGetResult, shouldEmit = true): void {
    const nextInks: Record<string, Ink> = {};
    if (res.inks && typeof res.inks === "object") {
      for (const [key, val] of Object.entries(res.inks)) {
        if (isValidTeamAuthorKey(key) && isValidInk(val)) {
          nextInks[key] = val;
        }
      }
    }
    const nextMembers: TeamInkMemberInfo[] = [];
    if (Array.isArray(res.members)) {
      for (const item of res.members) {
        if (
          item &&
          isValidTeamAuthorKey(item.authorKey) &&
          typeof item.displayName === "string" &&
          item.displayName.length > 0 &&
          isValidInk(item.ink)
        ) {
          nextMembers.push({
            authorKey: item.authorKey,
            displayName: item.displayName,
            ink: item.ink,
            isSelf: Boolean(item.isSelf),
          });
        }
      }
    }
    const nextMyAuthorKey = isValidTeamAuthorKey(res.myAuthorKey) ? res.myAuthorKey : myAuthorKey;
    const nextMyInk: Ink = isValidInk(res.myInk)
      ? res.myInk
      : (nextInks[nextMyAuthorKey] ?? "default");
    const sig = JSON.stringify({
      myAuthorKey: nextMyAuthorKey,
      myInk: nextMyInk,
      inks: nextInks,
      members: nextMembers,
    });
    lastInksRefreshMs = now();
    inks = nextInks;
    inkMembers = nextMembers;
    myAuthorKey = nextMyAuthorKey;
    myInk = nextMyInk;
    if (sig !== lastInksSignature) {
      lastInksSignature = sig;
      if (shouldEmit) {
        emitState();
      }
    }
  }

  async function refreshInks(): Promise<void> {
    if (disposed || !online || quarantinedText !== null || pageDeleted) {
      return;
    }
    if (inksRefreshInFlight !== null) {
      await inksRefreshInFlight;
      return;
    }
    const opResetGen = resetGeneration;
    const run = (async () => {
      try {
        const res = await options.rpc.request<TeamInksGetResult>(
          NOTEBOOK_RPC_METHODS.teamInksGet,
          {},
        );
        if (disposed || resetGeneration !== opResetGen) {
          return;
        }
        applyInksResult(res, true);
      } catch (error) {
        if (disposed || resetGeneration !== opResetGen) {
          return;
        }
        const parsed = parseRpcError(error);
        if (parsed.isAuthError) {
          const hadInks = Object.keys(inks).length > 0 || inkMembers.length > 0 || myInk !== "default";
          inks = {};
          inkMembers = [];
          myInk = "default";
          lastInksSignature = "";
          if (hadInks) {
            emitState();
          }
        }
        // Best-effort refresh: transient or unimplemented ink RPCs must never disrupt CRDT sync.
      }
    })().finally(() => {
      if (inksRefreshInFlight === run) {
        inksRefreshInFlight = null;
      }
    });
    inksRefreshInFlight = run;
    await run;
  }

  function clearPresenceLocal(): void {
    presence = [];
    awarenessAdapter.clearRemote();
  }

  function applyServerPresence(entries: readonly SanitizedTeamPresence[]): void {
    if (!online || !visible || quarantinedText !== null) {
      clearPresenceLocal();
      return;
    }
    presence = entries;
    awarenessAdapter.syncFromServer({
      doc,
      ytext,
      localEpoch: epoch,
      entries,
      includeSelf: false,
    });
  }

  async function quarantinePending(
    reason: string,
    message: string,
    opts?: { clearEditorState?: boolean },
  ): Promise<void> {
    chainStopped = true;
    appliedServerRevision = null;
    quarantineReason = reason;
    quarantinedText = ytext.toString();
    failureErrorCode = reason;
    failureErrorMessage = message;
    clearPresenceLocal();
    if (pullTimer !== null) {
      clearTimeout(pullTimer);
      pullTimer = null;
    }
    if (pushRetryTimer !== null) {
      clearTimeout(pushRetryTimer);
      pushRetryTimer = null;
    }
    if (heartbeatTimer !== null) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (!storageUnavailable && quarantinedText.length > 0) {
      await options.localStore
        .quarantineTeamOutbox(options.owner, reason, quarantinedText, opts)
        .catch(() => {});
    } else if (!storageUnavailable && opts?.clearEditorState) {
      await options.localStore.clearTeamEditorState(options.owner).catch(() => {});
    }

    emitState();
  }

  async function handlePageDeleted(message: string): Promise<void> {
    if (pageDeletedPromise !== null) {
      await pageDeletedPromise;
      return;
    }
    pageDeleted = true;
    chainStopped = true;
    appliedServerRevision = null;
    clearAllTimers();
    clearPresenceLocal();
    const run = (async () => {
      const hasPending = pendingOutbox.length > 0 || bufferedLocalUpdates.length > 0;
      if (hasPending && ytext.toString().length > 0) {
        await quarantinePending("PAGE_DELETED", message, { clearEditorState: true });
        pendingOutbox = [];
        bufferedLocalUpdates.length = 0;
      } else {
        failureErrorCode = "PAGE_DELETED";
        failureErrorMessage = message;
        pendingOutbox = [];
        bufferedLocalUpdates.length = 0;
        if (!storageUnavailable) {
          await options.localStore.clearTeamEditorState(options.owner).catch(() => {});
        }
        emitState();
      }
      options.onPageDeleted?.(pageId);
    })();
    pageDeletedPromise = run;
    await run;
  }

  function schedulePull(delayMs?: number): void {
    if (pullTimer !== null) {
      clearTimeout(pullTimer);
      pullTimer = null;
    }
    if (disposed || resetting || !started || !online || !visible || quarantinedText !== null || pageDeleted) {
      return;
    }
    const wait = delayMs ?? pullIntervalMs;
    pullTimer = setTimeout(() => {
      pullTimer = null;
      void pullOnce().finally(() => {
        if (!disposed && !resetting && online && visible && quarantinedText === null) {
          schedulePull();
        }
      });
    }, wait);
  }

  function scheduleHeartbeat(): void {
    if (heartbeatTimer !== null) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (
      disposed ||
      resetting ||
      !started ||
      !online ||
      !visible ||
      quarantinedText !== null ||
      pageDeleted ||
      resyncing
    ) {
      return;
    }
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null;
      void sendPresenceHeartbeat().finally(() => {
        scheduleHeartbeat();
      });
    }, heartbeatIntervalMs);
  }

  function schedulePushRetry(retryAfterMs?: number): void {
    if (pushRetryTimer !== null) {
      clearTimeout(pushRetryTimer);
      pushRetryTimer = null;
    }
    if (
      disposed ||
      resetting ||
      !online ||
      chainStopped ||
      quarantinedText !== null ||
      pendingOutbox.length === 0
    ) {
      return;
    }
    const delay = computeBackoffDelayMs(pushBackoffAttempt, {
      baseMs: backoffBaseMs,
      maxMs: backoffMaxMs,
      random,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
    pushBackoffAttempt += 1;
    pushRetryTimer = setTimeout(() => {
      pushRetryTimer = null;
      void drainOutbox();
    }, delay);
  }

  async function sealBufferedUpdatesIntoOutbox(): Promise<void> {
    if (
      disposed ||
      resetting ||
      bufferedLocalUpdates.length === 0 ||
      chainStopped ||
      quarantinedText !== null
    ) {
      return;
    }
    const opResetGen = resetGeneration;
    const updatesToSeal = bufferedLocalUpdates.splice(0, bufferedLocalUpdates.length);
    const targetGen = bufferedGeneration;

    // Partition into causally valid batches <= NOTEBOOK_TEAM_UPDATE_MAX_BYTES without splitting bytes!
    const sealedPayloads: Uint8Array[] = [];
    let merged: Uint8Array;
    if (updatesToSeal.length === 1) {
      merged = updatesToSeal[0]!;
    } else {
      merged = Y.mergeUpdates(updatesToSeal);
    }

    if (merged.byteLength <= NOTEBOOK_TEAM_UPDATE_MAX_BYTES) {
      sealedPayloads.push(merged);
    } else {
      // Fall back to sealing each individual causally valid library update without merging over ceiling.
      for (const single of updatesToSeal) {
        if (single.byteLength > NOTEBOOK_TEAM_UPDATE_MAX_BYTES) {
          await quarantinePending(
            "BUDGET_EXCEEDED",
            `Single local edit (${single.byteLength} B) exceeds ${NOTEBOOK_TEAM_UPDATE_MAX_BYTES}-byte update limit`,
          );
          return;
        }
        sealedPayloads.push(single);
      }
    }

    for (let i = 0; i < sealedPayloads.length; i += 1) {
      if (disposed || resetGeneration !== opResetGen) {
        return;
      }
      const payload = sealedPayloads[i]!;
      const seq = nextEditorSeq;
      nextEditorSeq += 1;
      const opGen = i === sealedPayloads.length - 1 ? targetGen : Math.max(1, targetGen - 1);
      const base64 = bytesToBase64(payload);
      const sha256 = sha256BytesHex(payload);
      const opId = generateSafeId("team");

      try {
        const persisted = await options.localStore.appendTeamOutboxOp(
          options.owner,
          {
            epoch,
            operationId: opId,
            editorSeq: seq,
            localGeneration: opGen,
            clientId: doc.clientID,
            updateBytes: payload,
            updateBase64: base64,
            updateSha256: sha256,
          },
          {
            epoch,
            clientId: doc.clientID,
            nextEditorSeq,
            acknowledgedGeneration: ackedGeneration,
          },
        );
        if (disposed || resetGeneration !== opResetGen) {
          return;
        }
        storageUnavailable = false;
        pendingOutbox.push(persisted);
        localCommittedGeneration = Math.max(localCommittedGeneration, opGen);
      } catch (error) {
        if (disposed || resetGeneration !== opResetGen) {
          return;
        }
        storageUnavailable = true;
        failureErrorCode = "STORAGE_WRITE_FAILED";
        failureErrorMessage =
          error instanceof Error ? error.message : "Local browser storage write failed";
        // Retain in-memory op so user can still export or retry if online, while marking storageUnavailable.
        pendingOutbox.push({
          opRecordKey: `${options.owner.editorId}::${seq}`,
          gatewayScope: options.owner.gatewayScope,
          personProfileId: options.owner.personProfileId,
          notebookKey: options.owner.notebookKey,
          editorId: options.owner.editorId,
          epoch,
          operationId: opId,
          editorSeq: seq,
          localGeneration: opGen,
          clientId: doc.clientID,
          updateBytes: payload,
          updateBase64: base64,
          updateSha256: sha256,
          createdAtMs: now(),
          status: "pending",
        });
        emitState();
        return;
      }
    }

    emitState();
  }

  async function drainOutbox(): Promise<void> {
    while (
      !disposed &&
      !resetting &&
      online &&
      !chainStopped &&
      quarantinedText === null &&
      pendingOutbox.length > 0
    ) {
      const beforeCount = pendingOutbox.length;
      const beforeAttempt = pushBackoffAttempt;
      await pushOnce();
      // Stop draining immediately if push failed/backed off or made no progress.
      if (pendingOutbox.length >= beforeCount || pushBackoffAttempt > beforeAttempt) {
        break;
      }
    }
  }

  async function flushLocalEdits(): Promise<void> {
    if (disposed || resetting) {
      return;
    }
    if (batchTimer !== null) {
      clearTimeout(batchTimer);
      batchTimer = null;
    }
    if (sealInFlight !== null) {
      await sealInFlight;
    }
    if (disposed || resetting || bufferedLocalUpdates.length === 0) {
      return;
    }
    const run = sealBufferedUpdatesIntoOutbox().finally(() => {
      if (sealInFlight === run) {
        sealInFlight = null;
      }
    });
    sealInFlight = run;
    await run;
  }

  // Filter remote/restore origins to prevent echo loops, and fence typing while reset is in flight!
  const handleDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (disposed || resetting || origin === TEAM_REMOTE_ORIGIN || origin === TEAM_RESTORE_ORIGIN) {
      return;
    }
    localGeneration += 1;
    if (chainStopped || quarantinedText !== null) {
      // Keep local text available for export, do NOT extend the rejected causal chain!
      quarantinedText = ytext.toString();
      if (pageDeleted && !storageUnavailable && quarantinedText.length > 0) {
        void options.localStore
          .quarantineTeamOutbox(options.owner, "PAGE_DELETED", quarantinedText, {
            clearEditorState: true,
          })
          .catch(() => {});
      }
      emitState();
      return;
    }
    bufferedLocalUpdates.push(new Uint8Array(update));
    bufferedGeneration = localGeneration;
    emitState();

    if (batchTimer === null) {
      batchTimer = setTimeout(() => {
        batchTimer = null;
        void flushLocalEdits().then(() => {
          if (online && !chainStopped && quarantinedText === null && started) {
            return drainOutbox();
          }
          return undefined;
        });
      }, editBatchMs);
    }
  };
  doc.on("update", handleDocUpdate);

  async function writeCommittedCheckpoint(): Promise<{ preservedOutboxCount: number }> {
    // Encode ONLY committedDoc (pulled remote state + own server-acknowledged ops), NEVER live doc!
    // Unsealed buffered edits, in-flight seals, oversized rejected pastes, and unacked outbox ops
    // cannot leak into the persisted checkpoint.
    const stateUpdate = Y.encodeStateAsUpdate(committedDoc);
    if (storageUnavailable) {
      return { preservedOutboxCount: pendingOutbox.length };
    }
    try {
      const res = await options.localStore.compactTeamCheckpoint(options.owner, {
        epoch,
        committedSeq,
        checkpointSeq,
        stateUpdate,
        clientId: doc.clientID,
        nextEditorSeq,
        acknowledgedGeneration: ackedGeneration,
      });
      return { preservedOutboxCount: res.preservedOutboxCount };
    } catch (error) {
      storageUnavailable = true;
      failureErrorCode = "STORAGE_WRITE_FAILED";
      failureErrorMessage =
        error instanceof Error ? error.message : "Local checkpoint compaction failed";
      emitState();
      return { preservedOutboxCount: pendingOutbox.length };
    }
  }

  async function compactLocalCheckpoint(): Promise<{ preservedOutboxCount: number }> {
    return writeCommittedCheckpoint();
  }

  function applyPullResponse(res: TeamPullResult): void {
    if (res.epoch !== epoch) {
      if (pendingOutbox.length > 0 || bufferedLocalUpdates.length > 0) {
        void quarantinePending(
          "EPOCH_MISMATCH",
          `Server epoch (${res.epoch}) differs from local epoch (${epoch}); export pending text before resyncing`,
        );
        return;
      }
      epoch = res.epoch;
    }

    budget = res.budget;
    lastServerSyncMs = res.serverTimeMs;
    checkpointSeq = Math.max(checkpointSeq, res.checkpointSeq);

    // 1. Apply document state BEFORE resolving presence!
    if (res.mode === "checkpoint" && res.checkpointPage) {
      const cpPage = res.checkpointPage;
      const partsMap = activePin?.checkpointParts ?? new Map<number, Uint8Array>();
      for (const part of cpPage.parts) {
        const bytes = base64ToBytes(part.dataBase64);
        if (
          bytes.byteLength !== part.partByteLength ||
          sha256BytesHex(bytes) !== part.partSha256
        ) {
          throw new Error("Checkpoint part checksum mismatch");
        }
        partsMap.set(part.partIndex, bytes);
      }

      if (partsMap.size === cpPage.partCount) {
        const assembled = new Uint8Array(cpPage.totalByteLength);
        let offset = 0;
        for (let i = 0; i < cpPage.partCount; i += 1) {
          const part = partsMap.get(i);
          if (!part) {
            throw new Error(`Missing checkpoint part ${i}`);
          }
          assembled.set(part, offset);
          offset += part.byteLength;
        }
        if (offset !== cpPage.totalByteLength || sha256BytesHex(assembled) !== cpPage.totalSha256) {
          throw new Error("Assembled checkpoint checksum mismatch");
        }
        if (assembled.byteLength > 0) {
          Y.applyUpdate(committedDoc, assembled, TEAM_REMOTE_ORIGIN);
          Y.applyUpdate(doc, assembled, TEAM_REMOTE_ORIGIN);
        }
        committedSeq = Math.max(committedSeq, cpPage.checkpointSeq);
        checkpointSeq = Math.max(checkpointSeq, cpPage.checkpointSeq);
        appliedServerRevision = { epoch, sequence: committedSeq };
        partsMap.clear();
      }

      if (res.hasMore && res.nextCursor) {
        activePin = {
          pinnedGeneration: res.pinnedGeneration,
          cursor: res.nextCursor,
          checkpointMeta: {
            checkpointSeq: cpPage.checkpointSeq,
            totalByteLength: cpPage.totalByteLength,
            totalSha256: cpPage.totalSha256,
            partCount: cpPage.partCount,
          },
          checkpointParts: partsMap,
        };
      } else {
        activePin = null;
      }
    } else if (res.mode === "updates" && res.updates) {
      for (const item of res.updates) {
        const bytes = base64ToBytes(item.dataBase64);
        if (bytes.byteLength !== item.byteLength || sha256BytesHex(bytes) !== item.updateSha256) {
          throw new Error(`Update seq ${item.seq} checksum mismatch`);
        }
        Y.applyUpdate(committedDoc, bytes, TEAM_REMOTE_ORIGIN);
        Y.applyUpdate(doc, bytes, TEAM_REMOTE_ORIGIN);
        committedSeq = Math.max(committedSeq, item.seq);
        appliedServerRevision = { epoch, sequence: committedSeq };
        if (typeof item.committedAtMs === "number" && item.committedAtMs > 0) {
          lastConfirmedSaveAtMs = Math.max(lastConfirmedSaveAtMs ?? 0, item.committedAtMs);
        }
      }
      if (res.hasMore && res.nextCursor) {
        activePin = {
          pinnedGeneration: res.pinnedGeneration,
          cursor: res.nextCursor,
          checkpointParts: new Map(),
        };
      } else {
        activePin = null;
      }
    } else {
      // up_to_date or single-page completion: NEVER retain a pin!
      committedSeq = Math.max(committedSeq, res.committedSeq);
      appliedServerRevision = { epoch, sequence: committedSeq };
      activePin = null;
    }

    // 2. Now resolve & project server presence AFTER document updates applied.
    applyServerPresence(res.presence);
  }

  async function executePullLoop(allowDuringReset = false): Promise<void> {
    if (disposed || (!allowDuringReset && resetting) || !online || quarantinedText !== null) {
      return;
    }
    const opResetGen = resetGeneration;
    let pagesFetched = 0;
    let expiryRestarts = 0;
    const maxPagesPerCycle = 64;
    const startingCommittedSeq = committedSeq;
    let appliedRemoteData = false;

    while (
      !disposed &&
      (allowDuringReset || !resetting) &&
      resetGeneration === opResetGen &&
      online &&
      quarantinedText === null &&
      pagesFetched < maxPagesPerCycle
    ) {
      const params: Record<string, unknown> = {
        ...pageParams,
        epoch,
        ...(options.maxPageBytes !== undefined ? { maxPageBytes: options.maxPageBytes } : {}),
      };
      if (activePin !== null) {
        // Multi-page continuation MUST carry exact pinnedGeneration and cursor!
        params.pinnedGeneration = activePin.pinnedGeneration;
        params.cursor = activePin.cursor;
      } else {
        // Routine / fresh pull NEVER carries stale pinnedGeneration!
        params.sinceSeq = committedSeq;
      }

      try {
        const res = await options.rpc.request<TeamPullResult>(
          NOTEBOOK_RPC_METHODS.teamPull,
          params,
        );
        if (disposed || resetGeneration !== opResetGen) {
          return;
        }
        pagesFetched += 1;
        pullBackoffAttempt = 0;
        if (
          pendingOutbox.length === 0 &&
          !chainStopped &&
          quarantinedText === null &&
          !storageUnavailable &&
          !pageDeleted &&
          failureErrorCode !== undefined
        ) {
          failureErrorCode = undefined;
          failureErrorMessage = undefined;
          maintenanceRequired = false;
        }
        if (res.mode === "checkpoint" || (res.mode === "updates" && (res.updates?.length ?? 0) > 0)) {
          appliedRemoteData = true;
        }
        applyPullResponse(res);
        emitState();

        if (!res.hasMore || activePin === null) {
          break;
        }
      } catch (error) {
        if (disposed || resetGeneration !== opResetGen) {
          return;
        }
        const parsed = parseRpcError(error);

        if (parsed.isPinnedExpired) {
          // Discard partial pin and restart catch-up safely from last committed sinceSeq!
          activePin = null;
          expiryRestarts += 1;
          if (expiryRestarts <= 3) {
            continue;
          }
          break;
        }

        if (parsed.isPageDeleted) {
          await handlePageDeleted(parsed.message);
          return;
        }

        if (parsed.isAuthError) {
          await quarantinePending(parsed.code, parsed.message);
          return;
        }

        if (parsed.code === "EPOCH_MISMATCH") {
          await quarantinePending(parsed.code, parsed.message);
          return;
        }

        if (parsed.isCapacityOrTimeout || parsed.isNetworkError || parsed.retryable) {
          pullBackoffAttempt += 1;
          if (parsed.isCapacityOrTimeout) {
            failureErrorCode = parsed.code;
            failureErrorMessage = parsed.message;
            maintenanceRequired = parsed.isMaintenanceRequired;
          }
          if (parsed.isNetworkError) {
            clearPresenceLocal();
          }
          emitState();
          const backoff = computeBackoffDelayMs(pullBackoffAttempt, {
            baseMs: backoffBaseMs,
            maxMs: backoffMaxMs,
            random,
            ...(parsed.retryAfterMs !== undefined ? { retryAfterMs: parsed.retryAfterMs } : {}),
          });
          schedulePull(backoff);
          return;
        }

        failureErrorCode = parsed.code;
        failureErrorMessage = parsed.message;
        emitState();
        return;
      }
    }

    // Persist matching committedDoc causal stateUpdate whenever pulled committedSeq advanced!
    // Safe at all times because committedDoc never contains unsealed/in-flight/unacked local edits.
    if (
      !disposed &&
      resetGeneration === opResetGen &&
      activePin === null &&
      (appliedRemoteData || committedSeq > startingCommittedSeq)
    ) {
      await writeCommittedCheckpoint();
    }

    if (
      !disposed &&
      !resetting &&
      online &&
      visible &&
      quarantinedText === null &&
      !pageDeleted &&
      now() - lastInksRefreshMs >= inksRefreshIntervalMs
    ) {
      void refreshInks();
    }
  }

  async function pullOnce(): Promise<void> {
    if (disposed || resetting || !online || quarantinedText !== null) {
      return;
    }
    if (pullInFlight !== null) {
      await pullInFlight;
      return;
    }
    const run = executePullLoop(false).finally(() => {
      if (pullInFlight === run) {
        pullInFlight = null;
      }
    });
    pullInFlight = run;
    await run;
  }

  async function executeSinglePush(): Promise<void> {
    if (
      disposed ||
      resetting ||
      !online ||
      chainStopped ||
      quarantinedText !== null ||
      pendingOutbox.length === 0
    ) {
      return;
    }
    const opResetGen = resetGeneration;

    // Always push lowest editorSeq with its EXACT immutable operationId and updateBase64/Sha256!
    const op = pendingOutbox[0]!;
    try {
      const result = await options.rpc.request<TeamPushResult>(NOTEBOOK_RPC_METHODS.teamPush, {
        ...pageParams,
        epoch: op.epoch,
        operationId: op.operationId,
        editorId: options.owner.editorId,
        editorSeq: op.editorSeq,
        updateBase64: op.updateBase64,
        updateSha256: op.updateSha256,
        clientId: op.clientId,
      });
      if (disposed || resetGeneration !== opResetGen) {
        return;
      }

      // Verify exact receipt identity & hash before acknowledging!
      if (
        result.receipt.operationId !== op.operationId ||
        result.receipt.editorSeq !== op.editorSeq ||
        result.receipt.contentHash !== op.updateSha256 ||
        result.receipt.epoch !== op.epoch
      ) {
        await quarantinePending(
          "HASH_MISMATCH",
          "Server receipt did not match submitted CRDT operation",
        );
        return;
      }

      pushBackoffAttempt = 0;
      dependencyGapRetries = 0;
      failureErrorCode = undefined;
      failureErrorMessage = undefined;
      maintenanceRequired = false;
      budget = result.budget;
      checkpointSeq = Math.max(checkpointSeq, result.checkpointSeq);
      if (typeof result.receipt.committedAtMs === "number" && result.receipt.committedAtMs > 0) {
        lastConfirmedSaveAtMs = result.receipt.committedAtMs;
      }

      // Apply this exact server-acknowledged op to committedDoc FIRST, then atomically delete
      // the acked outbox op AND persist committedDoc's stateUpdate (keeping committedSeq strictly
      // at our contiguous pulled committedSeq). This guarantees:
      // - own accepted edits survive abrupt offline reload (NB2),
      // - unsealed/in-flight local edits never leak into checkpoint (N1/NB1), and
      // - interleaved peer pushes are never skipped (F2).
      Y.applyUpdate(committedDoc, op.updateBytes, TEAM_REMOTE_ORIGIN);
      if (!storageUnavailable) {
        await options.localStore
          .ackTeamOutboxOp(options.owner, {
            editorSeq: op.editorSeq,
            operationId: op.operationId,
            updateSha256: op.updateSha256,
            localGeneration: op.localGeneration,
            committedSeq: result.committedSeq,
            checkpointSeq: result.checkpointSeq,
            stateUpdate: Y.encodeStateAsUpdate(committedDoc),
            stateCommittedSeq: committedSeq,
            stateCheckpointSeq: checkpointSeq,
          })
          .catch(() => {});
      }
      if (disposed || resetGeneration !== opResetGen) {
        return;
      }

      pendingOutbox = pendingOutbox.filter(
        (item) => !(item.editorSeq === op.editorSeq && item.operationId === op.operationId),
      );
      lastAcceptedEditorSeq = Math.max(lastAcceptedEditorSeq, op.editorSeq);
      ackedGeneration = Math.max(ackedGeneration, op.localGeneration);
      acksSinceCompaction += 1;

      if (acksSinceCompaction >= compactEveryAcks) {
        acksSinceCompaction = 0;
        await writeCommittedCheckpoint();
      }

      emitState();
    } catch (error) {
      if (disposed || resetGeneration !== opResetGen) {
        return;
      }
      const parsed = parseRpcError(error);

      if (parsed.isPageDeleted) {
        await handlePageDeleted(parsed.message);
        return;
      }

      if (parsed.isAuthError) {
        await quarantinePending(parsed.code, parsed.message);
        return;
      }

      if (parsed.code === "DEPENDENCY_GAP") {
        dependencyGapRetries += 1;
        if (dependencyGapRetries <= 3) {
          await pullOnce();
          schedulePushRetry(parsed.retryAfterMs);
          return;
        }
        await quarantinePending(parsed.code, parsed.message);
        return;
      }

      // CRITICAL Task 2 contract: SERVER_CAPACITY_EXCEEDED and WORKER_TIMEOUT are retryable
      // capacity/maintenance backoff states, NOT permanent invalid-client rejections!
      if (
        parsed.isCapacityOrTimeout ||
        parsed.isUnknownStorageOutcome ||
        parsed.isNetworkError ||
        parsed.retryable
      ) {
        failureErrorCode = parsed.code;
        failureErrorMessage = parsed.message;
        maintenanceRequired = parsed.isMaintenanceRequired;
        if (parsed.isNetworkError) {
          clearPresenceLocal();
        }
        emitState();
        schedulePushRetry(parsed.retryAfterMs);
        return;
      }

      // Permanent validation / epoch / budget / sequence conflict: STOP extending bad causal chain!
      await quarantinePending(parsed.code, parsed.message);
    }
  }

  async function pushOnce(): Promise<void> {
    if (pageDeletedPromise !== null) {
      await pageDeletedPromise;
      return;
    }
    if (disposed || resetting || !online || chainStopped || quarantinedText !== null) {
      return;
    }
    if (pushInFlight !== null) {
      await pushInFlight;
      return;
    }
    const run = executeSinglePush().finally(() => {
      if (pushInFlight === run) {
        pushInFlight = null;
      }
    });
    pushInFlight = run;
    await run;
  }

  async function sendPresenceHeartbeat(): Promise<void> {
    if (disposed || resetting || !online || !visible || quarantinedText !== null || resyncing) {
      return;
    }
    if (presenceInFlight !== null) {
      return;
    }
    cursorDirty = false;
    lastCursorSentMs = now();
    leaseSeq += 1;
    const seq = leaseSeq;

    const run = (async () => {
      try {
        const res = await options.rpc.request<TeamPresenceHeartbeatResult>(
          NOTEBOOK_RPC_METHODS.teamPresenceHeartbeat,
          {
            ...pageParams,
            epoch,
            editorId: options.owner.editorId,
            ...(leaseId !== undefined ? { leaseId } : {}),
            leaseSeq: seq,
            selection: latestLocalSelection,
          },
        );
        if (disposed || !online || !visible || quarantinedText !== null) {
          return;
        }
        leaseId = res.leaseId;
        lastServerSyncMs = res.serverTimeMs;
        applyServerPresence(res.presence);
        emitState();
      } catch (error) {
        if (disposed) {
          return;
        }
        const parsed = parseRpcError(error);
        if (parsed.code === "LEASE_INVALID") {
          leaseId = undefined;
        } else if (parsed.isPageDeleted) {
          await handlePageDeleted(parsed.message);
        } else if (parsed.isAuthError) {
          await quarantinePending(parsed.code, parsed.message);
        } else if (parsed.isNetworkError) {
          clearPresenceLocal();
          emitState();
        }
      }
    })().finally(() => {
      if (presenceInFlight === run) {
        presenceInFlight = null;
      }
      if (cursorDirty && online && visible && !disposed && !resyncing) {
        scheduleCursorSend();
      }
    });
    presenceInFlight = run;
    await run;
  }

  async function sendPresenceLeaveBestEffort(): Promise<void> {
    const activeLease = leaseId;
    leaseId = undefined;
    clearPresenceLocal();
    if (!activeLease || !online) {
      return;
    }
    try {
      await options.rpc.request<TeamPresenceLeaveResult>(NOTEBOOK_RPC_METHODS.teamPresenceLeave, {
        ...pageParams,
        epoch,
        editorId: options.owner.editorId,
        leaseId: activeLease,
      });
    } catch {
      // Best-effort leave; server lease expires after 30s TTL regardless.
    }
  }

  function scheduleCursorSend(): void {
    if (disposed || resetting || !online || !visible || quarantinedText !== null || resyncing) {
      return;
    }
    const elapsed = now() - lastCursorSentMs;
    if (elapsed >= cursorMinIntervalMs && presenceInFlight === null) {
      void sendPresenceHeartbeat();
      return;
    }
    cursorDirty = true;
    if (cursorThrottleTimer === null) {
      const wait = Math.max(0, cursorMinIntervalMs - elapsed);
      cursorThrottleTimer = setTimeout(() => {
        cursorThrottleTimer = null;
        if (cursorDirty && online && visible && !disposed && !resyncing) {
          void sendPresenceHeartbeat();
        }
      }, wait);
    }
  }

  async function resyncOnForegroundReturn(): Promise<void> {
    if (disposed || !online || !visible || quarantinedText !== null) {
      return;
    }
    resyncing = true;
    emitState();
    // Resync document state FIRST before advertising live presence!
    await pullOnce();
    if (disposed || !online || !visible || quarantinedText !== null) {
      resyncing = false;
      return;
    }
    await refreshInks();
    if (disposed || !online || !visible || quarantinedText !== null) {
      resyncing = false;
      return;
    }
    resyncing = false;
    emitState();
    if (!chainStopped && pendingOutbox.length > 0) {
      void drainOutbox();
    }
    schedulePull();
    scheduleHeartbeat();
    if (latestLocalSelection !== null) {
      scheduleCursorSend();
    }
  }

  return {
    get doc(): Y.Doc {
      return doc;
    },
    get ytext(): Y.Text {
      return ytext;
    },
    get awareness(): Awareness {
      return awareness;
    },

    async start(): Promise<TeamProviderState> {
      // 1. Restore causal checkpoint + unacked outbox BEFORE remote reconcile!
      try {
        await options.localStore.open();
        const [saved, recState] = await Promise.all([
          options.localStore.getTeamState(options.owner),
          options.localStore.getTeamRecoveryState(options.owner),
        ]);
        if (recState !== null) {
          lastAcceptedRecoverySeq = Math.max(
            lastAcceptedRecoverySeq,
            recState.lastAcceptedRecoverySeq,
          );
          pendingRecoveryOp = recState.pendingOp;
        }
        if (saved.checkpoint !== null) {
          epoch = saved.checkpoint.epoch;
          committedSeq = saved.checkpoint.committedSeq;
          checkpointSeq = saved.checkpoint.checkpointSeq;
          nextEditorSeq = Math.max(nextEditorSeq, saved.checkpoint.nextEditorSeq);
          lastAcceptedEditorSeq = Math.max(0, saved.checkpoint.nextEditorSeq - 1);
          ackedGeneration = saved.checkpoint.acknowledgedGeneration;
          if (saved.checkpoint.stateUpdate.byteLength > 0) {
            Y.applyUpdate(committedDoc, saved.checkpoint.stateUpdate, TEAM_RESTORE_ORIGIN);
            Y.applyUpdate(doc, saved.checkpoint.stateUpdate, TEAM_RESTORE_ORIGIN);
          }
        }

        const pending = saved.outbox.filter((op) => op.status === "pending");
        const quarantined = saved.outbox.filter((op) => op.status === "quarantined");
        if (pending.length > 0) {
          lastAcceptedEditorSeq = Math.max(0, pending[0]!.editorSeq - 1);
          for (const op of pending) {
            Y.applyUpdate(doc, op.updateBytes, TEAM_RESTORE_ORIGIN);
            nextEditorSeq = Math.max(nextEditorSeq, op.editorSeq + 1);
            localGeneration = Math.max(localGeneration, op.localGeneration);
            localCommittedGeneration = Math.max(localCommittedGeneration, op.localGeneration);
          }
          pendingOutbox = [...pending];
        } else if (quarantined.length > 0) {
          for (const op of quarantined) {
            Y.applyUpdate(doc, op.updateBytes, TEAM_RESTORE_ORIGIN);
          }
          chainStopped = true;
          quarantinedText = ytext.toString();
          quarantineReason = quarantined[0]!.quarantineReason ?? "QUARANTINED";
          failureErrorCode = quarantineReason;
          failureErrorMessage = "Pending edits were quarantined; export before resyncing";
        }
        // NB2 safety: keep doc's fresh random 32-bit clientID for new edits after reload!
        // Persisted outbox ops retain their own immutable op.clientId and bytes, while fresh
        // clientIDs guarantee new offline/online edits can never collide with prior clock ranges.
      } catch (error) {
        storageUnavailable = true;
        failureErrorCode = "STORAGE_UNAVAILABLE";
        failureErrorMessage =
          error instanceof Error ? error.message : "Local browser storage is unavailable";
      }

      started = true;

      // 2. Reconcile with server when online.
      if (online && !chainStopped && quarantinedText === null) {
        resyncing = true;
        emitState();
        try {
          const opened = await options.rpc.request<TeamOpenResult>(
            NOTEBOOK_RPC_METHODS.teamOpen,
            { ...pageParams },
          );
          if (disposed) {
            return snapshotState();
          }
          member = opened.member;
          if (isValidTeamAuthorKey(opened.member.authorKey)) {
            myAuthorKey = opened.member.authorKey;
          }
          budget = opened.budget;

          if (opened.epoch !== epoch && pendingOutbox.length > 0) {
            await quarantinePending(
              "EPOCH_MISMATCH",
              `Notebook epoch changed from ${epoch} to ${opened.epoch}; export pending edits before resyncing`,
            );
            resyncing = false;
            return snapshotState();
          }

          epoch = opened.epoch;
          checkpointSeq = Math.max(checkpointSeq, opened.checkpointSeq);
          if (typeof opened.updatedAtMs === "number" && opened.updatedAtMs > 0) {
            lastConfirmedSaveAtMs = opened.updatedAtMs;
          }

          // Catch up remote state BEFORE advertising live presence!
          await pullOnce();
          if (disposed) {
            return snapshotState();
          }

          await refreshInks();
          if (disposed) {
            return snapshotState();
          }

          // Persist fresh committedDoc checkpoint while preserving ALL unacked outbox entries.
          await writeCommittedCheckpoint();
        } catch (error) {
          if (disposed) {
            return snapshotState();
          }
          const parsed = parseRpcError(error);
          if (parsed.isPageDeleted) {
            await handlePageDeleted(parsed.message);
            resyncing = false;
            return snapshotState();
          }
          if (parsed.isAuthError) {
            await quarantinePending(parsed.code, parsed.message);
            resyncing = false;
            return snapshotState();
          }
          failureErrorCode = parsed.code;
          failureErrorMessage = parsed.message;
          maintenanceRequired = parsed.isMaintenanceRequired;
        } finally {
          resyncing = false;
        }

        if (!disposed && online && visible && quarantinedText === null) {
          schedulePull();
          scheduleHeartbeat();
          if (options.autoPushOnStart !== false && !chainStopped && pendingOutbox.length > 0) {
            void drainOutbox();
          }
        }
      }

      emitState();
      return snapshotState();
    },

    getState(): TeamProviderState {
      return snapshotState();
    },

    getText(): string {
      return ytext.toString();
    },

    flushLocalEdits,
    pullOnce,
    pushOnce,
    refreshInks,
    async setMyInk(ink: Ink): Promise<TeamInksSetResult> {
      const res = await options.rpc.request<TeamInksSetResult>(
        NOTEBOOK_RPC_METHODS.teamInksSet,
        { ink },
      );
      if (!disposed) {
        applyInksResult(res, true);
      }
      return res;
    },
    applyInksSnapshot(res: TeamInksGetResult): void {
      if (!disposed) {
        applyInksResult(res, true);
      }
    },
    compactLocalCheckpoint,

    reportLocalSelection(selection: TeamPresenceSelection | null): void {
      if (disposed) {
        return;
      }
      latestLocalSelection = selection;
      if (online && visible && started && !resyncing && quarantinedText === null) {
        scheduleCursorSend();
      }
    },

    setOnline(nextOnline: boolean): void {
      if (disposed || online === nextOnline) {
        return;
      }
      online = nextOnline;
      if (!online) {
        clearAllTimers();
        leaseId = undefined;
        clearPresenceLocal();
        emitState();
      } else if (!resetting) {
        pushBackoffAttempt = 0;
        pullBackoffAttempt = 0;
        emitState();
        if (visible && started) {
          void resyncOnForegroundReturn();
        }
      }
    },

    setVisible(nextVisible: boolean): void {
      if (disposed || visible === nextVisible) {
        return;
      }
      visible = nextVisible;
      if (!visible) {
        if (pullTimer !== null) {
          clearTimeout(pullTimer);
          pullTimer = null;
        }
        if (heartbeatTimer !== null) {
          clearTimeout(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (cursorThrottleTimer !== null) {
          clearTimeout(cursorThrottleTimer);
          cursorThrottleTimer = null;
        }
        void sendPresenceLeaveBestEffort();
        emitState();
      } else if (!resetting) {
        emitState();
        if (online && started) {
          void resyncOnForegroundReturn();
        }
      }
    },

    async resyncFreshFromServer(): Promise<TeamProviderState> {
      if (disposed) {
        return snapshotState();
      }
      if (resetInFlight !== null) {
        return resetInFlight;
      }

      const run = (async (): Promise<TeamProviderState> => {
        // Fence new typing, timers, late ACKs, pulls, and retries BEFORE touching durable storage!
        resetting = true;
        resyncing = true;
        resetGeneration += 1;
        clearAllTimers();
        emitState();

        const pendingWork: Promise<unknown>[] = [];
        if (sealInFlight !== null) pendingWork.push(sealInFlight);
        if (pushInFlight !== null) pendingWork.push(pushInFlight);
        if (pullInFlight !== null) pendingWork.push(pullInFlight);
        if (presenceInFlight !== null) pendingWork.push(presenceInFlight);
        if (pendingWork.length > 0) {
          await Promise.allSettled(pendingWork);
        }
        if (disposed) {
          return snapshotState();
        }

        // F2 fail-closed atomicity: commit durable clear BEFORE mutating in-memory recovery state
        // or swapping the Y.Doc! Always attempt durable clear even if storageUnavailable was set earlier.
        try {
          await options.localStore.clearTeamEditorState(options.owner);
        } catch {
          if (disposed) {
            return snapshotState();
          }
          // Non-destructively fence any unquarantined pending outbox in IDB so partial clear failure
          // cannot silently auto-replay the discarded-attempt ops on an online reload.
          if (pendingOutbox.length > 0 && !chainStopped) {
            await options.localStore
              .quarantineTeamOutbox(options.owner, "STORAGE_UNAVAILABLE", ytext.toString())
              .catch(() => {});
          }
          storageUnavailable = true;
          chainStopped = true;
          if (quarantinedText === null) {
            quarantinedText = ytext.toString();
          }
          if (quarantineReason === null) {
            quarantineReason = "STORAGE_UNAVAILABLE";
          }
          failureErrorCode = "STORAGE_UNAVAILABLE";
          failureErrorMessage =
            "Local browser storage could not be cleared during resync. Previous local state remains on this device and was NOT discarded; export your text before closing or reloading.";
          resyncing = false;
          resetting = false;
          emitState();
          return snapshotState();
        }

        if (disposed) {
          return snapshotState();
        }

        // Durable clear committed -> now atomically reset in-memory state and swap to a fresh Y.Doc!
        pendingOutbox = [];
        bufferedLocalUpdates.length = 0;
        activePin = null;
        chainStopped = false;
        quarantinedText = null;
        quarantineReason = null;
        storageUnavailable = false;
        failureErrorCode = undefined;
        failureErrorMessage = undefined;
        maintenanceRequired = false;
        lastConfirmedSaveAtMs = undefined;
        committedSeq = 0;
        checkpointSeq = 0;
        appliedServerRevision = null;
        localGeneration += 1;
        localCommittedGeneration = localGeneration;
        ackedGeneration = localGeneration;

        // Build a brand-new Y.Doc and committedDoc (fresh clientID, zero stale rejected structs)
        // and reset nextEditorSeq to lastAcceptedEditorSeq + 1 so server ledger stays contiguous.
        doc.off("update", handleDocUpdate);
        awarenessAdapter.destroy();
        awareness.destroy();
        doc.destroy();
        committedDoc.destroy();

        doc = new Y.Doc({ gc: true });
        committedDoc = new Y.Doc({ gc: true });
        ytext = doc.getText(TEAM_TEXT_ROOT_NAME);
        awareness = new Awareness(doc);
        awarenessAdapter = createTeamAwarenessAdapter(awareness);
        doc.on("update", handleDocUpdate);
        nextEditorSeq = lastAcceptedEditorSeq + 1;
        options.onDocReplaced?.(doc, ytext, awareness);

        if (online) {
          const opened = await options.rpc.request<TeamOpenResult>(
            NOTEBOOK_RPC_METHODS.teamOpen,
            { ...pageParams },
          );
          if (disposed) {
            return snapshotState();
          }
          epoch = opened.epoch;
          member = opened.member;
          if (isValidTeamAuthorKey(opened.member.authorKey)) {
            myAuthorKey = opened.member.authorKey;
          }
          budget = opened.budget;
          if (typeof opened.updatedAtMs === "number" && opened.updatedAtMs > 0) {
            lastConfirmedSaveAtMs = opened.updatedAtMs;
          }
          await executePullLoop(true);
          if (disposed) {
            return snapshotState();
          }
          await refreshInks();
          if (disposed) {
            return snapshotState();
          }
          await compactLocalCheckpoint();
        }
        resyncing = false;
        resetting = false;
        emitState();
        return snapshotState();
      })().finally(() => {
        resyncing = false;
        resetting = false;
        if (resetInFlight === run) {
          resetInFlight = null;
        }
        if (!disposed && online && visible && !chainStopped && quarantinedText === null) {
          schedulePull();
          scheduleHeartbeat();
        }
      });

      resetInFlight = run;
      return run;
    },

    async listHistory(limit?: number): Promise<TeamHistoryListResult> {
      return options.rpc.request<TeamHistoryListResult>(
        NOTEBOOK_RPC_METHODS.teamHistoryList,
        limit !== undefined ? { ...pageParams, limit } : { ...pageParams },
      );
    },

    async getHistory(historyId: string): Promise<TeamHistoryDetail> {
      const raw = await options.rpc.request<TeamHistoryGetResult>(
        NOTEBOOK_RPC_METHODS.teamHistoryGet,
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

    async recoverHistory(historyId: string, previewHash: string): Promise<TeamRecoverResult> {
      let op: PendingTeamRecoveryOp;
      const wasFreshOp = pendingRecoveryOp === null;
      if (pendingRecoveryOp !== null) {
        if (
          pendingRecoveryOp.historyId === historyId &&
          pendingRecoveryOp.previewHash === previewHash &&
          pendingRecoveryOp.epoch === epoch
        ) {
          // F3: retry the EXACT immutable pending recovery operationId & editorSeq!
          op = pendingRecoveryOp;
        } else {
          throw {
            code: "CONFLICT",
            message:
              "A previous recovery attempt has an uncertain outcome; retry that recovery first",
            retryable: true,
            details: {
              reason: "pending_recovery_op",
              pendingHistoryId: pendingRecoveryOp.historyId,
            },
          };
        }
      } else {
        op = {
          historyId,
          previewHash,
          epoch,
          operationId: generateSafeId("team-rec"),
          editorId: `${options.owner.editorId}:rec`,
          editorSeq: lastAcceptedRecoverySeq + 1,
          createdAtMs: now(),
        };
        if (!storageUnavailable) {
          await options.localStore.saveTeamRecoveryPendingOp(
            options.owner,
            op,
            lastAcceptedRecoverySeq,
          );
        }
        pendingRecoveryOp = op;
        emitState();
      }

      const sendRecoveryOp = async (targetOp: PendingTeamRecoveryOp): Promise<TeamRecoverResult> => {
        const result = await options.rpc.request<TeamRecoverResult>(
          NOTEBOOK_RPC_METHODS.teamRecover,
          {
            ...pageParams,
            epoch: targetOp.epoch,
            historyId: targetOp.historyId,
            previewHash: targetOp.previewHash,
            operationId: targetOp.operationId,
            editorId: targetOp.editorId,
            editorSeq: targetOp.editorSeq,
          },
        );
        // Definite committed receipt: advance durable recovery sequence & clear pending op!
        lastAcceptedRecoverySeq = Math.max(lastAcceptedRecoverySeq, targetOp.editorSeq);
        if (typeof result.receipt.committedAtMs === "number" && result.receipt.committedAtMs > 0) {
          lastConfirmedSaveAtMs = result.receipt.committedAtMs;
        }
        pendingRecoveryOp = null;
        if (!storageUnavailable) {
          await options.localStore
            .commitTeamRecoveryAck(options.owner, {
              operationId: targetOp.operationId,
              editorSeq: targetOp.editorSeq,
            })
            .catch(() => {});
        }
        emitState();
        // Immediately pull the server-generated attributed recovered block into Y.Doc!
        await pullOnce();
        return result;
      };

      try {
        return await sendRecoveryOp(op);
      } catch (error) {
        const parsed = parseRpcError(error);
        // Safe ledger catch-up ONLY for a brand-new op (never an uncertain retry) if IDB was
        // evicted while sessionStorage retained editorId and server reports authoritative lastAckSeq.
        const serverLastAckSeq = parsed.details?.lastAckSeq;
        if (
          wasFreshOp &&
          parsed.code === "SEQUENCE_CONFLICT" &&
          typeof serverLastAckSeq === "number" &&
          Number.isSafeInteger(serverLastAckSeq) &&
          serverLastAckSeq >= op.editorSeq
        ) {
          lastAcceptedRecoverySeq = serverLastAckSeq;
          const reconciledOp: PendingTeamRecoveryOp = {
            ...op,
            editorSeq: lastAcceptedRecoverySeq + 1,
          };
          if (!storageUnavailable) {
            await options.localStore
              .saveTeamRecoveryPendingOp(options.owner, reconciledOp, lastAcceptedRecoverySeq)
              .catch(() => {});
          }
          pendingRecoveryOp = reconciledOp;
          emitState();
          try {
            return await sendRecoveryOp(reconciledOp);
          } catch (retryError) {
            const retryParsed = parseRpcError(retryError);
            const retryUncertain =
              retryParsed.isNetworkError ||
              retryParsed.isUnknownStorageOutcome ||
              retryParsed.isCapacityOrTimeout ||
              retryParsed.retryable;
            if (!retryUncertain) {
              pendingRecoveryOp = null;
              if (!storageUnavailable) {
                await options.localStore
                  .clearTeamRecoveryPendingOp(options.owner, reconciledOp.operationId)
                  .catch(() => {});
              }
              emitState();
            }
            throw retryError;
          }
        }

        const isUncertain =
          parsed.isNetworkError ||
          parsed.isUnknownStorageOutcome ||
          parsed.isCapacityOrTimeout ||
          parsed.retryable;
        if (!isUncertain) {
          // Definite server rejection (e.g. HASH_MISMATCH, NOT_FOUND, BUDGET_EXCEEDED):
          // clear pending op WITHOUT advancing lastAcceptedRecoverySeq!
          pendingRecoveryOp = null;
          if (!storageUnavailable) {
            await options.localStore
              .clearTeamRecoveryPendingOp(options.owner, op.operationId)
              .catch(() => {});
          }
          emitState();
        }
        throw error;
      }
    },

    async retryPendingRecovery(): Promise<TeamRecoverResult> {
      if (pendingRecoveryOp === null) {
        throw {
          code: "NOT_FOUND",
          message: "No pending recovery operation to reconcile",
          retryable: false,
        };
      }
      return this.recoverHistory(pendingRecoveryOp.historyId, pendingRecoveryOp.previewHash);
    },

    async exportServerText(): Promise<TeamExportDocument> {
      const raw = await options.rpc.request<TeamExportResult>(NOTEBOOK_RPC_METHODS.teamExport, {
        ...pageParams,
      });
      const decodedText = decodeUtf8TextBase64(
        raw.textBase64,
        raw.textBytes,
        raw.contentHash,
        "textBase64",
      );
      return {
        notebookKey: raw.notebookKey,
        epoch: raw.epoch,
        committedSeq: raw.committedSeq,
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
        filename: `team-notebook-local-${stamp}.txt`,
        text: quarantinedText ?? ytext.toString(),
      };
    },

    async markPageDeleted(message: string): Promise<void> {
      await handlePageDeleted(message);
    },

    async dispose(): Promise<void> {
      if (disposed) {
        return;
      }
      await flushLocalEdits().catch(() => {});
      await sendPresenceLeaveBestEffort();
      disposed = true;
      clearAllTimers();
      doc.off("update", handleDocUpdate);
      awarenessAdapter.destroy();
      awareness.destroy();
      doc.destroy();
      committedDoc.destroy();
    },
  };
}
