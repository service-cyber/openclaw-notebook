import { randomBytes } from "node:crypto";
import {
  DEFAULT_PAGE_ID,
  HISTORY_MAX_PREVIOUS_ENTRIES,
  HISTORY_RETENTION_DAYS,
  HISTORY_RETENTION_MS,
  HISTORY_SAMPLE_INTERVAL_MS,
  INITIAL_NOTEBOOK_EPOCH,
  NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES,
  NOTEBOOK_TEAM_UPDATE_MAX_BYTES,
  NOTEBOOK_TEXT_MAX_BYTES,
  NotebookError,
  SHA256_HEX_PATTERN,
  TEAM_COMPACTION_JOURNAL_BYTES_THRESHOLD,
  TEAM_COMPACTION_JOURNAL_THRESHOLD,
  TEAM_MAX_CLIENT_ID_OWNERS,
  TEAM_MAX_RECENT_RECEIPTS_PER_EDITOR,
  TEAM_MAX_TRACKED_EDITORS,
  TEAM_NOTEBOOK_KEY,
  TEAM_PINNED_READ_MAX_ACTIVE_PER_USER,
  TEAM_PINNED_READ_MAX_ACTIVE_TOTAL,
  TEAM_PINNED_READ_TTL_MS,
  TEAM_PULL_MAX_PAGE_SERIALIZED_BYTES,
  TEAM_PULL_MAX_UPDATES_PER_PAGE,
  TEAM_INK_VALUES,
  TEXT_WIRE_ENCODING,
  agentActorIdFor,
  assertSerializedRpcValueWithinBudget,
  decodeStrictBase64,
  encodeUtf8TextBase64,
  formatAgentActorLabel,
  isAgentActorId,
  isValidInk,
  sanitizeExportFilenameSlug,
  serializedJsonByteLength,
  sha256BytesHex,
  sha256Utf8Hex,
  teamAuthorKeyForProfile,
  type CommittedReceipt,
  type Ink,
  type NotebookAgentAccessConfig,
  type TeamBudgetSnapshot,
  type TeamExportParams,
  type TeamExportResult,
  type TeamHistoryEntrySummary,
  type TeamHistoryGetParams,
  type TeamHistoryGetResult,
  type TeamHistoryListParams,
  type TeamHistoryListResult,
  type TeamInkMemberInfo,
  type TeamInksGetParams,
  type TeamInksGetResult,
  type TeamInksSetParams,
  type TeamInksSetResult,
  type TeamMemberPolicy,
  type TeamOpenParams,
  type TeamOpenResult,
  type TeamPresenceHeartbeatParams,
  type TeamPresenceHeartbeatResult,
  type TeamPresenceLeaveParams,
  type TeamPresenceLeaveResult,
  type TeamPullCheckpointPart,
  type TeamPullParams,
  type TeamPullResult,
  type TeamPullUpdateItem,
  type TeamPushParams,
  type TeamPushResult,
  type TeamRecoverParams,
  type TeamRecoverResult,
} from "../shared/protocol.js";
import type { NotebookAuthority, TeamMembershipGuard } from "./authority.js";
import {
  createNotebookPagesService,
  type NotebookPagesService,
  type PageAccessCheckResult,
} from "./pages.js";
import type { PresenceConnectionContext, TeamPresenceService } from "./presence.js";
import {
  isUnknownStorageOutcomeError,
  type ChunkRef,
  type NotebookStorage,
  type StoredHistoryRoot,
  type TeamCheckpointRef,
  type TeamEditorReceiptLedger,
  type TeamInkPreferencesRecord,
  type TeamJournalEntryRef,
  type TeamNotebookManifest,
  type TeamRecoveryOpMeta,
} from "./storage.js";
import { createTeamCrdtWorker, type TeamCrdtWorker } from "./team-worker.js";

const MAX_CAS_ATTEMPTS = 4;

export type TeamNotebookServiceOptions = {
  storage: NotebookStorage;
  teamPolicy: TeamMembershipGuard;
  presence: TeamPresenceService;
  pages?: NotebookPagesService;
  agentAccess?: NotebookAgentAccessConfig;
  worker?: TeamCrdtWorker;
  now?: () => number;
  maxTextBytes?: number;
  maxCheckpointBytes?: number;
  maxUpdateBytes?: number;
  compactionJournalThreshold?: number;
  compactionJournalBytesThreshold?: number;
  pinnedReadTtlMs?: number;
  maxActivePinnedReads?: number;
  maxActivePinnedReadsPerUser?: number;
  maxRecentReceiptsPerEditor?: number;
};

export type TeamAgentReadPageResult = Readonly<{
  notebookKey: string;
  pageId: string;
  epoch: number;
  committedSeq: number;
  text: string;
  textBytes: number;
  contentHash: string;
  updatedAtMs: number;
}>;

export type TeamAgentAppendParams = Readonly<{
  trimmedText: string;
  attributionLabel: string;
  operationId: string;
}>;

export type TeamAgentAppendResult = Readonly<{
  status: "committed";
  replayed: boolean;
  pageId: string;
  notebookKey: string;
  epoch: number;
  committedSeq: number;
  manifestSeq: number;
  operationId: string;
  committedAtMs: number;
  attribution: string;
  textBytes?: number;
  contentHash?: string;
}>;

export interface TeamNotebookService {
  open(authority: NotebookAuthority, params?: TeamOpenParams): Promise<TeamOpenResult>;
  pull(authority: NotebookAuthority, params?: TeamPullParams): Promise<TeamPullResult>;
  push(authority: NotebookAuthority, params: TeamPushParams): Promise<TeamPushResult>;
  presenceHeartbeat(
    authority: NotebookAuthority,
    params: TeamPresenceHeartbeatParams,
    connection?: PresenceConnectionContext,
  ): Promise<TeamPresenceHeartbeatResult>;
  presenceLeave(
    authority: NotebookAuthority,
    params: TeamPresenceLeaveParams,
  ): Promise<TeamPresenceLeaveResult>;
  listHistory(
    authority: NotebookAuthority,
    params?: TeamHistoryListParams,
  ): Promise<TeamHistoryListResult>;
  getHistory(
    authority: NotebookAuthority,
    params: TeamHistoryGetParams,
  ): Promise<TeamHistoryGetResult>;
  recover(authority: NotebookAuthority, params: TeamRecoverParams): Promise<TeamRecoverResult>;
  exportText(authority: NotebookAuthority, params?: TeamExportParams): Promise<TeamExportResult>;
  getInks(authority: NotebookAuthority, params?: TeamInksGetParams): Promise<TeamInksGetResult>;
  setMyInk(authority: NotebookAuthority, params: TeamInksSetParams): Promise<TeamInksSetResult>;
  readPageForAgent(authority: NotebookAuthority): Promise<TeamAgentReadPageResult>;
  appendForAgent(
    authority: NotebookAuthority,
    params: TeamAgentAppendParams,
  ): Promise<TeamAgentAppendResult>;
  compactNow(
    authority: NotebookAuthority,
  ): Promise<{ compacted: boolean; checkpointSeq: number; manifestSeq: number }>;
  reconcileOrphans(authority: NotebookAuthority): Promise<number>;
  purgePageState(notebookKey: string): void;
  dispose(): Promise<void>;
}

type PinnedReadEntry = {
  generationId: string;
  ownerProfileId: string;
  manifest: TeamNotebookManifest;
  expiresAtMs: number;
  referencedChunkKeys: ReadonlySet<string>;
  inFlightReads: number;
};

function assertTeamAuthority(
  authority: NotebookAuthority,
  teamPolicy: TeamMembershipGuard,
): TeamMemberPolicy {
  if (authority.scope !== "team" || authority.rootNotebookKey !== TEAM_NOTEBOOK_KEY) {
    throw new NotebookError("FORBIDDEN", "Team notebook authority is required");
  }
  authority.assertCurrent();
  const member = teamPolicy.getMember(authority.context.personProfileId);
  if (!member || member.profileId !== authority.context.personProfileId) {
    throw new NotebookError("FORBIDDEN", "Active Team notebook membership is required");
  }
  return member;
}

function assertTeamAgentAuthority(
  authority: NotebookAuthority,
  agentAccess: NotebookAgentAccessConfig | undefined,
): string {
  const expectedActorId =
    agentAccess?.enabled && agentAccess.agentId !== undefined
      ? agentActorIdFor(agentAccess.agentId)
      : undefined;
  if (
    expectedActorId === undefined ||
    authority.scope !== "team" ||
    authority.rootNotebookKey !== TEAM_NOTEBOOK_KEY ||
    authority.context.personProfileId !== expectedActorId
  ) {
    throw new NotebookError("FORBIDDEN", "Team agent authority is required");
  }
  authority.assertCurrent();
  return expectedActorId;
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

function validateTeamManifest(
  manifest: TeamNotebookManifest | undefined,
  authority: NotebookAuthority,
): TeamNotebookManifest {
  if (
    !manifest ||
    manifest.schemaVersion !== 1 ||
    manifest.scope !== "team" ||
    manifest.notebookKey !== authority.notebookKey ||
    !Number.isSafeInteger(manifest.epoch) ||
    manifest.epoch < 1 ||
    !Number.isSafeInteger(manifest.manifestSeq) ||
    manifest.manifestSeq < 1 ||
    !Number.isSafeInteger(manifest.committedSeq) ||
    manifest.committedSeq < 0 ||
    !Number.isSafeInteger(manifest.textBytes) ||
    manifest.textBytes < 0 ||
    !SHA256_HEX_PATTERN.test(manifest.contentHash) ||
    !Array.isArray(manifest.journal) ||
    !Array.isArray(manifest.historyRoots) ||
    typeof manifest.editorLedgers !== "object" ||
    manifest.editorLedgers === null ||
    typeof manifest.clientIdOwners !== "object" ||
    manifest.clientIdOwners === null
  ) {
    throw new NotebookError("STORAGE_CORRUPT", "Stored Team notebook manifest is corrupt", {
      details: { notebookKey: authority.notebookKey },
    });
  }
  if (manifest.checkpoint !== null) {
    const ckpt = manifest.checkpoint;
    if (
      !Number.isSafeInteger(ckpt.checkpointSeq) ||
      ckpt.checkpointSeq < 0 ||
      !Number.isSafeInteger(ckpt.byteLength) ||
      ckpt.byteLength < 0 ||
      !SHA256_HEX_PATTERN.test(ckpt.sha256) ||
      !Array.isArray(ckpt.chunks) ||
      ckpt.chunks.length === 0 ||
      !ckpt.chunks.every(isValidChunkRef)
    ) {
      throw new NotebookError("STORAGE_CORRUPT", "Stored Team checkpoint reference is corrupt", {
        details: { notebookKey: authority.notebookKey },
      });
    }
  }
  for (const entry of manifest.journal) {
    if (
      !Number.isSafeInteger(entry.seq) ||
      entry.seq < 1 ||
      !SHA256_HEX_PATTERN.test(entry.updateSha256) ||
      !Array.isArray(entry.chunks) ||
      entry.chunks.length === 0 ||
      !entry.chunks.every(isValidChunkRef)
    ) {
      throw new NotebookError("STORAGE_CORRUPT", "Stored Team journal entry reference is corrupt", {
        details: { notebookKey: authority.notebookKey },
      });
    }
  }
  if (
    manifest.unreadBaselineSeq !== undefined &&
    (!Number.isSafeInteger(manifest.unreadBaselineSeq) || manifest.unreadBaselineSeq < 0)
  ) {
    throw new NotebookError("STORAGE_CORRUPT", "Stored Team unread baseline is corrupt", {
      details: { notebookKey: authority.notebookKey },
    });
  }
  if (manifest.authorHighWaterSeq !== undefined) {
    if (
      typeof manifest.authorHighWaterSeq !== "object" ||
      manifest.authorHighWaterSeq === null ||
      Array.isArray(manifest.authorHighWaterSeq)
    ) {
      throw new NotebookError("STORAGE_CORRUPT", "Stored Team author activity map is corrupt", {
        details: { notebookKey: authority.notebookKey },
      });
    }
    for (const seq of Object.values(manifest.authorHighWaterSeq)) {
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) {
        throw new NotebookError("STORAGE_CORRUPT", "Stored Team author activity sequence is corrupt", {
          details: { notebookKey: authority.notebookKey },
        });
      }
    }
  }
  return manifest;
}

function resolveUnreadBaselineSeq(manifest: TeamNotebookManifest): number {
  if (manifest.unreadBaselineSeq !== undefined) {
    return manifest.unreadBaselineSeq;
  }
  if (manifest.authorHighWaterSeq !== undefined) {
    return 0;
  }
  // Legacy pre-feature manifest: preserve its pre-rollout committedSeq as baseline atomically.
  return manifest.committedSeq;
}

function updateAuthorHighWaterSeq(
  current: Readonly<Record<string, number>> | undefined,
  authorProfileId: string,
  committedSeq: number,
  contentChanged: boolean,
): Record<string, number> {
  const next: Record<string, number> = current ? { ...current } : {};
  if (!contentChanged) {
    return next;
  }
  const prev = Object.hasOwn(next, authorProfileId) ? next[authorProfileId] : 0;
  next[authorProfileId] = Math.max(prev ?? 0, committedSeq);

  const keys = Object.keys(next);
  if (keys.length > TEAM_MAX_TRACKED_EDITORS) {
    keys.sort((a, b) => (next[a] ?? 0) - (next[b] ?? 0));
    for (const staleKey of keys.slice(0, keys.length - TEAM_MAX_TRACKED_EDITORS)) {
      if (staleKey !== authorProfileId) {
        delete next[staleKey];
      }
    }
  }
  return next;
}

function collectManifestChunkMap(manifest: {
  checkpoint: TeamCheckpointRef | null;
  journal: readonly TeamJournalEntryRef[];
  historyRoots: readonly StoredHistoryRoot[];
}): Map<string, number> {
  const referenced = new Map<string, number>();
  if (manifest.checkpoint !== null) {
    for (const ref of manifest.checkpoint.chunks) {
      referenced.set(ref.key, ref.storedJsonBytes);
    }
  }
  for (const entry of manifest.journal) {
    for (const ref of entry.chunks) {
      referenced.set(ref.key, ref.storedJsonBytes);
    }
  }
  for (const root of manifest.historyRoots) {
    for (const ref of root.chunks) {
      referenced.set(ref.key, ref.storedJsonBytes);
    }
  }
  return referenced;
}

function computeTeamAccountedBytes(
  manifestWithoutAccounted: Omit<TeamNotebookManifest, "accountedBytes">,
): number {
  const referenced = collectManifestChunkMap(manifestWithoutAccounted);
  let chunkBytes = 0;
  for (const size of referenced.values()) {
    chunkBytes += size;
  }
  const preliminary: TeamNotebookManifest = {
    ...manifestWithoutAccounted,
    accountedBytes: chunkBytes,
  };
  return serializedJsonByteLength(preliminary) + chunkBytes;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function makeBoundedHistoryId(manifestSeq: number, suffix: string): string {
  const prefix = `th-${manifestSeq}-`;
  const maxSuffix = Math.max(1, 128 - prefix.length);
  return `${prefix}${suffix.slice(0, maxSuffix)}`;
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
  const hasCurrentEntry = withinWindow.length > 0 && withinWindow[0]!.supersededAtMs === undefined;
  const maxEntries = hasCurrentEntry
    ? HISTORY_MAX_PREVIOUS_ENTRIES + 1
    : HISTORY_MAX_PREVIOUS_ENTRIES;
  return withinWindow.slice(0, maxEntries);
}

function findCommittedOperation(
  manifest: TeamNotebookManifest,
  operationId: string,
): { receipt: CommittedReceipt; ledger: TeamEditorReceiptLedger } | undefined {
  for (const ledger of Object.values(manifest.editorLedgers)) {
    for (const receipt of ledger.recentReceipts) {
      if (receipt.operationId === operationId) {
        return { receipt, ledger };
      }
    }
    if (ledger.lastOperationId === operationId) {
      return {
        ledger,
        receipt: {
          notebookKey: manifest.notebookKey,
          scope: "team",
          operationId: ledger.lastOperationId,
          contentHash: ledger.lastContentHash,
          editorId: ledger.editorId,
          editorSeq: ledger.lastAckSeq,
          epoch: ledger.lastEpoch,
          revision: ledger.lastRevision,
          manifestSeq: ledger.lastManifestSeq,
          committedAtMs: ledger.lastCommittedAtMs,
          submitterProfileId: ledger.lastSubmitterProfileId,
        },
      };
    }
  }
  return undefined;
}

function validateEditorOwnershipAndSequence(
  manifest: TeamNotebookManifest,
  params: {
    editorId: string;
    editorSeq: number;
    personProfileId: string;
  },
): void {
  const ledger = Object.hasOwn(manifest.editorLedgers, params.editorId)
    ? manifest.editorLedgers[params.editorId]
    : undefined;
  if (ledger !== undefined && ledger.ownerProfileId !== params.personProfileId) {
    throw new NotebookError(
      "FORBIDDEN",
      "Editor identity belongs to another user and cannot be overwritten",
    );
  }

  const lastAckSeq = ledger?.lastAckSeq ?? 0;
  const expectedNextSeq = lastAckSeq + 1;
  if (params.editorSeq > expectedNextSeq) {
    throw new NotebookError(
      "SEQUENCE_GAP",
      `Editor sequence gap: expected ${expectedNextSeq}, received ${params.editorSeq}`,
      {
        details: {
          editorId: params.editorId,
          expectedNextSeq,
          receivedSeq: params.editorSeq,
        },
      },
    );
  }
  if (params.editorSeq < expectedNextSeq) {
    const acknowledgedFloor = ledger?.acknowledgedFloor ?? 1;
    const reason =
      params.editorSeq < acknowledgedFloor
        ? "below_acknowledged_floor"
        : "already_committed_different_operation";
    throw new NotebookError(
      "SEQUENCE_CONFLICT",
      `Editor sequence ${params.editorSeq} cannot be acknowledged without exact matching durable receipt (lastAckSeq=${lastAckSeq}, acknowledgedFloor=${acknowledgedFloor})`,
      {
        details: {
          editorId: params.editorId,
          receivedSeq: params.editorSeq,
          lastAckSeq,
          acknowledgedFloor,
          reason,
        },
      },
    );
  }
}

function updateTeamEditorLedgers(
  current: Readonly<Record<string, TeamEditorReceiptLedger>>,
  receipt: CommittedReceipt,
  maxRecentReceipts: number,
  recoveryMeta?: TeamRecoveryOpMeta,
): Record<string, TeamEditorReceiptLedger> {
  const next: Record<string, TeamEditorReceiptLedger> = { ...current };
  const prev = Object.hasOwn(next, receipt.editorId) ? next[receipt.editorId] : undefined;
  const recentReceipts = [...(prev?.recentReceipts ?? []), receipt].slice(-maxRecentReceipts);
  const acknowledgedFloor = recentReceipts[0]?.editorSeq ?? receipt.editorSeq;

  const retainedOpIds = new Set(recentReceipts.map((r) => r.operationId));
  const nextRecoveryMeta: Record<string, TeamRecoveryOpMeta> = {};
  if (prev?.recoveryMetaByOpId) {
    for (const [opId, meta] of Object.entries(prev.recoveryMetaByOpId)) {
      if (retainedOpIds.has(opId)) {
        nextRecoveryMeta[opId] = meta;
      }
    }
  }
  if (recoveryMeta !== undefined) {
    nextRecoveryMeta[receipt.operationId] = recoveryMeta;
  }

  next[receipt.editorId] = {
    editorId: receipt.editorId,
    ownerProfileId: prev?.ownerProfileId ?? receipt.submitterProfileId,
    lastAckSeq: receipt.editorSeq,
    acknowledgedFloor,
    lastOperationId: receipt.operationId,
    lastContentHash: receipt.contentHash,
    lastEpoch: receipt.epoch,
    lastRevision: receipt.revision,
    lastManifestSeq: receipt.manifestSeq,
    lastCommittedAtMs: receipt.committedAtMs,
    lastSubmitterProfileId: receipt.submitterProfileId,
    recentReceipts,
    ...(Object.keys(nextRecoveryMeta).length > 0 ? { recoveryMetaByOpId: nextRecoveryMeta } : {}),
  };

  const editorIds = Object.keys(next);
  if (editorIds.length > TEAM_MAX_TRACKED_EDITORS) {
    editorIds.sort((a, b) => next[a]!.lastCommittedAtMs - next[b]!.lastCommittedAtMs);
    for (const staleId of editorIds.slice(0, editorIds.length - TEAM_MAX_TRACKED_EDITORS)) {
      if (staleId !== receipt.editorId) {
        delete next[staleId];
      }
    }
  }

  return next;
}

function updateClientIdOwners(
  current: Readonly<Record<string, string>>,
  itemClientIds: readonly number[],
  editorId: string,
): Record<string, string> {
  for (const cid of itemClientIds) {
    const key = String(cid);
    if (Object.hasOwn(current, key) && current[key] !== editorId) {
      throw new NotebookError(
        "FORBIDDEN",
        "Yjs clientId is already owned by a different editor instance",
        {
          details: { clientId: cid },
        },
      );
    }
  }
  if (itemClientIds.length === 0) {
    return { ...current };
  }
  const next: Record<string, string> = { ...current };
  for (const cid of itemClientIds) {
    next[String(cid)] = editorId;
  }
  const keys = Object.keys(next);
  if (keys.length > TEAM_MAX_CLIENT_ID_OWNERS) {
    const removeCount = keys.length - TEAM_MAX_CLIENT_ID_OWNERS;
    for (const key of keys.slice(0, removeCount)) {
      if (!itemClientIds.includes(Number(key))) {
        delete next[key];
      }
    }
  }
  return next;
}

function resolveDisplayName(
  teamPolicy: TeamMembershipGuard,
  profileId: string,
  agentAccess?: NotebookAgentAccessConfig,
): string {
  if (
    agentAccess?.agentId !== undefined &&
    profileId === agentActorIdFor(agentAccess.agentId)
  ) {
    return formatAgentActorLabel(agentAccess.agentId, agentAccess.displayName);
  }
  if (isAgentActorId(profileId)) {
    return formatAgentActorLabel(profileId.slice("agent:".length));
  }
  return teamPolicy.getMember(profileId)?.displayName ?? "Former team member";
}

function validateTeamInkPreferencesRecord(
  record: TeamInkPreferencesRecord | undefined,
  authority: NotebookAuthority,
): TeamInkPreferencesRecord | undefined {
  if (record === undefined) {
    return undefined;
  }
  if (
    record.schemaVersion !== 1 ||
    record.rootNotebookKey !== authority.rootNotebookKey ||
    typeof record.updatedAtMs !== "number" ||
    typeof record.inksByProfileId !== "object" ||
    record.inksByProfileId === null ||
    Array.isArray(record.inksByProfileId)
  ) {
    throw new NotebookError("STORAGE_CORRUPT", "Stored Team ink preferences record is corrupt");
  }
  for (const val of Object.values(record.inksByProfileId)) {
    if (!isValidInk(val)) {
      throw new NotebookError("STORAGE_CORRUPT", "Stored Team ink preference value is corrupt");
    }
  }
  return record;
}

function buildTeamInksResult(
  authority: NotebookAuthority,
  callerMember: TeamMemberPolicy,
  teamPolicy: TeamMembershipGuard,
  record: TeamInkPreferencesRecord | undefined,
): TeamInksGetResult {
  const callerProfileId = authority.context.personProfileId;
  const activeMembers: TeamMemberPolicy[] = [];
  const seenProfileIds = new Set<string>();

  const addMember = (member: TeamMemberPolicy | undefined): void => {
    if (!member || seenProfileIds.has(member.profileId)) {
      return;
    }
    seenProfileIds.add(member.profileId);
    activeMembers.push(member);
  };

  for (const listed of teamPolicy.listMembers?.() ?? []) {
    addMember(teamPolicy.getMember(listed.profileId));
  }
  addMember(callerMember);
  if (record !== undefined) {
    for (const storedProfileId of Object.keys(record.inksByProfileId)) {
      addMember(teamPolicy.getMember(storedProfileId));
    }
  }

  const inks: Record<string, Ink> = {};
  const members: TeamInkMemberInfo[] = [];
  for (const member of activeMembers) {
    const authorKey = teamAuthorKeyForProfile(member.profileId);
    const rawInk =
      record !== undefined && Object.hasOwn(record.inksByProfileId, member.profileId)
        ? record.inksByProfileId[member.profileId]
        : undefined;
    const ink: Ink = isValidInk(rawInk) ? rawInk : "default";
    inks[authorKey] = ink;
    members.push({
      authorKey,
      displayName: member.displayName,
      ink,
      isSelf: member.profileId === callerProfileId,
    });
  }

  const myAuthorKey = teamAuthorKeyForProfile(callerProfileId);
  const myInk: Ink = inks[myAuthorKey] ?? "default";
  return {
    inks,
    members,
    myAuthorKey,
    myInk,
  };
}

function toTeamHistorySummary(
  root: StoredHistoryRoot,
  teamPolicy: TeamMembershipGuard,
  agentAccess?: NotebookAgentAccessConfig,
): TeamHistoryEntrySummary {
  return {
    historyId: root.historyId,
    revision: root.revision,
    manifestSeq: root.manifestSeq,
    contentHash: root.contentHash,
    textBytes: root.textBytes,
    createdAtMs: root.createdAtMs,
    submitterProfileIds: root.submitterProfileIds,
    submitterDisplayNames: root.submitterProfileIds.map((id) =>
      resolveDisplayName(teamPolicy, id, agentAccess),
    ),
    reason: root.reason,
    ...(root.restoredFromHistoryId !== undefined
      ? { recoveredFromHistoryId: root.restoredFromHistoryId }
      : {}),
  };
}

export function createTeamNotebookService(
  options: TeamNotebookServiceOptions,
): TeamNotebookService {
  const { storage, teamPolicy, presence, agentAccess } = options;
  const ownsWorker = options.worker === undefined;
  const worker = options.worker ?? createTeamCrdtWorker();
  const now = options.now ?? (() => Date.now());
  const pages =
    options.pages ??
    createNotebookPagesService({
      storage,
      teamPolicy,
      ...(agentAccess !== undefined ? { agentAccess } : {}),
      now,
    });
  const maxTextBytes = options.maxTextBytes ?? NOTEBOOK_TEXT_MAX_BYTES;
  const maxCheckpointBytes = options.maxCheckpointBytes ?? NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES;
  const maxUpdateBytes = options.maxUpdateBytes ?? NOTEBOOK_TEAM_UPDATE_MAX_BYTES;
  const compactionJournalThreshold =
    options.compactionJournalThreshold ?? TEAM_COMPACTION_JOURNAL_THRESHOLD;
  const compactionJournalBytesThreshold =
    options.compactionJournalBytesThreshold ?? TEAM_COMPACTION_JOURNAL_BYTES_THRESHOLD;
  const pinnedReadTtlMs = options.pinnedReadTtlMs ?? TEAM_PINNED_READ_TTL_MS;
  const maxActivePinnedReads = options.maxActivePinnedReads ?? TEAM_PINNED_READ_MAX_ACTIVE_TOTAL;
  const maxActivePinnedReadsPerUser =
    options.maxActivePinnedReadsPerUser ?? TEAM_PINNED_READ_MAX_ACTIVE_PER_USER;
  const maxRecentReceiptsPerEditor =
    options.maxRecentReceiptsPerEditor ?? TEAM_MAX_RECENT_RECEIPTS_PER_EDITOR;

  const activePinnedReads = new Map<string, PinnedReadEntry>();
  const inFlightReadChunkCounts = new Map<string, number>();
  const inFlightStagedKeys = new Set<string>();

  function buildBudgetSnapshot(manifest: TeamNotebookManifest): TeamBudgetSnapshot {
    return {
      accountedBytes: manifest.accountedBytes,
      totalBudgetBytes: storage.totalBudgetBytes,
      budgetHeadroomBytes: storage.budgetHeadroomBytes,
      usableBudgetBytes: storage.totalBudgetBytes - storage.budgetHeadroomBytes,
      checkpointBytes: manifest.checkpointBytesEstimate,
      maxCheckpointBytes,
      textBytes: manifest.textBytes,
      maxTextBytes,
    };
  }

  function acquireInFlightChunkProtection(keys: Iterable<string>): () => void {
    const acquired: string[] = [];
    for (const key of keys) {
      inFlightReadChunkCounts.set(key, (inFlightReadChunkCounts.get(key) ?? 0) + 1);
      acquired.push(key);
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      for (const key of acquired) {
        const current = inFlightReadChunkCounts.get(key);
        if (current === undefined || current <= 1) {
          inFlightReadChunkCounts.delete(key);
        } else {
          inFlightReadChunkCounts.set(key, current - 1);
        }
      }
    };
  }

  function pruneExpiredPinnedReads(nowMs: number): void {
    for (const [id, entry] of activePinnedReads.entries()) {
      if (entry.expiresAtMs <= nowMs && entry.inFlightReads === 0) {
        activePinnedReads.delete(id);
      }
    }
  }

  function collectProtectedChunkKeys(
    latestManifest: TeamNotebookManifest,
    nowMs: number,
  ): Set<string> {
    pruneExpiredPinnedReads(nowMs);
    const protectedKeys = new Set<string>(collectManifestChunkMap(latestManifest).keys());
    for (const pinned of activePinnedReads.values()) {
      for (const key of pinned.referencedChunkKeys) {
        protectedKeys.add(key);
      }
    }
    for (const key of inFlightReadChunkCounts.keys()) {
      protectedKeys.add(key);
    }
    for (const key of inFlightStagedKeys) {
      protectedKeys.add(key);
    }
    return protectedKeys;
  }

  async function safeCleanupCandidateKeys(
    authority: NotebookAuthority,
    candidateKeys: readonly string[],
    latestManifest: TeamNotebookManifest,
    nowMs: number,
  ): Promise<number> {
    if (candidateKeys.length === 0) {
      return 0;
    }
    const protectedKeys = collectProtectedChunkKeys(latestManifest, nowMs);
    const deletable = candidateKeys.filter((key) => !protectedKeys.has(key));
    if (deletable.length === 0) {
      return 0;
    }
    return storage.deleteUnreferencedChunks(authority, deletable);
  }

  async function loadAuthoritativeBinaryState(
    authority: NotebookAuthority,
    manifest: TeamNotebookManifest,
  ): Promise<{ baseCheckpoint: Uint8Array | null; journalUpdates: readonly Uint8Array[] }> {
    let baseCheckpoint: Uint8Array | null = null;
    if (manifest.checkpoint !== null) {
      baseCheckpoint = await storage.readVerifiedBinaryChunks(authority, {
        chunks: manifest.checkpoint.chunks,
        expectedByteLength: manifest.checkpoint.byteLength,
        expectedSha256: manifest.checkpoint.sha256,
      });
    }
    const journalUpdates: Uint8Array[] = [];
    for (const entry of manifest.journal) {
      const updateBytes = await storage.readVerifiedBinaryChunks(authority, {
        chunks: entry.chunks,
        expectedByteLength: entry.byteLength,
        expectedSha256: entry.updateSha256,
      });
      journalUpdates.push(updateBytes);
    }
    return { baseCheckpoint, journalUpdates };
  }

  async function ensureInitializedLocked(
    authority: NotebookAuthority,
    assertPageActive: (auth: NotebookAuthority) => Promise<PageAccessCheckResult> = (auth) =>
      pages.assertPageActiveWithCondition(auth),
  ): Promise<{ manifest: TeamNotebookManifest; created: boolean; pageTitle?: string }> {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const { pageMeta, condition } = await assertPageActive(authority);
      const existing = await storage.lookupTeamManifest(authority);
      if (existing !== undefined) {
        return {
          manifest: validateTeamManifest(existing, authority),
          created: false,
          ...(pageMeta?.title !== undefined ? { pageTitle: pageMeta.title } : {}),
        };
      }

      const obs = await storage.observeTeamManifest(authority);
      if (obs.value !== undefined) {
        return {
          manifest: validateTeamManifest(obs.value, authority),
          created: false,
          ...(pageMeta?.title !== undefined ? { pageTitle: pageMeta.title } : {}),
        };
      }

      const nowMs = now();
      const baseManifest: Omit<TeamNotebookManifest, "accountedBytes"> = {
        schemaVersion: 1,
        notebookKey: authority.notebookKey,
        scope: "team",
        epoch: INITIAL_NOTEBOOK_EPOCH,
        manifestSeq: 1,
        committedSeq: 0,
        checkpoint: null,
        journal: [],
        textBytes: 0,
        contentHash: sha256Utf8Hex(""),
        checkpointBytesEstimate: 2,
        updatedAtMs: nowMs,
        createdAtMs: nowMs,
        lastHistorySampleAtMs: 0,
        pendingHistorySubmitters: [],
        historyRoots: [],
        editorLedgers: {},
        clientIdOwners: {},
        authorHighWaterSeq: {},
        unreadBaselineSeq: 0,
      };
      const initialManifest: TeamNotebookManifest = {
        ...baseManifest,
        accountedBytes: computeTeamAccountedBytes(baseManifest),
      };

      authority.assertCurrent();
      const publishResult = await storage.compareAndPublishTeamManifest(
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
        // Re-check page index first: if page was deleted concurrently, throw PAGE_DELETED!
        await assertPageActive(authority);
        if (publishResult.current.value !== undefined) {
          return {
            manifest: validateTeamManifest(publishResult.current.value, authority),
            created: false,
            ...(pageMeta?.title !== undefined ? { pageTitle: pageMeta.title } : {}),
          };
        }
        continue;
      }
      const reread = await storage.lookupTeamManifest(authority);
      return {
        manifest: validateTeamManifest(reread, authority),
        created: false,
        ...(pageMeta?.title !== undefined ? { pageTitle: pageMeta.title } : {}),
      };
    }

    throw new NotebookError(
      "CONFLICT",
      "Team notebook initialization experienced concurrent metadata contention; retry shortly",
      { retryable: true },
    );
  }

  async function compactLocked(
    authority: NotebookAuthority,
    assertPageActive: (auth: NotebookAuthority) => Promise<PageAccessCheckResult> = (auth) =>
      pages.assertPageActiveWithCondition(auth),
  ): Promise<{ compacted: boolean; checkpointSeq: number; manifestSeq: number }> {
    await ensureInitializedLocked(authority, assertPageActive);
    const obs = await storage.observeTeamManifest(authority);
    const baseManifest = validateTeamManifest(obs.value, authority);
    if (baseManifest.journal.length === 0) {
      return {
        compacted: false,
        checkpointSeq: baseManifest.checkpoint?.checkpointSeq ?? 0,
        manifestSeq: baseManifest.manifestSeq,
      };
    }

    const targetSeq = baseManifest.committedSeq;
    const { baseCheckpoint, journalUpdates } = await loadAuthoritativeBinaryState(
      authority,
      baseManifest,
    );
    const compacted = await worker.compact({
      baseCheckpoint,
      journalUpdates,
      maxTextBytes,
      maxCheckpointBytes,
    });

    const nowMs = now();
    const generation = `ckpt-${targetSeq}-${randomBytes(6).toString("hex")}`;
    const staged = await storage.stageBinaryChunks(authority, {
      generation,
      kind: "team-checkpoint",
      bytes: compacted.checkpointBytes,
      createdAtMs: nowMs,
    });
    const newlyStagedKeys = staged.chunks.map((c) => c.key);
    for (const key of newlyStagedKeys) {
      inFlightStagedKeys.add(key);
    }

    const newCheckpointRef: TeamCheckpointRef = {
      checkpointSeq: targetSeq,
      byteLength: staged.byteLength,
      sha256: staged.sha256,
      createdAtMs: nowMs,
      chunks: staged.chunks,
    };

    let currentObs = obs;
    let currentManifest = baseManifest;
    let unknownOutcome = false;

    try {
      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
        if (
          currentManifest.checkpoint !== null &&
          currentManifest.checkpoint.checkpointSeq >= targetSeq
        ) {
          await safeCleanupCandidateKeys(authority, newlyStagedKeys, currentManifest, now());
          return {
            compacted: false,
            checkpointSeq: currentManifest.checkpoint.checkpointSeq,
            manifestSeq: currentManifest.manifestSeq,
          };
        }

        // Preserve any updates committed AFTER targetSeq if a concurrent writer raced compaction!
        const preservedJournal = currentManifest.journal.filter((entry) => entry.seq > targetSeq);
        const candidateBase: Omit<TeamNotebookManifest, "accountedBytes"> = {
          ...currentManifest,
          manifestSeq: currentManifest.manifestSeq + 1,
          checkpoint: newCheckpointRef,
          journal: preservedJournal,
          checkpointBytesEstimate: Math.max(
            staged.byteLength,
            preservedJournal.length === 0 ? staged.byteLength : currentManifest.checkpointBytesEstimate,
          ),
          updatedAtMs: now(),
        };
        const accountedBytes = computeTeamAccountedBytes(candidateBase);
        const nextManifest: TeamNotebookManifest = {
          ...candidateBase,
          accountedBytes,
        };

        const oldKeys = [...collectManifestChunkMap(currentManifest).keys()];
        authority.assertCurrent();

        let publishResult;
        try {
          const { condition: indexCondition } = await assertPageActive(authority);
          publishResult = await storage.compareAndPublishTeamManifest(
            authority,
            currentObs.comparison,
            nextManifest,
            [indexCondition],
          );
        } catch (err) {
          if (isUnknownStorageOutcomeError(err)) {
            unknownOutcome = true;
          }
          if (err instanceof NotebookError && err.code === "PAGE_DELETED") {
            await storage.deleteUnreferencedChunks(authority, newlyStagedKeys);
          }
          throw err;
        }

        if (publishResult.status === "applied") {
          for (const key of newlyStagedKeys) {
            inFlightStagedKeys.delete(key);
          }
          await safeCleanupCandidateKeys(authority, oldKeys, nextManifest, now());
          return {
            compacted: true,
            checkpointSeq: targetSeq,
            manifestSeq: nextManifest.manifestSeq,
          };
        }

        if (publishResult.status === "conflict") {
          try {
            await assertPageActive(authority);
          } catch (err) {
            await storage.deleteUnreferencedChunks(authority, newlyStagedKeys);
            throw err;
          }
          if (publishResult.current.value === undefined) {
            await storage.deleteUnreferencedChunks(authority, newlyStagedKeys);
            throw new NotebookError("PAGE_DELETED", "This notebook page was deleted", {
              details: { pageId: authority.pageId, deleted: true },
            });
          }
          currentObs = publishResult.current;
          currentManifest = validateTeamManifest(publishResult.current.value, authority);
          continue;
        }

        break;
      }

      await safeCleanupCandidateKeys(authority, newlyStagedKeys, currentManifest, now());
      return {
        compacted: false,
        checkpointSeq: currentManifest.checkpoint?.checkpointSeq ?? 0,
        manifestSeq: currentManifest.manifestSeq,
      };
    } finally {
      if (!unknownOutcome) {
        for (const key of newlyStagedKeys) {
          inFlightStagedKeys.delete(key);
        }
      }
    }
  }

  function shouldCompact(manifest: TeamNotebookManifest): boolean {
    if (manifest.journal.length >= compactionJournalThreshold) {
      return true;
    }
    let journalBytes = 0;
    for (const entry of manifest.journal) {
      journalBytes += entry.byteLength;
    }
    return journalBytes >= compactionJournalBytesThreshold;
  }

  function registerPinnedGeneration(
    manifest: TeamNotebookManifest,
    ownerProfileId: string,
    generationId: string,
    expiresAtMs: number,
    nowMs: number,
  ): PinnedReadEntry {
    pruneExpiredPinnedReads(nowMs);
    let userActiveCount = 0;
    for (const entry of activePinnedReads.values()) {
      if (entry.ownerProfileId === ownerProfileId) {
        userActiveCount += 1;
      }
    }
    if (userActiveCount >= maxActivePinnedReadsPerUser) {
      throw new NotebookError(
        "SERVER_CAPACITY_EXCEEDED",
        "Active multi-page pull limit reached for this user; retry shortly",
        {
          retryable: true,
          details: {
            reason: "pinned_read_limit",
            scope: "user",
            maxActivePinnedReadsPerUser,
          },
        },
      );
    }
    if (activePinnedReads.size >= maxActivePinnedReads) {
      throw new NotebookError(
        "SERVER_CAPACITY_EXCEEDED",
        "Active multi-page pull limit reached for Team notebook; retry shortly",
        {
          retryable: true,
          details: {
            reason: "pinned_read_limit",
            scope: "global",
            maxActivePinnedReads,
          },
        },
      );
    }
    const entry: PinnedReadEntry = {
      generationId,
      ownerProfileId,
      manifest,
      expiresAtMs,
      referencedChunkKeys: new Set(collectManifestChunkMap(manifest).keys()),
      inFlightReads: 0,
    };
    activePinnedReads.set(generationId, entry);
    return entry;
  }

  async function maybeTranslateMissingPinnedChunkError(
    authority: NotebookAuthority,
    err: unknown,
    existingPinned: PinnedReadEntry | undefined,
  ): Promise<never> {
    if (err instanceof NotebookError && err.code === "STORAGE_CORRUPT") {
      const details = err.details as { reason?: unknown; chunkKey?: unknown } | undefined;
      if (details?.reason === "chunk_missing") {
        const pinNoLongerLive =
          existingPinned !== undefined &&
          (!activePinnedReads.has(existingPinned.generationId) ||
            existingPinned.expiresAtMs <= now());
        let supersededByCurrentManifest = false;
        if (typeof details.chunkKey === "string") {
          try {
            const latest = await storage.lookupTeamManifest(authority);
            if (latest !== undefined) {
              supersededByCurrentManifest = !collectManifestChunkMap(latest).has(details.chunkKey);
            }
          } catch {
            // Preserve original error if manifest re-check itself fails.
          }
        }
        if (pinNoLongerLive || supersededByCurrentManifest) {
          throw new NotebookError(
            "PINNED_GENERATION_EXPIRED",
            "Pinned pull generation is no longer live; restart pull from current manifest",
            {
              retryable: true,
              ...(existingPinned !== undefined
                ? { details: { pinnedGeneration: existingPinned.generationId } }
                : {}),
            },
          );
        }
      }
    }
    throw err;
  }

  return {
    async open(authority: NotebookAuthority, _params?: TeamOpenParams): Promise<TeamOpenResult> {
      const member = assertTeamAuthority(authority, teamPolicy);
      await authority.revalidate();

      return storage.withNotebookLock(authority.notebookKey, async () => {
        const { manifest, created } = await ensureInitializedLocked(authority);
        await authority.revalidate();
        return {
          notebookKey: manifest.notebookKey,
          scope: "team",
          epoch: manifest.epoch,
          manifestSeq: manifest.manifestSeq,
          committedSeq: manifest.committedSeq,
          checkpointSeq: manifest.checkpoint?.checkpointSeq ?? 0,
          textBytes: manifest.textBytes,
          contentHash: manifest.contentHash,
          updatedAtMs: manifest.updatedAtMs,
          created,
          member: {
            displayName: member.displayName,
            color: member.color,
            authorKey: teamAuthorKeyForProfile(member.profileId),
          },
          budget: buildBudgetSnapshot(manifest),
        };
      });
    },

    async pull(authority: NotebookAuthority, params?: TeamPullParams): Promise<TeamPullResult> {
      assertTeamAuthority(authority, teamPolicy);
      await authority.revalidate();

      const personProfileId = authority.context.personProfileId;
      const nowMs = now();
      pruneExpiredPinnedReads(nowMs);

      let existingPinned: PinnedReadEntry | undefined;
      let completedPinnedRead = false;
      let manifest: TeamNotebookManifest;
      let responseGenerationId: string;
      let responseExpiresAtMs: number;
      let releaseInFlightChunks: (() => void) | undefined;

      if (params?.pinnedGeneration !== undefined) {
        await pages.assertPageActiveWithCondition(authority);
        const found = activePinnedReads.get(params.pinnedGeneration);
        if (
          !found ||
          found.ownerProfileId !== personProfileId ||
          found.manifest.notebookKey !== authority.notebookKey ||
          found.expiresAtMs <= nowMs
        ) {
          if (found && found.expiresAtMs <= nowMs && found.inFlightReads === 0) {
            activePinnedReads.delete(params.pinnedGeneration);
          }
          throw new NotebookError(
            "PINNED_GENERATION_EXPIRED",
            "Pinned pull generation has expired; restart pull from current manifest",
            {
              retryable: true,
              details: { pinnedGeneration: params.pinnedGeneration },
            },
          );
        }
        // Protect chunks synchronously for the actual lifetime of this in-flight read.
        found.inFlightReads += 1;
        releaseInFlightChunks = acquireInFlightChunkProtection(found.referencedChunkKeys);
        existingPinned = found;
        manifest = found.manifest;
        responseGenerationId = found.generationId;
        responseExpiresAtMs = found.expiresAtMs;
      } else {
        manifest = await storage.withNotebookLock(authority.notebookKey, async () => {
          const { manifest: current } = await ensureInitializedLocked(authority);
          // Protect manifest chunks before releasing the lock so concurrent compaction cannot delete them mid-read.
          releaseInFlightChunks = acquireInFlightChunkProtection(
            collectManifestChunkMap(current).keys(),
          );
          return current;
        });
        responseGenerationId = `pg-${manifest.manifestSeq}-${randomBytes(6).toString("hex")}`;
        responseExpiresAtMs = nowMs + pinnedReadTtlMs;
      }

      try {
        if (params?.epoch !== undefined && params.epoch !== manifest.epoch) {
          throw new NotebookError(
            "EPOCH_MISMATCH",
            `Team notebook epoch mismatch: expected ${manifest.epoch}, received ${params.epoch}`,
            {
              details: {
                expectedEpoch: manifest.epoch,
                receivedEpoch: params.epoch,
              },
            },
          );
        }

        const effectiveMaxPageBytes = Math.min(
          params?.maxPageBytes ?? TEAM_PULL_MAX_PAGE_SERIALIZED_BYTES,
          TEAM_PULL_MAX_PAGE_SERIALIZED_BYTES,
        );
        const presenceSnapshot = await presence.listAuthorized(authority, manifest.epoch);
        const budget = buildBudgetSnapshot(manifest);
        const checkpointSeq = manifest.checkpoint?.checkpointSeq ?? 0;

        const requestedMode =
          params?.cursor?.mode ??
          (manifest.checkpoint !== null &&
          (params?.sinceSeq === undefined || params.sinceSeq < checkpointSeq)
            ? "checkpoint"
            : "updates");

        if (requestedMode === "checkpoint" && manifest.checkpoint !== null) {
          const startPartIndex = params?.cursor?.nextPartIndex ?? 0;
          if (startPartIndex >= manifest.checkpoint.chunks.length) {
            throw new NotebookError(
              "INVALID_REQUEST",
              "Checkpoint cursor nextPartIndex out of range",
            );
          }

          let fetchedParts: ReadonlyArray<{
            partIndex: number;
            partByteLength: number;
            partSha256: string;
            dataBase64: string;
          }>;
          try {
            fetchedParts = await storage.readVerifiedChunkPartSlice(authority, {
              chunks: manifest.checkpoint.chunks,
              startPartIndex,
              maxParts: manifest.checkpoint.chunks.length - startPartIndex,
              expectedTotalByteLength: manifest.checkpoint.byteLength,
              expectedTotalSha256: manifest.checkpoint.sha256,
            });
          } catch (err) {
            await maybeTranslateMissingPinnedChunkError(authority, err, existingPinned);
            throw err;
          }

          const includedParts: TeamPullCheckpointPart[] = [];
          for (const part of fetchedParts) {
            const nextParts = [...includedParts, part];
            const nextIdx = startPartIndex + nextParts.length;
            const moreCheckpointParts = nextIdx < manifest.checkpoint.chunks.length;
            const hasJournalAfterCheckpoint = manifest.journal.some(
              (entry) => entry.seq > checkpointSeq,
            );
            const hasMore = moreCheckpointParts || hasJournalAfterCheckpoint;
            const nextCursor = moreCheckpointParts
              ? ({ mode: "checkpoint", nextPartIndex: nextIdx } as const)
              : hasJournalAfterCheckpoint
                ? ({ mode: "updates", afterSeq: checkpointSeq } as const)
                : undefined;

            const candidate: TeamPullResult = {
              notebookKey: manifest.notebookKey,
              scope: "team",
              epoch: manifest.epoch,
              pinnedGeneration: responseGenerationId,
              pinnedExpiresAtMs:
                existingPinned !== undefined || hasMore ? responseExpiresAtMs : nowMs,
              manifestSeq: manifest.manifestSeq,
              committedSeq: manifest.committedSeq,
              checkpointSeq,
              mode: "checkpoint",
              checkpointPage: {
                checkpointSeq,
                totalByteLength: manifest.checkpoint.byteLength,
                totalSha256: manifest.checkpoint.sha256,
                partCount: manifest.checkpoint.chunks.length,
                parts: nextParts,
              },
              hasMore,
              ...(nextCursor !== undefined ? { nextCursor } : {}),
              presence: presenceSnapshot,
              serverTimeMs: nowMs,
              budget,
            };

            if (serializedJsonByteLength(candidate) <= effectiveMaxPageBytes) {
              includedParts.push(part);
            } else {
              break;
            }
          }

          if (includedParts.length === 0) {
            throw new NotebookError(
              "BUDGET_EXCEEDED",
              "Pull page size limit is too small to fit a single checkpoint chunk",
              {
                details: { maxPageBytes: effectiveMaxPageBytes },
              },
            );
          }

          const nextIdx = startPartIndex + includedParts.length;
          const moreCheckpointParts = nextIdx < manifest.checkpoint.chunks.length;
          const hasJournalAfterCheckpoint = manifest.journal.some(
            (entry) => entry.seq > checkpointSeq,
          );
          const hasMore = moreCheckpointParts || hasJournalAfterCheckpoint;
          const nextCursor = moreCheckpointParts
            ? ({ mode: "checkpoint", nextPartIndex: nextIdx } as const)
            : hasJournalAfterCheckpoint
              ? ({ mode: "updates", afterSeq: checkpointSeq } as const)
              : undefined;

          // Only register a persistent pin when multi-page catch-up continues (hasMore === true).
          if (existingPinned === undefined && hasMore) {
            registerPinnedGeneration(
              manifest,
              personProfileId,
              responseGenerationId,
              responseExpiresAtMs,
              now(),
            );
          }

          const result: TeamPullResult = {
            notebookKey: manifest.notebookKey,
            scope: "team",
            epoch: manifest.epoch,
            pinnedGeneration: responseGenerationId,
            pinnedExpiresAtMs:
              existingPinned !== undefined || hasMore ? responseExpiresAtMs : nowMs,
            manifestSeq: manifest.manifestSeq,
            committedSeq: manifest.committedSeq,
            checkpointSeq,
            mode: "checkpoint",
            checkpointPage: {
              checkpointSeq,
              totalByteLength: manifest.checkpoint.byteLength,
              totalSha256: manifest.checkpoint.sha256,
              partCount: manifest.checkpoint.chunks.length,
              parts: includedParts,
            },
            hasMore,
            ...(nextCursor !== undefined ? { nextCursor } : {}),
            presence: presenceSnapshot,
            serverTimeMs: nowMs,
            budget,
          };

          await authority.revalidate();
          if (existingPinned !== undefined && !hasMore) {
            completedPinnedRead = true;
          }
          return result;
        }

        const afterSeq = params?.cursor?.afterSeq ?? params?.sinceSeq ?? 0;
        const pendingEntries = manifest.journal
          .filter((entry) => entry.seq > afterSeq)
          .slice(0, TEAM_PULL_MAX_UPDATES_PER_PAGE);

        if (pendingEntries.length === 0) {
          const upToDate: TeamPullResult = {
            notebookKey: manifest.notebookKey,
            scope: "team",
            epoch: manifest.epoch,
            pinnedGeneration: responseGenerationId,
            pinnedExpiresAtMs: existingPinned !== undefined ? responseExpiresAtMs : nowMs,
            manifestSeq: manifest.manifestSeq,
            committedSeq: manifest.committedSeq,
            checkpointSeq,
            mode: "up_to_date",
            hasMore: false,
            presence: presenceSnapshot,
            serverTimeMs: nowMs,
            budget,
          };
          await authority.revalidate();
          if (existingPinned !== undefined) {
            completedPinnedRead = true;
          }
          return upToDate;
        }

        const includedUpdates: TeamPullUpdateItem[] = [];
        for (const entry of pendingEntries) {
          let bytes: Uint8Array;
          try {
            bytes = await storage.readVerifiedBinaryChunks(authority, {
              chunks: entry.chunks,
              expectedByteLength: entry.byteLength,
              expectedSha256: entry.updateSha256,
            });
          } catch (err) {
            await maybeTranslateMissingPinnedChunkError(authority, err, existingPinned);
            throw err;
          }
          const item: TeamPullUpdateItem = {
            seq: entry.seq,
            operationId: entry.operationId,
            updateSha256: entry.updateSha256,
            byteLength: entry.byteLength,
            dataBase64: Buffer.from(bytes).toString("base64"),
            committedAtMs: entry.committedAtMs,
            submitterProfileId: entry.submitterProfileId,
            submitterDisplayName: resolveDisplayName(
              teamPolicy,
              entry.submitterProfileId,
              agentAccess,
            ),
            kind: entry.kind,
            ...(entry.recoveredFromHistoryId !== undefined
              ? { recoveredFromHistoryId: entry.recoveredFromHistoryId }
              : {}),
          };

          const nextUpdates = [...includedUpdates, item];
          const lastSeq = item.seq;
          const hasMore = manifest.journal.some((e) => e.seq > lastSeq);
          const candidate: TeamPullResult = {
            notebookKey: manifest.notebookKey,
            scope: "team",
            epoch: manifest.epoch,
            pinnedGeneration: responseGenerationId,
            pinnedExpiresAtMs:
              existingPinned !== undefined || hasMore ? responseExpiresAtMs : nowMs,
            manifestSeq: manifest.manifestSeq,
            committedSeq: manifest.committedSeq,
            checkpointSeq,
            mode: "updates",
            updates: nextUpdates,
            hasMore,
            ...(hasMore ? { nextCursor: { mode: "updates", afterSeq: lastSeq } } : {}),
            presence: presenceSnapshot,
            serverTimeMs: nowMs,
            budget,
          };

          if (serializedJsonByteLength(candidate) <= effectiveMaxPageBytes) {
            includedUpdates.push(item);
          } else {
            break;
          }
        }

        if (includedUpdates.length === 0) {
          throw new NotebookError(
            "BUDGET_EXCEEDED",
            "Pull page size limit is too small to fit a single committed update",
            {
              details: { maxPageBytes: effectiveMaxPageBytes },
            },
          );
        }

        const lastSeq = includedUpdates[includedUpdates.length - 1]!.seq;
        const hasMore = manifest.journal.some((e) => e.seq > lastSeq);

        // Only register a persistent pin when multi-page catch-up continues (hasMore === true).
        if (existingPinned === undefined && hasMore) {
          registerPinnedGeneration(
            manifest,
            personProfileId,
            responseGenerationId,
            responseExpiresAtMs,
            now(),
          );
        }

        const result: TeamPullResult = {
          notebookKey: manifest.notebookKey,
          scope: "team",
          epoch: manifest.epoch,
          pinnedGeneration: responseGenerationId,
          pinnedExpiresAtMs:
            existingPinned !== undefined || hasMore ? responseExpiresAtMs : nowMs,
          manifestSeq: manifest.manifestSeq,
          committedSeq: manifest.committedSeq,
          checkpointSeq,
          mode: "updates",
          updates: includedUpdates,
          hasMore,
          ...(hasMore ? { nextCursor: { mode: "updates", afterSeq: lastSeq } } : {}),
          presence: presenceSnapshot,
          serverTimeMs: nowMs,
          budget,
        };

        await authority.revalidate();
        if (existingPinned !== undefined && !hasMore) {
          completedPinnedRead = true;
        }
        return result;
      } finally {
        if (existingPinned !== undefined) {
          existingPinned.inFlightReads = Math.max(0, existingPinned.inFlightReads - 1);
          if (completedPinnedRead && existingPinned.inFlightReads === 0) {
            activePinnedReads.delete(existingPinned.generationId);
          }
        }
        releaseInFlightChunks?.();
        pruneExpiredPinnedReads(now());
      }
    },

    async push(authority: NotebookAuthority, params: TeamPushParams): Promise<TeamPushResult> {
      assertTeamAuthority(authority, teamPolicy);
      const personProfileId = authority.context.personProfileId;

      const candidateUpdate = decodeStrictBase64(
        params.updateBase64,
        maxUpdateBytes,
        "updateBase64",
      );
      if (sha256BytesHex(candidateUpdate) !== params.updateSha256) {
        throw new NotebookError(
          "HASH_MISMATCH",
          "Submitted updateSha256 does not match decoded CRDT update bytes",
        );
      }

      await authority.revalidate();

      return storage.withNotebookLock(authority.notebookKey, async () => {
        await ensureInitializedLocked(authority);

        for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
          const { condition: indexCondition } = await pages.assertPageActiveWithCondition(authority);
          const obs = await storage.observeTeamManifest(authority);
          const currentManifest = validateTeamManifest(obs.value, authority);

          // 1. Exact idempotent retry check FIRST
          const existing = findCommittedOperation(currentManifest, params.operationId);
          if (existing !== undefined) {
            if (existing.ledger.ownerProfileId !== personProfileId) {
              throw new NotebookError(
                "FORBIDDEN",
                "Operation ID belongs to another user's editor ledger",
              );
            }
            if (
              existing.receipt.editorId !== params.editorId ||
              existing.receipt.editorSeq !== params.editorSeq ||
              existing.receipt.epoch !== params.epoch ||
              existing.receipt.contentHash !== params.updateSha256 ||
              existing.receipt.submitterProfileId !== personProfileId
            ) {
              throw new NotebookError(
                "HASH_MISMATCH",
                "Operation ID was already committed with different bytes or sequence metadata",
                {
                  details: { operationId: params.operationId },
                },
              );
            }
            await authority.revalidate();
            return {
              status: "committed",
              receipt: existing.receipt,
              replayed: true,
              committedSeq: currentManifest.committedSeq,
              checkpointSeq: currentManifest.checkpoint?.checkpointSeq ?? 0,
              compacted: false,
              budget: buildBudgetSnapshot(currentManifest),
            };
          }

          // 2. Epoch check (no automatic epoch reset)
          if (params.epoch !== currentManifest.epoch) {
            throw new NotebookError(
              "EPOCH_MISMATCH",
              `Team notebook epoch mismatch: expected ${currentManifest.epoch}, received ${params.epoch}`,
              {
                details: {
                  expectedEpoch: currentManifest.epoch,
                  receivedEpoch: params.epoch,
                },
              },
            );
          }

          // 3. Editor ownership & strict per-editor sequence + acknowledged floor check
          validateEditorOwnershipAndSequence(currentManifest, {
            editorId: params.editorId,
            editorSeq: params.editorSeq,
            personProfileId,
          });

          // 4. Load verified checkpoint + journal and validate/apply in isolated bounded worker
          const { baseCheckpoint, journalUpdates } = await loadAuthoritativeBinaryState(
            authority,
            currentManifest,
          );
          const forbiddenClientIds = Object.entries(currentManifest.clientIdOwners)
            .filter(([, ownerEditorId]) => ownerEditorId !== params.editorId)
            .map(([cid]) => Number(cid));

          const workerResult = await worker.validateAndApply({
            baseCheckpoint,
            journalUpdates,
            candidateUpdate,
            ...(params.clientId !== undefined ? { declaredClientId: params.clientId } : {}),
            ...(forbiddenClientIds.length > 0 ? { forbiddenClientIds } : {}),
            maxTextBytes,
            maxCheckpointBytes,
            maxUpdateBytes,
          });

          // 5. Enforce cross-editor clientId collision / impersonation defense
          const nextClientIdOwners = updateClientIdOwners(
            currentManifest.clientIdOwners,
            workerResult.itemClientIds,
            params.editorId,
          );

          // 6. Stage immutable update chunk + any sampled history chunks BEFORE CAS publication
          const nowMs = now();
          const newlyStagedKeys: string[] = [];
          let unknownOutcome = false;

          try {
            const stagedUpdate = await storage.stageBinaryChunks(authority, {
              generation: `upd-${params.operationId}-${params.updateSha256.slice(0, 12)}`,
              kind: "team-update",
              bytes: candidateUpdate,
              createdAtMs: nowMs,
            });
            for (const c of stagedUpdate.chunks) {
              newlyStagedKeys.push(c.key);
              inFlightStagedKeys.add(c.key);
            }

            const nextCommittedSeq = currentManifest.committedSeq + 1;
            const nextManifestSeq = currentManifest.manifestSeq + 1;
            const receipt: CommittedReceipt = {
              notebookKey: authority.notebookKey,
              scope: "team",
              operationId: params.operationId,
              contentHash: params.updateSha256,
              editorId: params.editorId,
              editorSeq: params.editorSeq,
              epoch: currentManifest.epoch,
              revision: nextCommittedSeq,
              manifestSeq: nextManifestSeq,
              committedAtMs: nowMs,
              submitterProfileId: personProfileId,
            };

            const journalEntry: TeamJournalEntryRef = {
              seq: nextCommittedSeq,
              operationId: params.operationId,
              editorId: params.editorId,
              editorSeq: params.editorSeq,
              submitterProfileId: personProfileId,
              updateSha256: stagedUpdate.sha256,
              byteLength: stagedUpdate.byteLength,
              committedAtMs: nowMs,
              chunks: stagedUpdate.chunks,
              kind: "edit",
            };

            // History sampling with settled prior head preservation & multi-submitter attribution
            const stampedHistoryRoots: StoredHistoryRoot[] = currentManifest.historyRoots.map(
              (root) => {
                if (
                  root.revision === currentManifest.committedSeq &&
                  root.supersededAtMs === undefined
                ) {
                  return { ...root, supersededAtMs: nowMs };
                }
                return root;
              },
            );

            const hasUnsampledPriorHead =
              currentManifest.committedSeq > 0 &&
              !stampedHistoryRoots.some((root) => root.revision === currentManifest.committedSeq);

            const sampleDue =
              workerResult.textChanged &&
              (stampedHistoryRoots.length === 0 ||
                nowMs - currentManifest.lastHistorySampleAtMs >= HISTORY_SAMPLE_INTERVAL_MS);

            let candidateHistoryRoots: StoredHistoryRoot[] = stampedHistoryRoots;
            let nextLastSampleAtMs = currentManifest.lastHistorySampleAtMs;
            let nextPendingSubmitters = workerResult.textChanged
              ? uniqueStrings([...currentManifest.pendingHistorySubmitters, personProfileId])
              : [...currentManifest.pendingHistorySubmitters];

            if (sampleDue) {
              if (hasUnsampledPriorHead) {
                const stagedPrior = await storage.stageTextChunks(authority, {
                  generation: `hist-prior-${currentManifest.manifestSeq}-${currentManifest.committedSeq}`,
                  kind: "history-text",
                  text: workerResult.beforeText,
                  createdAtMs: currentManifest.updatedAtMs,
                });
                for (const c of stagedPrior.chunks) {
                  newlyStagedKeys.push(c.key);
                  inFlightStagedKeys.add(c.key);
                }
                const priorRoot: StoredHistoryRoot = {
                  historyId: makeBoundedHistoryId(
                    currentManifest.manifestSeq,
                    `seq${currentManifest.committedSeq}`,
                  ),
                  revision: currentManifest.committedSeq,
                  manifestSeq: currentManifest.manifestSeq,
                  contentHash: stagedPrior.contentHash,
                  textBytes: stagedPrior.textBytes,
                  createdAtMs: currentManifest.updatedAtMs,
                  supersededAtMs: nowMs,
                  submitterProfileIds:
                    currentManifest.pendingHistorySubmitters.length > 0
                      ? currentManifest.pendingHistorySubmitters
                      : [personProfileId],
                  reason: "sampled",
                  chunks: stagedPrior.chunks,
                };
                candidateHistoryRoots = [priorRoot, ...stampedHistoryRoots];
                nextPendingSubmitters = [personProfileId];
              } else {
                const stagedSample = await storage.stageTextChunks(authority, {
                  generation: `hist-sample-${nextManifestSeq}-${params.operationId}`,
                  kind: "history-text",
                  text: workerResult.afterText,
                  createdAtMs: nowMs,
                });
                for (const c of stagedSample.chunks) {
                  newlyStagedKeys.push(c.key);
                  inFlightStagedKeys.add(c.key);
                }
                const sampleRoot: StoredHistoryRoot = {
                  historyId: makeBoundedHistoryId(nextManifestSeq, params.operationId),
                  revision: nextCommittedSeq,
                  manifestSeq: nextManifestSeq,
                  contentHash: stagedSample.contentHash,
                  textBytes: stagedSample.textBytes,
                  createdAtMs: nowMs,
                  submitterProfileIds: uniqueStrings([
                    ...currentManifest.pendingHistorySubmitters,
                    personProfileId,
                  ]),
                  reason: "sampled",
                  chunks: stagedSample.chunks,
                };
                candidateHistoryRoots = [sampleRoot, ...stampedHistoryRoots];
                nextPendingSubmitters = [];
              }
              nextLastSampleAtMs = nowMs;
            }

            const nextHistoryRoots = pruneHistoryRoots(candidateHistoryRoots, nowMs);
            const nextLedgers = updateTeamEditorLedgers(
              currentManifest.editorLedgers,
              receipt,
              maxRecentReceiptsPerEditor,
            );
            const nextUnreadBaselineSeq = resolveUnreadBaselineSeq(currentManifest);
            const nextAuthorHighWaterSeq = updateAuthorHighWaterSeq(
              currentManifest.authorHighWaterSeq,
              personProfileId,
              nextCommittedSeq,
              workerResult.textChanged,
            );

            const candidateBase: Omit<TeamNotebookManifest, "accountedBytes"> = {
              schemaVersion: 1,
              notebookKey: authority.notebookKey,
              scope: "team",
              epoch: currentManifest.epoch,
              manifestSeq: nextManifestSeq,
              committedSeq: nextCommittedSeq,
              checkpoint: currentManifest.checkpoint,
              journal: [...currentManifest.journal, journalEntry],
              textBytes: workerResult.afterTextBytes,
              contentHash: workerResult.afterContentHash,
              checkpointBytesEstimate: workerResult.checkpointBytesLength,
              updatedAtMs: nowMs,
              createdAtMs: currentManifest.createdAtMs,
              lastHistorySampleAtMs: nextLastSampleAtMs,
              pendingHistorySubmitters: nextPendingSubmitters,
              historyRoots: nextHistoryRoots,
              editorLedgers: nextLedgers,
              clientIdOwners: nextClientIdOwners,
              authorHighWaterSeq: nextAuthorHighWaterSeq,
              unreadBaselineSeq: nextUnreadBaselineSeq,
            };

            const accountedBytes = computeTeamAccountedBytes(candidateBase);
            const usableBudgetBytes = storage.totalBudgetBytes - storage.budgetHeadroomBytes;
            if (accountedBytes > usableBudgetBytes) {
              for (const k of newlyStagedKeys) {
                inFlightStagedKeys.delete(k);
              }
              await safeCleanupCandidateKeys(authority, newlyStagedKeys, currentManifest, nowMs);
              throw new NotebookError(
                "BUDGET_EXCEEDED",
                `Team notebook storage budget exceeded (${accountedBytes} bytes > ${usableBudgetBytes} usable bytes; headroom reserved)`,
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

            const nextManifest: TeamNotebookManifest = {
              ...candidateBase,
              accountedBytes,
            };

            const oldKeys = [...collectManifestChunkMap(currentManifest).keys()];

            // Final live authority fence immediately before atomic manifest publication
            authority.assertCurrent();
            let publishResult;
            try {
              publishResult = await storage.compareAndPublishTeamManifest(
                authority,
                obs.comparison,
                nextManifest,
                [indexCondition],
              );
            } catch (err) {
              if (isUnknownStorageOutcomeError(err)) {
                unknownOutcome = true;
              }
              throw err;
            }

            if (publishResult.status === "conflict") {
              for (const k of newlyStagedKeys) {
                inFlightStagedKeys.delete(k);
              }
              try {
                await pages.assertPageActiveWithCondition(authority);
              } catch (err) {
                await storage.deleteUnreferencedChunks(authority, newlyStagedKeys);
                throw err;
              }
              if (publishResult.current.value === undefined) {
                await storage.deleteUnreferencedChunks(authority, newlyStagedKeys);
                throw new NotebookError("PAGE_DELETED", "This notebook page was deleted", {
                  details: { pageId: authority.pageId, deleted: true },
                });
              }
              const competing = validateTeamManifest(publishResult.current.value, authority);
              // Reference-safe cleanup: never delete chunks referenced by competing winner!
              await safeCleanupCandidateKeys(authority, newlyStagedKeys, competing, now());
              continue;
            }

            // Confirmed manifest publication!
            for (const k of newlyStagedKeys) {
              inFlightStagedKeys.delete(k);
            }
            await safeCleanupCandidateKeys(authority, oldKeys, nextManifest, now());

            let compacted = false;
            let finalManifest = nextManifest;
            if (shouldCompact(nextManifest)) {
              try {
                const compactRes = await compactLocked(authority);
                compacted = compactRes.compacted;
                const refreshed = await storage.lookupTeamManifest(authority);
                if (refreshed !== undefined) {
                  finalManifest = validateTeamManifest(refreshed, authority);
                }
              } catch {
                // Push is already durably committed; compaction will retry on a future cycle.
              }
            }

            await authority.revalidate();
            return {
              status: "committed",
              receipt,
              replayed: false,
              committedSeq: nextCommittedSeq,
              checkpointSeq: finalManifest.checkpoint?.checkpointSeq ?? 0,
              compacted,
              budget: buildBudgetSnapshot(finalManifest),
            };
          } finally {
            if (!unknownOutcome) {
              for (const k of newlyStagedKeys) {
                inFlightStagedKeys.delete(k);
              }
            }
          }
        }

        throw new NotebookError(
          "CONFLICT",
          "Team notebook publish experienced concurrent CAS contention; retry with the same operationId",
          { retryable: true },
        );
      });
    },

    async presenceHeartbeat(
      authority: NotebookAuthority,
      params: TeamPresenceHeartbeatParams,
      connection?: PresenceConnectionContext,
    ): Promise<TeamPresenceHeartbeatResult> {
      assertTeamAuthority(authority, teamPolicy);
      await authority.revalidate();
      const manifest = await storage.withNotebookLock(authority.notebookKey, async () => {
        const { manifest: current } = await ensureInitializedLocked(authority);
        return current;
      });
      return presence.heartbeat(authority, params, manifest.epoch, connection);
    },

    async presenceLeave(
      authority: NotebookAuthority,
      params: TeamPresenceLeaveParams,
    ): Promise<TeamPresenceLeaveResult> {
      assertTeamAuthority(authority, teamPolicy);
      await authority.revalidate();
      const manifest = await storage.withNotebookLock(authority.notebookKey, async () => {
        const { manifest: current } = await ensureInitializedLocked(authority);
        return current;
      });
      return presence.leave(authority, params, manifest.epoch);
    },

    async listHistory(
      authority: NotebookAuthority,
      params?: TeamHistoryListParams,
    ): Promise<TeamHistoryListResult> {
      assertTeamAuthority(authority, teamPolicy);
      await authority.revalidate();

      return storage.withNotebookLock(authority.notebookKey, async () => {
        const { manifest } = await ensureInitializedLocked(authority);
        const limit = params?.limit ?? HISTORY_MAX_PREVIOUS_ENTRIES + 1;
        const entries = manifest.historyRoots
          .slice(0, limit)
          .map((root) => toTeamHistorySummary(root, teamPolicy, agentAccess));
        await authority.revalidate();
        return {
          notebookKey: manifest.notebookKey,
          epoch: manifest.epoch,
          currentCommittedSeq: manifest.committedSeq,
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
      params: TeamHistoryGetParams,
    ): Promise<TeamHistoryGetResult> {
      assertTeamAuthority(authority, teamPolicy);
      await authority.revalidate();

      return storage.withNotebookLock(authority.notebookKey, async () => {
        const { manifest } = await ensureInitializedLocked(authority);
        const target = manifest.historyRoots.find((entry) => entry.historyId === params.historyId);
        if (!target) {
          throw new NotebookError("NOT_FOUND", "Requested Team history entry was not found");
        }
        const text = await storage.readVerifiedTextChunks(authority, {
          chunks: target.chunks,
          expectedTextBytes: target.textBytes,
          expectedContentHash: target.contentHash,
        });
        await authority.revalidate();
        const result: TeamHistoryGetResult = {
          notebookKey: manifest.notebookKey,
          epoch: manifest.epoch,
          entry: toTeamHistorySummary(target, teamPolicy, agentAccess),
          textEncoding: TEXT_WIRE_ENCODING,
          textBase64: encodeUtf8TextBase64(text),
          textBytes: target.textBytes,
          contentHash: target.contentHash,
        };
        assertSerializedRpcValueWithinBudget(result, "notebook.team.history.get result");
        return result;
      });
    },

    async recover(
      authority: NotebookAuthority,
      params: TeamRecoverParams,
    ): Promise<TeamRecoverResult> {
      const member = assertTeamAuthority(authority, teamPolicy);
      const personProfileId = authority.context.personProfileId;
      await authority.revalidate();

      return storage.withNotebookLock(authority.notebookKey, async () => {
        await ensureInitializedLocked(authority);

        for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
          const { condition: indexCondition } = await pages.assertPageActiveWithCondition(authority);
          const obs = await storage.observeTeamManifest(authority);
          const currentManifest = validateTeamManifest(obs.value, authority);

          // 1. Exact idempotent retry check FIRST (ensures duplicate recovery appends EXACTLY ONCE!)
          const existing = findCommittedOperation(currentManifest, params.operationId);
          if (existing !== undefined) {
            if (existing.ledger.ownerProfileId !== personProfileId) {
              throw new NotebookError(
                "FORBIDDEN",
                "Recovery operation ID belongs to another user's editor ledger",
              );
            }
            const meta = existing.ledger.recoveryMetaByOpId?.[params.operationId];
            if (
              existing.receipt.editorId !== params.editorId ||
              existing.receipt.editorSeq !== params.editorSeq ||
              existing.receipt.epoch !== params.epoch ||
              existing.receipt.submitterProfileId !== personProfileId ||
              meta === undefined ||
              meta.historyId !== params.historyId ||
              meta.previewHash !== params.previewHash
            ) {
              throw new NotebookError(
                "HASH_MISMATCH",
                "Recovery operation ID was already committed with different parameters or preview hash",
                {
                  details: { operationId: params.operationId },
                },
              );
            }
            await authority.revalidate();
            return {
              status: "committed",
              receipt: existing.receipt,
              replayed: true,
              committedSeq: existing.receipt.revision,
              recoveredFromHistoryId: meta.historyId,
              recoveredByDisplayName: meta.recoveredByDisplayName,
              recoveredAtMs: meta.recoveredAtMs,
              historyCreatedAtMs: meta.historyCreatedAtMs,
              appendedBlockHash: meta.appendedBlockHash,
            };
          }

          // 2. Epoch check
          if (params.epoch !== currentManifest.epoch) {
            throw new NotebookError(
              "EPOCH_MISMATCH",
              `Team notebook epoch mismatch: expected ${currentManifest.epoch}, received ${params.epoch}`,
              {
                details: {
                  expectedEpoch: currentManifest.epoch,
                  receivedEpoch: params.epoch,
                },
              },
            );
          }

          // 3. Editor ownership & strict sequence discipline
          validateEditorOwnershipAndSequence(currentManifest, {
            editorId: params.editorId,
            editorSeq: params.editorSeq,
            personProfileId,
          });

          // 4. Verify target history entry & explicit previewHash confirmation
          const target = currentManifest.historyRoots.find(
            (entry) => entry.historyId === params.historyId,
          );
          if (!target) {
            throw new NotebookError("NOT_FOUND", "Requested Team history entry was not found");
          }
          if (target.contentHash !== params.previewHash) {
            throw new NotebookError(
              "HASH_MISMATCH",
              "Recovery previewHash does not match the selected history entry",
            );
          }

          const historicalText = await storage.readVerifiedTextChunks(authority, {
            chunks: target.chunks,
            expectedTextBytes: target.textBytes,
            expectedContentHash: target.contentHash,
          });

          // 5. Generate attributed non-destructive append block via isolated Yjs worker
          const nowMs = now();
          const serverTimeIso = new Date(nowMs).toISOString();
          const historyTimeIso = new Date(target.createdAtMs).toISOString();
          const prefix = currentManifest.textBytes > 0 ? "\n\n" : "";
          const appendedBlockText =
            `${prefix}--- Recovered by ${member.displayName}, ${serverTimeIso}, from ${historyTimeIso} ---\n` +
            `${historicalText}\n` +
            `--- End recovered block ---`;
          const appendedBlockHash = sha256Utf8Hex(appendedBlockText);

          const { baseCheckpoint, journalUpdates } = await loadAuthoritativeBinaryState(
            authority,
            currentManifest,
          );
          const built = await worker.buildRecoveryUpdate({
            baseCheckpoint,
            journalUpdates,
            appendedBlockText,
            maxTextBytes,
            maxCheckpointBytes,
            maxUpdateBytes,
          });

          const newlyStagedKeys: string[] = [];
          let unknownOutcome = false;

          try {
            const stagedUpdate = await storage.stageBinaryChunks(authority, {
              generation: `rec-${params.operationId}-${built.updateSha256.slice(0, 12)}`,
              kind: "team-update",
              bytes: built.updateBytes,
              createdAtMs: nowMs,
            });
            for (const c of stagedUpdate.chunks) {
              newlyStagedKeys.push(c.key);
              inFlightStagedKeys.add(c.key);
            }

            const nextCommittedSeq = currentManifest.committedSeq + 1;
            const nextManifestSeq = currentManifest.manifestSeq + 1;
            const receipt: CommittedReceipt = {
              notebookKey: authority.notebookKey,
              scope: "team",
              operationId: params.operationId,
              contentHash: built.updateSha256,
              editorId: params.editorId,
              editorSeq: params.editorSeq,
              epoch: currentManifest.epoch,
              revision: nextCommittedSeq,
              manifestSeq: nextManifestSeq,
              committedAtMs: nowMs,
              submitterProfileId: personProfileId,
            };

            const journalEntry: TeamJournalEntryRef = {
              seq: nextCommittedSeq,
              operationId: params.operationId,
              editorId: params.editorId,
              editorSeq: params.editorSeq,
              submitterProfileId: personProfileId,
              updateSha256: stagedUpdate.sha256,
              byteLength: stagedUpdate.byteLength,
              committedAtMs: nowMs,
              chunks: stagedUpdate.chunks,
              kind: "recovery",
              recoveredFromHistoryId: target.historyId,
            };

            // Preserve unsampled prior head + add deliberate "recovery" history entry
            const stampedHistoryRoots: StoredHistoryRoot[] = currentManifest.historyRoots.map(
              (root) => {
                if (
                  root.revision === currentManifest.committedSeq &&
                  root.supersededAtMs === undefined
                ) {
                  return { ...root, supersededAtMs: nowMs };
                }
                return root;
              },
            );
            const hasUnsampledPriorHead =
              currentManifest.committedSeq > 0 &&
              !stampedHistoryRoots.some((root) => root.revision === currentManifest.committedSeq);

            const prepended: StoredHistoryRoot[] = [];
            const stagedRecoveredText = await storage.stageTextChunks(authority, {
              generation: `hist-rec-${nextManifestSeq}-${params.operationId}`,
              kind: "history-text",
              text: built.afterText,
              createdAtMs: nowMs,
            });
            for (const c of stagedRecoveredText.chunks) {
              newlyStagedKeys.push(c.key);
              inFlightStagedKeys.add(c.key);
            }
            prepended.push({
              historyId: makeBoundedHistoryId(nextManifestSeq, params.operationId),
              revision: nextCommittedSeq,
              manifestSeq: nextManifestSeq,
              contentHash: stagedRecoveredText.contentHash,
              textBytes: stagedRecoveredText.textBytes,
              createdAtMs: nowMs,
              submitterProfileIds: [personProfileId],
              reason: "recovery",
              restoredFromHistoryId: target.historyId,
              chunks: stagedRecoveredText.chunks,
            });

            if (hasUnsampledPriorHead) {
              const stagedPrior = await storage.stageTextChunks(authority, {
                generation: `hist-prerec-${currentManifest.manifestSeq}-${currentManifest.committedSeq}`,
                kind: "history-text",
                text: built.beforeText,
                createdAtMs: currentManifest.updatedAtMs,
              });
              for (const c of stagedPrior.chunks) {
                newlyStagedKeys.push(c.key);
                inFlightStagedKeys.add(c.key);
              }
              prepended.push({
                historyId: makeBoundedHistoryId(
                  currentManifest.manifestSeq,
                  `seq${currentManifest.committedSeq}`,
                ),
                revision: currentManifest.committedSeq,
                manifestSeq: currentManifest.manifestSeq,
                contentHash: stagedPrior.contentHash,
                textBytes: stagedPrior.textBytes,
                createdAtMs: currentManifest.updatedAtMs,
                supersededAtMs: nowMs,
                submitterProfileIds:
                  currentManifest.pendingHistorySubmitters.length > 0
                    ? currentManifest.pendingHistorySubmitters
                    : [personProfileId],
                reason: "sampled",
                chunks: stagedPrior.chunks,
              });
            }

            const nextHistoryRoots = pruneHistoryRoots(
              [...prepended, ...stampedHistoryRoots],
              nowMs,
            );
            const recoveryMeta: TeamRecoveryOpMeta = {
              historyId: target.historyId,
              previewHash: params.previewHash,
              appendedBlockHash,
              recoveredByDisplayName: member.displayName,
              recoveredAtMs: nowMs,
              historyCreatedAtMs: target.createdAtMs,
            };
            const nextLedgers = updateTeamEditorLedgers(
              currentManifest.editorLedgers,
              receipt,
              maxRecentReceiptsPerEditor,
              recoveryMeta,
            );
            const nextUnreadBaselineSeq = resolveUnreadBaselineSeq(currentManifest);
            const recoveryContentChanged = built.afterContentHash !== currentManifest.contentHash;
            const nextAuthorHighWaterSeq = updateAuthorHighWaterSeq(
              currentManifest.authorHighWaterSeq,
              personProfileId,
              nextCommittedSeq,
              recoveryContentChanged,
            );

            const candidateBase: Omit<TeamNotebookManifest, "accountedBytes"> = {
              schemaVersion: 1,
              notebookKey: authority.notebookKey,
              scope: "team",
              epoch: currentManifest.epoch,
              manifestSeq: nextManifestSeq,
              committedSeq: nextCommittedSeq,
              checkpoint: currentManifest.checkpoint,
              journal: [...currentManifest.journal, journalEntry],
              textBytes: built.afterTextBytes,
              contentHash: built.afterContentHash,
              checkpointBytesEstimate: built.checkpointBytesLength,
              updatedAtMs: nowMs,
              createdAtMs: currentManifest.createdAtMs,
              lastHistorySampleAtMs: currentManifest.lastHistorySampleAtMs,
              pendingHistorySubmitters: [],
              historyRoots: nextHistoryRoots,
              editorLedgers: nextLedgers,
              clientIdOwners: currentManifest.clientIdOwners,
              authorHighWaterSeq: nextAuthorHighWaterSeq,
              unreadBaselineSeq: nextUnreadBaselineSeq,
            };

            const accountedBytes = computeTeamAccountedBytes(candidateBase);
            const usableBudgetBytes = storage.totalBudgetBytes - storage.budgetHeadroomBytes;
            if (accountedBytes > usableBudgetBytes) {
              for (const k of newlyStagedKeys) {
                inFlightStagedKeys.delete(k);
              }
              await safeCleanupCandidateKeys(authority, newlyStagedKeys, currentManifest, nowMs);
              throw new NotebookError(
                "BUDGET_EXCEEDED",
                `Team recovery exceeds usable notebook storage budget (${accountedBytes} bytes > ${usableBudgetBytes} bytes)`,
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

            const nextManifest: TeamNotebookManifest = {
              ...candidateBase,
              accountedBytes,
            };

            const oldKeys = [...collectManifestChunkMap(currentManifest).keys()];
            authority.assertCurrent();
            let publishResult;
            try {
              publishResult = await storage.compareAndPublishTeamManifest(
                authority,
                obs.comparison,
                nextManifest,
                [indexCondition],
              );
            } catch (err) {
              if (isUnknownStorageOutcomeError(err)) {
                unknownOutcome = true;
              }
              throw err;
            }

            if (publishResult.status === "conflict") {
              for (const k of newlyStagedKeys) {
                inFlightStagedKeys.delete(k);
              }
              try {
                await pages.assertPageActiveWithCondition(authority);
              } catch (err) {
                await storage.deleteUnreferencedChunks(authority, newlyStagedKeys);
                throw err;
              }
              if (publishResult.current.value === undefined) {
                await storage.deleteUnreferencedChunks(authority, newlyStagedKeys);
                throw new NotebookError("PAGE_DELETED", "This notebook page was deleted", {
                  details: { pageId: authority.pageId, deleted: true },
                });
              }
              const competing = validateTeamManifest(publishResult.current.value, authority);
              await safeCleanupCandidateKeys(authority, newlyStagedKeys, competing, now());
              continue;
            }

            for (const k of newlyStagedKeys) {
              inFlightStagedKeys.delete(k);
            }
            await safeCleanupCandidateKeys(authority, oldKeys, nextManifest, now());
            await authority.revalidate();

            return {
              status: "committed",
              receipt,
              replayed: false,
              committedSeq: nextCommittedSeq,
              recoveredFromHistoryId: target.historyId,
              recoveredByDisplayName: member.displayName,
              recoveredAtMs: nowMs,
              historyCreatedAtMs: target.createdAtMs,
              appendedBlockHash,
            };
          } finally {
            if (!unknownOutcome) {
              for (const k of newlyStagedKeys) {
                inFlightStagedKeys.delete(k);
              }
            }
          }
        }

        throw new NotebookError(
          "CONFLICT",
          "Team recovery experienced concurrent CAS contention; retry with the same operationId",
          { retryable: true },
        );
      });
    },

    async exportText(
      authority: NotebookAuthority,
      _params?: TeamExportParams,
    ): Promise<TeamExportResult> {
      assertTeamAuthority(authority, teamPolicy);
      await authority.revalidate();

      return storage.withNotebookLock(authority.notebookKey, async () => {
        const { manifest, pageTitle } = await ensureInitializedLocked(authority);
        let text: string;
        let textBytes: number;
        let contentHash: string;

        try {
          const { baseCheckpoint, journalUpdates } = await loadAuthoritativeBinaryState(
            authority,
            manifest,
          );
          const materialized = await worker.materializeText({
            baseCheckpoint,
            journalUpdates,
            maxTextBytes,
          });
          text = materialized.text;
          textBytes = materialized.textBytes;
          contentHash = materialized.contentHash;
        } catch (err) {
          const isWorkerCapacityError =
            err instanceof NotebookError &&
            (err.code === "SERVER_CAPACITY_EXCEEDED" || err.code === "WORKER_TIMEOUT");
          if (!isWorkerCapacityError) {
            throw err;
          }
          // Bounded fallback: if a verified history snapshot matches the current committed head,
          // export its hash-verified UTF-8 text without requiring full CRDT reconstruction.
          const currentHistory = manifest.historyRoots.find(
            (root) =>
              root.revision === manifest.committedSeq &&
              root.contentHash === manifest.contentHash &&
              root.textBytes === manifest.textBytes,
          );
          if (!currentHistory) {
            throw err;
          }
          text = await storage.readVerifiedTextChunks(authority, {
            chunks: currentHistory.chunks,
            expectedTextBytes: currentHistory.textBytes,
            expectedContentHash: currentHistory.contentHash,
          });
          textBytes = currentHistory.textBytes;
          contentHash = currentHistory.contentHash;
        }

        await authority.revalidate();
        const exportedAtMs = now();
        const prefix =
          authority.pageId === DEFAULT_PAGE_ID && (!pageTitle || pageTitle === "Team Main")
            ? "team-notebook"
            : sanitizeExportFilenameSlug(pageTitle, `team-notebook-${authority.pageId}`);
        const result: TeamExportResult = {
          notebookKey: manifest.notebookKey,
          epoch: manifest.epoch,
          committedSeq: manifest.committedSeq,
          contentHash,
          filename: `${prefix}-seq-${manifest.committedSeq}.txt`,
          mimeType: "text/plain; charset=utf-8",
          textEncoding: TEXT_WIRE_ENCODING,
          textBase64: encodeUtf8TextBase64(text),
          textBytes,
          exportedAtMs,
        };
        assertSerializedRpcValueWithinBudget(result, "notebook.team.export result");
        return result;
      });
    },

    async getInks(
      authority: NotebookAuthority,
      _params?: TeamInksGetParams,
    ): Promise<TeamInksGetResult> {
      const member = assertTeamAuthority(authority, teamPolicy);
      await authority.revalidate();
      const record = validateTeamInkPreferencesRecord(
        await storage.lookupTeamInkPreferences(authority),
        authority,
      );
      await authority.revalidate();
      return buildTeamInksResult(authority, member, teamPolicy, record);
    },

    async setMyInk(
      authority: NotebookAuthority,
      params: TeamInksSetParams,
    ): Promise<TeamInksSetResult> {
      const member = assertTeamAuthority(authority, teamPolicy);
      if (!isValidInk(params.ink)) {
        throw new NotebookError(
          "INVALID_REQUEST",
          `ink must be one of: ${TEAM_INK_VALUES.join(", ")}`,
        );
      }
      await authority.revalidate();

      const callerProfileId = authority.context.personProfileId;
      const lockKey = `${authority.rootNotebookKey}:inks`;
      return storage.withNotebookLock(lockKey, async () => {
        for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
          const obs = await storage.observeTeamInkPreferences(authority);
          const current = validateTeamInkPreferencesRecord(obs.value, authority);
          const currentInk: Ink =
            current !== undefined && Object.hasOwn(current.inksByProfileId, callerProfileId)
              ? (current.inksByProfileId[callerProfileId] ?? "default")
              : "default";

          if (current !== undefined && currentInk === params.ink) {
            await authority.revalidate();
            return buildTeamInksResult(authority, member, teamPolicy, current);
          }

          const nextInksByProfileId: Record<string, Ink> = {};
          if (current !== undefined) {
            for (const [profileId, ink] of Object.entries(current.inksByProfileId)) {
              if (isValidInk(ink)) {
                nextInksByProfileId[profileId] = ink;
              }
            }
          }
          nextInksByProfileId[callerProfileId] = params.ink;

          const candidate: TeamInkPreferencesRecord = {
            schemaVersion: 1,
            rootNotebookKey: authority.rootNotebookKey,
            inksByProfileId: nextInksByProfileId,
            updatedAtMs: now(),
          };

          authority.assertCurrent();
          const publish = await storage.compareAndPublishTeamInkPreferences(
            authority,
            obs.comparison,
            candidate,
          );
          if (publish.status === "applied" || publish.status === "unchanged") {
            await authority.revalidate();
            return buildTeamInksResult(authority, member, teamPolicy, candidate);
          }
          if (publish.status === "conflict") {
            continue;
          }
        }

        throw new NotebookError(
          "CONFLICT",
          "Team ink preference update experienced concurrent CAS contention; retry shortly",
          { retryable: true },
        );
      });
    },

    async readPageForAgent(authority: NotebookAuthority): Promise<TeamAgentReadPageResult> {
      assertTeamAgentAuthority(authority, agentAccess);

      return storage.withNotebookLock(authority.notebookKey, async () => {
        authority.assertCurrent();
        const existing = await storage.lookupTeamManifest(authority);
        if (existing === undefined) {
          return {
            notebookKey: authority.notebookKey,
            pageId: authority.pageId,
            epoch: INITIAL_NOTEBOOK_EPOCH,
            committedSeq: 0,
            text: "",
            textBytes: 0,
            contentHash: sha256Utf8Hex(""),
            updatedAtMs: 0,
          };
        }

        const manifest = validateTeamManifest(existing, authority);
        let text: string;
        let textBytes: number;
        let contentHash: string;

        try {
          const { baseCheckpoint, journalUpdates } = await loadAuthoritativeBinaryState(
            authority,
            manifest,
          );
          const materialized = await worker.materializeText({
            baseCheckpoint,
            journalUpdates,
            maxTextBytes,
          });
          text = materialized.text;
          textBytes = materialized.textBytes;
          contentHash = materialized.contentHash;
        } catch (err) {
          const isWorkerCapacityError =
            err instanceof NotebookError &&
            (err.code === "SERVER_CAPACITY_EXCEEDED" || err.code === "WORKER_TIMEOUT");
          if (!isWorkerCapacityError) {
            throw err;
          }
          const currentHistory = manifest.historyRoots.find(
            (root) =>
              root.revision === manifest.committedSeq &&
              root.contentHash === manifest.contentHash &&
              root.textBytes === manifest.textBytes,
          );
          if (!currentHistory) {
            throw err;
          }
          text = await storage.readVerifiedTextChunks(authority, {
            chunks: currentHistory.chunks,
            expectedTextBytes: currentHistory.textBytes,
            expectedContentHash: currentHistory.contentHash,
          });
          textBytes = currentHistory.textBytes;
          contentHash = currentHistory.contentHash;
        }

        authority.assertCurrent();
        return {
          notebookKey: manifest.notebookKey,
          pageId: authority.pageId,
          epoch: manifest.epoch,
          committedSeq: manifest.committedSeq,
          text,
          textBytes,
          contentHash,
          updatedAtMs: manifest.updatedAtMs,
        };
      });
    },

    async appendForAgent(
      authority: NotebookAuthority,
      params: TeamAgentAppendParams,
    ): Promise<TeamAgentAppendResult> {
      const agentActorId = assertTeamAgentAuthority(authority, agentAccess);
      const assertAgentPageActive = (auth: NotebookAuthority) =>
        pages.assertTeamPageActiveWithConditionForAgent(auth);

      // Ensure Team page index exists before acquiring per-page lock (no nested lock acquisition).
      await pages.ensureTeamPageIndexInitializedForAgent(authority);

      return storage.withNotebookLock(authority.notebookKey, async () => {
        await ensureInitializedLocked(authority, assertAgentPageActive);

        for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
          const { condition: indexCondition } = await assertAgentPageActive(authority);
          const obs = await storage.observeTeamManifest(authority);
          const currentManifest = validateTeamManifest(obs.value, authority);

          const existing = findCommittedOperation(currentManifest, params.operationId);
          if (existing !== undefined) {
            if (existing.ledger.ownerProfileId !== agentActorId) {
              throw new NotebookError(
                "FORBIDDEN",
                "Operation ID belongs to another user's editor ledger",
              );
            }
            authority.assertCurrent();
            return {
              status: "committed",
              replayed: true,
              pageId: authority.pageId,
              notebookKey: authority.notebookKey,
              epoch: existing.receipt.epoch,
              committedSeq: existing.receipt.revision,
              manifestSeq: existing.receipt.manifestSeq,
              operationId: params.operationId,
              committedAtMs: existing.receipt.committedAtMs,
              attribution: params.attributionLabel,
            };
          }

          const nowMs = now();
          const prefix = currentManifest.textBytes > 0 ? "\n\n" : "";
          const timestampIso = new Date(nowMs).toISOString();
          const appendedBlockText = `${prefix}--- Added by ${params.attributionLabel} (${timestampIso}) ---\n${params.trimmedText}`;

          const { baseCheckpoint, journalUpdates } = await loadAuthoritativeBinaryState(
            authority,
            currentManifest,
          );
          const built = await worker.buildRecoveryUpdate({
            baseCheckpoint,
            journalUpdates,
            appendedBlockText,
            maxTextBytes,
            maxCheckpointBytes,
            maxUpdateBytes,
          });

          const newlyStagedKeys: string[] = [];
          let unknownOutcome = false;

          try {
            const stagedUpdate = await storage.stageBinaryChunks(authority, {
              generation: `agent-${params.operationId}-${built.updateSha256.slice(0, 12)}`,
              kind: "team-update",
              bytes: built.updateBytes,
              createdAtMs: nowMs,
            });
            for (const c of stagedUpdate.chunks) {
              newlyStagedKeys.push(c.key);
              inFlightStagedKeys.add(c.key);
            }

            const prevAgentLedger = Object.hasOwn(
              currentManifest.editorLedgers,
              agentActorId,
            )
              ? currentManifest.editorLedgers[agentActorId]
              : undefined;
            const editorSeq = (prevAgentLedger?.lastAckSeq ?? 0) + 1;
            const nextCommittedSeq = currentManifest.committedSeq + 1;
            const nextManifestSeq = currentManifest.manifestSeq + 1;

            const receipt: CommittedReceipt = {
              notebookKey: authority.notebookKey,
              scope: "team",
              operationId: params.operationId,
              contentHash: built.updateSha256,
              editorId: agentActorId,
              editorSeq,
              epoch: currentManifest.epoch,
              revision: nextCommittedSeq,
              manifestSeq: nextManifestSeq,
              committedAtMs: nowMs,
              submitterProfileId: agentActorId,
            };

            const journalEntry: TeamJournalEntryRef = {
              seq: nextCommittedSeq,
              operationId: params.operationId,
              editorId: agentActorId,
              editorSeq,
              submitterProfileId: agentActorId,
              updateSha256: stagedUpdate.sha256,
              byteLength: stagedUpdate.byteLength,
              committedAtMs: nowMs,
              chunks: stagedUpdate.chunks,
              kind: "edit",
            };

            const stampedHistoryRoots: StoredHistoryRoot[] = currentManifest.historyRoots.map(
              (root) => {
                if (
                  root.revision === currentManifest.committedSeq &&
                  root.supersededAtMs === undefined
                ) {
                  return { ...root, supersededAtMs: nowMs };
                }
                return root;
              },
            );
            const hasUnsampledPriorHead =
              currentManifest.committedSeq > 0 &&
              !stampedHistoryRoots.some((root) => root.revision === currentManifest.committedSeq);

            const prepended: StoredHistoryRoot[] = [];
            const stagedAfterText = await storage.stageTextChunks(authority, {
              generation: `hist-agent-${nextManifestSeq}-${params.operationId}`,
              kind: "history-text",
              text: built.afterText,
              createdAtMs: nowMs,
            });
            for (const c of stagedAfterText.chunks) {
              newlyStagedKeys.push(c.key);
              inFlightStagedKeys.add(c.key);
            }
            prepended.push({
              historyId: makeBoundedHistoryId(nextManifestSeq, params.operationId),
              revision: nextCommittedSeq,
              manifestSeq: nextManifestSeq,
              contentHash: stagedAfterText.contentHash,
              textBytes: stagedAfterText.textBytes,
              createdAtMs: nowMs,
              submitterProfileIds: [agentActorId],
              reason: "sampled",
              chunks: stagedAfterText.chunks,
            });

            if (hasUnsampledPriorHead) {
              const stagedPrior = await storage.stageTextChunks(authority, {
                generation: `hist-preagent-${currentManifest.manifestSeq}-${currentManifest.committedSeq}`,
                kind: "history-text",
                text: built.beforeText,
                createdAtMs: currentManifest.updatedAtMs,
              });
              for (const c of stagedPrior.chunks) {
                newlyStagedKeys.push(c.key);
                inFlightStagedKeys.add(c.key);
              }
              prepended.push({
                historyId: makeBoundedHistoryId(
                  currentManifest.manifestSeq,
                  `seq${currentManifest.committedSeq}`,
                ),
                revision: currentManifest.committedSeq,
                manifestSeq: currentManifest.manifestSeq,
                contentHash: stagedPrior.contentHash,
                textBytes: stagedPrior.textBytes,
                createdAtMs: currentManifest.updatedAtMs,
                supersededAtMs: nowMs,
                submitterProfileIds:
                  currentManifest.pendingHistorySubmitters.length > 0
                    ? currentManifest.pendingHistorySubmitters
                    : [agentActorId],
                reason: "sampled",
                chunks: stagedPrior.chunks,
              });
            }

            const nextHistoryRoots = pruneHistoryRoots(
              [...prepended, ...stampedHistoryRoots],
              nowMs,
            );
            const nextLedgers = updateTeamEditorLedgers(
              currentManifest.editorLedgers,
              receipt,
              maxRecentReceiptsPerEditor,
            );
            const nextUnreadBaselineSeq = resolveUnreadBaselineSeq(currentManifest);
            const contentChanged = built.afterContentHash !== currentManifest.contentHash;
            const nextAuthorHighWaterSeq = updateAuthorHighWaterSeq(
              currentManifest.authorHighWaterSeq,
              agentActorId,
              nextCommittedSeq,
              contentChanged,
            );

            const candidateBase: Omit<TeamNotebookManifest, "accountedBytes"> = {
              schemaVersion: 1,
              notebookKey: authority.notebookKey,
              scope: "team",
              epoch: currentManifest.epoch,
              manifestSeq: nextManifestSeq,
              committedSeq: nextCommittedSeq,
              checkpoint: currentManifest.checkpoint,
              journal: [...currentManifest.journal, journalEntry],
              textBytes: built.afterTextBytes,
              contentHash: built.afterContentHash,
              checkpointBytesEstimate: built.checkpointBytesLength,
              updatedAtMs: nowMs,
              createdAtMs: currentManifest.createdAtMs,
              lastHistorySampleAtMs: nowMs,
              pendingHistorySubmitters: [],
              historyRoots: nextHistoryRoots,
              editorLedgers: nextLedgers,
              clientIdOwners: currentManifest.clientIdOwners,
              authorHighWaterSeq: nextAuthorHighWaterSeq,
              unreadBaselineSeq: nextUnreadBaselineSeq,
            };

            const accountedBytes = computeTeamAccountedBytes(candidateBase);
            const usableBudgetBytes = storage.totalBudgetBytes - storage.budgetHeadroomBytes;
            if (accountedBytes > usableBudgetBytes) {
              for (const k of newlyStagedKeys) {
                inFlightStagedKeys.delete(k);
              }
              await safeCleanupCandidateKeys(authority, newlyStagedKeys, currentManifest, nowMs);
              throw new NotebookError(
                "BUDGET_EXCEEDED",
                `Team append exceeds usable notebook storage budget (${accountedBytes} bytes > ${usableBudgetBytes} bytes)`,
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

            const nextManifest: TeamNotebookManifest = {
              ...candidateBase,
              accountedBytes,
            };

            const oldKeys = [...collectManifestChunkMap(currentManifest).keys()];
            authority.assertCurrent();
            let publishResult;
            try {
              publishResult = await storage.compareAndPublishTeamManifest(
                authority,
                obs.comparison,
                nextManifest,
                [indexCondition],
              );
            } catch (err) {
              if (isUnknownStorageOutcomeError(err)) {
                unknownOutcome = true;
              }
              throw err;
            }

            if (publishResult.status === "conflict") {
              for (const k of newlyStagedKeys) {
                inFlightStagedKeys.delete(k);
              }
              try {
                await assertAgentPageActive(authority);
              } catch (err) {
                await storage.deleteUnreferencedChunks(authority, newlyStagedKeys);
                throw err;
              }
              if (publishResult.current.value === undefined) {
                await storage.deleteUnreferencedChunks(authority, newlyStagedKeys);
                throw new NotebookError("PAGE_DELETED", "This notebook page was deleted", {
                  details: { pageId: authority.pageId, deleted: true },
                });
              }
              const competing = validateTeamManifest(publishResult.current.value, authority);
              await safeCleanupCandidateKeys(authority, newlyStagedKeys, competing, now());
              continue;
            }

            for (const k of newlyStagedKeys) {
              inFlightStagedKeys.delete(k);
            }
            await safeCleanupCandidateKeys(authority, oldKeys, nextManifest, now());

            if (shouldCompact(nextManifest)) {
              try {
                await compactLocked(authority, assertAgentPageActive);
              } catch {
                // Append is already durably committed; compaction will retry later.
              }
            }

            authority.assertCurrent();
            return {
              status: "committed",
              replayed: false,
              pageId: authority.pageId,
              notebookKey: authority.notebookKey,
              epoch: currentManifest.epoch,
              committedSeq: nextCommittedSeq,
              manifestSeq: nextManifestSeq,
              operationId: params.operationId,
              committedAtMs: nowMs,
              attribution: params.attributionLabel,
              textBytes: built.afterTextBytes,
              contentHash: built.afterContentHash,
            };
          } finally {
            if (!unknownOutcome) {
              for (const k of newlyStagedKeys) {
                inFlightStagedKeys.delete(k);
              }
            }
          }
        }

        throw new NotebookError(
          "CONFLICT",
          "Team append experienced concurrent CAS contention; retry with the same operationId",
          { retryable: true },
        );
      });
    },

    async compactNow(
      authority: NotebookAuthority,
    ): Promise<{ compacted: boolean; checkpointSeq: number; manifestSeq: number }> {
      assertTeamAuthority(authority, teamPolicy);
      await authority.revalidate();
      return storage.withNotebookLock(authority.notebookKey, () => compactLocked(authority));
    },

    async reconcileOrphans(authority: NotebookAuthority): Promise<number> {
      assertTeamAuthority(authority, teamPolicy);
      await authority.revalidate();
      return storage.withNotebookLock(authority.notebookKey, async () => {
        const { manifest } = await ensureInitializedLocked(authority);
        const allKeys = await storage.listNotebookChunkKeys(authority, 10_000);
        return safeCleanupCandidateKeys(authority, allKeys, manifest, now());
      });
    },

    purgePageState(notebookKey: string): void {
      for (const [id, entry] of [...activePinnedReads.entries()]) {
        if (entry.manifest.notebookKey === notebookKey) {
          activePinnedReads.delete(id);
        }
      }
      presence.purgeNotebook(notebookKey);
    },

    async dispose(): Promise<void> {
      activePinnedReads.clear();
      inFlightReadChunkCounts.clear();
      if (ownsWorker) {
        await worker.dispose();
      }
    },
  };
}
