import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
  NotebookError,
  TEAM_WORKER_DEFAULT_DEADLINE_MS,
  TEAM_WORKER_MAX_OLD_GENERATION_MB,
  TEAM_WORKER_MAX_YOUNG_GENERATION_MB,
  type NotebookErrorCode,
} from "../shared/protocol.js";

export type TeamWorkerValidateAndApplyInput = {
  baseCheckpoint: Uint8Array | null;
  journalUpdates: readonly Uint8Array[];
  candidateUpdate: Uint8Array;
  declaredClientId?: number;
  forbiddenClientIds?: readonly number[];
  maxTextBytes?: number;
  maxCheckpointBytes?: number;
  maxUpdateBytes?: number;
  deadlineMs?: number;
  testBusyLoopMs?: number;
};

export type TeamWorkerValidateAndApplyResult = {
  beforeText: string;
  beforeTextBytes: number;
  beforeContentHash: string;
  afterText: string;
  afterTextBytes: number;
  afterContentHash: string;
  checkpointBytesLength: number;
  itemClientIds: readonly number[];
  textChanged: boolean;
};

export type TeamWorkerCompactInput = {
  baseCheckpoint: Uint8Array | null;
  journalUpdates: readonly Uint8Array[];
  maxTextBytes?: number;
  maxCheckpointBytes?: number;
  deadlineMs?: number;
};

export type TeamWorkerCompactResult = {
  checkpointBytes: Uint8Array;
  checkpointSha256: string;
  text: string;
  textBytes: number;
  contentHash: string;
};

export type TeamWorkerBuildRecoveryUpdateInput = {
  baseCheckpoint: Uint8Array | null;
  journalUpdates: readonly Uint8Array[];
  appendedBlockText: string;
  maxTextBytes?: number;
  maxCheckpointBytes?: number;
  maxUpdateBytes?: number;
  deadlineMs?: number;
};

export type TeamWorkerBuildRecoveryUpdateResult = {
  beforeText: string;
  beforeTextBytes: number;
  beforeContentHash: string;
  afterText: string;
  afterTextBytes: number;
  afterContentHash: string;
  updateBytes: Uint8Array;
  updateSha256: string;
  checkpointBytesLength: number;
  serverClientId: number;
};

export type TeamWorkerMaterializeTextInput = {
  baseCheckpoint: Uint8Array | null;
  journalUpdates: readonly Uint8Array[];
  maxTextBytes?: number;
  deadlineMs?: number;
};

export type TeamWorkerMaterializeTextResult = {
  text: string;
  textBytes: number;
  contentHash: string;
};

export type TeamCrdtWorkerOptions = {
  defaultDeadlineMs?: number;
  workerUrl?: URL;
  maxOldGenerationSizeMb?: number;
  maxYoungGenerationSizeMb?: number;
};

export interface TeamCrdtWorker {
  validateAndApply(
    input: TeamWorkerValidateAndApplyInput,
  ): Promise<TeamWorkerValidateAndApplyResult>;
  compact(input: TeamWorkerCompactInput): Promise<TeamWorkerCompactResult>;
  buildRecoveryUpdate(
    input: TeamWorkerBuildRecoveryUpdateInput,
  ): Promise<TeamWorkerBuildRecoveryUpdateResult>;
  materializeText(
    input: TeamWorkerMaterializeTextInput,
  ): Promise<TeamWorkerMaterializeTextResult>;
  dispose(): Promise<void>;
}

type WorkerResponseMessage =
  | { id: number; ok: true; result: unknown }
  | {
      id: number;
      ok: false;
      error: {
        code: NotebookErrorCode;
        message: string;
        details?: Record<string, unknown>;
      };
    };

export function resolveTeamWorkerEntryUrl(customUrl?: URL): URL {
  if (customUrl !== undefined) {
    return customUrl;
  }
  const candidates = [
    new URL("./team-worker-entry.js", import.meta.url),
    new URL("./server/team-worker-entry.js", import.meta.url),
    new URL("./team-worker-entry.ts", import.meta.url),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(fileURLToPath(candidate))) {
      return candidate;
    }
  }
  throw new NotebookError(
    "INTERNAL_ERROR",
    "Team CRDT worker entry script could not be resolved",
  );
}

export function createTeamCrdtWorker(options: TeamCrdtWorkerOptions = {}): TeamCrdtWorker {
  const defaultDeadlineMs = options.defaultDeadlineMs ?? TEAM_WORKER_DEFAULT_DEADLINE_MS;
  const maxOldGenerationSizeMb =
    options.maxOldGenerationSizeMb ?? TEAM_WORKER_MAX_OLD_GENERATION_MB;
  const maxYoungGenerationSizeMb =
    options.maxYoungGenerationSizeMb ?? TEAM_WORKER_MAX_YOUNG_GENERATION_MB;

  let activeWorker: Worker | null = null;
  let nextRequestId = 1;
  let disposed = false;
  let serialTail: Promise<void> = Promise.resolve();

  async function terminateWorker(worker: Worker | null): Promise<void> {
    if (!worker) {
      return;
    }
    if (activeWorker === worker) {
      activeWorker = null;
    }
    try {
      await worker.terminate();
    } catch {
      // Best-effort cleanup of terminated/exited worker.
    }
  }

  function ensureWorker(): Worker {
    if (disposed) {
      throw new NotebookError("INTERNAL_ERROR", "Team CRDT worker has been disposed");
    }
    if (activeWorker !== null) {
      return activeWorker;
    }
    const entryUrl = resolveTeamWorkerEntryUrl(options.workerUrl);
    const worker = new Worker(entryUrl, {
      execArgv: [],
      resourceLimits: {
        maxOldGenerationSizeMb,
        maxYoungGenerationSizeMb,
      },
    });
    worker.unref();
    activeWorker = worker;
    return worker;
  }

  async function runSerialized<T>(
    payload: Record<string, unknown>,
    deadlineMsInput?: number,
  ): Promise<T> {
    const deadlineMs = deadlineMsInput ?? defaultDeadlineMs;
    const prev = serialTail;
    let release!: () => void;
    serialTail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await prev;
    try {
      const worker = ensureWorker();
      const id = nextRequestId;
      nextRequestId += 1;

      return await new Promise<T>((resolve, reject) => {
        let settled = false;

        const cleanupListeners = (): void => {
          clearTimeout(timer);
          worker.off("message", onMessage);
          worker.off("error", onError);
          worker.off("exit", onExit);
        };

        const onMessage = (msg: WorkerResponseMessage): void => {
          if (settled || msg.id !== id) {
            return;
          }
          settled = true;
          cleanupListeners();
          if (msg.ok) {
            resolve(msg.result as T);
            return;
          }
          reject(
            new NotebookError(msg.error.code, msg.error.message, {
              ...(msg.error.details !== undefined ? { details: msg.error.details } : {}),
            }),
          );
        };

        const onError = (err: Error): void => {
          if (settled) {
            return;
          }
          settled = true;
          cleanupListeners();
          const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
          const isOom =
            errCode === "ERR_WORKER_OUT_OF_MEMORY" || /out of memory/i.test(err.message);
          void terminateWorker(worker).finally(() => {
            reject(
              new NotebookError(
                "SERVER_CAPACITY_EXCEEDED",
                isOom
                  ? "Team CRDT worker reached its memory limit; server maintenance or retry required"
                  : "Isolated CRDT worker crashed unexpectedly; server maintenance or retry required",
                {
                  retryable: true,
                  details: {
                    reason: isOom ? "worker_oom" : "worker_crash",
                    ...(typeof errCode === "string" ? { workerErrorCode: errCode } : {}),
                    maxOldGenerationSizeMb,
                    maxYoungGenerationSizeMb,
                    maintenanceRequired: true,
                  },
                  cause: err,
                },
              ),
            );
          });
        };

        const onExit = (code: number): void => {
          if (settled) {
            return;
          }
          settled = true;
          cleanupListeners();
          if (activeWorker === worker) {
            activeWorker = null;
          }
          reject(
            new NotebookError(
              "SERVER_CAPACITY_EXCEEDED",
              `Isolated CRDT worker exited unexpectedly (code ${code}); server maintenance or retry required`,
              {
                retryable: true,
                details: {
                  reason: "worker_crash",
                  exitCode: code,
                  maintenanceRequired: true,
                },
              },
            ),
          );
        };

        const timer = setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          cleanupListeners();
          void terminateWorker(worker).finally(() => {
            reject(
              new NotebookError(
                "WORKER_TIMEOUT",
                `Team CRDT worker exceeded ${deadlineMs}ms deadline and was terminated`,
                {
                  retryable: true,
                  details: {
                    deadlineMs,
                    reason: "worker_timeout",
                    maintenanceRequired: false,
                  },
                },
              ),
            );
          });
        }, deadlineMs);

        worker.on("message", onMessage);
        worker.on("error", onError);
        worker.on("exit", onExit);
        worker.postMessage({ ...payload, id });
      });
    } finally {
      release();
    }
  }

  return {
    validateAndApply(input: TeamWorkerValidateAndApplyInput) {
      return runSerialized<TeamWorkerValidateAndApplyResult>(
        {
          op: "validateAndApply",
          baseCheckpoint: input.baseCheckpoint,
          journalUpdates: input.journalUpdates,
          candidateUpdate: input.candidateUpdate,
          ...(input.declaredClientId !== undefined
            ? { declaredClientId: input.declaredClientId }
            : {}),
          ...(input.forbiddenClientIds !== undefined
            ? { forbiddenClientIds: input.forbiddenClientIds }
            : {}),
          ...(input.maxTextBytes !== undefined ? { maxTextBytes: input.maxTextBytes } : {}),
          ...(input.maxCheckpointBytes !== undefined
            ? { maxCheckpointBytes: input.maxCheckpointBytes }
            : {}),
          ...(input.maxUpdateBytes !== undefined ? { maxUpdateBytes: input.maxUpdateBytes } : {}),
          ...(input.testBusyLoopMs !== undefined ? { testBusyLoopMs: input.testBusyLoopMs } : {}),
        },
        input.deadlineMs,
      );
    },

    compact(input: TeamWorkerCompactInput) {
      return runSerialized<TeamWorkerCompactResult>(
        {
          op: "compact",
          baseCheckpoint: input.baseCheckpoint,
          journalUpdates: input.journalUpdates,
          ...(input.maxTextBytes !== undefined ? { maxTextBytes: input.maxTextBytes } : {}),
          ...(input.maxCheckpointBytes !== undefined
            ? { maxCheckpointBytes: input.maxCheckpointBytes }
            : {}),
        },
        input.deadlineMs,
      );
    },

    buildRecoveryUpdate(input: TeamWorkerBuildRecoveryUpdateInput) {
      return runSerialized<TeamWorkerBuildRecoveryUpdateResult>(
        {
          op: "buildRecoveryUpdate",
          baseCheckpoint: input.baseCheckpoint,
          journalUpdates: input.journalUpdates,
          appendedBlockText: input.appendedBlockText,
          ...(input.maxTextBytes !== undefined ? { maxTextBytes: input.maxTextBytes } : {}),
          ...(input.maxCheckpointBytes !== undefined
            ? { maxCheckpointBytes: input.maxCheckpointBytes }
            : {}),
          ...(input.maxUpdateBytes !== undefined ? { maxUpdateBytes: input.maxUpdateBytes } : {}),
        },
        input.deadlineMs,
      );
    },

    materializeText(input: TeamWorkerMaterializeTextInput) {
      return runSerialized<TeamWorkerMaterializeTextResult>(
        {
          op: "materializeText",
          baseCheckpoint: input.baseCheckpoint,
          journalUpdates: input.journalUpdates,
          ...(input.maxTextBytes !== undefined ? { maxTextBytes: input.maxTextBytes } : {}),
        },
        input.deadlineMs,
      );
    },

    async dispose(): Promise<void> {
      disposed = true;
      await terminateWorker(activeWorker);
    },
  };
}
