import { createHash, randomBytes } from "node:crypto";
import { parentPort } from "node:worker_threads";
import * as decoding from "lib0/decoding";
import * as Y from "yjs";

const TEAM_TEXT_ROOT_NAME = "content";
const TEAM_INK_ATTR_KEY = "inkAuthor";
const TEAM_AUTHOR_KEY_PATTERN = /^tm_[0-9a-f]{16}$/;
const DEFAULT_MAX_TEXT_BYTES = 256 * 1024;
const DEFAULT_MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_UPDATE_BYTES = 256 * 1024;
const MAX_STRUCTS_PER_UPDATE = 10_000;
const MAX_DELETE_SET_CLIENTS = 2_048;
const MAX_DELETE_RANGES_PER_UPDATE = 10_000;

type WorkerErrorCode =
  | "FORBIDDEN"
  | "INVALID_CRDT_UPDATE"
  | "DEPENDENCY_GAP"
  | "BUDGET_EXCEEDED"
  | "STORAGE_CORRUPT"
  | "INTERNAL_ERROR";

class WorkerValidationError extends Error {
  readonly code: WorkerErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: WorkerErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "WorkerValidationError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

type WorkerRequestMessage =
  | {
      id: number;
      op: "validateAndApply";
      baseCheckpoint: Uint8Array | null;
      journalUpdates: readonly Uint8Array[];
      candidateUpdate: Uint8Array;
      declaredClientId?: number;
      forbiddenClientIds?: readonly number[];
      maxTextBytes?: number;
      maxCheckpointBytes?: number;
      maxUpdateBytes?: number;
      testBusyLoopMs?: number;
    }
  | {
      id: number;
      op: "compact";
      baseCheckpoint: Uint8Array | null;
      journalUpdates: readonly Uint8Array[];
      maxTextBytes?: number;
      maxCheckpointBytes?: number;
    }
  | {
      id: number;
      op: "buildRecoveryUpdate";
      baseCheckpoint: Uint8Array | null;
      journalUpdates: readonly Uint8Array[];
      appendedBlockText: string;
      maxTextBytes?: number;
      maxCheckpointBytes?: number;
      maxUpdateBytes?: number;
    }
  | {
      id: number;
      op: "materializeText";
      baseCheckpoint: Uint8Array | null;
      journalUpdates: readonly Uint8Array[];
      maxTextBytes?: number;
    };

function isValidTeamAuthorKey(value: unknown): value is string {
  return typeof value === "string" && TEAM_AUTHOR_KEY_PATTERN.test(value);
}

function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function toUint8Array(value: Uint8Array): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

type ValidatedCandidateStructure = {
  structClientIds: readonly number[];
  structClockRange?: {
    clientId: number;
    minClock: number;
    maxEndClock: number;
  };
};

function getDocClientClock(doc: Y.Doc, clientId: number): number {
  const structs = doc.store.clients.get(clientId);
  if (!structs || structs.length === 0) {
    return 0;
  }
  const last = structs[structs.length - 1]!;
  return last.id.clock + last.length;
}

function validateCandidateUpdateStructure(
  candidateUpdate: Uint8Array,
  maxUpdateBytes: number,
  declaredClientId?: number,
  forbiddenClientIds?: readonly number[],
): ValidatedCandidateStructure {
  if (candidateUpdate.byteLength === 0) {
    throw new WorkerValidationError("INVALID_CRDT_UPDATE", "CRDT update must not be empty");
  }
  if (candidateUpdate.byteLength > maxUpdateBytes) {
    throw new WorkerValidationError(
      "BUDGET_EXCEEDED",
      `CRDT update exceeds the ${maxUpdateBytes}-byte decoded limit`,
      {
        maxUpdateBytes,
        actualBytes: candidateUpdate.byteLength,
      },
    );
  }

  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try {
    decoded = Y.decodeUpdate(candidateUpdate);
  } catch {
    throw new WorkerValidationError("INVALID_CRDT_UPDATE", "Malformed Yjs CRDT binary update");
  }

  if (decoded.structs.length > MAX_STRUCTS_PER_UPDATE) {
    throw new WorkerValidationError(
      "BUDGET_EXCEEDED",
      `CRDT update struct count (${decoded.structs.length}) exceeds limit (${MAX_STRUCTS_PER_UPDATE})`,
    );
  }
  if (decoded.ds.clients.size > MAX_DELETE_SET_CLIENTS) {
    throw new WorkerValidationError(
      "BUDGET_EXCEEDED",
      `CRDT delete-set client count (${decoded.ds.clients.size}) exceeds limit (${MAX_DELETE_SET_CLIENTS})`,
    );
  }

  let totalDeleteRanges = 0;
  for (const [clientId, ranges] of decoded.ds.clients.entries()) {
    if (!Number.isSafeInteger(clientId) || clientId < 0 || clientId > 0xffffffff) {
      throw new WorkerValidationError("INVALID_CRDT_UPDATE", "Invalid clientId in CRDT delete set");
    }
    totalDeleteRanges += ranges.length;
    if (totalDeleteRanges > MAX_DELETE_RANGES_PER_UPDATE) {
      throw new WorkerValidationError(
        "BUDGET_EXCEEDED",
        `CRDT delete range count exceeds limit (${MAX_DELETE_RANGES_PER_UPDATE})`,
      );
    }
  }

  if (decoded.structs.length === 0 && decoded.ds.clients.size === 0) {
    throw new WorkerValidationError("INVALID_CRDT_UPDATE", "Empty no-op CRDT update rejected");
  }

  // Pass 1: validate identity/clock bounds and collect client IDs across EVERY struct (not just Y.Item).
  const structClientIds = new Set<number>();
  let minClock = Number.POSITIVE_INFINITY;
  let maxEndClock = 0;

  for (const struct of decoded.structs) {
    const client = struct.id.client;
    if (!Number.isSafeInteger(client) || client < 0 || client > 0xffffffff) {
      throw new WorkerValidationError("INVALID_CRDT_UPDATE", "Invalid Yjs struct clientId");
    }
    if (!Number.isSafeInteger(struct.id.clock) || struct.id.clock < 0) {
      throw new WorkerValidationError("INVALID_CRDT_UPDATE", "Invalid Yjs struct clock");
    }
    if (!Number.isSafeInteger(struct.length) || struct.length < 1) {
      throw new WorkerValidationError("INVALID_CRDT_UPDATE", "Invalid Yjs struct length");
    }
    structClientIds.add(client);
    if (struct.id.clock < minClock) {
      minClock = struct.id.clock;
    }
    const endClock = struct.id.clock + struct.length;
    if (endClock > maxEndClock) {
      maxEndClock = endClock;
    }
  }

  if (structClientIds.size > 1) {
    throw new WorkerValidationError(
      "INVALID_CRDT_UPDATE",
      "Single editor CRDT push must not introduce structs for multiple client IDs",
    );
  }
  if (declaredClientId !== undefined && structClientIds.size === 1 && !structClientIds.has(declaredClientId)) {
    throw new WorkerValidationError(
      "INVALID_CRDT_UPDATE",
      "CRDT update clientId does not match declared clientId",
    );
  }
  if (forbiddenClientIds !== undefined && forbiddenClientIds.length > 0) {
    const forbiddenSet = new Set(forbiddenClientIds);
    if (declaredClientId !== undefined && forbiddenSet.has(declaredClientId)) {
      throw new WorkerValidationError(
        "FORBIDDEN",
        "Declared Yjs clientId is already owned by a different editor instance",
        { clientId: declaredClientId },
      );
    }
    for (const cid of structClientIds) {
      if (forbiddenSet.has(cid)) {
        throw new WorkerValidationError(
          "FORBIDDEN",
          "Yjs clientId is already owned by a different editor instance",
          { clientId: cid },
        );
      }
    }
  }

  // Pass 2: reject client-submitted Y.GC / Y.Skip / non-Item structs and enforce plain-text root invariants.
  // Legitimate root-level Y.Text deletes produce DeleteSet entries or ContentDeleted Y.Items, never Y.GC.
  for (const struct of decoded.structs) {
    if (!(struct instanceof Y.Item)) {
      throw new WorkerValidationError(
        "INVALID_CRDT_UPDATE",
        "GC and non-Item CRDT structs are not allowed in client updates",
      );
    }
    if (struct.parentSub !== null) {
      throw new WorkerValidationError(
        "INVALID_CRDT_UPDATE",
        "Keyed/map CRDT operations are not allowed in plain-text notebook",
      );
    }
    const parent: unknown = struct.parent;
    if (parent !== null && parent !== TEAM_TEXT_ROOT_NAME) {
      throw new WorkerValidationError(
        "INVALID_CRDT_UPDATE",
        "CRDT update targets a disallowed root or nested shared type",
      );
    }
    if (
      !(struct.content instanceof Y.ContentString) &&
      !(struct.content instanceof Y.ContentDeleted)
    ) {
      if (struct.content instanceof Y.ContentFormat) {
        const formatVal: unknown = struct.content.value;
        if (
          struct.content.key !== TEAM_INK_ATTR_KEY ||
          (formatVal !== null && !isValidTeamAuthorKey(formatVal))
        ) {
          throw new WorkerValidationError(
            "INVALID_CRDT_UPDATE",
            "Formatting, embeds, and non-text CRDT content are not allowed",
          );
        }
      } else {
        throw new WorkerValidationError(
          "INVALID_CRDT_UPDATE",
          "Formatting, embeds, and non-text CRDT content are not allowed",
        );
      }
    }
  }

  const clientIds = [...structClientIds];
  if (clientIds.length === 1 && Number.isFinite(minClock)) {
    return {
      structClientIds: clientIds,
      structClockRange: {
        clientId: clientIds[0]!,
        minClock,
        maxEndClock,
      },
    };
  }
  return { structClientIds: clientIds };
}

function assertDocPlainTextInvariants(
  doc: Y.Doc,
  maxTextBytes: number,
  errorCodeForCorrupt: WorkerErrorCode,
): { text: string; textBytes: number; contentHash: string } {
  for (const key of doc.share.keys()) {
    if (key !== TEAM_TEXT_ROOT_NAME) {
      throw new WorkerValidationError(
        errorCodeForCorrupt,
        "CRDT document contains a disallowed shared root",
      );
    }
  }

  const ytext = doc.getText(TEAM_TEXT_ROOT_NAME);
  const delta = ytext.toDelta() as Array<{ insert?: unknown; attributes?: unknown }>;
  for (const op of delta) {
    if (typeof op.insert !== "string") {
      throw new WorkerValidationError(
        errorCodeForCorrupt,
        "CRDT document contains formatting or non-string embeds",
      );
    }
    if (op.attributes !== undefined) {
      if (
        typeof op.attributes !== "object" ||
        op.attributes === null ||
        Array.isArray(op.attributes)
      ) {
        throw new WorkerValidationError(
          errorCodeForCorrupt,
          "CRDT document contains formatting or non-string embeds",
        );
      }
      const attrRecord = op.attributes as Record<string, unknown>;
      for (const [key, val] of Object.entries(attrRecord)) {
        if (key !== TEAM_INK_ATTR_KEY || !isValidTeamAuthorKey(val)) {
          throw new WorkerValidationError(
            errorCodeForCorrupt,
            "CRDT document contains formatting or non-string embeds",
          );
        }
      }
    }
  }

  const text = ytext.toString();
  const textBytes = Buffer.byteLength(text, "utf8");
  if (textBytes > maxTextBytes) {
    throw new WorkerValidationError(
      "BUDGET_EXCEEDED",
      `Team notebook text (${textBytes} bytes) exceeds ${maxTextBytes}-byte UTF-8 limit`,
      {
        maxTextBytes,
        actualTextBytes: textBytes,
      },
    );
  }

  return {
    text,
    textBytes,
    contentHash: sha256Utf8(text),
  };
}

function loadAuthoritativeDoc(
  baseCheckpoint: Uint8Array | null,
  journalUpdates: readonly Uint8Array[],
): Y.Doc {
  const doc = new Y.Doc({ gc: true });
  try {
    if (baseCheckpoint !== null && baseCheckpoint.byteLength > 0) {
      Y.applyUpdate(doc, toUint8Array(baseCheckpoint), "authoritative-checkpoint");
    }
    for (const update of journalUpdates) {
      Y.applyUpdate(doc, toUint8Array(update), "authoritative-journal");
    }
    return doc;
  } catch {
    doc.destroy();
    throw new WorkerValidationError(
      "STORAGE_CORRUPT",
      "Stored Team CRDT checkpoint or journal update could not be decoded",
    );
  }
}

function allocateServerClientId(doc: Y.Doc): number {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = (randomBytes(4).readUInt32BE(0) & 0x7fffffff) || 1;
    if (!doc.store.clients.has(candidate)) {
      return candidate;
    }
  }
  throw new WorkerValidationError("INTERNAL_ERROR", "Unable to allocate unique server clientId");
}

function handleRequest(msg: WorkerRequestMessage): unknown {
  if (msg.op === "validateAndApply") {
    if (msg.testBusyLoopMs !== undefined && msg.testBusyLoopMs > 0) {
      const end = Date.now() + msg.testBusyLoopMs;
      while (Date.now() < end) {
        // Intentional bounded CPU stall for worker deadline testing.
      }
    }

    const maxTextBytes = msg.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
    const maxCheckpointBytes = msg.maxCheckpointBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES;
    const maxUpdateBytes = msg.maxUpdateBytes ?? DEFAULT_MAX_UPDATE_BYTES;
    const candidateBytes = toUint8Array(msg.candidateUpdate);

    const validated = validateCandidateUpdateStructure(
      candidateBytes,
      maxUpdateBytes,
      msg.declaredClientId,
      msg.forbiddenClientIds,
    );
    const itemClientIds = validated.structClientIds;

    const doc = loadAuthoritativeDoc(msg.baseCheckpoint, msg.journalUpdates);
    try {
      const before = assertDocPlainTextInvariants(doc, maxTextBytes, "STORAGE_CORRUPT");
      const beforeClientClock =
        validated.structClockRange !== undefined
          ? getDocClientClock(doc, validated.structClockRange.clientId)
          : undefined;

      try {
        const dec = decoding.createDecoder(candidateBytes);
        Y.readUpdate(dec, doc, "candidate");
        if (decoding.hasContent(dec)) {
          throw new WorkerValidationError(
            "INVALID_CRDT_UPDATE",
            "CRDT update contains trailing unconsumed bytes",
          );
        }
      } catch (err) {
        if (err instanceof WorkerValidationError) {
          throw err;
        }
        throw new WorkerValidationError(
          "INVALID_CRDT_UPDATE",
          "Failed to apply candidate CRDT update",
        );
      }

      if (doc.store.pendingStructs !== null || doc.store.pendingDs !== null) {
        throw new WorkerValidationError(
          "DEPENDENCY_GAP",
          "CRDT update has unresolved causal dependencies or pending deletes",
        );
      }

      if (validated.structClockRange !== undefined && beforeClientClock !== undefined) {
        const afterClientClock = getDocClientClock(doc, validated.structClockRange.clientId);
        if (
          validated.structClockRange.minClock < beforeClientClock ||
          afterClientClock < validated.structClockRange.maxEndClock
        ) {
          throw new WorkerValidationError(
            "INVALID_CRDT_UPDATE",
            "Candidate CRDT structs overlapped already-committed clocks and were not newly integrated",
          );
        }
      }

      const after = assertDocPlainTextInvariants(doc, maxTextBytes, "INVALID_CRDT_UPDATE");
      const fullCheckpoint = Y.encodeStateAsUpdate(doc);
      if (fullCheckpoint.byteLength > maxCheckpointBytes) {
        throw new WorkerValidationError(
          "BUDGET_EXCEEDED",
          `Team CRDT checkpoint (${fullCheckpoint.byteLength} bytes) exceeds ${maxCheckpointBytes}-byte binary ceiling`,
          {
            maxCheckpointBytes,
            actualCheckpointBytes: fullCheckpoint.byteLength,
          },
        );
      }

      return {
        beforeText: before.text,
        beforeTextBytes: before.textBytes,
        beforeContentHash: before.contentHash,
        afterText: after.text,
        afterTextBytes: after.textBytes,
        afterContentHash: after.contentHash,
        checkpointBytesLength: fullCheckpoint.byteLength,
        itemClientIds,
        textChanged: before.contentHash !== after.contentHash,
      };
    } finally {
      doc.destroy();
    }
  }

  if (msg.op === "compact") {
    const maxTextBytes = msg.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
    const maxCheckpointBytes = msg.maxCheckpointBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES;
    const doc = loadAuthoritativeDoc(msg.baseCheckpoint, msg.journalUpdates);
    try {
      const verified = assertDocPlainTextInvariants(doc, maxTextBytes, "STORAGE_CORRUPT");
      const checkpointBytes = Y.encodeStateAsUpdate(doc);
      if (checkpointBytes.byteLength > maxCheckpointBytes) {
        throw new WorkerValidationError(
          "BUDGET_EXCEEDED",
          `Compacted CRDT checkpoint (${checkpointBytes.byteLength} bytes) exceeds ${maxCheckpointBytes}-byte ceiling`,
          {
            maxCheckpointBytes,
            actualCheckpointBytes: checkpointBytes.byteLength,
          },
        );
      }
      return {
        checkpointBytes,
        checkpointSha256: sha256Bytes(checkpointBytes),
        text: verified.text,
        textBytes: verified.textBytes,
        contentHash: verified.contentHash,
      };
    } finally {
      doc.destroy();
    }
  }

  if (msg.op === "buildRecoveryUpdate") {
    const maxTextBytes = msg.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
    const maxCheckpointBytes = msg.maxCheckpointBytes ?? DEFAULT_MAX_CHECKPOINT_BYTES;
    const maxUpdateBytes = msg.maxUpdateBytes ?? DEFAULT_MAX_UPDATE_BYTES;
    const doc = loadAuthoritativeDoc(msg.baseCheckpoint, msg.journalUpdates);
    try {
      const before = assertDocPlainTextInvariants(doc, maxTextBytes, "STORAGE_CORRUPT");
      const serverClientId = allocateServerClientId(doc);
      doc.clientID = serverClientId;

      const captured: Uint8Array[] = [];
      const listener = (update: Uint8Array, origin: unknown) => {
        if (origin === "server-recovery") {
          captured.push(update);
        }
      };
      doc.on("update", listener);
      try {
        doc.transact(() => {
          const ytext = doc.getText(TEAM_TEXT_ROOT_NAME);
          // Explicit empty attrs prevent inheriting trailing author ink on agent/recovery appends.
          ytext.insert(ytext.length, msg.appendedBlockText, {});
        }, "server-recovery");
      } finally {
        doc.off("update", listener);
      }

      const updateBytes = captured.length === 1 ? captured[0]! : Y.mergeUpdates(captured);
      if (updateBytes.byteLength > maxUpdateBytes) {
        throw new WorkerValidationError(
          "BUDGET_EXCEEDED",
          `Recovery update (${updateBytes.byteLength} bytes) exceeds ${maxUpdateBytes}-byte update limit`,
        );
      }

      const after = assertDocPlainTextInvariants(doc, maxTextBytes, "INVALID_CRDT_UPDATE");
      const fullCheckpoint = Y.encodeStateAsUpdate(doc);
      if (fullCheckpoint.byteLength > maxCheckpointBytes) {
        throw new WorkerValidationError(
          "BUDGET_EXCEEDED",
          `Recovery would exceed ${maxCheckpointBytes}-byte CRDT checkpoint ceiling`,
        );
      }

      return {
        beforeText: before.text,
        beforeTextBytes: before.textBytes,
        beforeContentHash: before.contentHash,
        afterText: after.text,
        afterTextBytes: after.textBytes,
        afterContentHash: after.contentHash,
        updateBytes,
        updateSha256: sha256Bytes(updateBytes),
        checkpointBytesLength: fullCheckpoint.byteLength,
        serverClientId,
      };
    } finally {
      doc.destroy();
    }
  }

  if (msg.op === "materializeText") {
    const maxTextBytes = msg.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
    const doc = loadAuthoritativeDoc(msg.baseCheckpoint, msg.journalUpdates);
    try {
      const verified = assertDocPlainTextInvariants(doc, maxTextBytes, "STORAGE_CORRUPT");
      return {
        text: verified.text,
        textBytes: verified.textBytes,
        contentHash: verified.contentHash,
      };
    } finally {
      doc.destroy();
    }
  }

  throw new WorkerValidationError("INTERNAL_ERROR", "Unknown worker operation");
}

if (parentPort) {
  parentPort.on("message", (msg: WorkerRequestMessage) => {
    try {
      const result = handleRequest(msg);
      parentPort?.postMessage({ id: msg.id, ok: true, result });
    } catch (error) {
      if (error instanceof WorkerValidationError) {
        parentPort?.postMessage({
          id: msg.id,
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(error.details !== undefined ? { details: error.details } : {}),
          },
        });
        return;
      }
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        error: {
          code: "INTERNAL_ERROR",
          message: "Team CRDT worker execution failed",
        },
      });
    }
  });
}
