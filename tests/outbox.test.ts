import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import { IDBFactory as FakeIDBFactory } from "fake-indexeddb";
import * as Y from "yjs";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/core";
import type { GatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import { registerNotebookPlugin } from "../src/index.js";
import {
INITIAL_NOTEBOOK_EPOCH,
  NOTEBOOK_RPC_METHODS,
  TEAM_NOTEBOOK_KEY,
  privateNotebookKeyForOwner,
} from "../src/shared/protocol.js";
import { FakeRetainedKeyedStoreHost } from "./helpers/fake-v2-store.js";
import { createNotebookLocalStore } from "../src/browser/local-store.js";
import { createPrivateNotebookProvider } from "../src/browser/private-provider.js";
import {
  TEAM_REMOTE_ORIGIN,
  createTeamNotebookProvider,
} from "../src/browser/team-provider.js";
import type { HostRpcClient } from "../src/browser/protocol-helpers.js";
import {
  TEST_TEAM_MEMBERS,
} from "./helpers/team-fixtures.js";

const ALEX_ID = TEST_TEAM_MEMBERS[0].profileId;
const MORGAN_ID = TEST_TEAM_MEMBERS[1].profileId;
const GATEWAY_SCOPE = "https://gateway.example.test";

type RegisteredHandler = (opts: GatewayRequestHandlerOptions) => Promise<void> | void;

class SyntheticBackendRpcHost {
  readonly storeHost = new FakeRetainedKeyedStoreHost();
  readonly handlers = new Map<string, RegisteredHandler>();
  nowMs = 1_765_000_000_000;
  revokedProfiles = new Set<string>();
  rpcInterceptor:
    | ((
        profileId: string,
        method: string,
        params: Record<string, unknown>,
        callNext: () => Promise<unknown>,
      ) => Promise<unknown>)
    | undefined;

  constructor() {
    const api = {
      id: "openclaw-notebook",
      name: "OpenClaw Notebook",
      pluginConfig: {
        teamMembers: [...TEST_TEAM_MEMBERS],
      },
      runtime: {
        state: {
          openKeyedStoreV2: this.storeHost.openKeyedStoreV2,
        },
      },
      registerGatewayMethod: (method: string, handler: RegisteredHandler) => {
        this.handlers.set(method, handler);
      },
    } as unknown as OpenClawPluginApi;

    registerNotebookPlugin(api, {
      getAuthority: () => this.authorityStorage.getStore(),
      now: () => this.nowMs,
    });
  }

  private readonly authorityStorage = new AsyncLocalStorage<GatewayRequestAuthorityV1>();

  clientFor(profileId: string, scopes: readonly string[] = ["operator.read", "operator.write"]): HostRpcClient {
    return {
      request: async <T = unknown>(
        method: string,
        params: Record<string, unknown> = {},
      ): Promise<T> => {
        const invoke = async (): Promise<unknown> => {
          const handler = this.handlers.get(method);
          if (!handler) {
            throw { code: "NOT_FOUND", message: `Unknown method: ${method}`, retryable: false };
          }
          const isRevoked = () => this.revokedProfiles.has(profileId);
          const assertCurrent = () => {
            if (isRevoked()) {
              throw new Error("Caller access revoked");
            }
          };
          const authority: GatewayRequestAuthorityV1 = {
            personProfileId: profileId,
            scopes: [...scopes],
            assertCurrent,
            revalidate: async () => {
              assertCurrent();
            },
          };

          let settled = false;
          let outcomeOk = false;
          let outcomePayload: unknown;
          let outcomeError: unknown;

          await this.authorityStorage.run(authority, async () => {
            await handler({
              method,
              params,
              client: { connId: `conn-${profileId}` },
              respond: (ok: boolean, payload: unknown, error: unknown) => {
                settled = true;
                outcomeOk = ok;
                outcomePayload = payload;
                outcomeError = error;
              },
              assertHandlerCurrent: assertCurrent,
            } as unknown as GatewayRequestHandlerOptions);
          });

          if (!settled) {
            throw { code: "INTERNAL_ERROR", message: "Handler did not respond", retryable: false };
          }
          if (!outcomeOk) {
            throw outcomeError;
          }
          return outcomePayload;
        };

        if (this.rpcInterceptor) {
          return (await this.rpcInterceptor(profileId, method, params, invoke)) as T;
        }
        return (await invoke()) as T;
      },
    };
  }
}

/**
 * Wraps a FakeIDBFactory so tests can inject transaction aborts AFTER request.onsuccess
 * (proving LocalStore waits for tx.oncomplete, never req.onsuccess) and QuotaExceededError.
 */
function createFaultyIdbFactory(
  baseFactory: IDBFactory,
  options: {
    abortWriteTransactionAfterPutSuccess?: () => boolean;
    denyOpen?: () => boolean;
  },
): IDBFactory {
  return {
    open(name: string, version?: number) {
      if (options.denyOpen?.()) {
        const fakeReq = {} as IDBOpenDBRequest;
        queueMicrotask(() => {
          Object.defineProperty(fakeReq, "error", {
            value: new DOMException("IndexedDB access denied", "SecurityError"),
          });
          fakeReq.onerror?.(new Event("error"));
        });
        return fakeReq;
      }
      const openReq = baseFactory.open(name, version);
      const origDbGetter = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(openReq),
        "result",
      );
      const wrapDb = (db: IDBDatabase): IDBDatabase => {
        const origTransaction = db.transaction.bind(db);
        const proxyDb = new Proxy(db, {
          get(target, prop, receiver) {
            if (prop === "transaction") {
              return (
                storeNames: string | Iterable<string>,
                mode?: IDBTransactionMode,
                txOptions?: IDBTransactionOptions,
              ) => {
                const tx = origTransaction(storeNames, mode, txOptions);
                if (mode === "readwrite" && options.abortWriteTransactionAfterPutSuccess?.()) {
                  const origObjectStore = tx.objectStore.bind(tx);
                  return new Proxy(tx, {
                    get(txTarget, txProp) {
                      if (txProp === "objectStore") {
                        return (storeName: string) => {
                          const store = origObjectStore(storeName);
                          return new Proxy(store, {
                            get(storeTarget, storeProp) {
                              if (storeProp === "put" || storeProp === "add") {
                                return (...args: unknown[]) => {
                                  const req = (
                                    Reflect.get(storeTarget, storeProp) as (
                                      ...a: unknown[]
                                    ) => IDBRequest
                                  ).apply(storeTarget, args);
                                  req.addEventListener("success", () => {
                                    // Abort AFTER request.onsuccess succeeds!
                                    try {
                                      txTarget.abort();
                                    } catch {
                                      // Ignore if already aborting
                                    }
                                  });
                                  return req;
                                };
                              }
                              const val = Reflect.get(storeTarget, storeProp);
                              return typeof val === "function" ? val.bind(storeTarget) : val;
                            },
                          });
                        };
                      }
                      const val = Reflect.get(txTarget, txProp);
                      return typeof val === "function" ? val.bind(txTarget) : val;
                    },
                    set(txTarget, txProp, value) {
                      Reflect.set(txTarget, txProp, value);
                      return true;
                    },
                  });
                }
                return tx;
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
        return proxyDb;
      };

      let wrappedDb: IDBDatabase | null = null;
      return new Proxy(openReq, {
        get(target, prop) {
          if (prop === "result") {
            const raw = origDbGetter ? origDbGetter.get?.call(target) : target.result;
            if (raw && typeof raw === "object" && "transaction" in raw) {
              wrappedDb ??= wrapDb(raw as IDBDatabase);
              return wrappedDb;
            }
            return raw;
          }
          const val = Reflect.get(target, prop);
          return typeof val === "function" ? val.bind(target) : val;
        },
        set(target, prop, value) {
          Reflect.set(target, prop, value);
          return true;
        },
      });
    },
    deleteDatabase: baseFactory.deleteDatabase.bind(baseFactory),
    cmp: baseFactory.cmp.bind(baseFactory),
    databases: baseFactory.databases?.bind(baseFactory),
  } as IDBFactory;
}

describe("Task 3 durable LocalStore, PrivateProvider, and TeamProvider outbox contracts", () => {
  it("resolves LocalStore writes ONLY on IDB tx.oncomplete (never req.onsuccess) and surfaces denied/quota failures truthfully", async () => {
    const rawIdb = new FakeIDBFactory();
    let shouldAbort = true;
    const faultyIdb = createFaultyIdbFactory(rawIdb, {
      abortWriteTransactionAfterPutSuccess: () => shouldAbort,
    });

    const store = createNotebookLocalStore({
      dbName: "test-tx-complete-1",
      indexedDB: faultyIdb,
    });
    await store.open();

    const owner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: privateNotebookKeyForOwner(ALEX_ID),
      editorId: "tab-alex-1",
    };

    // Put request succeeds, then transaction aborts -> MUST reject, NOT resolve!
    await expect(
      store.savePrivateDraft(owner, {
        epoch: INITIAL_NOTEBOOK_EPOCH,
        baseRevision: 0,
        localGeneration: 1,
        text: "must not claim saved",
        contentHash: "a".repeat(64),
        operationId: "op-abort-1",
        editorSeq: 1,
      }),
    ).rejects.toThrow();

    // Verify nothing was persisted from the aborted transaction.
    expect(await store.getPrivateDraft(owner)).toBeNull();

    // Now allow transaction completion -> resolves cleanly and persists.
    shouldAbort = false;
    const saved = await store.savePrivateDraft(owner, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      baseRevision: 0,
      localGeneration: 2,
      text: "truly committed",
      contentHash: "b".repeat(64),
      operationId: "op-ok-2",
      editorSeq: 2,
    });
    expect(saved.localGeneration).toBe(2);
    expect((await store.getPrivateDraft(owner))?.text).toBe("truly committed");
    store.close();

    // Denied IndexedDB open -> provider MUST surface failed + storageUnavailable, NEVER offline-device!
    const deniedIdb = createFaultyIdbFactory(new FakeIDBFactory(), {
      denyOpen: () => true,
    });
    const deniedStore = createNotebookLocalStore({
      dbName: "test-denied-idb",
      indexedDB: deniedIdb,
    });
    const backend = new SyntheticBackendRpcHost();
    const provider = createPrivateNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: deniedStore,
      owner,
      initialOnline: false,
      debounceMs: 20,
      maxWaitMs: 50,
    });
    await provider.start();
    await provider.setLocalText("typed while storage denied");
    const st = provider.getState().saveStatus;
    expect(st.status).toBe("failed");
    expect(st.storageUnavailable).toBe(true);
    expect(st.exportRequired).toBe(true);
    expect(st.status).not.toBe("offline-device");
    provider.dispose();
  });

  it("Private: crash/reload preserves committed local draft, old ACK never clears newer edit, and CAS conflict retains both drafts", async () => {
    const idb = new FakeIDBFactory();
    const backend = new SyntheticBackendRpcHost();
    const owner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: privateNotebookKeyForOwner(ALEX_ID),
      editorId: "tab-private-1",
    };

    // 1. Old ACK vs newer edit race
    let releaseSave1!: () => void;
    let save1Started!: () => void;
    const save1StartedPromise = new Promise<void>((r) => {
      save1Started = r;
    });
    const save1Gate = new Promise<void>((r) => {
      releaseSave1 = r;
    });
    let saveCalls = 0;

    backend.rpcInterceptor = async (_profile, method, _params, next) => {
      if (method === NOTEBOOK_RPC_METHODS.privateSave) {
        saveCalls += 1;
        if (saveCalls === 1) {
          save1Started();
          await save1Gate;
        }
      }
      return next();
    };

    const store1 = createNotebookLocalStore({ dbName: "test-private-race", indexedDB: idb });
    const provider1 = createPrivateNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: store1,
      owner,
      debounceMs: 10,
      maxWaitMs: 30,
      cleanRefreshMs: 60_000,
    });
    await provider1.start();

    await provider1.setLocalText("version 1");
    const flush1 = provider1.flushNow();
    await save1StartedPromise;

    // While save 1 is in flight, user types version 2 (generation 2).
    await provider1.setLocalText("version 2 newer draft");
    expect(provider1.getState().saveStatus.generation).toBeGreaterThan(1);

    // Now release ACK for save 1!
    releaseSave1();
    await flush1;

    // Old ACK for version 1 MUST NOT clear version 2 draft or falsely claim "server"!
    const persistedDraft = await store1.getPrivateDraft(owner);
    expect(persistedDraft?.text).toBe("version 2 newer draft");
    expect(provider1.getState().saveStatus.status).not.toBe("server");

    // Simulate crash/reload BEFORE version 2 reaches server!
    provider1.dispose();
    store1.close();
    backend.rpcInterceptor = undefined;

    // Meanwhile another device updates server to revision 2 ("other device edit") -> CAS conflict on reload!
    const otherDeviceRpc = backend.clientFor(ALEX_ID);
    const currentServer = await otherDeviceRpc.request<{ revision: number; epoch: number }>(
      NOTEBOOK_RPC_METHODS.privateGet,
      {},
    );
    expect(currentServer.revision).toBe(1);
    const otherText = "other device competing edit";
    const { sha256Utf8Hex } = await import("../src/browser/protocol-helpers.js");
    await otherDeviceRpc.request(NOTEBOOK_RPC_METHODS.privateSave, {
      epoch: currentServer.epoch,
      baseRevision: currentServer.revision,
      text: otherText,
      contentHash: sha256Utf8Hex(otherText),
      operationId: "other-device-op-1",
      editorId: "other-device-tab",
      editorSeq: 1,
    });

    // Reload tab-private-1: restores local draft BEFORE reconcile, detects CAS conflict, retains BOTH drafts!
    const store2 = createNotebookLocalStore({ dbName: "test-private-race", indexedDB: idb });
    const provider2 = createPrivateNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: store2,
      owner,
      debounceMs: 10,
      maxWaitMs: 30,
      cleanRefreshMs: 60_000,
    });
    const reloaded = await provider2.start();
    expect(reloaded.text).toBe("version 2 newer draft");
    await provider2.flushNow();

    const conflictState = provider2.getState();
    expect(conflictState.conflict).not.toBeNull();
    expect(conflictState.conflict?.currentText).toBe(otherText);
    expect(conflictState.text).toBe("version 2 newer draft");
    expect(conflictState.saveStatus.conflictActive).toBe(true);

    // Explicit resolution: Keep Mine saves cleanly over revision 2!
    await provider2.resolveConflictKeepMine();
    expect(provider2.getState().conflict).toBeNull();
    expect(provider2.getState().saveStatus.status).toBe("server");
    const finalServer = await otherDeviceRpc.request<{
      textBase64: string;
      textBytes: number;
      contentHash: string;
      revision: number;
    }>(NOTEBOOK_RPC_METHODS.privateGet, {});
    expect(Buffer.from(finalServer.textBase64, "base64").toString("utf8")).toBe(
      "version 2 newer draft",
    );
    expect(finalServer.revision).toBe(3);

    provider2.dispose();
    store2.close();
  });

  it("Team: reload restores causal checkpoint+outbox before remote reconcile, old ACK never clears newer op, and compaction preserves all unacked ops", async () => {
    const idb = new FakeIDBFactory();
    const backend = new SyntheticBackendRpcHost();
    const owner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: TEAM_NOTEBOOK_KEY,
      editorId: "team-tab-alex-1",
    };

    // Start online, sync initial empty doc, then go offline and create two separate local outbox ops.
    const store1 = createNotebookLocalStore({ dbName: "test-team-reload", indexedDB: idb });
    const provider1 = createTeamNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: store1,
      owner,
      pullIntervalMs: 60_000,
      editBatchMs: 10,
    });
    await provider1.start();

    // Commit op 1 online first so checkpoint has base causal state.
    provider1.doc.transact(() => {
      provider1.ytext.insert(0, "Base line\n");
    }, "local-edit");
    await provider1.flushLocalEdits();
    await provider1.pushOnce();
    expect(provider1.getState().saveStatus.status).toBe("server");

    // Go offline and author two unacked operations (seq 2 and seq 3).
    provider1.setOnline(false);
    provider1.doc.transact(() => {
      provider1.ytext.insert(provider1.ytext.length, "Offline A\n");
    }, "local-edit");
    await provider1.flushLocalEdits();

    provider1.doc.transact(() => {
      provider1.ytext.insert(provider1.ytext.length, "Offline B\n");
    }, "local-edit");
    await provider1.flushLocalEdits();

    expect(provider1.getState().saveStatus.status).toBe("offline-device");
    expect(provider1.getState().saveStatus.pendingCount).toBe(2);

    // Compact local causal checkpoint while 2 outbox ops are unacked -> MUST preserve both unacked ops!
    const compactRes = await provider1.compactLocalCheckpoint();
    expect(compactRes.preservedOutboxCount).toBe(2);

    // Simulate crash/reload!
    await provider1.dispose();
    store1.close();

    // While Alex's tab was crashed, Morgan pushes a concurrent remote edit to the server!
    const morganStore = createNotebookLocalStore({ dbName: "test-team-morgan", indexedDB: new FakeIDBFactory() });
    const morganProvider = createTeamNotebookProvider({
      rpc: backend.clientFor(MORGAN_ID),
      localStore: morganStore,
      owner: {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: MORGAN_ID,
        notebookKey: TEAM_NOTEBOOK_KEY,
        editorId: "team-tab-morgan-1",
      },
      pullIntervalMs: 60_000,
      editBatchMs: 10,
    });
    await morganProvider.start();
    morganProvider.doc.transact(() => {
      morganProvider.ytext.insert(0, "[Morgan] ");
    }, "local-edit");
    await morganProvider.flushLocalEdits();
    await morganProvider.pushOnce();
    await morganProvider.dispose();
    morganStore.close();

    // Intercept Alex's reload push: pause seq 2 ACK while checking exact-op clearing!
    let releasePush2!: () => void;
    let push2Started!: () => void;
    const push2StartedP = new Promise<void>((r) => {
      push2Started = r;
    });
    const push2Gate = new Promise<void>((r) => {
      releasePush2 = r;
    });
    const seenPushSeqs: number[] = [];

    backend.rpcInterceptor = async (profile, method, params, next) => {
      if (profile === ALEX_ID && method === NOTEBOOK_RPC_METHODS.teamPush) {
        const seq = params.editorSeq as number;
        seenPushSeqs.push(seq);
        if (seq === 2) {
          push2Started();
          await push2Gate;
        }
      }
      return next();
    };

    const store2 = createNotebookLocalStore({ dbName: "test-team-reload", indexedDB: idb });
    const provider2 = createTeamNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: store2,
      owner,
      pullIntervalMs: 60_000,
      editBatchMs: 10,
      initialOnline: true,
      autoPushOnStart: false,
    });

    // Start reloads local checkpoint+outbox BEFORE remote reconcile, then pulls Morgan's edit!
    await provider2.start();
    expect(provider2.getText()).toContain("[Morgan] ");
    expect(provider2.getText()).toContain("Base line\n");
    expect(provider2.getText()).toContain("Offline A\n");
    expect(provider2.getText()).toContain("Offline B\n");

    // Push seq 2, hold its ACK, release it -> seq 3 MUST STILL BE PENDING (not cleared by seq 2 ACK)!
    const p2 = provider2.pushOnce();
    await push2StartedP;
    releasePush2();
    await p2;

    const remainingAfterSeq2 = (await store2.getTeamState(owner)).outbox;
    expect(remainingAfterSeq2.map((op) => op.editorSeq)).toEqual([3]);
    expect(provider2.getState().saveStatus.status).not.toBe("server");

    // Now push seq 3 -> all ops acknowledged -> status becomes "server"!
    backend.rpcInterceptor = undefined;
    await provider2.pushOnce();
    expect((await store2.getTeamState(owner)).outbox).toHaveLength(0);
    expect(provider2.getState().saveStatus.status).toBe("server");
    expect(seenPushSeqs).toEqual([2]);

    const serverExport = await provider2.exportServerText();
    expect(serverExport.text).toBe(provider2.getText());
    expect(serverExport.text).toContain("[Morgan] ");
    expect(serverExport.text).toContain("Offline B\n");

    await provider2.dispose();
    store2.close();
  });

  it("Team: retries EXACT immutable operationId/bytes across SERVER_CAPACITY_EXCEEDED, WORKER_TIMEOUT, and network drops without repackaging, and handles multi-page pinnedGeneration + expiry", async () => {
    const idb = new FakeIDBFactory();
    const backend = new SyntheticBackendRpcHost();
    const owner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: TEAM_NOTEBOOK_KEY,
      editorId: "team-retry-alex",
    };

    const recordedPushes: Array<{
      operationId: string;
      editorSeq: number;
      updateBase64: string;
      updateSha256: string;
    }> = [];
    let pushAttempt = 0;

    backend.rpcInterceptor = async (_profile, method, params, next) => {
      if (method === NOTEBOOK_RPC_METHODS.teamPush) {
        pushAttempt += 1;
        recordedPushes.push({
          operationId: params.operationId as string,
          editorSeq: params.editorSeq as number,
          updateBase64: params.updateBase64 as string,
          updateSha256: params.updateSha256 as string,
        });
        if (pushAttempt === 1) {
          throw {
            code: "SERVER_CAPACITY_EXCEEDED",
            message: "Worker memory pressure",
            retryable: true,
            details: { reason: "worker_oom", maintenanceRequired: true },
          };
        }
        if (pushAttempt === 2) {
          throw {
            code: "WORKER_TIMEOUT",
            message: "Worker deadline exceeded",
            retryable: true,
            details: { reason: "worker_timeout" },
          };
        }
        if (pushAttempt === 3) {
          // Simulate server committed the write, then response was lost on the wire!
          await next();
          throw new TypeError("Network connection lost after commit");
        }
      }
      return next();
    };

    const store = createNotebookLocalStore({ dbName: "test-team-retry", indexedDB: idb });
    const provider = createTeamNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: store,
      owner,
      pullIntervalMs: 60_000,
      editBatchMs: 10,
      backoffBaseMs: 5,
      backoffMaxMs: 20,
    });
    await provider.start();

    provider.doc.transact(() => {
      provider.ytext.insert(0, "Exact immutable op payload");
    }, "local-edit");
    await provider.flushLocalEdits();

    // Attempt 1: SERVER_CAPACITY_EXCEEDED -> retryable maintenance backoff, NOT chain-stopped!
    await provider.pushOnce();
    expect(provider.getState().chainStopped).toBe(false);
    expect(provider.getState().saveStatus.maintenanceRequired).toBe(true);
    expect(provider.getState().saveStatus.errorCode).toBe("SERVER_CAPACITY_EXCEEDED");

    // Attempt 2: WORKER_TIMEOUT -> retryable backoff, NOT chain-stopped!
    await provider.pushOnce();
    expect(provider.getState().chainStopped).toBe(false);
    expect(provider.getState().saveStatus.errorCode).toBe("WORKER_TIMEOUT");

    // Attempt 3: server commits, wire drops -> uncertain outcome, op stays in outbox!
    await provider.pushOnce();
    expect((await store.getTeamState(owner)).outbox).toHaveLength(1);

    // Attempt 4: exact same operationId & bytes replays receipt from server without clock overlap rejection!
    await provider.pushOnce();
    expect(provider.getState().saveStatus.status).toBe("server");
    expect((await store.getTeamState(owner)).outbox).toHaveLength(0);

    // Prove EVERY attempt sent the EXACT SAME operationId, editorSeq, updateBase64, updateSha256!
    expect(recordedPushes).toHaveLength(4);
    for (const attempt of recordedPushes) {
      expect(attempt).toEqual(recordedPushes[0]);
    }

    // Now test multi-page pinnedGeneration continuation AND PINNED_GENERATION_EXPIRED restart!
    backend.rpcInterceptor = undefined;
    // Generate 5 updates on server from Alex so Morgan must pull multiple pages with tiny maxPageBytes.
    for (let i = 0; i < 5; i += 1) {
      provider.doc.transact(() => {
        provider.ytext.insert(provider.ytext.length, `\nPageItem-${i}-${"x".repeat(700)}`);
      }, "local-edit");
      await provider.flushLocalEdits();
      await provider.pushOnce();
    }

    const pullCalls: Array<{
      pinnedGeneration: string | undefined;
      cursor: unknown;
      sinceSeq: number | undefined;
    }> = [];
    let expiredOnce = false;
    backend.rpcInterceptor = async (profile, method, params, next) => {
      if (profile === MORGAN_ID && method === NOTEBOOK_RPC_METHODS.teamPull) {
        pullCalls.push({
          pinnedGeneration: params.pinnedGeneration as string | undefined,
          cursor: params.cursor,
          sinceSeq: params.sinceSeq as number | undefined,
        });
        if (!expiredOnce && params.pinnedGeneration !== undefined) {
          expiredOnce = true;
          throw {
            code: "PINNED_GENERATION_EXPIRED",
            message: "Pinned read expired",
            retryable: true,
          };
        }
      }
      return next();
    };

    const morganStore = createNotebookLocalStore({ dbName: "test-morgan-pinned", indexedDB: new FakeIDBFactory() });
    const morganProvider = createTeamNotebookProvider({
      rpc: backend.clientFor(MORGAN_ID),
      localStore: morganStore,
      owner: {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: MORGAN_ID,
        notebookKey: TEAM_NOTEBOOK_KEY,
        editorId: "morgan-pinned-tab",
      },
      maxPageBytes: 2_200,
      pullIntervalMs: 60_000,
      editBatchMs: 10,
    });
    await morganProvider.start();
    // After start (which catches up across pages and recovers from PINNED_GENERATION_EXPIRED), Morgan has full text!
    expect(morganProvider.getText()).toBe(provider.getText());
    // Must have sent pinnedGeneration on multi-page continuation, recovered on expiry, and subsequent clean pull has NO pinnedGeneration!
    expect(pullCalls.some((c) => typeof c.pinnedGeneration === "string" && c.cursor !== undefined)).toBe(true);
    const prevCount = pullCalls.length;
    await morganProvider.pullOnce();
    expect(pullCalls.length).toBe(prevCount + 1);
    expect(pullCalls[pullCalls.length - 1]?.pinnedGeneration).toBeUndefined();

    await morganProvider.dispose();
    morganStore.close();
    await provider.dispose();
    store.close();
  });

  it("isolates multiple tabs per user, stops bad causal chain on epoch mismatch/rejection with export, and quarantines/clears on account switch & revocation without cross-account replay", async () => {
    const sharedIdb = new FakeIDBFactory();
    const backend = new SyntheticBackendRpcHost();

    // Two tabs for Alex in the SAME IndexedDB -> distinct outboxes, no last-tab-wins clobber!
    const tab1Owner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: TEAM_NOTEBOOK_KEY,
      editorId: "alex-tab-A",
    };
    const tab2Owner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: TEAM_NOTEBOOK_KEY,
      editorId: "alex-tab-B",
    };
    const store = createNotebookLocalStore({ dbName: "test-isolation-switch", indexedDB: sharedIdb });

    const tab1 = createTeamNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: store,
      owner: tab1Owner,
      pullIntervalMs: 60_000,
      editBatchMs: 10,
      initialOnline: false,
    });
    const tab2 = createTeamNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: store,
      owner: tab2Owner,
      pullIntervalMs: 60_000,
      editBatchMs: 10,
      initialOnline: false,
    });
    await tab1.start();
    await tab2.start();

    tab1.doc.transact(() => {
      tab1.ytext.insert(0, "Tab A secret draft");
    }, "local-edit");
    await tab1.flushLocalEdits();

    tab2.doc.transact(() => {
      tab2.ytext.insert(0, "Tab B separate draft");
    }, "local-edit");
    await tab2.flushLocalEdits();

    expect((await store.getTeamState(tab1Owner)).outbox).toHaveLength(1);
    expect((await store.getTeamState(tab2Owner)).outbox).toHaveLength(1);
    expect(tab1.doc.clientID).not.toBe(tab2.doc.clientID);

    // Account switch: Alex -> Morgan! Must detect pending, produce export bundle, clear Alex caches, NEVER replay to Morgan!
    expect(await store.hasPendingForAccount(GATEWAY_SCOPE, ALEX_ID)).toBe(true);
    const exported = await store.quarantineAndClearAccount(GATEWAY_SCOPE, ALEX_ID, "account_switch");
    expect(exported.items.length).toBe(2);
    expect(exported.items.some((i) => i.text.includes("Tab A secret draft"))).toBe(true);
    expect(exported.items.some((i) => i.text.includes("Tab B separate draft"))).toBe(true);

    // Alex's active caches are cleared -> zero pending for Alex now.
    expect(await store.hasPendingForAccount(GATEWAY_SCOPE, ALEX_ID)).toBe(false);
    expect((await store.getTeamState(tab1Owner)).outbox).toHaveLength(0);
    expect((await store.getTeamState(tab2Owner)).outbox).toHaveLength(0);

    await tab1.dispose();
    await tab2.dispose();

    // Morgan opens Team notebook in the same browser IndexedDB -> sees ZERO of Alex's unacked drafts!
    const morganOwner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: MORGAN_ID,
      notebookKey: TEAM_NOTEBOOK_KEY,
      editorId: "morgan-tab-1",
    };
    const morganProvider = createTeamNotebookProvider({
      rpc: backend.clientFor(MORGAN_ID),
      localStore: store,
      owner: morganOwner,
      pullIntervalMs: 60_000,
      editBatchMs: 10,
    });
    await morganProvider.start();
    expect(morganProvider.getText()).toBe("");

    // Permanent rejection (EPOCH_MISMATCH) stops causal chain & preserves exportable pending text!
    backend.rpcInterceptor = async (_profile, method, _params, next) => {
      if (method === NOTEBOOK_RPC_METHODS.teamPush) {
        throw {
          code: "EPOCH_MISMATCH",
          message: "Notebook epoch changed",
          retryable: false,
        };
      }
      return next();
    };

    morganProvider.doc.transact(() => {
      morganProvider.ytext.insert(0, "Morgan pending before epoch mismatch");
    }, "local-edit");
    await morganProvider.flushLocalEdits();
    await morganProvider.pushOnce();

    expect(morganProvider.getState().chainStopped).toBe(true);
    expect(morganProvider.getState().saveStatus.status).toBe("failed");
    expect(morganProvider.getState().saveStatus.exportRequired).toBe(true);
    expect(morganProvider.exportLocalPendingText().text).toContain("Morgan pending before epoch mismatch");

    // Further edits while chain is stopped must NOT be pushed to server!
    const pushSpy = vi.fn();
    backend.rpcInterceptor = async (_profile, method, _params, next) => {
      if (method === NOTEBOOK_RPC_METHODS.teamPush) {
        pushSpy();
      }
      return next();
    };
    morganProvider.doc.transact(() => {
      morganProvider.ytext.insert(morganProvider.ytext.length, " extra");
    }, "local-edit");
    await morganProvider.flushLocalEdits();
    await morganProvider.pushOnce();
    expect(pushSpy).not.toHaveBeenCalled();

    // Revocation clears remote presence immediately and quarantines pending text.
    backend.rpcInterceptor = undefined;
    await morganProvider.resyncFreshFromServer();
    expect(morganProvider.getState().chainStopped).toBe(false);

    morganProvider.doc.transact(() => {
      morganProvider.ytext.insert(0, "Morgan pending before revocation");
    }, "local-edit");
    await morganProvider.flushLocalEdits();
    backend.revokedProfiles.add(MORGAN_ID);
    await morganProvider.pushOnce();

    expect(morganProvider.getState().saveStatus.quarantined).toBe(true);
    expect(morganProvider.getState().saveStatus.exportRequired).toBe(true);
    expect(morganProvider.getState().presence).toHaveLength(0);
    expect(morganProvider.exportLocalPendingText().text).toContain("Morgan pending before revocation");

    await morganProvider.dispose();
    store.close();
  });

  it("Team: filters TEAM_REMOTE_ORIGIN updates without echo, tracks own-only UndoManager, and stops presence when hidden/disconnected then resyncs first", async () => {
    const idb = new FakeIDBFactory();
    const backend = new SyntheticBackendRpcHost();
    const calls: string[] = [];
    backend.rpcInterceptor = async (_profile, method, _params, next) => {
      calls.push(method);
      return next();
    };

    const store = createNotebookLocalStore({ dbName: "test-origin-visibility", indexedDB: idb });
    const owner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: TEAM_NOTEBOOK_KEY,
      editorId: "alex-vis-tab",
    };
    const provider = createTeamNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: store,
      owner,
      pullIntervalMs: 60_000,
      editBatchMs: 10,
      cursorMinIntervalMs: 10,
    });
    await provider.start();

    // Own-only UndoManager must NOT undo remote updates!
    const localOrigin = Symbol("local-editor");
    const undoManager = new Y.UndoManager(provider.ytext, {
      trackedOrigins: new Set([localOrigin]),
    });

    provider.doc.transact(() => {
      provider.ytext.insert(0, "Alex ");
    }, localOrigin);

    // Apply a synthetic remote update with TEAM_REMOTE_ORIGIN -> must NOT enqueue to outbox or undo stack!
    const remoteDoc = new Y.Doc();
    remoteDoc.getText("content").insert(0, "Remote ");
    Y.applyUpdate(provider.doc, Y.encodeStateAsUpdate(remoteDoc), TEAM_REMOTE_ORIGIN);
    remoteDoc.destroy();

    await provider.flushLocalEdits();
    const outboxAfter = (await store.getTeamState(owner)).outbox;
    expect(outboxAfter).toHaveLength(1); // Only Alex's local edit, NOT remote echo!

    // Local undo removes ONLY Alex's edit, preserving Remote!
    undoManager.undo();
    expect(provider.getText()).toBe("Remote ");
    undoManager.destroy();

    // Report local selection while visible -> sends heartbeat, then hiding sends leave!
    const anchor = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(provider.ytext, 0));
    const head = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(provider.ytext, 0));
    const { bytesToBase64 } = await import("../src/browser/protocol-helpers.js");
    provider.reportLocalSelection({
      anchorBase64: bytesToBase64(anchor),
      headBase64: bytesToBase64(head),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toContain(NOTEBOOK_RPC_METHODS.teamPresenceHeartbeat);

    calls.length = 0;
    provider.setVisible(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toContain(NOTEBOOK_RPC_METHODS.teamPresenceLeave);
    expect(provider.getState().presence).toHaveLength(0);

    // Returning to visible resyncs with team.pull FIRST!
    calls.length = 0;
    provider.setVisible(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls[0]).toBe(NOTEBOOK_RPC_METHODS.teamPull);

    await provider.dispose();
    store.close();
  });

  // ---------------------------------------------------------------------------
  // Task 3 Fix Round 1 Regressions (F1–F5 / Probes P1–P8)
  // ---------------------------------------------------------------------------

  it("F1 (P8, P3, P1, P2): Private persists acknowledged seq and immutable sent op across reload, lost ACK + typing, and in-flight failure + typing", async () => {
    const fakeNet = (msg = "network disconnect") => new TypeError(msg);

    // P8: ordinary save -> same-tab reload (same editorId) -> edit must commit cleanly!
    {
      const idb = new FakeIDBFactory();
      const backend = new SyntheticBackendRpcHost();
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: privateNotebookKeyForOwner(ALEX_ID),
        editorId: "tab-p8",
      };
      const s1 = createNotebookLocalStore({ dbName: "fix-p8", indexedDB: idb });
      const p1 = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s1,
        owner,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
      });
      await p1.start();
      await p1.setLocalText("saved once");
      await p1.flushNow();
      expect(p1.getState().saveStatus.status).toBe("server");
      p1.dispose();
      s1.close();

      const s2 = createNotebookLocalStore({ dbName: "fix-p8", indexedDB: idb });
      const p2 = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s2,
        owner,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
      });
      await p2.start();
      await p2.setLocalText("saved once, edited after reload");
      await p2.flushNow();
      expect(p2.getState().saveStatus.status).toBe("server");
      expect(p2.getState().saveStatus.errorCode).toBeUndefined();
      const srv = await backend.clientFor(ALEX_ID).request<{ textBase64: string; revision: number }>(
        NOTEBOOK_RPC_METHODS.privateGet,
        {},
      );
      expect(Buffer.from(srv.textBase64, "base64").toString("utf8")).toBe(
        "saved once, edited after reload",
      );
      expect(srv.revision).toBe(2);
      p2.dispose();
      s2.close();
    }

    // P3: server commits, response lost -> reload same tab -> edit must commit cleanly!
    {
      const idb = new FakeIDBFactory();
      const backend = new SyntheticBackendRpcHost();
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: privateNotebookKeyForOwner(ALEX_ID),
        editorId: "tab-p3",
      };
      backend.rpcInterceptor = async (_p, method, _params, next) => {
        if (method === NOTEBOOK_RPC_METHODS.privateSave) {
          await next();
          throw fakeNet();
        }
        return next();
      };
      const s1 = createNotebookLocalStore({ dbName: "fix-p3", indexedDB: idb });
      const p1 = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s1,
        owner,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
        backoffBaseMs: 60_000,
        backoffMaxMs: 60_000,
      });
      await p1.start();
      await p1.setLocalText("hello");
      await p1.flushNow();
      p1.dispose();
      s1.close();
      backend.rpcInterceptor = undefined;

      const s2 = createNotebookLocalStore({ dbName: "fix-p3", indexedDB: idb });
      const p2 = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s2,
        owner,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
      });
      await p2.start();
      await p2.flushNow();
      expect(p2.getState().saveStatus.status).toBe("server");
      await p2.setLocalText("hello world");
      await p2.flushNow();
      expect(p2.getState().saveStatus.status).toBe("server");
      expect(p2.getState().saveStatus.errorCode).toBeUndefined();
      const srv = await backend.clientFor(ALEX_ID).request<{ textBase64: string; revision: number }>(
        NOTEBOOK_RPC_METHODS.privateGet,
        {},
      );
      expect(Buffer.from(srv.textBase64, "base64").toString("utf8")).toBe("hello world");
      expect(srv.revision).toBe(2);
      p2.dispose();
      s2.close();
    }

    // P1: commit-then-lost-ack followed by new typing BEFORE retry -> replays immutable op 1 then saves op 2!
    {
      const idb = new FakeIDBFactory();
      const backend = new SyntheticBackendRpcHost();
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: privateNotebookKeyForOwner(ALEX_ID),
        editorId: "tab-p1",
      };
      let drop = true;
      const seenOps: Array<{ operationId: string; editorSeq: number; text: string }> = [];
      backend.rpcInterceptor = async (_p, method, params, next) => {
        if (method === NOTEBOOK_RPC_METHODS.privateSave) {
          seenOps.push({
            operationId: String(params.operationId),
            editorSeq: Number(params.editorSeq),
            text: Buffer.from(String(params.textBase64), "base64").toString("utf8"),
          });
          if (drop) {
            drop = false;
            await next();
            throw fakeNet();
          }
        }
        return next();
      };
      const store = createNotebookLocalStore({ dbName: "fix-p1", indexedDB: idb });
      const prov = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: store,
        owner,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
        backoffBaseMs: 5,
        backoffMaxMs: 10,
      });
      await prov.start();
      await prov.setLocalText("first");
      await prov.flushNow(); // commits seq 1, response drops
      await prov.setLocalText("first second"); // user keeps typing BEFORE retry!
      await new Promise((r) => setTimeout(r, 150));
      await prov.flushNow();
      expect(prov.getState().saveStatus.status).toBe("server");
      expect(prov.getState().saveStatus.errorCode).toBeUndefined();
      expect(prov.getState().conflict).toBeNull();
      // Exact replay of first immutable op before sending newer draft!
      expect(seenOps.length).toBeGreaterThanOrEqual(3);
      expect(seenOps[1]).toEqual(seenOps[0]);
      expect(seenOps[2]?.editorSeq).toBe(2);
      expect(seenOps[2]?.text).toBe("first second");
      const srv = await backend.clientFor(ALEX_ID).request<{ textBase64: string; revision: number }>(
        NOTEBOOK_RPC_METHODS.privateGet,
        {},
      );
      expect(Buffer.from(srv.textBase64, "base64").toString("utf8")).toBe("first second");
      expect(srv.revision).toBe(2);
      prov.dispose();
      store.close();
    }

    // P2: typing during in-flight save whose network fails BEFORE commit -> exact retry then newer draft!
    {
      const idb = new FakeIDBFactory();
      const backend = new SyntheticBackendRpcHost();
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: privateNotebookKeyForOwner(ALEX_ID),
        editorId: "tab-p2",
      };
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let started!: () => void;
      const startedP = new Promise<void>((r) => {
        started = r;
      });
      let n = 0;
      backend.rpcInterceptor = async (_p, method, _params, next) => {
        if (method === NOTEBOOK_RPC_METHODS.privateSave && ++n === 1) {
          started();
          await gate;
          throw fakeNet();
        }
        return next();
      };
      const store = createNotebookLocalStore({ dbName: "fix-p2", indexedDB: idb });
      const prov = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: store,
        owner,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
        backoffBaseMs: 5,
        backoffMaxMs: 10,
      });
      await prov.start();
      await prov.setLocalText("a");
      const f = prov.flushNow();
      await startedP;
      await prov.setLocalText("ab");
      release();
      await f;
      await new Promise((r) => setTimeout(r, 150));
      await prov.flushNow();
      expect(prov.getState().saveStatus.status).toBe("server");
      expect(prov.getState().saveStatus.errorCode).toBeUndefined();
      const srv = await backend.clientFor(ALEX_ID).request<{ textBase64: string; revision: number }>(
        NOTEBOOK_RPC_METHODS.privateGet,
        {},
      );
      expect(Buffer.from(srv.textBase64, "base64").toString("utf8")).toBe("ab");
      prov.dispose();
      store.close();
    }
  });

  it("F2 (P4): Team abrupt reload WITHOUT manual compaction preserves pulled remote updates, own acked ops, and pending outbox + export", async () => {
    const idb = new FakeIDBFactory();
    const backend = new SyntheticBackendRpcHost();
    const owner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: TEAM_NOTEBOOK_KEY,
      editorId: "team-p4",
    };

    const s1 = createNotebookLocalStore({ dbName: "fix-p4", indexedDB: idb });
    const p1 = createTeamNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: s1,
      owner,
      pullIntervalMs: 60_000,
      editBatchMs: 5,
    });
    await p1.start();

    // Morgan pushes a line, Alex pulls it
    const morganStore = createNotebookLocalStore({
      dbName: "fix-p4-morgan",
      indexedDB: new FakeIDBFactory(),
    });
    const morgan = createTeamNotebookProvider({
      rpc: backend.clientFor(MORGAN_ID),
      localStore: morganStore,
      owner: {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: MORGAN_ID,
        notebookKey: TEAM_NOTEBOOK_KEY,
        editorId: "team-morgan-p4",
      },
      pullIntervalMs: 60_000,
      editBatchMs: 5,
    });
    await morgan.start();
    morgan.doc.transact(() => {
      morgan.ytext.insert(0, "MORGAN-LINE\n");
    }, "local-edit");
    await morgan.flushLocalEdits();
    await morgan.pushOnce();
    await p1.pullOnce();

    // Alex types and gets acked (WITHOUT calling compactLocalCheckpoint!)
    p1.doc.transact(() => {
      p1.ytext.insert(p1.ytext.length, "ALEX-ACKED\n");
    }, "local-edit");
    await p1.flushLocalEdits();
    await p1.pushOnce();

    // Alex goes offline and types a pending edit (still NO manual compactLocalCheckpoint!)
    p1.setOnline(false);
    p1.doc.transact(() => {
      p1.ytext.insert(p1.ytext.length, "ALEX-PENDING\n");
    }, "local-edit");
    await p1.flushLocalEdits();
    expect(p1.getText()).toBe("MORGAN-LINE\nALEX-ACKED\nALEX-PENDING\n");

    // Verify offline pending export BEFORE reload reconstructs the FULL text (not empty!)
    const offlineExport = await s1.exportPendingForAccount(GATEWAY_SCOPE, ALEX_ID, "check");
    expect(offlineExport.items).toHaveLength(1);
    expect(offlineExport.items[0]?.text).toBe("MORGAN-LINE\nALEX-ACKED\nALEX-PENDING\n");

    // Abrupt crash/reload WITHOUT manual compaction!
    await p1.dispose();
    s1.close();

    const s2 = createNotebookLocalStore({ dbName: "fix-p4", indexedDB: idb });
    const p2 = createTeamNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: s2,
      owner,
      pullIntervalMs: 60_000,
      editBatchMs: 5,
      autoPushOnStart: false,
    });
    await p2.start();
    expect(p2.getText()).toBe("MORGAN-LINE\nALEX-ACKED\nALEX-PENDING\n");

    // Push pending op -> local and server converge to identical full text!
    await p2.pushOnce();
    const srv = await p2.exportServerText();
    expect(srv.text).toBe("MORGAN-LINE\nALEX-ACKED\nALEX-PENDING\n");
    expect(p2.getText()).toBe(srv.text);
    expect(p2.getState().saveStatus.status).toBe("server");

    await p2.dispose();
    s2.close();
    await morgan.dispose();
    morganStore.close();
  });

  it("F3 (P5, P7): Team recovery uses durable seq across failures & reloads and retries exact operationId on lost response yielding exactly ONE block", async () => {
    const fakeNet = () => new TypeError("network drop after recovery commit");

    // P5: first recovery succeeds -> bad hash fails -> valid retry succeeds -> reload same tab -> recovery succeeds!
    {
      const idb = new FakeIDBFactory();
      const backend = new SyntheticBackendRpcHost();
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: TEAM_NOTEBOOK_KEY,
        editorId: "team-p5",
      };
      const s1 = createNotebookLocalStore({ dbName: "fix-p5", indexedDB: idb });
      const p1 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s1,
        owner,
        pullIntervalMs: 60_000,
        editBatchMs: 5,
      });
      await p1.start();
      p1.doc.transact(() => {
        p1.ytext.insert(0, "hist text\n");
      }, "local-edit");
      await p1.flushLocalEdits();
      await p1.pushOnce();
      const entry = (await p1.listHistory()).entries[0]!;

      const r1 = await p1.recoverHistory(entry.historyId, entry.contentHash);
      expect(r1.status).toBe("committed");

      // Definite failure with bad hash must NOT advance sequence or cause SEQUENCE_GAP!
      await expect(p1.recoverHistory(entry.historyId, "0".repeat(64))).rejects.toMatchObject({
        code: "HASH_MISMATCH",
      });

      const r2 = await p1.recoverHistory(entry.historyId, entry.contentHash);
      expect(r2.status).toBe("committed");
      expect(r2.replayed).toBe(false);
      await p1.dispose();
      s1.close();

      // Reload same tab (same editorId + same IDB) -> next recovery must NOT hit SEQUENCE_CONFLICT!
      const s2 = createNotebookLocalStore({ dbName: "fix-p5", indexedDB: idb });
      const p2 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s2,
        owner,
        pullIntervalMs: 60_000,
        editBatchMs: 5,
      });
      await p2.start();
      const r3 = await p2.recoverHistory(entry.historyId, entry.contentHash);
      expect(r3.status).toBe("committed");
      expect(r3.replayed).toBe(false);
      await p2.dispose();
      s2.close();
    }

    // P7: server commits recovery, wire drops -> retry (even after reload!) replays exact operationId -> EXACTLY ONE block!
    {
      const idb = new FakeIDBFactory();
      const backend = new SyntheticBackendRpcHost();
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: TEAM_NOTEBOOK_KEY,
        editorId: "team-p7",
      };
      const s1 = createNotebookLocalStore({ dbName: "fix-p7", indexedDB: idb });
      const p1 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s1,
        owner,
        pullIntervalMs: 60_000,
        editBatchMs: 5,
      });
      await p1.start();
      p1.doc.transact(() => {
        p1.ytext.insert(0, "hist\n");
      }, "local-edit");
      await p1.flushLocalEdits();
      await p1.pushOnce();
      const entry = (await p1.listHistory()).entries[0]!;

      let drop = true;
      backend.rpcInterceptor = async (_p, method, _params, next) => {
        if (method === NOTEBOOK_RPC_METHODS.teamRecover && drop) {
          drop = false;
          await next();
          throw fakeNet();
        }
        return next();
      };

      await expect(p1.recoverHistory(entry.historyId, entry.contentHash)).rejects.toThrow(
        /network drop/,
      );

      // Retry exact confirmation -> MUST replay receipt and NEVER append a second block!
      const r2 = await p1.recoverHistory(entry.historyId, entry.contentHash);
      expect(r2.status).toBe("committed");
      expect(r2.replayed).toBe(true);
      const srv = await p1.exportServerText();
      expect((srv.text.match(/Recovered by/g) ?? []).length).toBe(1);

      await p1.dispose();
      s1.close();
    }
  });

  it("F4 (P6): Private restore refuses while a local draft is pending (debounce/backoff) and preserves any draft typed concurrently during restore", async () => {
    const idb = new FakeIDBFactory();
    const backend = new SyntheticBackendRpcHost();
    const owner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: privateNotebookKeyForOwner(ALEX_ID),
      editorId: "tab-p6",
    };
    const store = createNotebookLocalStore({ dbName: "fix-p6", indexedDB: idb });
    const prov = createPrivateNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: store,
      owner,
      debounceMs: 60_000,
      maxWaitMs: 60_000,
      cleanRefreshMs: 60_000,
    });
    await prov.start();
    await prov.setLocalText("v1 saved");
    await prov.flushNow();
    backend.nowMs += 120_000;
    await prov.setLocalText("v2 saved");
    await prov.flushNow();
    const list = await prov.listHistory();
    const oldest = list.entries[list.entries.length - 1]!;

    // 1. P6: unsent local draft in debounce window -> restore MUST refuse and preserve local draft!
    await prov.setLocalText("v2 saved + UNSAVED PENDING WORK");
    await expect(prov.restoreHistory(oldest.historyId, oldest.contentHash)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(prov.getState().text).toBe("v2 saved + UNSAVED PENDING WORK");
    expect((await store.getPrivateDraft(owner))?.text).toBe("v2 saved + UNSAVED PENDING WORK");

    // Flush pending draft so notebook is clean, then test concurrent typing DURING restore RPC!
    await prov.flushNow();
    expect(prov.getState().saveStatus.status).toBe("server");

    let releaseRestore!: () => void;
    let restoreStarted!: () => void;
    const restoreStartedP = new Promise<void>((r) => {
      restoreStarted = r;
    });
    const restoreGate = new Promise<void>((r) => {
      releaseRestore = r;
    });
    backend.rpcInterceptor = async (_p, method, _params, next) => {
      if (method === NOTEBOOK_RPC_METHODS.privateRestore) {
        restoreStarted();
        await restoreGate;
      }
      return next();
    };

    const restorePromise = prov.restoreHistory(oldest.historyId, oldest.contentHash);
    await restoreStartedP;

    // User types a new local draft WHILE restore is in flight!
    await prov.setLocalText("TYPED CONCURRENTLY DURING RESTORE");
    releaseRestore();
    const restoreRes = await restorePromise;
    expect(restoreRes.status).toBe("committed");

    // Concurrent local draft MUST NOT be erased; BOTH drafts preserved via conflict!
    expect(prov.getState().text).toBe("TYPED CONCURRENTLY DURING RESTORE");
    expect((await store.getPrivateDraft(owner))?.text).toBe("TYPED CONCURRENTLY DURING RESTORE");
    expect(prov.getState().conflict?.currentText).toBe("v1 saved");

    prov.dispose();
    store.close();
  });

  it("F5: owner-scoped quarantine blocks cross-owner reads/exports, deletes immediately on owner export/dismiss, and prunes after bounded retention TTL", async () => {
    const idb = new FakeIDBFactory();
    let nowMs = 1_765_000_000_000;
    const store = createNotebookLocalStore({
      dbName: "fix-f5-recovery",
      indexedDB: idb,
      now: () => nowMs,
      quarantineRetentionMs: 60_000, // 60s bounded TTL for test
    });
    await store.open();

    const alexOwner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: privateNotebookKeyForOwner(ALEX_ID),
      editorId: "alex-f5-tab",
    };

    await store.savePrivateDraft(alexOwner, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      baseRevision: 0,
      localGeneration: 1,
      text: "Alex strictly private secret",
      contentHash: "c".repeat(64),
      operationId: "alex-op-1",
      editorSeq: 1,
    });

    // Account switch quarantines Alex's pending draft under Alex's profile and clears active caches.
    await store.quarantineAndClearAccount(GATEWAY_SCOPE, ALEX_ID, "account_switch");
    expect(await store.hasPendingForAccount(GATEWAY_SCOPE, ALEX_ID)).toBe(false);
    expect(await store.getPrivateDraft(alexOwner)).toBeNull();

    // Wrong owner (Morgan) sees ZERO recovery records and CANNOT delete Alex's records!
    const morganRecs = await store.listOwnerRecoveryExports(GATEWAY_SCOPE, MORGAN_ID);
    expect(morganRecs).toHaveLength(0);

    // Original authenticated owner (Alex) sees ONLY his own recovery record!
    const alexRecs = await store.listOwnerRecoveryExports(GATEWAY_SCOPE, ALEX_ID);
    expect(alexRecs).toHaveLength(1);
    expect(alexRecs[0]?.text).toBe("Alex strictly private secret");
    expect(alexRecs[0]?.expiresAtMs).toBe(nowMs + 60_000);

    // Wrong owner attempting to delete Alex's quarantineId deletes 0 records.
    expect(
      await store.deleteQuarantineExports(GATEWAY_SCOPE, MORGAN_ID, [alexRecs[0]!.quarantineId]),
    ).toBe(0);
    expect(await store.listOwnerRecoveryExports(GATEWAY_SCOPE, ALEX_ID)).toHaveLength(1);

    // Owner export/dismiss deletes immediately!
    expect(
      await store.deleteQuarantineExports(GATEWAY_SCOPE, ALEX_ID, [alexRecs[0]!.quarantineId]),
    ).toBe(1);
    expect(await store.listOwnerRecoveryExports(GATEWAY_SCOPE, ALEX_ID)).toHaveLength(0);

    // Bounded retention TTL: quarantine another draft, advance clock past TTL -> pruned permanently!
    await store.savePrivateDraft(alexOwner, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      baseRevision: 0,
      localGeneration: 2,
      text: "Alex expiring secret",
      contentHash: "d".repeat(64),
      operationId: "alex-op-2",
      editorSeq: 2,
    });
    await store.quarantineAndClearAccount(GATEWAY_SCOPE, ALEX_ID, "account_switch");
    expect(await store.listOwnerRecoveryExports(GATEWAY_SCOPE, ALEX_ID)).toHaveLength(1);

    nowMs += 60_001;
    const pruned = await store.pruneExpiredQuarantineExports(GATEWAY_SCOPE);
    expect(pruned).toBe(1);
    expect(await store.listOwnerRecoveryExports(GATEWAY_SCOPE, ALEX_ID)).toHaveLength(0);

    store.close();
  });

  // ---------------------------------------------------------------------------
  // Task 3 Fix Round 2 Regressions (N1 & N2)
  // ---------------------------------------------------------------------------

  it("N1: Team pull/ACK checkpointing NEVER captures unsealed buffered edits or in-flight seal edits (no false server status or DEPENDENCY_GAP after crash)", async () => {
    // 1. Pull variant & ACK variant inside the 100ms edit-batch window (no manual compaction!)
    for (const variant of ["pull", "ack"] as const) {
      const idb = new FakeIDBFactory();
      const backend = new SyntheticBackendRpcHost();
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: TEAM_NOTEBOOK_KEY,
        editorId: `team-n1-${variant}`,
      };
      const s1 = createNotebookLocalStore({ dbName: `fix2-n1-${variant}`, indexedDB: idb });
      const p1 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s1,
        owner,
        pullIntervalMs: 600_000,
        editBatchMs: 600_000, // Keep edit unsealed in buffer during pull/ack!
      });
      await p1.start();

      const morganStore = createNotebookLocalStore({
        dbName: `fix2-n1-morgan-${variant}`,
        indexedDB: new FakeIDBFactory(),
      });
      const morgan = createTeamNotebookProvider({
        rpc: backend.clientFor(MORGAN_ID),
        localStore: morganStore,
        owner: {
          gatewayScope: GATEWAY_SCOPE,
          personProfileId: MORGAN_ID,
          notebookKey: TEAM_NOTEBOOK_KEY,
          editorId: `team-n1-morgan-${variant}`,
        },
        pullIntervalMs: 600_000,
        editBatchMs: 5,
      });
      await morgan.start();

      if (variant === "pull") {
        morgan.doc.transact(() => {
          morgan.ytext.insert(0, "MORGAN\n");
        }, "local-edit");
        await morgan.flushLocalEdits();
        await morgan.pushOnce();
        // Alex types unsealed edit still inside batch buffer, then pulls Morgan's update!
        p1.doc.transact(() => {
          p1.ytext.insert(p1.ytext.length, "ALEX-UNSENT\n");
        }, "local-edit");
        await p1.pullOnce();
      } else {
        // Op A is sealed; Alex types unsealed edit B into buffer, then op A is ACKed!
        p1.doc.transact(() => {
          p1.ytext.insert(0, "ALEX-A\n");
        }, "local-edit");
        await p1.flushLocalEdits();
        p1.doc.transact(() => {
          p1.ytext.insert(p1.ytext.length, "ALEX-UNSENT\n");
        }, "local-edit");
        await p1.pushOnce();
      }

      // Verify persisted checkpoint did NOT leak unsealed "ALEX-UNSENT\n" without an outbox op!
      const persistedBeforeCrash = await s1.getTeamState(owner);
      expect(persistedBeforeCrash.outbox).toHaveLength(0);

      // Simulate abrupt crash (no dispose/flush) -> reload in fresh provider!
      const s2 = createNotebookLocalStore({ dbName: `fix2-n1-${variant}`, indexedDB: idb });
      const p2 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s2,
        owner,
        pullIntervalMs: 600_000,
        editBatchMs: 5,
        autoPushOnStart: false,
      });
      await p2.start();

      const srvBefore = await p2.exportServerText();
      // Local text MUST match authoritative server text (NO orphaned ALEX-UNSENT with false server status!)
      expect(p2.getText()).toBe(srvBefore.text);
      expect(p2.getText()).not.toContain("ALEX-UNSENT");
      expect(p2.getState().saveStatus.status).toBe("server");
      expect(p2.getState().saveStatus.pendingCount).toBe(0);

      // Next edit in the reloaded tab MUST commit cleanly (NO DEPENDENCY_GAP chain stop!)
      p2.doc.transact(() => {
        p2.ytext.insert(p2.ytext.length, "AFTER\n");
      }, "local-edit");
      await p2.flushLocalEdits();
      await p2.pushOnce();

      const stAfter = p2.getState();
      expect(stAfter.chainStopped).toBe(false);
      expect(stAfter.quarantinedText).toBeNull();
      expect(stAfter.saveStatus.status).toBe("server");
      const srvAfter = await p2.exportServerText();
      expect(srvAfter.text).toBe(`${srvBefore.text}AFTER\n`);
      expect(p2.getText()).toBe(srvAfter.text);

      await p2.dispose();
      s2.close();
      await morgan.dispose();
      morganStore.close();
    }

    // 2. Concurrent sealInFlight boundary: flushLocalEdits() spliced bufferedLocalUpdates and is
    // mid-await on IDB appendTeamOutboxOp when pullOnce() runs -> must NOT leak unpersisted structs
    // if crash occurs before seal completes, AND once seal completes, deferred checkpoint persists so
    // pending export & reload include full text!
    {
      const idb = new FakeIDBFactory();
      const backend = new SyntheticBackendRpcHost();
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: TEAM_NOTEBOOK_KEY,
        editorId: "team-n1-sealinflight",
      };
      const baseStore = createNotebookLocalStore({ dbName: "fix2-n1-seal", indexedDB: idb });
      let pauseAppend = false;
      let appendStarted!: () => void;
      const appendStartedP = new Promise<void>((r) => {
        appendStarted = r;
      });
      let releaseAppend!: () => void;
      const appendGate = new Promise<void>((r) => {
        releaseAppend = r;
      });
      const wrappedStore: typeof baseStore = {
        ...baseStore,
        get available() {
          return baseStore.available;
        },
        async appendTeamOutboxOp(o, op, meta) {
          if (pauseAppend) {
            pauseAppend = false;
            appendStarted();
            await appendGate;
          }
          return baseStore.appendTeamOutboxOp(o, op, meta);
        },
      };

      const p1 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: wrappedStore,
        owner,
        pullIntervalMs: 600_000,
        editBatchMs: 600_000,
      });
      await p1.start();

      // Morgan pushes a line to server
      const morganStore = createNotebookLocalStore({
        dbName: "fix2-n1-seal-morgan",
        indexedDB: new FakeIDBFactory(),
      });
      const morgan = createTeamNotebookProvider({
        rpc: backend.clientFor(MORGAN_ID),
        localStore: morganStore,
        owner: {
          gatewayScope: GATEWAY_SCOPE,
          personProfileId: MORGAN_ID,
          notebookKey: TEAM_NOTEBOOK_KEY,
          editorId: "team-n1-seal-morgan",
        },
        pullIntervalMs: 600_000,
        editBatchMs: 5,
      });
      await morgan.start();
      morgan.doc.transact(() => {
        morgan.ytext.insert(0, "MORGAN-INFLIGHT\n");
      }, "local-edit");
      await morgan.flushLocalEdits();
      await morgan.pushOnce();

      // Alex types and starts sealing (paused inside IDB appendTeamOutboxOp: bufferedLocalUpdates is now empty, sealInFlight !== null!)
      p1.doc.transact(() => {
        p1.ytext.insert(p1.ytext.length, "ALEX-SEALING\n");
      }, "local-edit");
      pauseAppend = true;
      const sealPromise = p1.flushLocalEdits();
      await appendStartedP;

      // While sealInFlight is paused, pull Morgan's edit -> MUST defer checkpoint, NOT encode ALEX-SEALING!
      await p1.pullOnce();
      const midSealState = await baseStore.getTeamState(owner);
      expect(midSealState.outbox).toHaveLength(0);
      // Verify mid-seal checkpoint does NOT contain ALEX-SEALING
      const probeDoc = new Y.Doc({ gc: true });
      if (midSealState.checkpoint && midSealState.checkpoint.stateUpdate.byteLength > 0) {
        Y.applyUpdate(probeDoc, midSealState.checkpoint.stateUpdate);
      }
      expect(probeDoc.getText("content").toString()).not.toContain("ALEX-SEALING");
      probeDoc.destroy();

      // Release seal -> outbox op commits AND deferred checkpoint flushes cleanly!
      releaseAppend();
      await sealPromise;

      const afterSealExport = await baseStore.exportPendingForAccount(
        GATEWAY_SCOPE,
        ALEX_ID,
        "check",
      );
      expect(afterSealExport.items).toHaveLength(1);
      expect(afterSealExport.items[0]?.text).toContain("MORGAN-INFLIGHT\n");
      expect(afterSealExport.items[0]?.text).toContain("ALEX-SEALING\n");

      // Abrupt reload after seal -> restores BOTH Morgan's line and Alex's pending op, status NOT "server", pushes & converges!
      const s2 = createNotebookLocalStore({ dbName: "fix2-n1-seal", indexedDB: idb });
      const p2 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s2,
        owner,
        pullIntervalMs: 600_000,
        editBatchMs: 5,
        autoPushOnStart: false,
      });
      await p2.start();
      expect(p2.getState().saveStatus.status).not.toBe("server");
      expect(p2.getState().saveStatus.pendingCount).toBe(1);
      expect(p2.getText()).toContain("MORGAN-INFLIGHT\n");
      expect(p2.getText()).toContain("ALEX-SEALING\n");

      await p2.pushOnce();
      p2.doc.transact(() => {
        p2.ytext.insert(p2.ytext.length, "NEXT\n");
      }, "local-edit");
      await p2.flushLocalEdits();
      await p2.pushOnce();
      expect(p2.getState().saveStatus.status).toBe("server");
      expect((await p2.exportServerText()).text).toBe(p2.getText());

      await p2.dispose();
      s2.close();
      await morgan.dispose();
      morganStore.close();
    }
  });

  // ---------------------------------------------------------------------------
  // Task 3 Fix Round 3 Regressions (NB1 & NB2 / Probes R1 & R2)
  // ---------------------------------------------------------------------------

  it("NB1 (R2): oversized buffered paste + pull -> BUDGET_EXCEEDED quarantine NEVER leaks unappended paste into checkpoint; reload stays truthful, keeps quarantine recovery export, and next edit converges", async () => {
    const idb = new FakeIDBFactory();
    const backend = new SyntheticBackendRpcHost();
    const owner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: TEAM_NOTEBOOK_KEY,
      editorId: "team-nb1-r2",
    };

    const s1 = createNotebookLocalStore({ dbName: "fix3-nb1", indexedDB: idb });
    const p1 = createTeamNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: s1,
      owner,
      pullIntervalMs: 600_000,
      editBatchMs: 600_000,
    });
    await p1.start();

    const morganStore = createNotebookLocalStore({
      dbName: "fix3-nb1-morgan",
      indexedDB: new FakeIDBFactory(),
    });
    const morgan = createTeamNotebookProvider({
      rpc: backend.clientFor(MORGAN_ID),
      localStore: morganStore,
      owner: {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: MORGAN_ID,
        notebookKey: TEAM_NOTEBOOK_KEY,
        editorId: "team-nb1-morgan",
      },
      pullIntervalMs: 600_000,
      editBatchMs: 5,
    });
    await morgan.start();
    morgan.doc.transact(() => {
      morgan.ytext.insert(0, "MORGAN\n");
    }, "local-edit");
    await morgan.flushLocalEdits();
    await morgan.pushOnce();

    // Alex pastes 270 KiB (> 256 KiB update limit) while buffered, pulls Morgan's line, then seals -> BUDGET_EXCEEDED!
    const oversizedPaste = "X".repeat(270 * 1024);
    p1.doc.transact(() => {
      p1.ytext.insert(0, oversizedPaste);
    }, "local-edit");
    await p1.pullOnce();
    await p1.flushLocalEdits();

    // Before reload: chain stopped, failed status, full pending text exportable AND stored in owner recovery!
    const st1 = p1.getState();
    expect(st1.chainStopped).toBe(true);
    expect(st1.saveStatus.status).toBe("failed");
    expect(st1.quarantineReason).toBe("BUDGET_EXCEEDED");
    expect(p1.exportLocalPendingText().text.length).toBeGreaterThanOrEqual(270 * 1024);

    // Persisted checkpoint MUST NOT contain the unappended 270 KiB paste!
    const persisted = await s1.getTeamState(owner);
    expect(persisted.outbox).toHaveLength(0);
    expect(persisted.checkpoint?.stateUpdate.byteLength ?? 0).toBeLessThan(1024);

    // Owner recovery export preserves Alex's complete rejected text for explicit download!
    const ownerRecoveries = await s1.listOwnerRecoveryExports(GATEWAY_SCOPE, ALEX_ID);
    expect(ownerRecoveries).toHaveLength(1);
    expect(ownerRecoveries[0]?.text).toContain(oversizedPaste);
    expect(ownerRecoveries[0]?.text).toContain("MORGAN\n");

    // Reload -> local state matches server ("MORGAN\n"), NO false "server" status on 276 KB unaccepted text!
    const s2 = createNotebookLocalStore({ dbName: "fix3-nb1", indexedDB: idb });
    const p2 = createTeamNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: s2,
      owner,
      pullIntervalMs: 600_000,
      editBatchMs: 5,
      autoPushOnStart: false,
    });
    await p2.start();
    const srv0 = await p2.exportServerText();
    expect(srv0.text).toBe("MORGAN\n");
    expect(p2.getText()).toBe("MORGAN\n");
    expect(p2.getState().saveStatus.status).toBe("server");
    expect(p2.getState().saveStatus.pendingCount).toBe(0);

    // Subsequent valid edit in reloaded tab MUST commit & converge (NO DEPENDENCY_GAP)!
    p2.doc.transact(() => {
      p2.ytext.insert(0, "AFTER\n");
    }, "local-edit");
    await p2.flushLocalEdits();
    await p2.pushOnce();

    expect(p2.getState().chainStopped).toBe(false);
    expect(p2.getState().saveStatus.status).toBe("server");
    const srv1 = await p2.exportServerText();
    expect(srv1.text).toBe("AFTER\nMORGAN\n");
    expect(p2.getText()).toBe(srv1.text);

    await p2.dispose();
    s2.close();
    await morgan.dispose();
    morganStore.close();
  });

  it("NB2 (R1 + mixed old-pending/new-fresh-client): ACK while newer edit buffered preserves own accepted causal state across offline reload with fresh clientID and zero clock collision", async () => {
    // Part A (R1): ACK of ALEX-A while ALEX-UNSENT buffered -> crash -> OFFLINE reload -> edit offline -> reconnect!
    {
      const idb = new FakeIDBFactory();
      const backend = new SyntheticBackendRpcHost();
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: TEAM_NOTEBOOK_KEY,
        editorId: "team-nb2-r1",
      };
      const s1 = createNotebookLocalStore({ dbName: "fix3-nb2-r1", indexedDB: idb });
      const p1 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s1,
        owner,
        pullIntervalMs: 600_000,
        editBatchMs: 600_000,
      });
      await p1.start();

      p1.doc.transact(() => {
        p1.ytext.insert(0, "ALEX-A\n");
      }, "local-edit");
      await p1.flushLocalEdits();
      // Buffer newer unsealed edit while ALEX-A receives its server ACK!
      p1.doc.transact(() => {
        p1.ytext.insert(p1.ytext.length, "ALEX-UNSENT\n");
      }, "local-edit");
      await p1.pushOnce();
      const clientA = p1.doc.clientID;

      // Abrupt crash (no dispose/manual compact) -> reload OFFLINE!
      const s2 = createNotebookLocalStore({ dbName: "fix3-nb2-r1", indexedDB: idb });
      const p2 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s2,
        owner,
        pullIntervalMs: 600_000,
        editBatchMs: 5,
        autoPushOnStart: false,
        initialOnline: false,
      });
      await p2.start();

      // Accepted ALEX-A MUST NOT be lost offline, unsealed ALEX-UNSENT MUST NOT appear,
      // and new edits MUST use a fresh clientID (no clock reuse collision!).
      expect(p2.getText()).toBe("ALEX-A\n");
      expect(p2.doc.clientID).not.toBe(clientA);
      expect(p2.getState().saveStatus.status).toBe("server");

      // Author offline edit, then reconnect -> MUST converge cleanly with zero INVALID_CRDT_UPDATE!
      p2.doc.transact(() => {
        p2.ytext.insert(p2.ytext.length, "OFFLINE\n");
      }, "local-edit");
      await p2.flushLocalEdits();
      expect(p2.getState().saveStatus.status).toBe("offline-device");

      p2.setOnline(true);
      await p2.pullOnce();
      await p2.pushOnce();
      await p2.pullOnce();

      const st = p2.getState();
      expect(st.chainStopped).toBe(false);
      expect(st.quarantinedText).toBeNull();
      expect(st.saveStatus.status).toBe("server");
      expect(st.saveStatus.errorCode).toBeUndefined();
      const srv = await p2.exportServerText();
      expect(srv.text).toBe("ALEX-A\nOFFLINE\n");
      expect(p2.getText()).toBe(srv.text);

      await p2.dispose();
      s2.close();
    }

    // Part B (mixed old-client pending outbox + new fresh-client edits after offline reload):
    // Proves exact immutable old-client outbox bytes replay cleanly followed by fresh-client edits!
    {
      const idb = new FakeIDBFactory();
      const backend = new SyntheticBackendRpcHost();
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: TEAM_NOTEBOOK_KEY,
        editorId: "team-nb2-mixed",
      };
      const s1 = createNotebookLocalStore({ dbName: "fix3-nb2-mixed", indexedDB: idb });
      const p1 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s1,
        owner,
        pullIntervalMs: 600_000,
        editBatchMs: 600_000,
      });
      await p1.start();

      // Commit op 1 online, then go offline and seal op 2 (with clientA) into durable outbox.
      p1.doc.transact(() => {
        p1.ytext.insert(0, "ACKED-1\n");
      }, "local-edit");
      await p1.flushLocalEdits();
      await p1.pushOnce();

      p1.setOnline(false);
      p1.doc.transact(() => {
        p1.ytext.insert(p1.ytext.length, "PENDING-OLD-CLIENT\n");
      }, "local-edit");
      await p1.flushLocalEdits();
      const clientA = p1.doc.clientID;
      const persistedOp2 = (await s1.getTeamState(owner)).outbox[0]!;
      expect(persistedOp2.clientId).toBe(clientA);

      // Abrupt crash -> offline reload into fresh clientB!
      const s2 = createNotebookLocalStore({ dbName: "fix3-nb2-mixed", indexedDB: idb });
      const p2 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: s2,
        owner,
        pullIntervalMs: 600_000,
        editBatchMs: 5,
        autoPushOnStart: false,
        initialOnline: false,
      });
      await p2.start();
      expect(p2.doc.clientID).not.toBe(clientA);
      expect(p2.getText()).toBe("ACKED-1\nPENDING-OLD-CLIENT\n");
      expect(p2.getState().saveStatus.status).toBe("offline-device");

      // Author new edit offline under fresh clientB -> seals op 3!
      p2.doc.transact(() => {
        p2.ytext.insert(p2.ytext.length, "NEW-FRESH-CLIENT\n");
      }, "local-edit");
      await p2.flushLocalEdits();

      const recordedPushes: Array<{ editorSeq: number; operationId: string; clientId: number }> = [];
      backend.rpcInterceptor = async (_p, method, params, next) => {
        if (method === NOTEBOOK_RPC_METHODS.teamPush) {
          recordedPushes.push({
            editorSeq: Number(params.editorSeq),
            operationId: String(params.operationId),
            clientId: Number(params.clientId),
          });
        }
        return next();
      };

      p2.setOnline(true);
      await p2.pullOnce();
      await p2.pushOnce(); // op 2 (exact old clientA bytes & operationId)
      await p2.pushOnce(); // op 3 (new fresh clientB)

      expect(recordedPushes).toHaveLength(2);
      expect(recordedPushes[0]).toEqual({
        editorSeq: 2,
        operationId: persistedOp2.operationId,
        clientId: clientA,
      });
      expect(recordedPushes[1]?.editorSeq).toBe(3);
      expect(recordedPushes[1]?.clientId).toBe(p2.doc.clientID);

      expect(p2.getState().saveStatus.status).toBe("server");
      const srv = await p2.exportServerText();
      expect(srv.text).toBe("ACKED-1\nPENDING-OLD-CLIENT\nNEW-FRESH-CLIENT\n");
      expect(p2.getText()).toBe(srv.text);

      await p2.dispose();
      s2.close();
    }
  });
});
