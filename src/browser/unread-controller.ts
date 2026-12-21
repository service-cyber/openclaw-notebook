import type {
  ControlUiHost,
  ControlUiNavigationItem,
} from "openclaw/plugin-sdk/control-ui";
import type { SessionOpenResult, UnreadStatusResult } from "../shared/protocol.js";
import {
  NOTEBOOK_RPC_METHODS,
  computeBackoffDelayMs,
  parseRpcError,
} from "./protocol-helpers.js";

export const UNREAD_ATTENTION_LABEL = "Unread Team Notebook changes";
export const UNREAD_POLL_INTERVAL_MS = 10_000;
const UNREAD_BACKOFF_BASE_MS = 2_000;
const UNREAD_BACKOFF_MAX_MS = 60_000;

/**
 * Local intersection typing for the optional host-owned navigation attention field.
 * Keeps compatibility with older SDK/host builds without mutating the SDK or using `any`.
 */
export type ControlUiNavigationAttention = {
  label: string;
};

export type ControlUiNavigationItemWithAttention = ControlUiNavigationItem & {
  attention?: ControlUiNavigationAttention;
};

export type UnreadStatusSnapshot = Readonly<{
  loaded: boolean;
  authorized: boolean;
  unread: boolean;
  enabled: boolean;
  showingDot: boolean;
  savingEnabled: boolean;
  error: string | null;
}>;

export type UnreadControllerOptions = {
  navItem?: ControlUiNavigationItemWithAttention;
  pollIntervalMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  random?: () => number;
};

export interface NotebookUnreadController {
  start(): void;
  acknowledgeVisible(pageId: string, epoch: number, sequence: number): Promise<void>;
  setNotificationsEnabled(enabled: boolean): Promise<boolean>;
  refreshNow(): Promise<void>;
  notifyIdentityChanged(nextProfileId?: string | null): void;
  getSnapshot(): UnreadStatusSnapshot;
  subscribe(listener: (snapshot: UnreadStatusSnapshot) => void): () => void;
  dispose(): void;
}

function safeInvalidateHost(host: ControlUiHost): void {
  try {
    const invalidate = (host.ui as { invalidate?: (() => void) | undefined } | undefined)?.invalidate;
    if (typeof invalidate === "function") {
      invalidate();
    }
  } catch {
    // Missing or unsupported host invalidation must never break notebook access.
  }
}

export function createUnreadController(
  host: ControlUiHost,
  options: UnreadControllerOptions = {},
): NotebookUnreadController {
  const navItem = options.navItem;
  const baseNavLabel = navItem?.label ?? "Notebook";
  const pollIntervalMs = options.pollIntervalMs ?? UNREAD_POLL_INTERVAL_MS;
  const backoffBaseMs = options.backoffBaseMs ?? UNREAD_BACKOFF_BASE_MS;
  const backoffMaxMs = options.backoffMaxMs ?? UNREAD_BACKOFF_MAX_MS;
  const random = options.random ?? Math.random;

  let started = false;
  let disposed = false;
  let loaded = false;
  let authorized = true;
  let unread = false;
  let enabled = true;
  let savingEnabled = false;
  let errorMessage: string | null = null;

  let knownProfileId: string | null = null;
  let needsIdentityVerification = true;
  let verifySeq = 0;
  let identityEpoch = 0;
  let statusRequestSeq = 0;
  let minAppliedStatusSeq = 0;
  let backoffAttempt = 0;
  let lastAppliedAttentionLabel: string | undefined;
  let lastConnected = false;

  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let pollInFlight: Promise<void> | null = null;
  let repollQueued = false;

  const ackedByPage = new Map<string, { epoch: number; sequence: number }>();
  const inFlightAckByPage = new Map<
    string,
    { epoch: number; sequence: number; promise: Promise<void> }
  >();
  const queuedAckByPage = new Map<string, { epoch: number; sequence: number }>();
  const listeners = new Set<(snapshot: UnreadStatusSnapshot) => void>();

  let unsubscribeHost: (() => void) | undefined;

  function isDocumentVisible(): boolean {
    if (typeof document !== "undefined" && document.hidden) {
      return false;
    }
    return true;
  }

  function isHostOnline(): boolean {
    if (!host.connection.connected) {
      return false;
    }
    if (typeof navigator !== "undefined" && typeof navigator.onLine === "boolean") {
      return navigator.onLine;
    }
    return true;
  }

  function computeShowingDot(): boolean {
    return !disposed && loaded && authorized && unread && enabled;
  }

  function snapshot(): UnreadStatusSnapshot {
    return {
      loaded,
      authorized,
      unread,
      enabled,
      showingDot: computeShowingDot(),
      savingEnabled,
      error: errorMessage,
    };
  }

  function syncNavigationAttention(): void {
    const nextLabel = computeShowingDot() ? UNREAD_ATTENTION_LABEL : undefined;
    if (navItem) {
      if (nextLabel !== undefined) {
        navItem.attention = { label: nextLabel };
        navItem.label = `${baseNavLabel} ●`;
      } else {
        delete navItem.attention;
        navItem.label = baseNavLabel;
      }
    }
    if (nextLabel !== lastAppliedAttentionLabel) {
      lastAppliedAttentionLabel = nextLabel;
      if (!disposed) {
        safeInvalidateHost(host);
      }
    }
  }

  function emit(): void {
    syncNavigationAttention();
    if (disposed) {
      return;
    }
    const snap = snapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  }

  function clearPollTimer(): void {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function schedulePoll(delayMs = pollIntervalMs): void {
    clearPollTimer();
    if (disposed || !started || !authorized || !isHostOnline() || !isDocumentVisible()) {
      return;
    }
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void pollOnce();
    }, delayMs);
  }

  function markIdentityVerificationRequired(): void {
    needsIdentityVerification = true;
    verifySeq += 1;
  }

  function clearStateForIdentityReset(nextProfileId: string | null): void {
    identityEpoch += 1;
    verifySeq += 1;
    statusRequestSeq += 1;
    minAppliedStatusSeq = statusRequestSeq;
    knownProfileId = nextProfileId;
    needsIdentityVerification = nextProfileId === null;
    loaded = false;
    authorized = true;
    unread = false;
    enabled = true;
    savingEnabled = false;
    errorMessage = null;
    backoffAttempt = 0;
    repollQueued = false;
    ackedByPage.clear();
    inFlightAckByPage.clear();
    queuedAckByPage.clear();
    clearPollTimer();
    emit();
  }

  function handleAuthorityDenied(): void {
    identityEpoch += 1;
    verifySeq += 1;
    statusRequestSeq += 1;
    minAppliedStatusSeq = statusRequestSeq;
    needsIdentityVerification = false;
    loaded = true;
    authorized = false;
    unread = false;
    savingEnabled = false;
    backoffAttempt = 0;
    repollQueued = false;
    ackedByPage.clear();
    queuedAckByPage.clear();
    clearPollTimer();
    emit();
  }

  function applyAuthoritativeStatus(
    res: UnreadStatusResult,
    reqEpoch: number,
    reqSeq: number,
  ): boolean {
    if (disposed || reqEpoch !== identityEpoch) {
      return false;
    }
    if (reqSeq < minAppliedStatusSeq) {
      return false;
    }
    minAppliedStatusSeq = Math.max(minAppliedStatusSeq, reqSeq);
    loaded = true;
    authorized = true;
    unread = Boolean(res.unread);
    enabled = Boolean(res.enabled);
    backoffAttempt = 0;
    emit();
    return true;
  }

  async function verifySessionIdentityOnReconnect(): Promise<boolean> {
    const reqEpoch = identityEpoch;
    const reqVerifySeq = verifySeq;
    try {
      const session = await host.request<SessionOpenResult>(NOTEBOOK_RPC_METHODS.sessionOpen, {});
      if (disposed || reqEpoch !== identityEpoch || reqVerifySeq !== verifySeq) {
        return false;
      }
      if (knownProfileId !== null && session.personProfileId !== knownProfileId) {
        clearStateForIdentityReset(session.personProfileId);
      } else if (knownProfileId === null && loaded) {
        clearStateForIdentityReset(session.personProfileId);
      } else {
        knownProfileId = session.personProfileId;
      }
      needsIdentityVerification = false;
      if (!session.team.authorized || !session.team.implemented) {
        handleAuthorityDenied();
        return false;
      }
      return true;
    } catch (error) {
      if (disposed || reqEpoch !== identityEpoch || reqVerifySeq !== verifySeq) {
        return false;
      }
      const parsed = parseRpcError(error);
      if (parsed.isAuthError) {
        handleAuthorityDenied();
        return false;
      }
      // Transient error: keep needsIdentityVerification sticky and retain last-known same-identity state.
      backoffAttempt += 1;
      const delay = computeBackoffDelayMs(backoffAttempt, {
        baseMs: backoffBaseMs,
        maxMs: backoffMaxMs,
        random,
        ...(parsed.retryAfterMs !== undefined ? { retryAfterMs: parsed.retryAfterMs } : {}),
      });
      schedulePoll(delay);
      return false;
    }
  }

  async function pollOnce(): Promise<void> {
    if (disposed || !started || !authorized || !isHostOnline() || !isDocumentVisible()) {
      return;
    }
    if (pollInFlight !== null) {
      repollQueued = true;
      await pollInFlight;
      return;
    }
    clearPollTimer();

    const run = (async () => {
      if (needsIdentityVerification) {
        const ok = await verifySessionIdentityOnReconnect();
        if (
          !ok ||
          disposed ||
          !authorized ||
          !isHostOnline() ||
          !isDocumentVisible() ||
          needsIdentityVerification
        ) {
          return;
        }
      }

      const reqEpoch = identityEpoch;
      const reqSeq = ++statusRequestSeq;
      try {
        const res = await host.request<UnreadStatusResult>(NOTEBOOK_RPC_METHODS.unreadStatus, {});
        if (needsIdentityVerification) {
          return;
        }
        applyAuthoritativeStatus(res, reqEpoch, reqSeq);
        if (!disposed && authorized && isHostOnline() && isDocumentVisible()) {
          schedulePoll(pollIntervalMs);
        }
      } catch (error) {
        if (disposed || reqEpoch !== identityEpoch) {
          return;
        }
        const parsed = parseRpcError(error);
        if (parsed.isAuthError) {
          handleAuthorityDenied();
          return;
        }
        // Transient/network error: retain last known unread state for the same identity and back off.
        backoffAttempt += 1;
        const delay = computeBackoffDelayMs(backoffAttempt, {
          baseMs: backoffBaseMs,
          maxMs: backoffMaxMs,
          random,
          ...(parsed.retryAfterMs !== undefined ? { retryAfterMs: parsed.retryAfterMs } : {}),
        });
        schedulePoll(delay);
      }
    })().finally(() => {
      if (pollInFlight === run) {
        pollInFlight = null;
      }
      if (repollQueued && !disposed && authorized && isHostOnline() && isDocumentVisible()) {
        repollQueued = false;
        void pollOnce();
      } else {
        repollQueued = false;
      }
    });

    pollInFlight = run;
    await run;
  }

  async function ensureIdentityVerifiedBeforeWrite(): Promise<boolean> {
    if (!needsIdentityVerification) {
      return true;
    }
    if (!started || !isHostOnline() || !isDocumentVisible()) {
      return false;
    }
    for (let guard = 0; guard < 3 && needsIdentityVerification; guard += 1) {
      if (pollInFlight !== null) {
        await pollInFlight;
      } else {
        await pollOnce();
      }
      if (disposed || !authorized || !isHostOnline() || !isDocumentVisible()) {
        return false;
      }
    }
    return !needsIdentityVerification;
  }

  async function acknowledgeVisible(
    pageId: string,
    epoch: number,
    sequence: number,
  ): Promise<void> {
    if (
      disposed ||
      !authorized ||
      !isHostOnline() ||
      !Number.isSafeInteger(epoch) ||
      epoch < 1 ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1
    ) {
      return;
    }

    if (needsIdentityVerification) {
      const verified = await ensureIdentityVerifiedBeforeWrite();
      if (!verified || disposed || !authorized || !isHostOnline()) {
        return;
      }
    }

    const prevAck = ackedByPage.get(pageId);
    if (prevAck !== undefined && prevAck.epoch === epoch && prevAck.sequence >= sequence) {
      return;
    }

    const inFlight = inFlightAckByPage.get(pageId);
    if (inFlight !== undefined) {
      if (inFlight.epoch === epoch && inFlight.sequence >= sequence) {
        await inFlight.promise;
        return;
      }
      const queued = queuedAckByPage.get(pageId);
      if (
        queued === undefined ||
        epoch > queued.epoch ||
        (epoch === queued.epoch && sequence > queued.sequence)
      ) {
        queuedAckByPage.set(pageId, { epoch, sequence });
      }
      await inFlight.promise;
      return;
    }

    const reqEpoch = identityEpoch;
    const reqSeq = ++statusRequestSeq;
    // Fence any older in-flight status poll started before this seen acknowledgement!
    minAppliedStatusSeq = Math.max(minAppliedStatusSeq, reqSeq);

    const run = (async () => {
      try {
        const res = await host.request<UnreadStatusResult>(NOTEBOOK_RPC_METHODS.unreadSeen, {
          pageId,
          epoch,
          sequence,
        });
        if (disposed || reqEpoch !== identityEpoch) {
          return;
        }
        const currentAck = ackedByPage.get(pageId);
        if (
          currentAck === undefined ||
          epoch > currentAck.epoch ||
          (epoch === currentAck.epoch && sequence > currentAck.sequence)
        ) {
          ackedByPage.set(pageId, { epoch, sequence });
        }
        const applied = applyAuthoritativeStatus(res, reqEpoch, reqSeq);
        if (started && authorized && isHostOnline() && isDocumentVisible()) {
          if (applied) {
            schedulePoll(pollIntervalMs);
          } else {
            // Write committed on server while a newer-started request fenced its response payload:
            // reconcile post-commit server state immediately without losing the recorded ack.
            backoffAttempt = 0;
            void pollOnce();
          }
        }
      } catch (error) {
        if (disposed || reqEpoch !== identityEpoch) {
          return;
        }
        const parsed = parseRpcError(error);
        if (parsed.isAuthError) {
          handleAuthorityDenied();
        }
        // Network/transient failure never advances ackedByPage and never clears unread.
      }
    })().finally(() => {
      const current = inFlightAckByPage.get(pageId);
      if (current?.promise === run) {
        inFlightAckByPage.delete(pageId);
      }
      const nextQueued = queuedAckByPage.get(pageId);
      if (nextQueued !== undefined) {
        queuedAckByPage.delete(pageId);
        if (!disposed && reqEpoch === identityEpoch) {
          void acknowledgeVisible(pageId, nextQueued.epoch, nextQueued.sequence);
        }
      }
    });

    inFlightAckByPage.set(pageId, { epoch, sequence, promise: run });
    await run;
  }

  async function setNotificationsEnabled(nextEnabled: boolean): Promise<boolean> {
    if (disposed || !authorized || savingEnabled) {
      return false;
    }
    if (needsIdentityVerification) {
      const verified = await ensureIdentityVerifiedBeforeWrite();
      if (!verified || disposed || !authorized || savingEnabled) {
        return false;
      }
    }
    const reqEpoch = identityEpoch;
    const reqSeq = ++statusRequestSeq;
    minAppliedStatusSeq = Math.max(minAppliedStatusSeq, reqSeq);
    savingEnabled = true;
    errorMessage = null;
    emit();

    try {
      const res = await host.request<UnreadStatusResult>(NOTEBOOK_RPC_METHODS.unreadConfigure, {
        enabled: nextEnabled,
      });
      if (disposed || reqEpoch !== identityEpoch) {
        return false;
      }
      savingEnabled = false;
      errorMessage = null;
      const applied = applyAuthoritativeStatus(res, reqEpoch, reqSeq);
      if (!applied) {
        emit();
      }
      if (started && authorized && isHostOnline() && isDocumentVisible()) {
        if (applied) {
          schedulePoll(pollIntervalMs);
        } else {
          backoffAttempt = 0;
          void pollOnce();
        }
      }
      return true;
    } catch (error) {
      if (disposed || reqEpoch !== identityEpoch) {
        return false;
      }
      const parsed = parseRpcError(error);
      savingEnabled = false;
      if (parsed.isAuthError) {
        handleAuthorityDenied();
        return false;
      }
      errorMessage = parsed.message || "Could not save Team Notebook notifications setting";
      emit();
      return false;
    }
  }

  const onFocus = (): void => {
    if (disposed || !started || !authorized || !isHostOnline() || !isDocumentVisible()) {
      return;
    }
    backoffAttempt = 0;
    void pollOnce();
  };

  const onVisibilityChange = (): void => {
    if (disposed || !started) {
      return;
    }
    if (!isDocumentVisible()) {
      clearPollTimer();
      return;
    }
    if (authorized && isHostOnline()) {
      backoffAttempt = 0;
      void pollOnce();
    }
  };

  const onOnline = (): void => {
    if (disposed || !started) {
      return;
    }
    const nowOnline = isHostOnline();
    if (!nowOnline) {
      clearPollTimer();
      return;
    }
    const reconnected = !lastConnected;
    lastConnected = true;
    authorized = true;
    if (reconnected) {
      markIdentityVerificationRequired();
    }
    backoffAttempt = 0;
    if (isDocumentVisible()) {
      void pollOnce();
    }
  };

  const onOffline = (): void => {
    lastConnected = false;
    markIdentityVerificationRequired();
    // Retire in-flight polls from prior connection while retaining last known state for same identity.
    statusRequestSeq += 1;
    minAppliedStatusSeq = statusRequestSeq;
    clearPollTimer();
  };

  const onHostSignalAbort = (): void => {
    dispose();
  };

  function start(): void {
    if (started || disposed) {
      return;
    }
    started = true;
    lastConnected = isHostOnline();

    if (typeof window !== "undefined") {
      window.addEventListener("focus", onFocus);
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    unsubscribeHost = host.subscribe?.(() => {
      if (disposed) {
        return;
      }
      const nowOnline = isHostOnline();
      if (!nowOnline) {
        lastConnected = false;
        markIdentityVerificationRequired();
        statusRequestSeq += 1;
        minAppliedStatusSeq = statusRequestSeq;
        clearPollTimer();
        return;
      }
      const reconnected = !lastConnected;
      lastConnected = true;
      if (reconnected) {
        authorized = true;
        markIdentityVerificationRequired();
        backoffAttempt = 0;
        if (isDocumentVisible()) {
          void pollOnce();
        }
      }
    });

    if (host.signal.aborted) {
      dispose();
      return;
    }
    host.signal.addEventListener("abort", onHostSignalAbort, { once: true });

    if (knownProfileId === null) {
      markIdentityVerificationRequired();
    }
    if (isHostOnline() && isDocumentVisible()) {
      void pollOnce();
    }
  }

  function dispose(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    identityEpoch += 1;
    statusRequestSeq += 1;
    minAppliedStatusSeq = statusRequestSeq;
    clearPollTimer();
    unsubscribeHost?.();
    unsubscribeHost = undefined;
    host.signal.removeEventListener("abort", onHostSignalAbort);
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    ackedByPage.clear();
    inFlightAckByPage.clear();
    queuedAckByPage.clear();
    listeners.clear();
    if (navItem) {
      if (navItem.attention !== undefined) {
        delete navItem.attention;
      }
      navItem.label = baseNavLabel;
    }
    lastAppliedAttentionLabel = undefined;
  }

  return {
    start,
    acknowledgeVisible,
    setNotificationsEnabled,
    async refreshNow(): Promise<void> {
      if (disposed || !started) {
        return;
      }
      backoffAttempt = 0;
      await pollOnce();
    },
    notifyIdentityChanged(nextProfileId?: string | null): void {
      if (disposed) {
        return;
      }
      const normalized = nextProfileId ?? null;
      if (normalized !== null && (knownProfileId === null || knownProfileId === normalized)) {
        knownProfileId = normalized;
        needsIdentityVerification = false;
        verifySeq += 1;
        // Externally confirmed identity supersedes any in-flight verify; queue a successor poll so polling cannot stall.
        if (pollInFlight !== null) {
          repollQueued = true;
        }
        return;
      }
      clearStateForIdentityReset(normalized);
      if (started && isHostOnline() && isDocumentVisible()) {
        void pollOnce();
      }
    },
    getSnapshot: snapshot,
    subscribe(listener: (snap: UnreadStatusSnapshot) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose,
  };
}
