import { createHash } from "node:crypto";
import {
  KEYED_STORE_VALUE_MAX_BYTES,
} from "../../src/shared/protocol.js";
import type { StoreActionAuthority } from "../../src/server/authority.js";
import type {
  KeyedStoreCompareIntent,
  KeyedStoreCompareResult,
  KeyedStoreComparisonCondition,
  KeyedStoreEntry,
  KeyedStoreKeyRange,
  KeyedStoreLookupResult,
  KeyedStoreObservation,
  OpenKeyedStoreV2Options,
  OpenRetainedKeyedStoreV2Fn,
  RetainedKeyedStoreV2,
} from "../../src/server/storage.js";

type StoredRow = {
  rawJson: string;
  createdAt: number;
};

export type CompareAndApplyHookContext = {
  namespace: string;
  key: string;
  comparison: string;
  intent: KeyedStoreCompareIntent<unknown>;
  authority?: StoreActionAuthority;
  /** Runs the actual atomic commit step inside the fake store. */
  commit: () => KeyedStoreCompareResult<unknown>;
};

export type RegisterHookContext = {
  namespace: string;
  key: string;
  value: unknown;
  authority?: StoreActionAuthority;
  commit: () => void;
};

export type FakeV2StoreStats = {
  openCalls: Array<{ namespace: string; retention: string; hasAuthority: boolean }>;
  observeCalls: number;
  compareAndApplyCalls: number;
  registerCalls: number;
  registerIfAbsentCalls: number;
  lookupCalls: number;
  lookupManyCalls: number;
  deleteCalls: number;
  entriesInKeyRangeCalls: number;
};

/**
 * Faithful in-memory test model of OpenClaw's retained openKeyedStoreV2:
 * - Enforces retention: "retained" (rejects TTL / bounded options)
 * - Enforces live StoreActionAuthority.assertCurrent() at read return, transaction entry,
 *   and final commit admission
 * - Enforces 1 MiB UTF-8 serialized JSON per-value limit
 * - Models opaque comparison tokens bound to (namespace, key, rawJson, createdAt)
 * - Supports atomic multi-namespace conditions in compareAndApply
 * - Provides deterministic fault-injection hooks for crash, race, corruption, and unknown outcomes
 */
export class FakeRetainedKeyedStoreHost {
  private readonly namespaces = new Map<string, Map<string, StoredRow>>();
  private clock = 1_700_000_000_000;
  private beforeCompareAndApplyHook?: (
    ctx: CompareAndApplyHookContext,
  ) => Promise<KeyedStoreCompareResult<unknown> | void> | KeyedStoreCompareResult<unknown> | void;
  private beforeRegisterHook?: (ctx: RegisterHookContext) => Promise<void> | void;
  readonly stats: FakeV2StoreStats = {
    openCalls: [],
    observeCalls: 0,
    compareAndApplyCalls: 0,
    registerCalls: 0,
    registerIfAbsentCalls: 0,
    lookupCalls: 0,
    lookupManyCalls: 0,
    deleteCalls: 0,
    entriesInKeyRangeCalls: 0,
  };

  private getNamespaceMap(namespace: string): Map<string, StoredRow> {
    let map = this.namespaces.get(namespace);
    if (!map) {
      map = new Map<string, StoredRow>();
      this.namespaces.set(namespace, map);
    }
    return map;
  }

  private nextTimestamp(): number {
    this.clock += 1;
    return this.clock;
  }

  private makeComparison(
    storageNamespace: string,
    key: string,
    row: StoredRow | undefined,
  ): string {
    const hash = createHash("sha256")
      .update(storageNamespace)
      .update("\0")
      .update(key)
      .update("\0")
      .update(row ? `${row.createdAt}:${row.rawJson}` : "<absent>")
      .digest("hex");
    return `cmp:${storageNamespace}:${key}:${hash}`;
  }

  private assertComparisonMatchesTarget(
    storageNamespace: string,
    key: string,
    comparison: string,
  ): void {
    const prefix = `cmp:${storageNamespace}:${key}:`;
    if (!comparison.startsWith(prefix)) {
      const error = new Error("Comparison token does not belong to target namespace/key") as Error & {
        code: string;
      };
      error.code = "PLUGIN_STATE_INVALID_INPUT";
      throw error;
    }
  }

  private serializeAndCheckCap(value: unknown): string {
    const rawJson = JSON.stringify(value);
    if (typeof rawJson !== "string") {
      const error = new Error("Value is not JSON-serializable") as Error & { code: string };
      error.code = "PLUGIN_STATE_INVALID_INPUT";
      throw error;
    }
    const byteLength = Buffer.byteLength(rawJson, "utf8");
    if (byteLength > KEYED_STORE_VALUE_MAX_BYTES) {
      const error = new Error(
        `Serialized JSON value (${byteLength} bytes) exceeds 1 MiB limit`,
      ) as Error & { code: string };
      error.code = "PLUGIN_STATE_LIMIT_EXCEEDED";
      throw error;
    }
    return rawJson;
  }

  private parseRow<T>(namespace: string, key: string, row: StoredRow): T {
    try {
      return JSON.parse(row.rawJson) as T;
    } catch (cause) {
      const error = new Error(
        `Corrupt JSON stored at ${namespace}/${key}`,
        { cause },
      ) as Error & { code: string; operation: string };
      error.code = "PLUGIN_STATE_CORRUPT";
      error.operation = "lookup";
      throw error;
    }
  }

  onBeforeCompareAndApply(
    hook:
      | ((
          ctx: CompareAndApplyHookContext,
        ) => Promise<KeyedStoreCompareResult<unknown> | void> | KeyedStoreCompareResult<unknown> | void)
      | undefined,
  ): void {
    if (hook === undefined) {
      delete this.beforeCompareAndApplyHook;
    } else {
      this.beforeCompareAndApplyHook = hook;
    }
  }

  onBeforeRegister(
    hook: ((ctx: RegisterHookContext) => Promise<void> | void) | undefined,
  ): void {
    if (hook === undefined) {
      delete this.beforeRegisterHook;
    } else {
      this.beforeRegisterHook = hook;
    }
  }

  injectCorruptRaw(namespace: string, key: string, badJson: string): void {
    this.getNamespaceMap(namespace).set(key, {
      rawJson: badJson,
      createdAt: this.nextTimestamp(),
    });
  }

  deleteRaw(namespace: string, key: string): boolean {
    return this.getNamespaceMap(namespace).delete(key);
  }

  tamperRaw<T>(namespace: string, key: string, mutator: (current: T) => T): void {
    const map = this.getNamespaceMap(namespace);
    const existing = map.get(key);
    if (!existing) {
      throw new Error(`No stored row at ${namespace}/${key} to tamper`);
    }
    const parsed = JSON.parse(existing.rawJson) as T;
    const mutated = mutator(parsed);
    map.set(key, {
      rawJson: JSON.stringify(mutated),
      createdAt: this.nextTimestamp(),
    });
  }

  listKeysRaw(namespace: string): string[] {
    return [...this.getNamespaceMap(namespace).keys()].sort();
  }

  readRaw<T>(namespace: string, key: string): T | undefined {
    const row = this.getNamespaceMap(namespace).get(key);
    if (!row) {
      return undefined;
    }
    return JSON.parse(row.rawJson) as T;
  }

  readonly openKeyedStoreV2: OpenRetainedKeyedStoreV2Fn = <T>(
    options: OpenKeyedStoreV2Options,
    authority?: StoreActionAuthority,
  ): RetainedKeyedStoreV2<T> => {
    const isRetained = options.retention === "retained";
    let boundedMaxEntries: number | undefined;
    let boundedOverflowPolicy: "evict-oldest" | "reject-new" | undefined;
    if (isRetained) {
      if ("maxEntries" in options || "defaultTtlMs" in options || "overflowPolicy" in options) {
        throw new Error("Retained store rejects bounded/TTL options");
      }
    } else {
      if (options.retention !== undefined && options.retention !== "bounded") {
        throw new Error("Unsupported store retention mode");
      }
      if (!Number.isInteger(options.maxEntries) || options.maxEntries < 1) {
        throw new Error("Bounded store requires positive integer maxEntries");
      }
      if (options.defaultTtlMs !== undefined) {
        throw new Error("Notebook bounded stores do not use TTL expiry");
      }
      boundedMaxEntries = options.maxEntries;
      boundedOverflowPolicy = options.overflowPolicy ?? "evict-oldest";
    }

    const namespace = options.namespace;
    // Mirror OpenClaw 2026.12.3 internal namespace scoping: retained namespaces are prefixed
    // with "@retained.", whereas bounded namespaces use the validated logical namespace directly.
    const storageNamespace = isRetained ? `@retained.${namespace}` : namespace;
    this.stats.openCalls.push({
      namespace,
      retention: isRetained ? "retained" : "bounded",
      hasAuthority: authority !== undefined,
    });

    const assertLive = (extra?: () => void): void => {
      authority?.assertCurrent();
      extra?.();
    };

    const enforceBoundedCapacityForInsert = (map: Map<string, StoredRow>, key: string): void => {
      if (isRetained || boundedMaxEntries === undefined || map.has(key)) {
        return;
      }
      if (boundedOverflowPolicy === "reject-new" && map.size >= boundedMaxEntries) {
        const error = new Error(
          `Plugin state namespace ${namespace} reached its ${boundedMaxEntries}-row limit`,
        ) as Error & { code: string };
        error.code = "PLUGIN_STATE_LIMIT_EXCEEDED";
        throw error;
      }
    };

    const observeNow = (key: string): KeyedStoreObservation<T> => {
      const row = this.getNamespaceMap(namespace).get(key);
      const value = row ? this.parseRow<T>(namespace, key, row) : undefined;
      return {
        value,
        comparison: this.makeComparison(storageNamespace, key, row),
      };
    };

    return {
      observe: async (key: string): Promise<KeyedStoreObservation<T>> => {
        this.stats.observeCalls += 1;
        assertLive();
        await Promise.resolve();
        const obs = observeNow(key);
        assertLive();
        return obs;
      },

      compareAndApply: async (
        key: string,
        comparison: string,
        intent: KeyedStoreCompareIntent<T>,
        opts?: { conditions: readonly KeyedStoreComparisonCondition[] },
      ): Promise<KeyedStoreCompareResult<T>> => {
        this.stats.compareAndApplyCalls += 1;
        assertLive();
        this.assertComparisonMatchesTarget(storageNamespace, key, comparison);
        if (intent.operation === "update" && intent.action === "set") {
          if (intent.ttlMs !== undefined) {
            throw new Error("Notebook stores reject per-write TTL");
          }
          // Pre-validate serialization and 1 MiB value cap on caller thread.
          this.serializeAndCheckCap(intent.value);
        }

        const commitAtomic = (): KeyedStoreCompareResult<T> => {
          // Final commit admission check inside transaction.
          assertLive();
          const map = this.getNamespaceMap(namespace);
          const currentRow = map.get(key);
          const currentComparison = this.makeComparison(storageNamespace, key, currentRow);
          if (currentComparison !== comparison) {
            return {
              status: "conflict",
              current: observeNow(key),
            };
          }

          if (opts?.conditions) {
            for (const condition of opts.conditions) {
              // Mirror OpenClaw 2026.12.3: compareAndApply validates condition.namespace as a
              // plain namespace (never prefixing "@retained."), so conditions match bounded stores
              // and reject retained-store comparison tokens with PLUGIN_STATE_INVALID_INPUT.
              if (!/^[a-z0-9][a-z0-9._-]*$/iu.test(condition.namespace)) {
                const error = new Error(
                  `plugin state namespace must be a safe path segment: ${condition.namespace}`,
                ) as Error & { code: string };
                error.code = "PLUGIN_STATE_INVALID_INPUT";
                throw error;
              }
              this.assertComparisonMatchesTarget(
                condition.namespace,
                condition.key,
                condition.comparison,
              );
              const condRow = this.getNamespaceMap(condition.namespace).get(condition.key);
              const actualCondCmp = this.makeComparison(
                condition.namespace,
                condition.key,
                condRow,
              );
              if (actualCondCmp !== condition.comparison) {
                return {
                  status: "conflict",
                  current: observeNow(key),
                };
              }
            }
          }

          if (intent.action === "keep") {
            return { status: "unchanged" };
          }
          if (intent.operation === "delete" && intent.action === "delete") {
            if (!currentRow) {
              return { status: "unchanged" };
            }
            map.delete(key);
            return { status: "applied" };
          }
          enforceBoundedCapacityForInsert(map, key);
          const rawJson = this.serializeAndCheckCap(intent.value);
          map.set(key, {
            rawJson,
            createdAt: this.nextTimestamp(),
          });
          return { status: "applied" };
        };

        await Promise.resolve();
        if (this.beforeCompareAndApplyHook) {
          const hookResult = await this.beforeCompareAndApplyHook({
            namespace,
            key,
            comparison,
            intent,
            ...(authority !== undefined ? { authority } : {}),
            commit: commitAtomic,
          });
          if (hookResult !== undefined) {
            return hookResult as KeyedStoreCompareResult<T>;
          }
        }

        return commitAtomic();
      },

      register: async (
        key: string,
        value: T,
        opts?: { ttlMs?: number; assertCurrent?: () => void },
      ): Promise<void> => {
        this.stats.registerCalls += 1;
        if (opts?.ttlMs !== undefined) {
          throw new Error("Retained stores reject per-write TTL");
        }
        assertLive(opts?.assertCurrent);
        const rawJson = this.serializeAndCheckCap(value);
        const commit = (): void => {
          assertLive(opts?.assertCurrent);
          this.getNamespaceMap(namespace).set(key, {
            rawJson,
            createdAt: this.nextTimestamp(),
          });
        };
        await Promise.resolve();
        if (this.beforeRegisterHook) {
          await this.beforeRegisterHook({
            namespace,
            key,
            value,
            ...(authority !== undefined ? { authority } : {}),
            commit,
          });
          return;
        }
        commit();
      },

      registerIfAbsent: async (
        key: string,
        value: T,
        opts?: { ttlMs?: number },
      ): Promise<boolean> => {
        this.stats.registerIfAbsentCalls += 1;
        if (opts?.ttlMs !== undefined) {
          throw new Error("Retained stores reject per-write TTL");
        }
        assertLive();
        const rawJson = this.serializeAndCheckCap(value);
        await Promise.resolve();
        assertLive();
        const map = this.getNamespaceMap(namespace);
        if (map.has(key)) {
          return false;
        }
        map.set(key, {
          rawJson,
          createdAt: this.nextTimestamp(),
        });
        return true;
      },

      lookup: async (key: string): Promise<T | undefined> => {
        this.stats.lookupCalls += 1;
        assertLive();
        await Promise.resolve();
        const row = this.getNamespaceMap(namespace).get(key);
        const value = row ? this.parseRow<T>(namespace, key, row) : undefined;
        assertLive();
        return value;
      },

      lookupMany: async (keys: readonly string[]): Promise<Array<KeyedStoreLookupResult<T>>> => {
        this.stats.lookupManyCalls += 1;
        assertLive();
        if (keys.length > 10_000) {
          const error = new Error("lookupMany limit exceeded") as Error & { code: string };
          error.code = "PLUGIN_STATE_INVALID_INPUT";
          throw error;
        }
        await Promise.resolve();
        const map = this.getNamespaceMap(namespace);
        const results: Array<KeyedStoreLookupResult<T>> = keys.map((key) => {
          const row = map.get(key);
          if (!row) {
            return { ok: true, value: undefined };
          }
          try {
            return { ok: true, value: this.parseRow<T>(namespace, key, row) };
          } catch (error) {
            return { ok: false, error: error as Error };
          }
        });
        assertLive();
        return results;
      },

      delete: async (
        key: string,
        opts?: { assertCurrent?: () => void; signal?: AbortSignal },
      ): Promise<boolean> => {
        this.stats.deleteCalls += 1;
        assertLive(opts?.assertCurrent);
        await Promise.resolve();
        assertLive(opts?.assertCurrent);
        return this.getNamespaceMap(namespace).delete(key);
      },

      entriesInKeyRange: async (range: KeyedStoreKeyRange): Promise<KeyedStoreEntry<T>[]> => {
        this.stats.entriesInKeyRangeCalls += 1;
        assertLive();
        if (!Number.isSafeInteger(range.limit) || range.limit < 1) {
          throw new Error("entriesInKeyRange limit must be a positive safe integer");
        }
        await Promise.resolve();
        const map = this.getNamespaceMap(namespace);
        const matchingKeys = [...map.keys()]
          .filter((key) => key >= range.keyStartInclusive && key < range.keyEndExclusive)
          .sort();
        if (range.order === "desc") {
          matchingKeys.reverse();
        }
        const sliced = matchingKeys.slice(0, range.limit);
        const entries: KeyedStoreEntry<T>[] = sliced.map((key) => {
          const row = map.get(key)!;
          return {
            key,
            value: this.parseRow<T>(namespace, key, row),
            createdAt: row.createdAt,
          };
        });
        assertLive();
        return entries;
      },
    };
  };
}
