import { createHash } from "node:crypto";

export type NotebookErrorShape = {
  code: string;
  message: string;
  details?: unknown;
  retryable?: boolean;
  retryAfterMs?: number;
};

export const NOTEBOOK_PLUGIN_ID = "openclaw-notebook";
export const TEAM_NOTEBOOK_KEY = "team:default";
export const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const AGENT_DISPLAY_NAME_MAX_LENGTH = 64;
export const INITIAL_NOTEBOOK_EPOCH = 1;

/** Limits from the approved design and global constraints. */
export const NOTEBOOK_TEXT_MAX_BYTES = 256 * 1024; // 256 KiB UTF-8
export const NOTEBOOK_TEAM_CHECKPOINT_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB
export const NOTEBOOK_TEAM_UPDATE_MAX_BYTES = 256 * 1024; // 256 KiB decoded update
export const NOTEBOOK_CHECKPOINT_CHUNK_MAX_BYTES = 256 * 1024; // 256 KiB chunk
export const NOTEBOOK_TOTAL_BUDGET_BYTES = 64 * 1024 * 1024; // 64 MiB per notebook
export const NOTEBOOK_BUDGET_HEADROOM_BYTES = 2 * 1024 * 1024; // Reserved headroom
export const KEYED_STORE_VALUE_MAX_BYTES = 1024 * 1024; // 1 MiB UTF-8 JSON per value
export const RPC_ENVELOPE_HEADROOM_BYTES = 16 * 1024; // 16 KiB headroom for Gateway JSON-RPC framing
export const RPC_MAX_SERIALIZED_JSON_BYTES =
  KEYED_STORE_VALUE_MAX_BYTES - RPC_ENVELOPE_HEADROOM_BYTES; // 1,032,192 B < 1 MiB

export const TEXT_WIRE_ENCODING = "utf8-base64" as const;
export type TextWireEncoding = typeof TEXT_WIRE_ENCODING;

/** History policy limits. */
export const HISTORY_SAMPLE_INTERVAL_MS = 60_000;
export const HISTORY_MAX_PREVIOUS_ENTRIES = 50;
export const HISTORY_RETENTION_DAYS = 30;
export const HISTORY_RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** Team CRDT, pull paging, worker, and presence limits. */
export const TEAM_TEXT_ROOT_NAME = "content";
export const TEAM_INK_VALUES = ["default", "sky", "sage", "lavender", "amber"] as const;
export type Ink = (typeof TEAM_INK_VALUES)[number];
export const TEAM_INK_ATTR_KEY = "inkAuthor" as const;
export const TEAM_AUTHOR_KEY_PATTERN = /^tm_[0-9a-f]{16}$/;
export const TEAM_PULL_MAX_UPDATES_PER_PAGE = 32;
export const TEAM_PULL_MAX_PAGE_SERIALIZED_BYTES = 512 * 1024; // 512 KiB <= 1 MiB JSON cap
export const TEAM_PULL_MIN_PAGE_SERIALIZED_BYTES = 2 * 1024;
export const TEAM_PINNED_READ_TTL_MS = 60_000;
export const TEAM_PINNED_READ_MAX_ACTIVE_PER_USER = 8;
export const TEAM_PINNED_READ_MAX_ACTIVE_TOTAL = 32;
export const TEAM_PRESENCE_LEASE_TTL_MS = 30_000;
export const TEAM_PRESENCE_HEARTBEAT_TARGET_MS = 10_000;
export const TEAM_PRESENCE_MAX_INSTANCES_PER_USER = 8;
export const TEAM_PRESENCE_MAX_TOTAL_INSTANCES = 32;
export const TEAM_PRESENCE_MAX_ANCHOR_BYTES = 1024;
export const TEAM_WORKER_DEFAULT_DEADLINE_MS = 10_000;
export const TEAM_WORKER_MAX_OLD_GENERATION_MB = 512;
export const TEAM_WORKER_MAX_YOUNG_GENERATION_MB = 64;
export const TEAM_MAX_STRUCTS_PER_UPDATE = 10_000;
export const TEAM_MAX_DELETE_SET_CLIENTS = 2_048;
export const TEAM_MAX_DELETE_RANGES_PER_UPDATE = 10_000;
export const TEAM_COMPACTION_JOURNAL_THRESHOLD = 64;
export const TEAM_COMPACTION_JOURNAL_BYTES_THRESHOLD = 512 * 1024;
export const TEAM_MAX_RECENT_RECEIPTS_PER_EDITOR = 32;
export const TEAM_MAX_TRACKED_EDITORS = 64;
export const TEAM_MAX_CLIENT_ID_OWNERS = 256;

/** Bounded identifier and page limits. */
export const MAX_IDENTIFIER_LENGTH = 128;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const DEFAULT_PAGE_ID = "default";
export const DEFAULT_PRIVATE_PAGE_TITLE = "Main";
export const DEFAULT_TEAM_PAGE_TITLE = "Team Main";
export const PAGE_TITLE_MAX_LENGTH = 80;
export const PAGE_TITLE_MAX_BYTES = 240;
export const MAX_ACTIVE_PAGES_PER_SCOPE = 100;
export const MAX_DELETED_TOMBSTONES_PER_SCOPE = 500;
export const MAX_RECENT_PAGE_OPS = 64;
export const PAGE_ID_PATTERN = /^(?:default|[A-Za-z0-9][A-Za-z0-9_-]{0,63})$/;

export const DEFAULT_TEAM_MEMBERS: readonly TeamMemberPolicy[] = Object.freeze([]);

export const NOTEBOOK_RPC_METHODS = {
  sessionOpen: "notebook.session.open",
  privatePagesList: "notebook.private.pages.list",
  privatePagesCreate: "notebook.private.pages.create",
  privatePagesRename: "notebook.private.pages.rename",
  privatePagesDelete: "notebook.private.pages.delete",
  privateGet: "notebook.private.get",
  privateSave: "notebook.private.save",
  privateHistoryList: "notebook.private.history.list",
  privateHistoryGet: "notebook.private.history.get",
  privateRestore: "notebook.private.restore",
  privateExport: "notebook.private.export",
  teamPagesList: "notebook.team.pages.list",
  teamPagesCreate: "notebook.team.pages.create",
  teamPagesRename: "notebook.team.pages.rename",
  teamPagesDelete: "notebook.team.pages.delete",
  teamOpen: "notebook.team.open",
  teamPull: "notebook.team.pull",
  teamPush: "notebook.team.push",
  teamPresenceHeartbeat: "notebook.team.presence.heartbeat",
  teamPresenceLeave: "notebook.team.presence.leave",
  teamHistoryList: "notebook.team.history.list",
  teamHistoryGet: "notebook.team.history.get",
  teamRecover: "notebook.team.recover",
  teamExport: "notebook.team.export",
  teamInksGet: "notebook.team.inks.get",
  teamInksSet: "notebook.team.inks.set",
  unreadStatus: "notebook.unread.status",
  unreadSeen: "notebook.unread.seen",
  unreadConfigure: "notebook.unread.configure",
} as const;

export type NotebookScope = "private" | "team";
export type RequiredOperatorScope = "operator.read" | "operator.write";

export type TeamMemberPolicy = Readonly<{
  profileId: string;
  displayName: string;
  color: string;
}>;

export type NotebookAgentAccessConfig = Readonly<{
  enabled: boolean;
  agentId?: string;
  displayName?: string;
  allowedPageIds?: readonly string[];
}>;

export type NotebookPluginConfig = Readonly<{
  teamMembers?: readonly TeamMemberPolicy[];
  agentAccess: NotebookAgentAccessConfig;
}>;

export type ParsedPluginConfig = NotebookPluginConfig;

/**
 * RequestContext is supplied exclusively by host authority (getGatewayRequestAuthorityV1)
 * and server-owned policy, never from wire request payloads.
 */
export type RequestContext = Readonly<{
  personProfileId: string;
  attributionProfileId?: string;
  scopes: readonly string[];
  clientIp?: string;
  requiredGrantPluginId?: string;
  displayName?: string;
  color?: string;
}>;

export type CommittedReceipt = Readonly<{
  notebookKey: string;
  scope: NotebookScope;
  operationId: string;
  contentHash: string;
  editorId: string;
  editorSeq: number;
  epoch: number;
  revision: number;
  manifestSeq: number;
  committedAtMs: number;
  submitterProfileId: string;
}>;

export type HistoryEntryReason = "sampled" | "restore" | "recovery";

export type HistoryEntrySummary = Readonly<{
  historyId: string;
  revision: number;
  manifestSeq: number;
  contentHash: string;
  textBytes: number;
  createdAtMs: number;
  submitterProfileIds: readonly string[];
  reason: HistoryEntryReason;
  restoredFromHistoryId?: string;
}>;

export type NotebookPageMeta = Readonly<{
  pageId: string;
  title: string;
  createdAtMs: number;
  updatedAtMs: number;
  createdByProfileId: string;
  updatedByProfileId: string;
  isDefault?: boolean;
}>;

export type PagesListParams = Readonly<{
  notebookId?: string;
}>;

export type PagesListResult = Readonly<{
  rootNotebookKey: string;
  scope: NotebookScope;
  indexSeq: number;
  updatedAtMs: number;
  pages: readonly NotebookPageMeta[];
}>;

export type PagesCreateParams = Readonly<{
  notebookId?: string;
  title: string;
  operationId?: string;
}>;

export type PagesCreateResult = Readonly<{
  rootNotebookKey: string;
  scope: NotebookScope;
  indexSeq: number;
  page: NotebookPageMeta;
  pages: readonly NotebookPageMeta[];
  replayed: boolean;
}>;

export type PagesRenameParams = Readonly<{
  notebookId?: string;
  pageId: string;
  title: string;
  operationId?: string;
}>;

export type PagesRenameResult = Readonly<{
  rootNotebookKey: string;
  scope: NotebookScope;
  indexSeq: number;
  page: NotebookPageMeta;
  pages: readonly NotebookPageMeta[];
  replayed: boolean;
}>;

export type PagesDeleteParams = Readonly<{
  notebookId?: string;
  pageId: string;
  confirm: true;
  operationId?: string;
}>;

export type PagesDeleteResult = Readonly<{
  rootNotebookKey: string;
  scope: NotebookScope;
  indexSeq: number;
  deletedPageId: string;
  deleted: true;
  pages: readonly NotebookPageMeta[];
  replayed: boolean;
}>;

export type PrivateGetParams = Readonly<{
  notebookId?: string;
  pageId?: string;
}>;

export type PrivateGetResult = Readonly<{
  notebookKey: string;
  scope: "private";
  epoch: number;
  revision: number;
  manifestSeq: number;
  textEncoding: TextWireEncoding;
  textBase64: string;
  textBytes: number;
  contentHash: string;
  updatedAtMs: number;
  created: boolean;
}>;

export type PrivateSaveParams = Readonly<
  {
    notebookId?: string;
    pageId?: string;
    epoch: number;
    baseRevision: number;
    contentHash: string;
    operationId: string;
    editorId: string;
    editorSeq: number;
  } & (
    | {
        text: string;
        textBase64?: undefined;
        textEncoding?: undefined;
      }
    | {
        text?: undefined;
        textEncoding: TextWireEncoding;
        textBase64: string;
      }
  )
>;

export type PrivateConflictSnapshot = Readonly<{
  notebookKey: string;
  epoch: number;
  currentRevision: number;
  currentManifestSeq: number;
  currentContentHash: string;
  textEncoding: TextWireEncoding;
  currentTextBase64: string;
  currentTextBytes: number;
  updatedAtMs: number;
}>;

export type PrivateSaveResult =
  | Readonly<{
      status: "committed";
      receipt: CommittedReceipt;
      replayed: boolean;
    }>
  | Readonly<{
      status: "conflict";
      conflict: PrivateConflictSnapshot;
    }>;

export type PrivateHistoryListParams = Readonly<{
  notebookId?: string;
  pageId?: string;
  limit?: number;
}>;

export type PrivateHistoryListResult = Readonly<{
  notebookKey: string;
  epoch: number;
  currentRevision: number;
  entries: readonly HistoryEntrySummary[];
  retentionPolicy: Readonly<{
    maxPreviousEntries: number;
    retentionDays: number;
    sampleIntervalMs: number;
  }>;
}>;

export type PrivateHistoryGetParams = Readonly<{
  notebookId?: string;
  pageId?: string;
  historyId: string;
}>;

export type PrivateHistoryGetResult = Readonly<{
  notebookKey: string;
  epoch: number;
  entry: HistoryEntrySummary;
  textEncoding: TextWireEncoding;
  textBase64: string;
  textBytes: number;
  contentHash: string;
}>;

export type PrivateRestoreParams = Readonly<{
  notebookId?: string;
  pageId?: string;
  epoch: number;
  baseRevision: number;
  historyId: string;
  expectedPreviewHash: string;
  operationId: string;
  editorId: string;
  editorSeq: number;
}>;

export type PrivateRestoreResult =
  | Readonly<{
      status: "committed";
      receipt: CommittedReceipt;
      replayed: boolean;
      restoredFromHistoryId: string;
    }>
  | Readonly<{
      status: "conflict";
      conflict: PrivateConflictSnapshot;
    }>;

export type PrivateExportParams = Readonly<{
  notebookId?: string;
  pageId?: string;
}>;

export type PrivateExportResult = Readonly<{
  notebookKey: string;
  epoch: number;
  revision: number;
  contentHash: string;
  filename: string;
  mimeType: "text/plain; charset=utf-8";
  textEncoding: TextWireEncoding;
  textBase64: string;
  textBytes: number;
  exportedAtMs: number;
}>;

export type SessionOpenResult = Readonly<{
  personProfileId: string;
  privateNotebookKey: string;
  team: Readonly<{
    authorized: boolean;
    implemented: boolean;
    notebookKey?: string;
    displayName?: string;
    color?: string;
  }>;
}>;

export type TeamBudgetSnapshot = Readonly<{
  accountedBytes: number;
  totalBudgetBytes: number;
  budgetHeadroomBytes: number;
  usableBudgetBytes: number;
  checkpointBytes: number;
  maxCheckpointBytes: number;
  textBytes: number;
  maxTextBytes: number;
}>;

export type TeamPresenceSelection = Readonly<{
  anchorBase64: string;
  headBase64: string;
}>;

export type SanitizedTeamPresence = Readonly<{
  instanceId: string;
  awarenessClientId: number;
  epoch: number;
  leaseSeq: number;
  displayName: string;
  color: string;
  authorKey?: string;
  isSelf: boolean;
  selection: TeamPresenceSelection | null;
  updatedAtMs: number;
  expiresAtMs: number;
}>;

export type TeamOpenParams = Readonly<{
  notebookId?: string;
  pageId?: string;
}>;

export type TeamOpenResult = Readonly<{
  notebookKey: string;
  scope: "team";
  epoch: number;
  manifestSeq: number;
  committedSeq: number;
  checkpointSeq: number;
  textBytes: number;
  contentHash: string;
  updatedAtMs: number;
  created: boolean;
  member: Readonly<{
    displayName: string;
    color: string;
    authorKey?: string;
  }>;
  budget: TeamBudgetSnapshot;
}>;

export type TeamPullCursor = Readonly<{
  mode: "checkpoint" | "updates";
  nextPartIndex?: number;
  afterSeq?: number;
}>;

export type TeamPullParams = Readonly<{
  notebookId?: string;
  pageId?: string;
  epoch?: number;
  sinceSeq?: number;
  pinnedGeneration?: string;
  cursor?: TeamPullCursor;
  maxPageBytes?: number;
}>;

export type TeamPullCheckpointPart = Readonly<{
  partIndex: number;
  partByteLength: number;
  partSha256: string;
  dataBase64: string;
}>;

export type TeamPullCheckpointPage = Readonly<{
  checkpointSeq: number;
  totalByteLength: number;
  totalSha256: string;
  partCount: number;
  parts: readonly TeamPullCheckpointPart[];
}>;

export type TeamPullUpdateItem = Readonly<{
  seq: number;
  operationId: string;
  updateSha256: string;
  byteLength: number;
  dataBase64: string;
  committedAtMs: number;
  submitterProfileId: string;
  submitterDisplayName: string;
  kind: "edit" | "recovery";
  recoveredFromHistoryId?: string;
}>;

export type TeamPullResult = Readonly<{
  notebookKey: string;
  scope: "team";
  epoch: number;
  pinnedGeneration: string;
  pinnedExpiresAtMs: number;
  manifestSeq: number;
  committedSeq: number;
  checkpointSeq: number;
  mode: "checkpoint" | "updates" | "up_to_date";
  checkpointPage?: TeamPullCheckpointPage;
  updates?: readonly TeamPullUpdateItem[];
  hasMore: boolean;
  nextCursor?: TeamPullCursor;
  presence: readonly SanitizedTeamPresence[];
  serverTimeMs: number;
  budget: TeamBudgetSnapshot;
}>;

export type TeamPushParams = Readonly<{
  notebookId?: string;
  pageId?: string;
  epoch: number;
  operationId: string;
  editorId: string;
  editorSeq: number;
  updateBase64: string;
  updateSha256: string;
  clientId?: number;
}>;

export type TeamPushResult = Readonly<{
  status: "committed";
  receipt: CommittedReceipt;
  replayed: boolean;
  committedSeq: number;
  checkpointSeq: number;
  compacted: boolean;
  budget: TeamBudgetSnapshot;
}>;

export type TeamPresenceHeartbeatParams = Readonly<{
  notebookId?: string;
  pageId?: string;
  epoch: number;
  editorId: string;
  leaseId?: string;
  leaseSeq: number;
  selection?: TeamPresenceSelection | null;
}>;

export type TeamPresenceHeartbeatResult = Readonly<{
  leaseId: string;
  lease: SanitizedTeamPresence;
  presence: readonly SanitizedTeamPresence[];
  serverTimeMs: number;
}>;

export type TeamPresenceLeaveParams = Readonly<{
  notebookId?: string;
  pageId?: string;
  epoch: number;
  editorId: string;
  leaseId: string;
}>;

export type TeamPresenceLeaveResult = Readonly<{
  removed: boolean;
  leaseId: string;
  serverTimeMs: number;
}>;

export type TeamHistoryEntrySummary = Readonly<{
  historyId: string;
  revision: number;
  manifestSeq: number;
  contentHash: string;
  textBytes: number;
  createdAtMs: number;
  submitterProfileIds: readonly string[];
  submitterDisplayNames: readonly string[];
  reason: HistoryEntryReason;
  recoveredFromHistoryId?: string;
}>;

export type TeamHistoryListParams = Readonly<{
  notebookId?: string;
  pageId?: string;
  limit?: number;
}>;

export type TeamHistoryListResult = Readonly<{
  notebookKey: string;
  epoch: number;
  currentCommittedSeq: number;
  entries: readonly TeamHistoryEntrySummary[];
  retentionPolicy: Readonly<{
    maxPreviousEntries: number;
    retentionDays: number;
    sampleIntervalMs: number;
  }>;
}>;

export type TeamHistoryGetParams = Readonly<{
  notebookId?: string;
  pageId?: string;
  historyId: string;
}>;

export type TeamHistoryGetResult = Readonly<{
  notebookKey: string;
  epoch: number;
  entry: TeamHistoryEntrySummary;
  textEncoding: TextWireEncoding;
  textBase64: string;
  textBytes: number;
  contentHash: string;
}>;

export type TeamRecoverParams = Readonly<{
  notebookId?: string;
  pageId?: string;
  epoch: number;
  historyId: string;
  previewHash: string;
  operationId: string;
  editorId: string;
  editorSeq: number;
}>;

export type TeamRecoverResult = Readonly<{
  status: "committed";
  receipt: CommittedReceipt;
  replayed: boolean;
  committedSeq: number;
  recoveredFromHistoryId: string;
  recoveredByDisplayName: string;
  recoveredAtMs: number;
  historyCreatedAtMs: number;
  appendedBlockHash: string;
}>;

export type TeamExportParams = Readonly<{
  notebookId?: string;
  pageId?: string;
}>;

export type TeamExportResult = Readonly<{
  notebookKey: string;
  epoch: number;
  committedSeq: number;
  contentHash: string;
  filename: string;
  mimeType: "text/plain; charset=utf-8";
  textEncoding: TextWireEncoding;
  textBase64: string;
  textBytes: number;
  exportedAtMs: number;
}>;

export type TeamInkMemberInfo = Readonly<{
  authorKey: string;
  displayName: string;
  ink: Ink;
  isSelf: boolean;
}>;

export type TeamInksGetParams = Readonly<{
  notebookId?: string;
}>;

export type TeamInksGetResult = Readonly<{
  inks: Readonly<Record<string, Ink>>;
  members: readonly TeamInkMemberInfo[];
  myAuthorKey: string;
  myInk: Ink;
}>;

export type TeamInksSetParams = Readonly<{
  notebookId?: string;
  ink: Ink;
}>;

export type TeamInksSetResult = TeamInksGetResult;

export type UnreadStatusParams = Readonly<{
  notebookId?: string;
}>;

export type UnreadStatusResult = Readonly<{
  unread: boolean;
  enabled: boolean;
}>;

export type UnreadSeenParams = Readonly<{
  notebookId?: string;
  pageId: string;
  epoch: number;
  sequence: number;
}>;

export type UnreadConfigureParams = Readonly<{
  notebookId?: string;
  enabled: boolean;
}>;

export type NotebookErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "INVALID_REQUEST"
  | "INVALID_CRDT_UPDATE"
  | "DEPENDENCY_GAP"
  | "WORKER_TIMEOUT"
  | "SERVER_CAPACITY_EXCEEDED"
  | "PINNED_GENERATION_EXPIRED"
  | "LEASE_INVALID"
  | "CONFLICT"
  | "HASH_MISMATCH"
  | "SEQUENCE_GAP"
  | "SEQUENCE_CONFLICT"
  | "EPOCH_MISMATCH"
  | "BUDGET_EXCEEDED"
  | "STORAGE_CAPABILITY_MISSING"
  | "STORAGE_CORRUPT"
  | "STORAGE_OUTCOME_UNKNOWN"
  | "PAGE_DELETED"
  | "NOT_FOUND"
  | "NOT_IMPLEMENTED"
  | "INTERNAL_ERROR";

export class NotebookError extends Error {
  readonly code: NotebookErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: NotebookErrorCode,
    message: string,
    options?: {
      retryable?: boolean;
      details?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "NotebookError";
    this.code = code;
    this.retryable = options?.retryable ?? false;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }

  toErrorShape(): NotebookErrorShape {
    const shape: NotebookErrorShape = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
    if (this.details !== undefined) {
      shape.details = this.details;
    }
    return shape;
  }
}

export function privateNotebookKeyForOwner(personProfileId: string): string {
  return `private:${personProfileId}`;
}

export function isValidPageId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    PAGE_ID_PATTERN.test(value) &&
    !FORBIDDEN_IDENTIFIER_VALUES.has(value)
  );
}

export function isValidAgentId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    AGENT_ID_PATTERN.test(value) &&
    !FORBIDDEN_IDENTIFIER_VALUES.has(value)
  );
}

export function agentActorIdFor(agentId: string): string {
  if (!isValidAgentId(agentId)) {
    throw new NotebookError(
      "INVALID_REQUEST",
      "agentId must be 1-64 alphanumeric, dot, hyphen, or underscore characters",
    );
  }
  return `agent:${agentId}`;
}

export function isAgentActorId(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("agent:")) {
    return false;
  }
  return isValidAgentId(value.slice("agent:".length));
}

export function formatAgentActorLabel(agentId: string, displayName?: string): string {
  const trimmed = displayName?.trim();
  if (trimmed && trimmed.length > 0) {
    return /\(agent\)$/i.test(trimmed) ? trimmed : `${trimmed} (Agent)`;
  }
  return `Agent (${agentId})`;
}

export function notebookKeyForPage(rootNotebookKey: string, pageId?: string): string {
  if (!pageId || pageId === DEFAULT_PAGE_ID) {
    return rootNotebookKey;
  }
  if (!isValidPageId(pageId)) {
    throw new NotebookError(
      "INVALID_REQUEST",
      "pageId must be a valid page identifier (1-64 alphanumeric, hyphen, or underscore characters)",
    );
  }
  return `${rootNotebookKey}:page:${pageId}`;
}

export function pageIndexKeyForRoot(rootNotebookKey: string): string {
  return `${rootNotebookKey}:pages`;
}

export function validatePageTitle(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new NotebookError("INVALID_REQUEST", "Page title must be a string");
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new NotebookError("INVALID_REQUEST", "Page title must not be empty");
  }
  if (trimmed.length > PAGE_TITLE_MAX_LENGTH) {
    throw new NotebookError(
      "INVALID_REQUEST",
      `Page title must not exceed ${PAGE_TITLE_MAX_LENGTH} characters`,
    );
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new NotebookError(
        "INVALID_REQUEST",
        "Page title must not contain control characters or line breaks",
      );
    }
  }
  const bytes = utf8ByteLength(trimmed);
  if (bytes > PAGE_TITLE_MAX_BYTES) {
    throw new NotebookError(
      "INVALID_REQUEST",
      `Page title exceeds maximum ${PAGE_TITLE_MAX_BYTES}-byte UTF-8 length`,
    );
  }
  return trimmed;
}

export function sanitizeExportFilenameSlug(title: string | undefined, fallback: string): string {
  if (!title) {
    return fallback;
  }
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug.length > 0 ? slug : fallback;
}

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function serializedJsonByteLength(value: unknown): number {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== "string") {
    throw new NotebookError("INVALID_REQUEST", "Value is not JSON-serializable");
  }
  return Buffer.byteLength(serialized, "utf8");
}

export function assertSerializedRpcValueWithinBudget(value: unknown, label: string): number {
  const serializedBytes = serializedJsonByteLength(value);
  if (serializedBytes > RPC_MAX_SERIALIZED_JSON_BYTES) {
    throw new NotebookError(
      "BUDGET_EXCEEDED",
      `Serialized JSON payload for ${label} (${serializedBytes} bytes) exceeds the ${RPC_MAX_SERIALIZED_JSON_BYTES}-byte RPC wire budget (${KEYED_STORE_VALUE_MAX_BYTES} B limit minus ${RPC_ENVELOPE_HEADROOM_BYTES} B envelope headroom)`,
      {
        details: {
          label,
          serializedBytes,
          maxWireBytes: RPC_MAX_SERIALIZED_JSON_BYTES,
          maxJsonValueBytes: KEYED_STORE_VALUE_MAX_BYTES,
          envelopeHeadroomBytes: RPC_ENVELOPE_HEADROOM_BYTES,
        },
      },
    );
  }
  return serializedBytes;
}

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function encodeUtf8TextBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

export function decodeUtf8TextBase64(
  value: unknown,
  options?: {
    field?: string;
    expectedTextBytes?: number;
    expectedContentHash?: string;
  },
): { text: string; textBytes: number; contentHash: string } {
  const field = options?.field ?? "textBase64";
  const decodedBytes = decodeStrictBase64(value, NOTEBOOK_TEXT_MAX_BYTES, field, {
    allowEmpty: true,
  });
  let text: string;
  try {
    text = STRICT_UTF8_DECODER.decode(decodedBytes);
  } catch (cause) {
    throw new NotebookError("INVALID_REQUEST", `${field} is not valid UTF-8`, { cause });
  }
  const textBytes = decodedBytes.byteLength;
  const contentHash = sha256BytesHex(decodedBytes);
  if (options?.expectedTextBytes !== undefined && textBytes !== options.expectedTextBytes) {
    throw new NotebookError(
      "HASH_MISMATCH",
      `${field} decoded byte length (${textBytes}) does not match expected textBytes (${options.expectedTextBytes})`,
    );
  }
  if (options?.expectedContentHash !== undefined && contentHash !== options.expectedContentHash) {
    throw new NotebookError(
      "HASH_MISMATCH",
      `${field} SHA-256 digest does not match expected contentHash`,
    );
  }
  return { text, textBytes, contentHash };
}

export function sha256Utf8Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function teamAuthorKeyForProfile(personProfileId: string): string {
  return `tm_${sha256Utf8Hex(`team-ink-author:v1:${TEAM_NOTEBOOK_KEY}:${personProfileId}`).slice(0, 16)}`;
}

export function isValidTeamAuthorKey(value: unknown): value is string {
  return typeof value === "string" && TEAM_AUTHOR_KEY_PATTERN.test(value);
}

export function isValidInk(value: unknown): value is Ink {
  return typeof value === "string" && (TEAM_INK_VALUES as readonly string[]).includes(value);
}

export function sha256BytesHex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export function decodeStrictBase64(
  value: unknown,
  maxBytes: number,
  field: string,
  options?: { allowEmpty?: boolean },
): Uint8Array {
  if (typeof value !== "string") {
    throw new NotebookError("INVALID_REQUEST", `${field} must be a base64 string`);
  }
  const allowEmpty = options?.allowEmpty ?? false;
  if (!allowEmpty && value.length === 0) {
    throw new NotebookError("INVALID_REQUEST", `${field} must not be empty`);
  }
  const maxBase64Length = Math.ceil(maxBytes / 3) * 4;
  if (value.length > maxBase64Length) {
    throw new NotebookError(
      "BUDGET_EXCEEDED",
      `${field} exceeds maximum encoded size for ${maxBytes} decoded bytes`,
      {
        details: {
          field,
          maxBytes,
          maxBase64Length,
        },
      },
    );
  }
  if (value.length % 4 !== 0 || !STRICT_BASE64_PATTERN.test(value)) {
    throw new NotebookError("INVALID_REQUEST", `${field} is not valid base64`);
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.byteLength > maxBytes) {
    throw new NotebookError(
      "BUDGET_EXCEEDED",
      `${field} decoded length (${decoded.byteLength} bytes) exceeds ${maxBytes}-byte limit`,
      {
        details: {
          field,
          maxBytes,
          actualBytes: decoded.byteLength,
        },
      },
    );
  }
  if (!allowEmpty && decoded.byteLength === 0) {
    throw new NotebookError("INVALID_REQUEST", `${field} decoded payload must not be empty`);
  }
  // Reject non-canonical base64 padding/trailing bits.
  if (decoded.toString("base64") !== value) {
    throw new NotebookError("INVALID_REQUEST", `${field} must use canonical base64 encoding`);
  }
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

function asPlainObject(raw: unknown, label: string): Record<string, unknown> {
  if (raw === undefined) {
    return {};
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new NotebookError("INVALID_REQUEST", `${label} must be a JSON object`);
  }
  return raw as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new NotebookError("INVALID_REQUEST", `Unsupported request field: ${key}`);
    }
  }
}

function readOptionalNotebookId(obj: Record<string, unknown>): string | undefined {
  if (obj.notebookId === undefined) {
    return undefined;
  }
  if (typeof obj.notebookId !== "string" || obj.notebookId.length === 0 || obj.notebookId.length > 256) {
    throw new NotebookError("INVALID_REQUEST", "notebookId must be a non-empty string");
  }
  return obj.notebookId;
}

function readOptionalPageId(obj: Record<string, unknown>): string | undefined {
  if (obj.pageId === undefined) {
    return undefined;
  }
  if (!isValidPageId(obj.pageId)) {
    throw new NotebookError(
      "INVALID_REQUEST",
      "pageId must be a valid page identifier (1-64 alphanumeric, hyphen, or underscore characters)",
    );
  }
  return obj.pageId;
}

function readRequiredPageId(obj: Record<string, unknown>): string {
  const value = obj.pageId;
  if (!isValidPageId(value)) {
    throw new NotebookError(
      "INVALID_REQUEST",
      "pageId must be a valid page identifier (1-64 alphanumeric, hyphen, or underscore characters)",
    );
  }
  return value;
}

const FORBIDDEN_IDENTIFIER_VALUES = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

function readRequiredIdentifier(obj: Record<string, unknown>, field: string): string {
  const value = obj[field];
  if (
    typeof value !== "string" ||
    !IDENTIFIER_PATTERN.test(value) ||
    FORBIDDEN_IDENTIFIER_VALUES.has(value)
  ) {
    throw new NotebookError(
      "INVALID_REQUEST",
      `${field} must be a valid identifier (1-${MAX_IDENTIFIER_LENGTH} safe characters)`,
    );
  }
  return value;
}

function readRequiredSha256(obj: Record<string, unknown>, field: string): string {
  const value = obj[field];
  if (typeof value !== "string" || !SHA256_HEX_PATTERN.test(value)) {
    throw new NotebookError("INVALID_REQUEST", `${field} must be a 64-character lowercase SHA-256 hex digest`);
  }
  return value;
}

function readNonNegativeInt(obj: Record<string, unknown>, field: string): number {
  const value = obj[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new NotebookError("INVALID_REQUEST", `${field} must be a non-negative safe integer`);
  }
  return value;
}

function readPositiveInt(obj: Record<string, unknown>, field: string): number {
  const value = obj[field];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new NotebookError("INVALID_REQUEST", `${field} must be a positive safe integer`);
  }
  return value;
}

export function validateNotebookText(text: unknown): { text: string; textBytes: number } {
  if (typeof text !== "string") {
    throw new NotebookError("INVALID_REQUEST", "Notebook text must be a UTF-8 string");
  }
  const textBytes = utf8ByteLength(text);
  if (textBytes > NOTEBOOK_TEXT_MAX_BYTES) {
    throw new NotebookError(
      "BUDGET_EXCEEDED",
      `Notebook text exceeds the ${NOTEBOOK_TEXT_MAX_BYTES}-byte UTF-8 limit`,
      {
        details: {
          maxBytes: NOTEBOOK_TEXT_MAX_BYTES,
          actualBytes: textBytes,
        },
      },
    );
  }
  return { text, textBytes };
}

export function parseSessionOpenParams(raw: unknown): PagesListParams {
  const obj = asPlainObject(raw, "notebook.session.open params");
  assertAllowedKeys(obj, ["notebookId"]);
  const notebookId = readOptionalNotebookId(obj);
  return notebookId !== undefined ? { notebookId } : {};
}

export function parsePagesListParams(raw: unknown): PagesListParams {
  const obj = asPlainObject(raw, "notebook.pages.list params");
  assertAllowedKeys(obj, ["notebookId"]);
  const notebookId = readOptionalNotebookId(obj);
  return notebookId !== undefined ? { notebookId } : {};
}

export function parsePagesCreateParams(raw: unknown): PagesCreateParams {
  const obj = asPlainObject(raw, "notebook.pages.create params");
  assertAllowedKeys(obj, ["notebookId", "title", "operationId"]);
  const notebookId = readOptionalNotebookId(obj);
  const title = validatePageTitle(obj.title);
  const operationId =
    obj.operationId !== undefined ? readRequiredIdentifier(obj, "operationId") : undefined;
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    title,
    ...(operationId !== undefined ? { operationId } : {}),
  };
}

export function parsePagesRenameParams(raw: unknown): PagesRenameParams {
  const obj = asPlainObject(raw, "notebook.pages.rename params");
  assertAllowedKeys(obj, ["notebookId", "pageId", "title", "operationId"]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readRequiredPageId(obj);
  const title = validatePageTitle(obj.title);
  const operationId =
    obj.operationId !== undefined ? readRequiredIdentifier(obj, "operationId") : undefined;
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    pageId,
    title,
    ...(operationId !== undefined ? { operationId } : {}),
  };
}

export function parsePagesDeleteParams(raw: unknown): PagesDeleteParams {
  const obj = asPlainObject(raw, "notebook.pages.delete params");
  assertAllowedKeys(obj, ["notebookId", "pageId", "confirm", "operationId"]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readRequiredPageId(obj);
  if (obj.confirm !== true) {
    throw new NotebookError(
      "INVALID_REQUEST",
      "Page deletion requires explicit confirmation (confirm: true)",
    );
  }
  const operationId =
    obj.operationId !== undefined ? readRequiredIdentifier(obj, "operationId") : undefined;
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    pageId,
    confirm: true,
    ...(operationId !== undefined ? { operationId } : {}),
  };
}

export function parsePrivateGetParams(raw: unknown): PrivateGetParams {
  const obj = asPlainObject(raw, "notebook.private.get params");
  assertAllowedKeys(obj, ["notebookId", "pageId"]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
  };
}

export function parsePrivateSaveParams(raw: unknown): PrivateSaveParams {
  const obj = asPlainObject(raw, "notebook.private.save params");
  assertSerializedRpcValueWithinBudget(obj, "notebook.private.save params");
  assertAllowedKeys(obj, [
    "notebookId",
    "pageId",
    "epoch",
    "baseRevision",
    "text",
    "textEncoding",
    "textBase64",
    "contentHash",
    "operationId",
    "editorId",
    "editorSeq",
  ]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  const epoch = readPositiveInt(obj, "epoch");
  const baseRevision = readNonNegativeInt(obj, "baseRevision");
  const hasText = obj.text !== undefined;
  const hasBase64 = obj.textBase64 !== undefined;
  if (hasText === hasBase64) {
    throw new NotebookError(
      "INVALID_REQUEST",
      'notebook.private.save params must supply exactly one of "textBase64" or "text"',
    );
  }
  const contentHash = readRequiredSha256(obj, "contentHash");
  const operationId = readRequiredIdentifier(obj, "operationId");
  const editorId = readRequiredIdentifier(obj, "editorId");
  const editorSeq = readPositiveInt(obj, "editorSeq");
  if (hasBase64) {
    if (obj.textEncoding !== TEXT_WIRE_ENCODING) {
      throw new NotebookError(
        "INVALID_REQUEST",
        `textEncoding must be "${TEXT_WIRE_ENCODING}" when textBase64 is provided`,
      );
    }
    decodeUtf8TextBase64(obj.textBase64, { field: "textBase64" });
    return {
      ...(notebookId !== undefined ? { notebookId } : {}),
      ...(pageId !== undefined ? { pageId } : {}),
      epoch,
      baseRevision,
      textEncoding: TEXT_WIRE_ENCODING,
      textBase64: obj.textBase64 as string,
      contentHash,
      operationId,
      editorId,
      editorSeq,
    };
  }
  if (obj.textEncoding !== undefined) {
    throw new NotebookError(
      "INVALID_REQUEST",
      'textEncoding is only valid when "textBase64" is provided',
    );
  }
  const { text } = validateNotebookText(obj.text);
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    epoch,
    baseRevision,
    text,
    contentHash,
    operationId,
    editorId,
    editorSeq,
  };
}

export function parsePrivateHistoryListParams(raw: unknown): PrivateHistoryListParams {
  const obj = asPlainObject(raw, "notebook.private.history.list params");
  assertAllowedKeys(obj, ["notebookId", "pageId", "limit"]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  let limit: number | undefined;
  if (obj.limit !== undefined) {
    const parsedLimit = readPositiveInt(obj, "limit");
    if (parsedLimit > HISTORY_MAX_PREVIOUS_ENTRIES + 1) {
      throw new NotebookError(
        "INVALID_REQUEST",
        `limit must not exceed ${HISTORY_MAX_PREVIOUS_ENTRIES + 1}`,
      );
    }
    limit = parsedLimit;
  }
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

export function parsePrivateHistoryGetParams(raw: unknown): PrivateHistoryGetParams {
  const obj = asPlainObject(raw, "notebook.private.history.get params");
  assertAllowedKeys(obj, ["notebookId", "pageId", "historyId"]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  const historyId = readRequiredIdentifier(obj, "historyId");
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    historyId,
  };
}

export function parsePrivateRestoreParams(raw: unknown): PrivateRestoreParams {
  const obj = asPlainObject(raw, "notebook.private.restore params");
  assertAllowedKeys(obj, [
    "notebookId",
    "pageId",
    "epoch",
    "baseRevision",
    "historyId",
    "expectedPreviewHash",
    "operationId",
    "editorId",
    "editorSeq",
  ]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  const epoch = readPositiveInt(obj, "epoch");
  const baseRevision = readNonNegativeInt(obj, "baseRevision");
  const historyId = readRequiredIdentifier(obj, "historyId");
  const expectedPreviewHash = readRequiredSha256(obj, "expectedPreviewHash");
  const operationId = readRequiredIdentifier(obj, "operationId");
  const editorId = readRequiredIdentifier(obj, "editorId");
  const editorSeq = readPositiveInt(obj, "editorSeq");
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    epoch,
    baseRevision,
    historyId,
    expectedPreviewHash,
    operationId,
    editorId,
    editorSeq,
  };
}

export function parsePrivateExportParams(raw: unknown): PrivateExportParams {
  const obj = asPlainObject(raw, "notebook.private.export params");
  assertAllowedKeys(obj, ["notebookId", "pageId"]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
  };
}

export function parseTeamOpenParams(raw: unknown): TeamOpenParams {
  const obj = asPlainObject(raw, "notebook.team.open params");
  assertAllowedKeys(obj, ["notebookId", "pageId"]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
  };
}

export function parseTeamPullParams(raw: unknown): TeamPullParams {
  const obj = asPlainObject(raw, "notebook.team.pull params");
  assertAllowedKeys(obj, [
    "notebookId",
    "pageId",
    "epoch",
    "sinceSeq",
    "pinnedGeneration",
    "cursor",
    "maxPageBytes",
  ]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  const epoch = obj.epoch !== undefined ? readPositiveInt(obj, "epoch") : undefined;
  const sinceSeq = obj.sinceSeq !== undefined ? readNonNegativeInt(obj, "sinceSeq") : undefined;
  const pinnedGeneration =
    obj.pinnedGeneration !== undefined
      ? readRequiredIdentifier(obj, "pinnedGeneration")
      : undefined;

  let cursor: TeamPullCursor | undefined;
  if (obj.cursor !== undefined) {
    const curObj = asPlainObject(obj.cursor, "notebook.team.pull cursor");
    assertAllowedKeys(curObj, ["mode", "nextPartIndex", "afterSeq"]);
    if (curObj.mode !== "checkpoint" && curObj.mode !== "updates") {
      throw new NotebookError("INVALID_REQUEST", 'cursor.mode must be "checkpoint" or "updates"');
    }
    const nextPartIndex =
      curObj.nextPartIndex !== undefined
        ? readNonNegativeInt(curObj, "nextPartIndex")
        : undefined;
    const afterSeq =
      curObj.afterSeq !== undefined ? readNonNegativeInt(curObj, "afterSeq") : undefined;
    cursor = {
      mode: curObj.mode,
      ...(nextPartIndex !== undefined ? { nextPartIndex } : {}),
      ...(afterSeq !== undefined ? { afterSeq } : {}),
    };
  }

  let maxPageBytes: number | undefined;
  if (obj.maxPageBytes !== undefined) {
    const parsedMax = readPositiveInt(obj, "maxPageBytes");
    if (
      parsedMax < TEAM_PULL_MIN_PAGE_SERIALIZED_BYTES ||
      parsedMax > TEAM_PULL_MAX_PAGE_SERIALIZED_BYTES
    ) {
      throw new NotebookError(
        "INVALID_REQUEST",
        `maxPageBytes must be between ${TEAM_PULL_MIN_PAGE_SERIALIZED_BYTES} and ${TEAM_PULL_MAX_PAGE_SERIALIZED_BYTES}`,
      );
    }
    maxPageBytes = parsedMax;
  }

  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    ...(epoch !== undefined ? { epoch } : {}),
    ...(sinceSeq !== undefined ? { sinceSeq } : {}),
    ...(pinnedGeneration !== undefined ? { pinnedGeneration } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(maxPageBytes !== undefined ? { maxPageBytes } : {}),
  };
}

export function parseTeamPushParams(raw: unknown): TeamPushParams {
  const obj = asPlainObject(raw, "notebook.team.push params");
  assertAllowedKeys(obj, [
    "notebookId",
    "pageId",
    "epoch",
    "operationId",
    "editorId",
    "editorSeq",
    "updateBase64",
    "updateSha256",
    "clientId",
  ]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  const epoch = readPositiveInt(obj, "epoch");
  const operationId = readRequiredIdentifier(obj, "operationId");
  const editorId = readRequiredIdentifier(obj, "editorId");
  const editorSeq = readPositiveInt(obj, "editorSeq");
  const decoded = decodeStrictBase64(
    obj.updateBase64,
    NOTEBOOK_TEAM_UPDATE_MAX_BYTES,
    "updateBase64",
  );
  const updateBase64 = obj.updateBase64 as string;
  const updateSha256 = readRequiredSha256(obj, "updateSha256");
  if (sha256BytesHex(decoded) !== updateSha256) {
    throw new NotebookError(
      "HASH_MISMATCH",
      "Submitted updateSha256 does not match decoded CRDT update bytes",
    );
  }
  let clientId: number | undefined;
  if (obj.clientId !== undefined) {
    const parsed = readNonNegativeInt(obj, "clientId");
    if (parsed > 0xffffffff) {
      throw new NotebookError("INVALID_REQUEST", "clientId must be a 32-bit unsigned integer");
    }
    clientId = parsed;
  }
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    epoch,
    operationId,
    editorId,
    editorSeq,
    updateBase64,
    updateSha256,
    ...(clientId !== undefined ? { clientId } : {}),
  };
}

export function parseTeamPresenceHeartbeatParams(raw: unknown): TeamPresenceHeartbeatParams {
  const obj = asPlainObject(raw, "notebook.team.presence.heartbeat params");
  assertAllowedKeys(obj, [
    "notebookId",
    "pageId",
    "epoch",
    "editorId",
    "leaseId",
    "leaseSeq",
    "selection",
  ]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  const epoch = readPositiveInt(obj, "epoch");
  const editorId = readRequiredIdentifier(obj, "editorId");
  const leaseId = obj.leaseId !== undefined ? readRequiredIdentifier(obj, "leaseId") : undefined;
  const leaseSeq = readPositiveInt(obj, "leaseSeq");

  let selection: TeamPresenceSelection | null | undefined;
  if (obj.selection === null) {
    selection = null;
  } else if (obj.selection !== undefined) {
    const selObj = asPlainObject(obj.selection, "presence selection");
    assertAllowedKeys(selObj, ["anchorBase64", "headBase64"]);
    decodeStrictBase64(selObj.anchorBase64, TEAM_PRESENCE_MAX_ANCHOR_BYTES, "selection.anchorBase64");
    decodeStrictBase64(selObj.headBase64, TEAM_PRESENCE_MAX_ANCHOR_BYTES, "selection.headBase64");
    selection = {
      anchorBase64: selObj.anchorBase64 as string,
      headBase64: selObj.headBase64 as string,
    };
  }

  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    epoch,
    editorId,
    ...(leaseId !== undefined ? { leaseId } : {}),
    leaseSeq,
    ...(selection !== undefined ? { selection } : {}),
  };
}

export function parseTeamPresenceLeaveParams(raw: unknown): TeamPresenceLeaveParams {
  const obj = asPlainObject(raw, "notebook.team.presence.leave params");
  assertAllowedKeys(obj, ["notebookId", "pageId", "epoch", "editorId", "leaseId"]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  const epoch = readPositiveInt(obj, "epoch");
  const editorId = readRequiredIdentifier(obj, "editorId");
  const leaseId = readRequiredIdentifier(obj, "leaseId");
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    epoch,
    editorId,
    leaseId,
  };
}

export function parseTeamHistoryListParams(raw: unknown): TeamHistoryListParams {
  const obj = asPlainObject(raw, "notebook.team.history.list params");
  assertAllowedKeys(obj, ["notebookId", "pageId", "limit"]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  let limit: number | undefined;
  if (obj.limit !== undefined) {
    const parsedLimit = readPositiveInt(obj, "limit");
    if (parsedLimit > HISTORY_MAX_PREVIOUS_ENTRIES + 1) {
      throw new NotebookError(
        "INVALID_REQUEST",
        `limit must not exceed ${HISTORY_MAX_PREVIOUS_ENTRIES + 1}`,
      );
    }
    limit = parsedLimit;
  }
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

export function parseTeamHistoryGetParams(raw: unknown): TeamHistoryGetParams {
  const obj = asPlainObject(raw, "notebook.team.history.get params");
  assertAllowedKeys(obj, ["notebookId", "pageId", "historyId"]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  const historyId = readRequiredIdentifier(obj, "historyId");
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    historyId,
  };
}

export function parseTeamRecoverParams(raw: unknown): TeamRecoverParams {
  const obj = asPlainObject(raw, "notebook.team.recover params");
  assertAllowedKeys(obj, [
    "notebookId",
    "pageId",
    "epoch",
    "historyId",
    "previewHash",
    "operationId",
    "editorId",
    "editorSeq",
  ]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  const epoch = readPositiveInt(obj, "epoch");
  const historyId = readRequiredIdentifier(obj, "historyId");
  const previewHash = readRequiredSha256(obj, "previewHash");
  const operationId = readRequiredIdentifier(obj, "operationId");
  const editorId = readRequiredIdentifier(obj, "editorId");
  const editorSeq = readPositiveInt(obj, "editorSeq");
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    epoch,
    historyId,
    previewHash,
    operationId,
    editorId,
    editorSeq,
  };
}

export function parseTeamExportParams(raw: unknown): TeamExportParams {
  const obj = asPlainObject(raw, "notebook.team.export params");
  assertAllowedKeys(obj, ["notebookId", "pageId"]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readOptionalPageId(obj);
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
  };
}

export function parseTeamInksGetParams(raw: unknown): TeamInksGetParams {
  const obj = asPlainObject(raw, "notebook.team.inks.get params");
  assertAllowedKeys(obj, ["notebookId"]);
  const notebookId = readOptionalNotebookId(obj);
  return notebookId !== undefined ? { notebookId } : {};
}

export function parseTeamInksSetParams(raw: unknown): TeamInksSetParams {
  const obj = asPlainObject(raw, "notebook.team.inks.set params");
  assertAllowedKeys(obj, ["notebookId", "ink"]);
  const notebookId = readOptionalNotebookId(obj);
  if (!isValidInk(obj.ink)) {
    throw new NotebookError(
      "INVALID_REQUEST",
      `ink must be one of: ${TEAM_INK_VALUES.join(", ")}`,
    );
  }
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    ink: obj.ink,
  };
}

export function parseUnreadStatusParams(raw: unknown): UnreadStatusParams {
  const obj = asPlainObject(raw, "notebook.unread.status params");
  assertAllowedKeys(obj, ["notebookId"]);
  const notebookId = readOptionalNotebookId(obj);
  return notebookId !== undefined ? { notebookId } : {};
}

export function parseUnreadSeenParams(raw: unknown): UnreadSeenParams {
  const obj = asPlainObject(raw, "notebook.unread.seen params");
  assertAllowedKeys(obj, ["notebookId", "pageId", "epoch", "sequence"]);
  const notebookId = readOptionalNotebookId(obj);
  const pageId = readRequiredPageId(obj);
  const epoch = readPositiveInt(obj, "epoch");
  const sequence = readNonNegativeInt(obj, "sequence");
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    pageId,
    epoch,
    sequence,
  };
}

export function parseUnreadConfigureParams(raw: unknown): UnreadConfigureParams {
  const obj = asPlainObject(raw, "notebook.unread.configure params");
  assertAllowedKeys(obj, ["notebookId", "enabled"]);
  const notebookId = readOptionalNotebookId(obj);
  if (typeof obj.enabled !== "boolean") {
    throw new NotebookError("INVALID_REQUEST", "enabled must be a boolean");
  }
  return {
    ...(notebookId !== undefined ? { notebookId } : {}),
    enabled: obj.enabled,
  };
}

export function parsePluginConfig(raw: unknown): ParsedPluginConfig {
  const obj = asPlainObject(raw, "openclaw-notebook plugin config");
  assertAllowedKeys(obj, ["teamMembers", "agentAccess"]);

  let members: readonly TeamMemberPolicy[] | undefined;
  if (obj.teamMembers !== undefined) {
    if (!Array.isArray(obj.teamMembers)) {
      throw new NotebookError("INVALID_REQUEST", "teamMembers must be an array");
    }
    const seen = new Set<string>();
    const parsedMembers: TeamMemberPolicy[] = [];
    for (const item of obj.teamMembers) {
      const record = asPlainObject(item, "teamMembers entry");
      assertAllowedKeys(record, ["profileId", "displayName", "color"]);
      const profileId = readRequiredIdentifier(record, "profileId");
      if (seen.has(profileId)) {
        throw new NotebookError("INVALID_REQUEST", `Duplicate teamMembers profileId: ${profileId}`);
      }
      seen.add(profileId);
      if (
        typeof record.displayName !== "string" ||
        record.displayName.trim().length === 0 ||
        record.displayName.length > 64
      ) {
        throw new NotebookError("INVALID_REQUEST", "teamMembers.displayName must be 1-64 characters");
      }
      if (typeof record.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(record.color)) {
        throw new NotebookError("INVALID_REQUEST", "teamMembers.color must be a #RRGGBB hex color");
      }
      parsedMembers.push(
        Object.freeze({
          profileId,
          displayName: record.displayName.trim(),
          color: record.color.toLowerCase(),
        }),
      );
    }
    members = Object.freeze(parsedMembers);
  }

  let agentAccess: NotebookAgentAccessConfig = Object.freeze({ enabled: false });
  if (obj.agentAccess !== undefined) {
    const accessObj = asPlainObject(obj.agentAccess, "agentAccess");
    assertAllowedKeys(accessObj, ["enabled", "agentId", "displayName", "allowedPageIds"]);
    let enabled = false;
    if (accessObj.enabled !== undefined) {
      if (typeof accessObj.enabled !== "boolean") {
        throw new NotebookError("INVALID_REQUEST", "agentAccess.enabled must be a boolean");
      }
      enabled = accessObj.enabled;
    }
    let agentId: string | undefined;
    if (accessObj.agentId !== undefined) {
      if (!isValidAgentId(accessObj.agentId)) {
        throw new NotebookError(
          "INVALID_REQUEST",
          "agentAccess.agentId must be 1-64 alphanumeric, dot, hyphen, or underscore characters",
        );
      }
      agentId = accessObj.agentId;
    }
    if (enabled && agentId === undefined) {
      throw new NotebookError(
        "INVALID_REQUEST",
        "agentAccess.agentId is required when agentAccess.enabled is true",
      );
    }
    let displayName: string | undefined;
    if (accessObj.displayName !== undefined) {
      if (
        typeof accessObj.displayName !== "string" ||
        accessObj.displayName.trim().length === 0 ||
        accessObj.displayName.length > AGENT_DISPLAY_NAME_MAX_LENGTH
      ) {
        throw new NotebookError(
          "INVALID_REQUEST",
          `agentAccess.displayName must be 1-${AGENT_DISPLAY_NAME_MAX_LENGTH} characters`,
        );
      }
      const trimmedDisplayName = accessObj.displayName.trim();
      for (let i = 0; i < trimmedDisplayName.length; i += 1) {
        const code = trimmedDisplayName.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) {
          throw new NotebookError(
            "INVALID_REQUEST",
            "agentAccess.displayName must not contain control characters or line breaks",
          );
        }
      }
      displayName = trimmedDisplayName;
    }
    let allowedPageIds: readonly string[] | undefined;
    if (accessObj.allowedPageIds !== undefined) {
      if (!Array.isArray(accessObj.allowedPageIds)) {
        throw new NotebookError("INVALID_REQUEST", "agentAccess.allowedPageIds must be an array");
      }
      const deduped: string[] = [];
      const seenPageIds = new Set<string>();
      for (const entry of accessObj.allowedPageIds) {
        if (!isValidPageId(entry)) {
          throw new NotebookError(
            "INVALID_REQUEST",
            "agentAccess.allowedPageIds entries must be valid page identifiers",
          );
        }
        if (!seenPageIds.has(entry)) {
          seenPageIds.add(entry);
          deduped.push(entry);
        }
      }
      if (deduped.length > 0) {
        allowedPageIds = Object.freeze(deduped);
      }
    }
    agentAccess = Object.freeze({
      enabled,
      ...(agentId !== undefined ? { agentId } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
      ...(allowedPageIds !== undefined ? { allowedPageIds } : {}),
    });
  }

  return Object.freeze({
    ...(members !== undefined ? { teamMembers: members } : {}),
    agentAccess,
  });
}
