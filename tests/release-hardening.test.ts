import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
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
  TEAM_TEXT_ROOT_NAME,
  sha256BytesHex,
  type TeamPullResult,
  type TeamPushResult,
} from "../src/shared/protocol.js";
import { FakeRetainedKeyedStoreHost } from "./helpers/fake-v2-store.js";
import { createNotebookLocalStore, type NotebookLocalStore } from "../src/browser/local-store.js";
import { createTeamNotebookProvider } from "../src/browser/team-provider.js";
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
  rpcInterceptor:
    | ((
        profileId: string,
        method: string,
        params: Record<string, unknown>,
        callNext: () => Promise<unknown>,
      ) => Promise<unknown>)
    | undefined;

  private readonly authorityStorage = new AsyncLocalStorage<GatewayRequestAuthorityV1>();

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

  clientFor(
    profileId: string,
    scopes: readonly string[] = ["operator.read", "operator.write"],
  ): HostRpcClient {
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
          const authority: GatewayRequestAuthorityV1 = {
            personProfileId: profileId,
            scopes: [...scopes],
            assertCurrent: () => {},
            revalidate: async () => {},
          };
          return this.authorityStorage.run(authority, async () => {
            let settled = false;
            let okResult: unknown;
            let errResult: unknown;
            const respond = (ok: boolean, payload?: unknown, error?: unknown) => {
              settled = true;
              if (ok) {
                okResult = payload;
              } else {
                errResult = error;
              }
            };
            await handler({
              req: { type: "req", id: "req-1", method, params },
              params,
              client: null,
              isWebchatConnect: () => false,
              respond,
              context: {} as GatewayRequestHandlerOptions["context"],
            });
            if (!settled) {
              throw new Error(`Handler ${method} did not call respond()`);
            }
            if (errResult !== undefined) {
              throw errResult;
            }
            return okResult;
          });
        };

        if (this.rpcInterceptor) {
          return (await this.rpcInterceptor(profileId, method, params, invoke)) as T;
        }
        return (await invoke()) as T;
      },
    };
  }
}

describe("Task 4 release hardening regressions (D6, D7, D9, D13)", () => {
  it("D7: strips internal chunkKey from caller-facing STORAGE_CORRUPT RPC error details", async () => {
    const backend = new SyntheticBackendRpcHost();
    const alex = backend.clientFor(ALEX_ID);

    await alex.request(NOTEBOOK_RPC_METHODS.teamOpen, {});
    const doc = new Y.Doc({ gc: true });
    let captured: Uint8Array | undefined;
    doc.once("update", (u: Uint8Array) => {
      captured = new Uint8Array(u);
    });
    doc.transact(() => {
      doc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "hello team d7");
    });
    const bytes = captured!;
    await alex.request<TeamPushResult>(NOTEBOOK_RPC_METHODS.teamPush, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      operationId: "team-op-d7",
      editorId: "ed-d7",
      editorSeq: 1,
      clientId: doc.clientID,
      updateBase64: Buffer.from(bytes).toString("base64"),
      updateSha256: sha256BytesHex(bytes),
    });
    doc.destroy();

    const chunkKeys = backend.storeHost.listKeysRaw("notebook-chunks");
    const targetChunk = chunkKeys.find((k) => k.includes("upd-team-op-d7"));
    expect(targetChunk).toBeDefined();
    backend.storeHost.deleteRaw("notebook-chunks", targetChunk!);

    let caught: { code?: string; details?: Record<string, unknown> } | undefined;
    try {
      await alex.request(NOTEBOOK_RPC_METHODS.teamPull, { sinceSeq: 0 });
    } catch (err) {
      caught = err as { code?: string; details?: Record<string, unknown> };
    }
    expect(caught?.code).toBe("STORAGE_CORRUPT");
    expect(caught?.details?.chunkKey).toBeUndefined();
    expect(JSON.stringify(caught ?? {})).not.toContain(targetChunk!);
  });

  it("D6: releases completed multi-page pinned reads immediately so >8 sequential catch-ups within 60s succeed", async () => {
    const backend = new SyntheticBackendRpcHost();
    const alex = backend.clientFor(ALEX_ID);
    const morgan = backend.clientFor(MORGAN_ID);

    await alex.request(NOTEBOOK_RPC_METHODS.teamOpen, {});

    // Push 3 distinct small updates so maxPageBytes forces multi-page catch-up (2+ pages).
    const doc = new Y.Doc({ gc: true });
    const ytext = doc.getText(TEAM_TEXT_ROOT_NAME);
    for (let seq = 1; seq <= 3; seq += 1) {
      let captured: Uint8Array | undefined;
      doc.once("update", (u: Uint8Array) => {
        captured = new Uint8Array(u);
      });
      doc.transact(() => {
        ytext.insert(ytext.length, `line-${seq}-${"x".repeat(400)}\n`);
      });
      const bytes = captured!;
      const res = await alex.request<TeamPushResult>(NOTEBOOK_RPC_METHODS.teamPush, {
        epoch: INITIAL_NOTEBOOK_EPOCH,
        operationId: `team-d6-${seq}`,
        editorId: "alex-d6",
        editorSeq: seq,
        clientId: doc.clientID,
        updateBase64: Buffer.from(bytes).toString("base64"),
        updateSha256: sha256BytesHex(bytes),
      });
      expect(res.status).toBe("committed");
    }
    doc.destroy();

    // Perform 10 complete sequential multi-page catch-ups within the SAME 60s TTL window
    // (> per-user cap of 8). Every catch-up must complete without hitting SERVER_CAPACITY_EXCEEDED!
    for (let run = 0; run < 10; run += 1) {
      let page = await morgan.request<TeamPullResult>(NOTEBOOK_RPC_METHODS.teamPull, {
        sinceSeq: 0,
        maxPageBytes: 2_048,
      });
      expect(page.hasMore).toBe(true);
      let pages = 1;
      while (page.hasMore && page.nextCursor) {
        page = await morgan.request<TeamPullResult>(NOTEBOOK_RPC_METHODS.teamPull, {
          pinnedGeneration: page.pinnedGeneration,
          cursor: page.nextCursor,
          maxPageBytes: 2_048,
        });
        pages += 1;
      }
      expect(pages).toBeGreaterThanOrEqual(2);
      expect(page.hasMore).toBe(false);
    }
  });

  it("D13: resyncFreshFromServer marks local storage unavailable instead of swallowing clearTeamEditorState failure", async () => {
    const backend = new SyntheticBackendRpcHost();
    const idb = new FakeIDBFactory();
    const baseStore = createNotebookLocalStore({ indexedDB: idb });

    let failClear = false;
    const wrappedStore: NotebookLocalStore = {
      ...baseStore,
      async clearTeamEditorState(owner) {
        if (failClear) {
          throw new Error("Simulated IndexedDB clear failure");
        }
        return baseStore.clearTeamEditorState(owner);
      },
    };

    const owner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: TEAM_NOTEBOOK_KEY,
      editorId: "alex-d13",
    };

    const provider = createTeamNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore: wrappedStore,
      owner,
      pullIntervalMs: 60_000,
      editBatchMs: 5,
      heartbeatIntervalMs: 60_000,
    });

    await provider.start();
    provider.doc.transact(() => {
      provider.ytext.insert(0, "initial\n");
    });
    await provider.flushLocalEdits();
    await provider.pushOnce();
    expect(provider.getState().saveStatus.storageUnavailable).toBeUndefined();
    expect(provider.getState().saveStatus.status).toBe("server");

    // Now inject a storage failure on clearTeamEditorState during explicit manual resync!
    failClear = true;
    const state = await provider.resyncFreshFromServer();
    expect(state.saveStatus.storageUnavailable).toBe(true);
    expect(state.saveStatus.errorCode).toBe("STORAGE_UNAVAILABLE");
    expect(state.saveStatus.status).toBe("failed");

    await provider.dispose();
  });

  it("D9: exposes pendingRecoveryOp and lets retryPendingRecovery reconcile an aged-out uncertain recovery", async () => {
    const backend = new SyntheticBackendRpcHost();
    const idb = new FakeIDBFactory();
    const localStore = createNotebookLocalStore({ indexedDB: idb });
    const owner = {
      gatewayScope: GATEWAY_SCOPE,
      personProfileId: ALEX_ID,
      notebookKey: TEAM_NOTEBOOK_KEY,
      editorId: "alex-d9",
    };

    const provider = createTeamNotebookProvider({
      rpc: backend.clientFor(ALEX_ID),
      localStore,
      owner,
      pullIntervalMs: 60_000,
      editBatchMs: 5,
      heartbeatIntervalMs: 60_000,
    });

    await provider.start();

    // Create two sampled history entries separated by > 60 s so H1 exists, then push H2.
    provider.doc.transact(() => {
      provider.ytext.insert(0, "V1-OLD-HISTORY\n");
    });
    await provider.flushLocalEdits();
    await provider.pushOnce();

    backend.nowMs += 90_000;
    provider.doc.transact(() => {
      provider.ytext.insert(provider.ytext.length, "V2-NEWER\n");
    });
    await provider.flushLocalEdits();
    await provider.pushOnce();

    const list1 = await provider.listHistory();
    const h1 = list1.entries.find((e) => e.revision === 1)!;
    expect(h1).toBeDefined();

    // Simulate network drop BEFORE server receives team.recover for H1 -> uncertain pendingRecoveryOp!
    let dropRecoverOnce = true;
    backend.rpcInterceptor = async (_profileId, method, _params, callNext) => {
      if (method === NOTEBOOK_RPC_METHODS.teamRecover && dropRecoverOnce) {
        dropRecoverOnce = false;
        throw { code: "NETWORK_ERROR", message: "Dropped before commit", retryable: true };
      }
      return callNext();
    };

    await expect(provider.recoverHistory(h1.historyId, h1.contentHash)).rejects.toBeDefined();

    // Pending recovery op must be visible on provider state!
    expect(provider.getState().pendingRecoveryOp?.historyId).toBe(h1.historyId);

    // Advance clock >30 days and make a new edit so H1 ages out of server historyRoots!
    backend.nowMs += 31 * 24 * 60 * 60 * 1000;
    provider.doc.transact(() => {
      provider.ytext.insert(provider.ytext.length, "V3-AFTER-31-DAYS\n");
    });
    await provider.flushLocalEdits();
    await provider.pushOnce();

    const list2 = await provider.listHistory();
    expect(list2.entries.some((e) => e.historyId === h1.historyId)).toBe(false);
    const newerEntry = list2.entries[0]!;

    // Another history entry is still blocked until the uncertain op is reconciled:
    await expect(
      provider.recoverHistory(newerEntry.historyId, newerEntry.contentHash),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Reconcile via retryPendingRecovery(): server returns definite NOT_FOUND (never committed & aged out),
    // which MUST clear pendingRecoveryOp cleanly so newerEntry can now be recovered!
    await expect(provider.retryPendingRecovery()).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(provider.getState().pendingRecoveryOp).toBeNull();

    const recoveredNewer = await provider.recoverHistory(
      newerEntry.historyId,
      newerEntry.contentHash,
    );
    expect(recoveredNewer.status).toBe("committed");

    await provider.dispose();
  });
});
