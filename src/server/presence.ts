import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import {
  NotebookError,
  TEAM_NOTEBOOK_KEY,
  TEAM_PRESENCE_LEASE_TTL_MS,
  TEAM_PRESENCE_MAX_ANCHOR_BYTES,
  TEAM_PRESENCE_MAX_INSTANCES_PER_USER,
  TEAM_PRESENCE_MAX_TOTAL_INSTANCES,
  TEAM_TEXT_ROOT_NAME,
  decodeStrictBase64,
  teamAuthorKeyForProfile,
  type SanitizedTeamPresence,
  type TeamMemberPolicy,
  type TeamPresenceHeartbeatParams,
  type TeamPresenceHeartbeatResult,
  type TeamPresenceLeaveParams,
  type TeamPresenceLeaveResult,
  type TeamPresenceSelection,
} from "../shared/protocol.js";
import type { NotebookAuthority, TeamMembershipGuard } from "./authority.js";

export type PresenceConnectionContext = {
  connectionSignal?: AbortSignal;
  connId?: string;
};

export type TeamPresenceServiceOptions = {
  teamPolicy: TeamMembershipGuard;
  now?: () => number;
  leaseTtlMs?: number;
  maxInstancesPerUser?: number;
  maxTotalInstances?: number;
};

export interface TeamPresenceService {
  heartbeat(
    authority: NotebookAuthority,
    params: TeamPresenceHeartbeatParams,
    currentEpoch: number,
    connection?: PresenceConnectionContext,
  ): Promise<TeamPresenceHeartbeatResult>;
  leave(
    authority: NotebookAuthority,
    params: TeamPresenceLeaveParams,
    currentEpoch: number,
  ): Promise<TeamPresenceLeaveResult>;
  listAuthorized(
    authority: NotebookAuthority,
    currentEpoch: number,
  ): Promise<readonly SanitizedTeamPresence[]>;
  purgeNotebook(notebookKey: string): void;
  dispose(): void;
}

type ActivePresenceLease = {
  leaseId: string;
  instanceId: string;
  awarenessClientId: number;
  notebookKey: string;
  personProfileId: string;
  editorId: string;
  epoch: number;
  leaseSeq: number;
  displayName: string;
  color: string;
  selection: TeamPresenceSelection | null;
  updatedAtMs: number;
  expiresAtMs: number;
  detachDisconnectListener?: () => void;
};

function assertTeamMemberAuthority(
  authority: NotebookAuthority,
  teamPolicy: TeamMembershipGuard,
  requireWrite: boolean,
): TeamMemberPolicy {
  if (authority.scope !== "team" || authority.rootNotebookKey !== TEAM_NOTEBOOK_KEY) {
    throw new NotebookError("FORBIDDEN", "Team notebook authority is required");
  }
  if (requireWrite && authority.requiredScope !== "operator.write") {
    throw new NotebookError("FORBIDDEN", "Write scope is required to publish presence");
  }
  authority.assertCurrent();
  const member = teamPolicy.getMember(authority.context.personProfileId);
  if (!member || member.profileId !== authority.context.personProfileId) {
    throw new NotebookError("FORBIDDEN", "Active Team notebook membership is required");
  }
  return member;
}

function validateEncodedAnchor(base64: string, field: string): void {
  const bytes = decodeStrictBase64(base64, TEAM_PRESENCE_MAX_ANCHOR_BYTES, field);
  let relPos: Y.RelativePosition;
  try {
    relPos = Y.decodeRelativePosition(bytes);
  } catch {
    throw new NotebookError("INVALID_REQUEST", `${field} is not a valid Yjs RelativePosition`);
  }
  if (relPos.tname !== null && relPos.tname !== TEAM_TEXT_ROOT_NAME) {
    throw new NotebookError("INVALID_REQUEST", `${field} references a disallowed document root`);
  }
  if (relPos.type !== null && relPos.item === null && relPos.tname === null) {
    throw new NotebookError("INVALID_REQUEST", `${field} references a nested shared type`);
  }
}

function validateSelection(selection: TeamPresenceSelection | null | undefined): TeamPresenceSelection | null {
  if (selection === undefined || selection === null) {
    return null;
  }
  validateEncodedAnchor(selection.anchorBase64, "selection.anchorBase64");
  validateEncodedAnchor(selection.headBase64, "selection.headBase64");
  return {
    anchorBase64: selection.anchorBase64,
    headBase64: selection.headBase64,
  };
}

function toSanitizedPresence(
  lease: ActivePresenceLease,
  viewerProfileId: string,
): SanitizedTeamPresence {
  return Object.freeze({
    instanceId: lease.instanceId,
    awarenessClientId: lease.awarenessClientId,
    epoch: lease.epoch,
    leaseSeq: lease.leaseSeq,
    displayName: lease.displayName,
    color: lease.color,
    authorKey: teamAuthorKeyForProfile(lease.personProfileId),
    isSelf: lease.personProfileId === viewerProfileId,
    selection: lease.selection
      ? Object.freeze({
          anchorBase64: lease.selection.anchorBase64,
          headBase64: lease.selection.headBase64,
        })
      : null,
    updatedAtMs: lease.updatedAtMs,
    expiresAtMs: lease.expiresAtMs,
  });
}

export function createTeamPresenceService(
  options: TeamPresenceServiceOptions,
): TeamPresenceService {
  const { teamPolicy } = options;
  const now = options.now ?? (() => Date.now());
  const leaseTtlMs = options.leaseTtlMs ?? TEAM_PRESENCE_LEASE_TTL_MS;
  const maxInstancesPerUser = options.maxInstancesPerUser ?? TEAM_PRESENCE_MAX_INSTANCES_PER_USER;
  const maxTotalInstances = options.maxTotalInstances ?? TEAM_PRESENCE_MAX_TOTAL_INSTANCES;

  const leasesById = new Map<string, ActivePresenceLease>();
  let nextAwarenessClientId = 100_000;

  function allocateAwarenessClientId(): number {
    nextAwarenessClientId += 1;
    if (nextAwarenessClientId >= 0x7fffffff) {
      nextAwarenessClientId = 100_001;
    }
    return nextAwarenessClientId;
  }

  function removeLease(leaseId: string): boolean {
    const existing = leasesById.get(leaseId);
    if (!existing) {
      return false;
    }
    existing.detachDisconnectListener?.();
    return leasesById.delete(leaseId);
  }

  function purgeExpiredAndUnauthorized(nowMs: number): void {
    for (const [leaseId, lease] of leasesById.entries()) {
      if (lease.expiresAtMs <= nowMs) {
        removeLease(leaseId);
        continue;
      }
      const liveMember = teamPolicy.getMember(lease.personProfileId);
      if (!liveMember) {
        removeLease(leaseId);
        continue;
      }
      // Keep display metadata synchronized with server policy.
      lease.displayName = liveMember.displayName;
      lease.color = liveMember.color;
    }
  }

  function bindDisconnectSignal(
    lease: ActivePresenceLease,
    signal: AbortSignal | undefined,
  ): void {
    lease.detachDisconnectListener?.();
    delete lease.detachDisconnectListener;
    if (!signal) {
      return;
    }
    if (signal.aborted) {
      removeLease(lease.leaseId);
      return;
    }
    const onAbort = (): void => {
      removeLease(lease.leaseId);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    lease.detachDisconnectListener = () => {
      signal.removeEventListener("abort", onAbort);
    };
  }

  function collectSnapshot(
    viewerProfileId: string,
    notebookKey: string,
    currentEpoch: number,
  ): SanitizedTeamPresence[] {
    const entries: SanitizedTeamPresence[] = [];
    for (const lease of leasesById.values()) {
      if (lease.notebookKey !== notebookKey || lease.epoch !== currentEpoch) {
        continue;
      }
      entries.push(toSanitizedPresence(lease, viewerProfileId));
    }
    entries.sort((a, b) => a.awarenessClientId - b.awarenessClientId);
    return entries;
  }

  return {
    async heartbeat(
      authority: NotebookAuthority,
      params: TeamPresenceHeartbeatParams,
      currentEpoch: number,
      connection?: PresenceConnectionContext,
    ): Promise<TeamPresenceHeartbeatResult> {
      const member = assertTeamMemberAuthority(authority, teamPolicy, true);
      const personProfileId = authority.context.personProfileId;
      await authority.revalidate();

      if (params.epoch !== currentEpoch) {
        throw new NotebookError(
          "EPOCH_MISMATCH",
          `Presence epoch mismatch: expected ${currentEpoch}, received ${params.epoch}`,
          {
            details: {
              expectedEpoch: currentEpoch,
              receivedEpoch: params.epoch,
            },
          },
        );
      }

      const validatedSelection = validateSelection(params.selection);
      const nowMs = now();
      purgeExpiredAndUnauthorized(nowMs);

      let lease: ActivePresenceLease;

      if (params.leaseId !== undefined) {
        const existing = leasesById.get(params.leaseId);
        if (!existing) {
          throw new NotebookError(
            "LEASE_INVALID",
            "Presence lease is invalid or has expired; acquire a fresh lease",
            { retryable: true },
          );
        }
        if (
          existing.personProfileId !== personProfileId ||
          existing.editorId !== params.editorId ||
          existing.notebookKey !== authority.notebookKey
        ) {
          throw new NotebookError(
            "FORBIDDEN",
            "Presence lease does not belong to this authenticated user, page, and editor instance",
          );
        }
        if (existing.epoch !== currentEpoch) {
          removeLease(existing.leaseId);
          throw new NotebookError("EPOCH_MISMATCH", "Presence lease belongs to a different epoch");
        }
        if (params.leaseSeq <= existing.leaseSeq) {
          throw new NotebookError(
            "SEQUENCE_CONFLICT",
            `Stale presence leaseSeq ${params.leaseSeq}; current leaseSeq is ${existing.leaseSeq}`,
            {
              details: {
                currentLeaseSeq: existing.leaseSeq,
                receivedLeaseSeq: params.leaseSeq,
              },
            },
          );
        }

        existing.leaseSeq = params.leaseSeq;
        existing.displayName = member.displayName;
        existing.color = member.color;
        existing.selection = validatedSelection;
        existing.updatedAtMs = nowMs;
        existing.expiresAtMs = nowMs + leaseTtlMs;
        if (connection?.connectionSignal !== undefined) {
          bindDisconnectSignal(existing, connection.connectionSignal);
        }
        lease = existing;
      } else {
        // Remove any previous lease for the exact same (user, page, editorId, epoch) to avoid duplicates.
        for (const [id, existing] of leasesById.entries()) {
          if (
            existing.personProfileId === personProfileId &&
            existing.notebookKey === authority.notebookKey &&
            existing.editorId === params.editorId &&
            existing.epoch === currentEpoch
          ) {
            removeLease(id);
          }
        }

        let userInstanceCount = 0;
        for (const existing of leasesById.values()) {
          if (existing.personProfileId === personProfileId) {
            userInstanceCount += 1;
          }
        }
        if (userInstanceCount >= maxInstancesPerUser) {
          throw new NotebookError(
            "BUDGET_EXCEEDED",
            `Active presence instance cap (${maxInstancesPerUser}) reached for this user`,
          );
        }
        if (leasesById.size >= maxTotalInstances) {
          throw new NotebookError(
            "BUDGET_EXCEEDED",
            `Total active presence instance cap (${maxTotalInstances}) reached`,
          );
        }

        const leaseId = `pl_${randomBytes(18).toString("base64url")}`;
        const instanceId = `inst_${randomBytes(8).toString("hex")}`;
        lease = {
          leaseId,
          instanceId,
          awarenessClientId: allocateAwarenessClientId(),
          notebookKey: authority.notebookKey,
          personProfileId,
          editorId: params.editorId,
          epoch: currentEpoch,
          leaseSeq: params.leaseSeq,
          displayName: member.displayName,
          color: member.color,
          selection: validatedSelection,
          updatedAtMs: nowMs,
          expiresAtMs: nowMs + leaseTtlMs,
        };
        leasesById.set(leaseId, lease);
        if (connection?.connectionSignal !== undefined) {
          bindDisconnectSignal(lease, connection.connectionSignal);
        }
      }

      await authority.revalidate();
      const sanitizedLease = toSanitizedPresence(lease, personProfileId);
      const presence = collectSnapshot(personProfileId, authority.notebookKey, currentEpoch);
      return {
        leaseId: lease.leaseId,
        lease: sanitizedLease,
        presence,
        serverTimeMs: nowMs,
      };
    },

    async leave(
      authority: NotebookAuthority,
      params: TeamPresenceLeaveParams,
      currentEpoch: number,
    ): Promise<TeamPresenceLeaveResult> {
      assertTeamMemberAuthority(authority, teamPolicy, true);
      const personProfileId = authority.context.personProfileId;
      await authority.revalidate();

      if (params.epoch !== currentEpoch) {
        throw new NotebookError(
          "EPOCH_MISMATCH",
          `Presence leave epoch mismatch: expected ${currentEpoch}, received ${params.epoch}`,
        );
      }

      const nowMs = now();
      purgeExpiredAndUnauthorized(nowMs);

      const existing = leasesById.get(params.leaseId);
      if (existing !== undefined) {
        if (
          existing.personProfileId !== personProfileId ||
          existing.editorId !== params.editorId ||
          existing.notebookKey !== authority.notebookKey
        ) {
          throw new NotebookError(
            "FORBIDDEN",
            "Cannot remove another user's, page's, or editor's presence lease",
          );
        }
        removeLease(params.leaseId);
        return {
          removed: true,
          leaseId: params.leaseId,
          serverTimeMs: nowMs,
        };
      }

      return {
        removed: false,
        leaseId: params.leaseId,
        serverTimeMs: nowMs,
      };
    },

    async listAuthorized(
      authority: NotebookAuthority,
      currentEpoch: number,
    ): Promise<readonly SanitizedTeamPresence[]> {
      assertTeamMemberAuthority(authority, teamPolicy, false);
      const personProfileId = authority.context.personProfileId;
      await authority.revalidate();

      const nowMs = now();
      purgeExpiredAndUnauthorized(nowMs);
      return collectSnapshot(personProfileId, authority.notebookKey, currentEpoch);
    },

    purgeNotebook(notebookKey: string): void {
      for (const [leaseId, lease] of [...leasesById.entries()]) {
        if (lease.notebookKey === notebookKey) {
          removeLease(leaseId);
        }
      }
    },

    dispose(): void {
      for (const leaseId of [...leasesById.keys()]) {
        removeLease(leaseId);
      }
    },
  };
}
