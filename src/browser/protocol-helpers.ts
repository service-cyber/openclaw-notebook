import type {
  Ink,
  NotebookErrorCode,
  NotebookErrorShape,
  NotebookScope,
} from "../shared/protocol.js";

export const NOTEBOOK_PLUGIN_ID = "openclaw-notebook";
export const TEAM_NOTEBOOK_KEY = "team:default";
export const TEAM_TEXT_ROOT_NAME = "content";
export const TEAM_INK_VALUES = ["default", "sky", "sage", "lavender", "amber"] as const;
export const TEAM_INK_ATTR_KEY = "inkAuthor" as const;
export const TEAM_AUTHOR_KEY_PATTERN = /^tm_[0-9a-f]{16}$/;
export const TEAM_INKS_REFRESH_INTERVAL_MS = 2_500;
export const INITIAL_NOTEBOOK_EPOCH = 1;
export const DEFAULT_PAGE_ID = "default";
export const PAGE_TITLE_MAX_LENGTH = 80;

export function notebookKeyForPage(rootNotebookKey: string, pageId?: string): string {
  if (!pageId || pageId === DEFAULT_PAGE_ID) {
    return rootNotebookKey;
  }
  return `${rootNotebookKey}:page:${pageId}`;
}

export const NOTEBOOK_TEXT_MAX_BYTES = 256 * 1024;
export const NOTEBOOK_TEAM_UPDATE_MAX_BYTES = 256 * 1024;
export const TEXT_WIRE_ENCODING = "utf8-base64" as const;

export const PRIVATE_DEBOUNCE_MS = 500;
export const PRIVATE_MAX_WAIT_MS = 2_000;
export const PRIVATE_CLEAN_REFRESH_MS = 3_000;

export const TEAM_PULL_INTERVAL_MS = 250;
export const TEAM_EDIT_BATCH_MS = 100;
export const TEAM_CURSOR_MIN_INTERVAL_MS = 200; // <= 5/s
export const TEAM_HEARTBEAT_INTERVAL_MS = 10_000;
export const TEAM_PRESENCE_TTL_MS = 30_000;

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

export type SaveStatus =
  | "saving-locally"
  | "device-syncing"
  | "server"
  | "offline-device"
  | "failed";

export type SaveStatusSnapshot = Readonly<{
  status: SaveStatus;
  label: string;
  generation: number;
  localCommittedGeneration: number;
  ackedGeneration: number;
  pendingCount: number;
  lastConfirmedSaveAtMs?: number;
  errorCode?: string;
  errorMessage?: string;
  maintenanceRequired?: boolean;
  exportRequired?: boolean;
  storageUnavailable?: boolean;
  quarantined?: boolean;
  conflictActive?: boolean;
}>;

export function saveStatusLabel(status: SaveStatus): string {
  switch (status) {
    case "saving-locally":
      return "Saving locally";
    case "device-syncing":
      return "Saved on this device · Syncing";
    case "server":
      return "Saved to server";
    case "offline-device":
      return "Offline — saved on this device";
    case "failed":
      return "Save failed — keep tab open / export";
  }
}

export interface HostRpcClient {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

export type ScopedNotebookOwner = Readonly<{
  gatewayScope: string;
  personProfileId: string;
  notebookKey: string;
  editorId: string;
}>;

export type ParsedRpcError = Readonly<{
  code: NotebookErrorCode | "NETWORK_ERROR" | "UNKNOWN_ERROR";
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
  details?: Record<string, unknown>;
  isAuthError: boolean;
  isCapacityOrTimeout: boolean;
  isMaintenanceRequired: boolean;
  isPermanentChainStop: boolean;
  isPageDeleted: boolean;
  isPinnedExpired: boolean;
  isUnknownStorageOutcome: boolean;
  isNetworkError: boolean;
}>;

const AUTH_ERROR_CODES = new Set<string>(["UNAUTHORIZED", "FORBIDDEN"]);
const CAPACITY_OR_TIMEOUT_CODES = new Set<string>(["SERVER_CAPACITY_EXCEEDED", "WORKER_TIMEOUT"]);
const PERMANENT_CHAIN_STOP_CODES = new Set<string>([
  "INVALID_CRDT_UPDATE",
  "EPOCH_MISMATCH",
  "BUDGET_EXCEEDED",
  "HASH_MISMATCH",
  "SEQUENCE_CONFLICT",
  "SEQUENCE_GAP",
  "STORAGE_CORRUPT",
  "PAGE_DELETED",
]);

function extractErrorShape(error: unknown): Partial<NotebookErrorShape> | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const record = error as Record<string, unknown>;
  if (typeof record.code === "string") {
    return {
      code: record.code,
      ...(typeof record.message === "string" ? { message: record.message } : {}),
      ...(typeof record.retryable === "boolean" ? { retryable: record.retryable } : {}),
      ...(typeof record.retryAfterMs === "number" ? { retryAfterMs: record.retryAfterMs } : {}),
      ...(record.details !== undefined ? { details: record.details } : {}),
    };
  }
  if (typeof record.error === "object" && record.error !== null) {
    return extractErrorShape(record.error);
  }
  if (typeof record.data === "object" && record.data !== null) {
    return extractErrorShape(record.data);
  }
  return null;
}

export function parseRpcError(error: unknown): ParsedRpcError {
  const shape = extractErrorShape(error);
  const rawMessage =
    shape?.message ??
    (error instanceof Error ? error.message : typeof error === "string" ? error : "Request failed");
  const details =
    typeof shape?.details === "object" && shape.details !== null && !Array.isArray(shape.details)
      ? (shape.details as Record<string, unknown>)
      : undefined;

  if (!shape || typeof shape.code !== "string") {
    const isNetwork =
      error instanceof TypeError ||
      /network|offline|fetch|disconnect|closed|timeout|aborted|unreachable/i.test(rawMessage);
    return {
      code: isNetwork ? "NETWORK_ERROR" : "UNKNOWN_ERROR",
      message: rawMessage,
      retryable: isNetwork,
      isAuthError: false,
      isCapacityOrTimeout: false,
      isMaintenanceRequired: false,
      isPermanentChainStop: false,
      isPageDeleted: false,
      isPinnedExpired: false,
      isUnknownStorageOutcome: false,
      isNetworkError: isNetwork,
    };
  }

  const code = shape.code as NotebookErrorCode | "NETWORK_ERROR" | "UNKNOWN_ERROR";
  const isAuthError = AUTH_ERROR_CODES.has(code);
  const isCapacityOrTimeout = CAPACITY_OR_TIMEOUT_CODES.has(code);
  const isMaintenanceRequired =
    isCapacityOrTimeout && details?.maintenanceRequired === true;
  const isPageDeleted = code === "PAGE_DELETED" || (code === "NOT_FOUND" && details?.deleted === true);
  const isPinnedExpired = code === "PINNED_GENERATION_EXPIRED";
  const isUnknownStorageOutcome = code === "STORAGE_OUTCOME_UNKNOWN";
  const isNetworkError = code === "NETWORK_ERROR";
  const isPermanentChainStop = PERMANENT_CHAIN_STOP_CODES.has(code) || isPageDeleted;
  const retryable =
    shape.retryable === true ||
    isCapacityOrTimeout ||
    isPinnedExpired ||
    isUnknownStorageOutcome ||
    isNetworkError ||
    code === "LEASE_INVALID" ||
    code === "DEPENDENCY_GAP";

  return {
    code,
    message: rawMessage,
    retryable,
    ...(typeof shape.retryAfterMs === "number" ? { retryAfterMs: shape.retryAfterMs } : {}),
    ...(details !== undefined ? { details } : {}),
    isAuthError,
    isCapacityOrTimeout,
    isMaintenanceRequired,
    isPermanentChainStop,
    isPageDeleted,
    isPinnedExpired,
    isUnknownStorageOutcome,
    isNetworkError,
  };
}

export function computeBackoffDelayMs(
  attempt: number,
  options?: {
    baseMs?: number;
    maxMs?: number;
    random?: () => number;
    retryAfterMs?: number;
  },
): number {
  const baseMs = options?.baseMs ?? 250;
  const maxMs = options?.maxMs ?? 10_000;
  const rand = options?.random ?? Math.random;
  if (typeof options?.retryAfterMs === "number" && options.retryAfterMs > 0) {
    return Math.min(maxMs, Math.max(baseMs, Math.round(options.retryAfterMs)));
  }
  const exp = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 10));
  const jitterFactor = 0.75 + 0.5 * Math.min(1, Math.max(0, rand()));
  return Math.min(maxMs, Math.max(baseMs, Math.round(exp * jitterFactor)));
}

const textEncoder = new TextEncoder();
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

export function encodeUtf8TextBase64(text: string): string {
  return bytesToBase64(textEncoder.encode(text));
}

export function decodeUtf8TextBase64(
  textBase64: string,
  expectedTextBytes: number,
  expectedContentHash: string,
  field = "textBase64",
): string {
  if (typeof textBase64 !== "string") {
    throw new Error(`${field} must be a base64 string`);
  }
  const bytes = base64ToBytes(textBase64);
  if (bytes.byteLength !== expectedTextBytes) {
    throw new Error(
      `${field} byte length (${bytes.byteLength}) does not match expected textBytes (${expectedTextBytes})`,
    );
  }
  if (sha256BytesHex(bytes) !== expectedContentHash) {
    throw new Error(`${field} SHA-256 digest does not match expected contentHash`);
  }
  return strictUtf8Decoder.decode(bytes);
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(base64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

// Pure synchronous FIPS 180-4 SHA-256 (zero Node built-ins; works identically in Node and all browsers).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256BytesHex(data: Uint8Array): string {
  const bitLen = data.byteLength * 8;
  const paddedLen = Math.ceil((data.byteLength + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.byteLength] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

export function sha256Utf8Hex(text: string): string {
  return sha256BytesHex(textEncoder.encode(text));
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

export function generateSafeId(prefix: string): string {
  const bytes = new Uint8Array(12);
  if (typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}-${hex}`;
}

export type PendingExportBundle = Readonly<{
  personProfileId: string;
  gatewayScope: string;
  reason: string;
  createdAtMs: number;
  items: readonly {
    scope: NotebookScope;
    notebookKey: string;
    editorId: string;
    pendingOpCount: number;
    filename: string;
    text: string;
  }[];
}>;
