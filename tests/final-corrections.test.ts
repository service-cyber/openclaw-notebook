import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import { IDBFactory as FakeIDBFactory } from "fake-indexeddb";
import * as Y from "yjs";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/core";
import type { GatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import { registerNotebookPlugin } from "../src/index.js";
import {
HISTORY_SAMPLE_INTERVAL_MS,
  INITIAL_NOTEBOOK_EPOCH,
  KEYED_STORE_VALUE_MAX_BYTES,
  NOTEBOOK_RPC_METHODS,
  NOTEBOOK_TEXT_MAX_BYTES,
  TEAM_NOTEBOOK_KEY,
  TEAM_TEXT_ROOT_NAME,
  TEXT_WIRE_ENCODING,
  encodeUtf8TextBase64,
  privateNotebookKeyForOwner,
  serializedJsonByteLength,
  sha256BytesHex,
  sha256Utf8Hex,
  type PrivateSaveResult,
  type TeamPushResult,
} from "../src/shared/protocol.js";
import { FakeRetainedKeyedStoreHost } from "./helpers/fake-v2-store.js";
import { createNotebookLocalStore, type NotebookLocalStore } from "../src/browser/local-store.js";
import { createPrivateNotebookProvider } from "../src/browser/private-provider.js";
import { createTeamNotebookProvider } from "../src/browser/team-provider.js";
import type { HostRpcClient } from "../src/browser/protocol-helpers.js";
import {
  TEST_TEAM_MEMBERS,
} from "./helpers/team-fixtures.js";

const ALEX_ID = TEST_TEAM_MEMBERS[0].profileId;
const GATEWAY_SCOPE = "https://gateway.example.test";
const RPC_ENVELOPE_HEADROOM = 16 * 1024;
const MAX_WIRE_PAYLOAD_BYTES = KEYED_STORE_VALUE_MAX_BYTES - RPC_ENVELOPE_HEADROOM;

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

function decodeWireTextPayload(payload: Record<string, unknown>, field: "text" | "currentText" = "text"): string {
  const b64Field = field === "text" ? "textBase64" : "currentTextBase64";
  if (typeof payload[b64Field] === "string") {
    return Buffer.from(payload[b64Field] as string, "base64").toString("utf8");
  }
  if (typeof payload[field] === "string") {
    return payload[field] as string;
  }
  throw new Error(`Payload missing both ${b64Field} and ${field}`);
}

describe("Final review corrections (F1, F2, F3)", () => {
  describe("F1: Full-size 256 KiB pathological text stays within binding 1 MiB wire JSON budget across all RPC families", () => {
    it.each([
      { label: "NUL (\\u0000)", char: "\u0000" },
      { label: 'double-quote (")', char: '"' },
      { label: "backslash (\\\\)", char: "\\" },
    ])(
      "Private get / save / conflict / history.get / export round-trip full 256 KiB $label within 1 MiB wire budget",
      async ({ char }) => {
        const backend = new SyntheticBackendRpcHost();
        const alex = backend.clientFor(ALEX_ID);
        const fullText = char.repeat(NOTEBOOK_TEXT_MAX_BYTES);
        const fullHash = sha256Utf8Hex(fullText);

        // Save via PrivateNotebookProvider so client wire encoding is exercised end-to-end too
        const idb = new FakeIDBFactory();
        const store = createNotebookLocalStore({ dbName: `f1-priv-${char.charCodeAt(0)}`, indexedDB: idb });
        const observedWireSizes: Array<{ method: string; reqBytes: number; resBytes: number }> = [];

        backend.rpcInterceptor = async (_profileId, method, params, callNext) => {
          const reqBytes = serializedJsonByteLength(params);
          const res = await callNext();
          const resBytes = serializedJsonByteLength(res);
          observedWireSizes.push({ method, reqBytes, resBytes });
          return res;
        };

        const provider = createPrivateNotebookProvider({
          rpc: alex,
          localStore: store,
          owner: {
            gatewayScope: GATEWAY_SCOPE,
            personProfileId: ALEX_ID,
            notebookKey: privateNotebookKeyForOwner(ALEX_ID),
            editorId: "alex-f1-priv",
          },
          debounceMs: 5,
          maxWaitMs: 20,
          cleanRefreshMs: 60_000,
        });
        await provider.start();
        await provider.setLocalText(fullText);
        await provider.flushNow();
        expect(provider.getState().saveStatus.status).toBe("server");

        // 1. notebook.private.get wire response MUST fit within 1 MiB - headroom & use utf8-base64
        const rawGet = await alex.request<Record<string, unknown>>(NOTEBOOK_RPC_METHODS.privateGet, {});
        expect(serializedJsonByteLength(rawGet)).toBeLessThanOrEqual(MAX_WIRE_PAYLOAD_BYTES);
        expect(rawGet.textEncoding).toBe(TEXT_WIRE_ENCODING);
        expect(rawGet.text).toBeUndefined();
        expect(decodeWireTextPayload(rawGet)).toBe(fullText);
        expect(rawGet.contentHash).toBe(fullHash);
        expect(rawGet.textBytes).toBe(NOTEBOOK_TEXT_MAX_BYTES);

        // 2. notebook.private.history.get wire response MUST fit within 1 MiB - headroom & use utf8-base64
        const histList = await provider.listHistory();
        expect(histList.entries.length).toBeGreaterThanOrEqual(1);
        const histId = histList.entries[0]!.historyId;
        const rawHistGet = await alex.request<Record<string, unknown>>(
          NOTEBOOK_RPC_METHODS.privateHistoryGet,
          { historyId: histId },
        );
        expect(serializedJsonByteLength(rawHistGet)).toBeLessThanOrEqual(MAX_WIRE_PAYLOAD_BYTES);
        expect(rawHistGet.textEncoding).toBe(TEXT_WIRE_ENCODING);
        expect(rawHistGet.text).toBeUndefined();
        expect(decodeWireTextPayload(rawHistGet)).toBe(fullText);
        expect(rawHistGet.contentHash).toBe(fullHash);

        const provHist = await provider.getHistory(histId);
        expect(provHist.text).toBe(fullText);

        // 3. notebook.private.export wire response MUST fit within 1 MiB - headroom & use utf8-base64
        const rawExport = await alex.request<Record<string, unknown>>(
          NOTEBOOK_RPC_METHODS.privateExport,
          {},
        );
        expect(serializedJsonByteLength(rawExport)).toBeLessThanOrEqual(MAX_WIRE_PAYLOAD_BYTES);
        expect(rawExport.textEncoding).toBe(TEXT_WIRE_ENCODING);
        expect(rawExport.text).toBeUndefined();
        expect(decodeWireTextPayload(rawExport)).toBe(fullText);
        expect(rawExport.contentHash).toBe(fullHash);

        const provExport = await provider.exportServerText();
        expect(provExport.text).toBe(fullText);

        // 4. notebook.private.save conflict snapshot wire response MUST fit within 1 MiB - headroom & use utf8-base64
        const conflictSave = await alex.request<Record<string, unknown>>(
          NOTEBOOK_RPC_METHODS.privateSave,
          {
            epoch: INITIAL_NOTEBOOK_EPOCH,
            baseRevision: 0, // stale vs current rev 1
            textEncoding: TEXT_WIRE_ENCODING,
            textBase64: encodeUtf8TextBase64("stale competing edit"),
            contentHash: sha256Utf8Hex("stale competing edit"),
            operationId: "op-f1-conflict-save",
            editorId: "alex-f1-other-dev",
            editorSeq: 1,
          },
        );
        expect(conflictSave.status).toBe("conflict");
        expect(serializedJsonByteLength(conflictSave)).toBeLessThanOrEqual(MAX_WIRE_PAYLOAD_BYTES);
        const saveConflictObj = conflictSave.conflict as Record<string, unknown>;
        expect(saveConflictObj.textEncoding).toBe(TEXT_WIRE_ENCODING);
        expect(saveConflictObj.currentText).toBeUndefined();
        expect(decodeWireTextPayload(saveConflictObj, "currentText")).toBe(fullText);

        // 5. notebook.private.restore conflict snapshot wire response MUST fit within 1 MiB - headroom & use utf8-base64
        const conflictRestore = await alex.request<Record<string, unknown>>(
          NOTEBOOK_RPC_METHODS.privateRestore,
          {
            epoch: INITIAL_NOTEBOOK_EPOCH,
            baseRevision: 0, // stale vs current rev 1
            historyId: histId,
            expectedPreviewHash: fullHash,
            operationId: "op-f1-conflict-restore",
            editorId: "alex-f1-other-dev",
            editorSeq: 1,
          },
        );
        expect(conflictRestore.status).toBe("conflict");
        expect(serializedJsonByteLength(conflictRestore)).toBeLessThanOrEqual(MAX_WIRE_PAYLOAD_BYTES);
        const restoreConflictObj = conflictRestore.conflict as Record<string, unknown>;
        expect(restoreConflictObj.textEncoding).toBe(TEXT_WIRE_ENCODING);
        expect(restoreConflictObj.currentText).toBeUndefined();
        expect(decodeWireTextPayload(restoreConflictObj, "currentText")).toBe(fullText);

        // Every single RPC request & response observed through the provider stayed within wire budget!
        for (const obs of observedWireSizes) {
          expect(obs.reqBytes, `${obs.method} request exceeded wire budget`).toBeLessThanOrEqual(
            MAX_WIRE_PAYLOAD_BYTES,
          );
          expect(obs.resBytes, `${obs.method} response exceeded wire budget`).toBeLessThanOrEqual(
            MAX_WIRE_PAYLOAD_BYTES,
          );
        }

        provider.dispose();
        store.close();
      },
    );

    it.each([
      { label: "NUL (\\u0000)", char: "\u0000" },
      { label: 'double-quote (")', char: '"' },
      { label: "backslash (\\\\)", char: "\\" },
    ])(
      "Team history.get and export round-trip full 256 KiB $label within 1 MiB wire budget",
      async ({ char }) => {
        const backend = new SyntheticBackendRpcHost();
        const alex = backend.clientFor(ALEX_ID);
        await alex.request(NOTEBOOK_RPC_METHODS.teamOpen, {});

        // Build full 256 KiB document in two 128 KiB Yjs updates (each well under 256 KiB update limit)
        const halfLen = NOTEBOOK_TEXT_MAX_BYTES / 2;
        const halfText = char.repeat(halfLen);
        const fullText = char.repeat(NOTEBOOK_TEXT_MAX_BYTES);
        const fullHash = sha256Utf8Hex(fullText);

        const doc = new Y.Doc({ gc: true });
        const ytext = doc.getText(TEAM_TEXT_ROOT_NAME);
        for (let seq = 1; seq <= 2; seq += 1) {
          let captured: Uint8Array | undefined;
          doc.once("update", (u: Uint8Array) => {
            captured = new Uint8Array(u);
          });
          doc.transact(() => {
            ytext.insert(ytext.length, halfText);
          });
          const bytes = captured!;
          if (seq === 2) {
            backend.nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
          }
          const pushRes = await alex.request<TeamPushResult>(NOTEBOOK_RPC_METHODS.teamPush, {
            epoch: INITIAL_NOTEBOOK_EPOCH,
            operationId: `team-f1-${char.charCodeAt(0)}-${seq}`,
            editorId: "alex-f1-team",
            editorSeq: seq,
            clientId: doc.clientID,
            updateBase64: Buffer.from(bytes).toString("base64"),
            updateSha256: sha256BytesHex(bytes),
          });
          expect(pushRes.status).toBe("committed");
        }
        // Trigger a history entry capturing the full 256 KiB document by advancing clock and no-op?
        // Wait: rev 2 was sampled at seq 2 if seq 1 was already sampled! Let's check history list:
        // At seq 2, sampleDue captured prior head (rev 1, 128 KiB). To capture the full 256 KiB doc
        // in history too, advance clock > 60s and replace last char with same char? No, text must change:
        // delete 1 char & insert a different char, OR check both 256 KiB export and 256 KiB history!
        backend.nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
        let captured3: Uint8Array | undefined;
        doc.once("update", (u: Uint8Array) => {
          captured3 = new Uint8Array(u);
        });
        doc.transact(() => {
          ytext.delete(0, 1);
        });
        await alex.request<TeamPushResult>(NOTEBOOK_RPC_METHODS.teamPush, {
          epoch: INITIAL_NOTEBOOK_EPOCH,
          operationId: `team-f1-${char.charCodeAt(0)}-3`,
          editorId: "alex-f1-team",
          editorSeq: 3,
          clientId: doc.clientID,
          updateBase64: Buffer.from(captured3!).toString("base64"),
          updateSha256: sha256BytesHex(captured3!),
        });
        // Now rev 2 (full 256 KiB!) is captured as a settled history snapshot, and re-insert char to restore 256 KiB live head!
        let captured4: Uint8Array | undefined;
        doc.once("update", (u: Uint8Array) => {
          captured4 = new Uint8Array(u);
        });
        doc.transact(() => {
          ytext.insert(0, char);
        });
        await alex.request<TeamPushResult>(NOTEBOOK_RPC_METHODS.teamPush, {
          epoch: INITIAL_NOTEBOOK_EPOCH,
          operationId: `team-f1-${char.charCodeAt(0)}-4`,
          editorId: "alex-f1-team",
          editorSeq: 4,
          clientId: doc.clientID,
          updateBase64: Buffer.from(captured4!).toString("base64"),
          updateSha256: sha256BytesHex(captured4!),
        });
        doc.destroy();

        // 1. notebook.team.export on full 256 KiB pathological doc MUST fit within 1 MiB - headroom & use utf8-base64
        const rawExport = await alex.request<Record<string, unknown>>(NOTEBOOK_RPC_METHODS.teamExport, {});
        expect(serializedJsonByteLength(rawExport)).toBeLessThanOrEqual(MAX_WIRE_PAYLOAD_BYTES);
        expect(rawExport.textEncoding).toBe(TEXT_WIRE_ENCODING);
        expect(rawExport.text).toBeUndefined();
        expect(decodeWireTextPayload(rawExport)).toBe(fullText);
        expect(rawExport.contentHash).toBe(fullHash);
        expect(rawExport.textBytes).toBe(NOTEBOOK_TEXT_MAX_BYTES);

        // 2. notebook.team.history.get on full 256 KiB settled snapshot MUST fit within 1 MiB - headroom & use utf8-base64
        const histList = await alex.request<{ entries: Array<{ historyId: string; textBytes: number }> }>(
          NOTEBOOK_RPC_METHODS.teamHistoryList,
          {},
        );
        const fullEntry = histList.entries.find((e) => e.textBytes === NOTEBOOK_TEXT_MAX_BYTES);
        expect(fullEntry).toBeDefined();
        const rawHistGet = await alex.request<Record<string, unknown>>(
          NOTEBOOK_RPC_METHODS.teamHistoryGet,
          { historyId: fullEntry!.historyId },
        );
        expect(serializedJsonByteLength(rawHistGet)).toBeLessThanOrEqual(MAX_WIRE_PAYLOAD_BYTES);
        expect(rawHistGet.textEncoding).toBe(TEXT_WIRE_ENCODING);
        expect(rawHistGet.text).toBeUndefined();
        expect(decodeWireTextPayload(rawHistGet)).toBe(fullText);
        expect(rawHistGet.contentHash).toBe(fullHash);

        // 3. Also verify TeamNotebookProvider decodes history & export cleanly
        const idb = new FakeIDBFactory();
        const store = createNotebookLocalStore({ dbName: `f1-team-${char.charCodeAt(0)}`, indexedDB: idb });
        const teamProvider = createTeamNotebookProvider({
          rpc: alex,
          localStore: store,
          owner: {
            gatewayScope: GATEWAY_SCOPE,
            personProfileId: ALEX_ID,
            notebookKey: TEAM_NOTEBOOK_KEY,
            editorId: "alex-f1-team-prov",
          },
          pullIntervalMs: 60_000,
          heartbeatIntervalMs: 60_000,
        });
        await teamProvider.start();
        expect((await teamProvider.getHistory(fullEntry!.historyId)).text).toBe(fullText);
        expect((await teamProvider.exportServerText()).text).toBe(fullText);
        await teamProvider.dispose();
        store.close();
      },
    );

    it("rejects raw JSON-escaped >1 MiB private.save request while admitting the same 256 KiB NUL document via utf8-base64", async () => {
      const backend = new SyntheticBackendRpcHost();
      const alex = backend.clientFor(ALEX_ID);
      await alex.request(NOTEBOOK_RPC_METHODS.privateGet, {});

      const fullNul = "\u0000".repeat(NOTEBOOK_TEXT_MAX_BYTES);
      const fullHash = sha256Utf8Hex(fullNul);

      // Raw JSON string of 256 KiB NUL expands to >1.5 MiB on the wire -> rejected with BUDGET_EXCEEDED!
      await expect(
        alex.request(NOTEBOOK_RPC_METHODS.privateSave, {
          epoch: INITIAL_NOTEBOOK_EPOCH,
          baseRevision: 0,
          text: fullNul,
          contentHash: fullHash,
          operationId: "op-raw-nul-over-wire",
          editorId: "alex-raw-check",
          editorSeq: 1,
        }),
      ).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });

      // Same 256 KiB NUL document encoded with utf8-base64 stays ~350 KiB on wire and commits cleanly!
      const saveRes = await alex.request<PrivateSaveResult>(NOTEBOOK_RPC_METHODS.privateSave, {
        epoch: INITIAL_NOTEBOOK_EPOCH,
        baseRevision: 0,
        textEncoding: TEXT_WIRE_ENCODING,
        textBase64: encodeUtf8TextBase64(fullNul),
        contentHash: fullHash,
        operationId: "op-b64-nul-ok",
        editorId: "alex-raw-check",
        editorSeq: 1,
      });
      expect(saveRes.status).toBe("committed");
    });
  });

  describe("F2: Destructive local-state reset paths are failure-atomic and fail-closed", () => {
    it("Team resyncFreshFromServer fails closed on clear failure, keeps honest state/export, prevents reload online replay, and succeeds on retry", async () => {
      const backend = new SyntheticBackendRpcHost();
      const idb = new FakeIDBFactory();
      const baseStore = createNotebookLocalStore({ dbName: "f2-team-clear-fail", indexedDB: idb });

      let failClear = true;
      const wrappedStore: NotebookLocalStore = {
        ...baseStore,
        get available() {
          return baseStore.available;
        },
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
        editorId: "alex-f2-team",
      };

      let docReplacedCount = 0;
      const p1 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: wrappedStore,
        owner,
        pullIntervalMs: 60_000,
        editBatchMs: 5,
        heartbeatIntervalMs: 60_000,
        onDocReplaced: () => {
          docReplacedCount += 1;
        },
      });
      await p1.start();

      // Commit baseline, then go offline and author an unacked op
      p1.doc.transact(() => {
        p1.ytext.insert(0, "SERVER-BASE\n");
      });
      await p1.flushLocalEdits();
      await p1.pushOnce();
      expect(p1.getState().saveStatus.status).toBe("server");

      p1.setOnline(false);
      p1.doc.transact(() => {
        p1.ytext.insert(p1.ytext.length, "OFFLINE-TO-DISCARD\n");
      });
      await p1.flushLocalEdits();
      expect(p1.getState().saveStatus.pendingCount).toBe(1);

      // Go online with auto-push paused? Actually call resyncFreshFromServer while clear fails!
      const failedState = await p1.resyncFreshFromServer();
      // MUST fail closed: NO doc swap, NO cleared outbox, honest state & export retained!
      expect(docReplacedCount).toBe(0);
      expect(failedState.saveStatus.status).toBe("failed");
      expect(failedState.saveStatus.storageUnavailable).toBe(true);
      expect(failedState.saveStatus.errorCode).toBe("STORAGE_UNAVAILABLE");
      expect(failedState.saveStatus.pendingCount).toBe(1);
      expect(p1.getText()).toContain("OFFLINE-TO-DISCARD\n");
      expect(p1.exportLocalPendingText().text).toContain("OFFLINE-TO-DISCARD\n");

      await p1.dispose();

      // Reload online from the SAME IndexedDB -> MUST NOT silently replay the failed-discard op!
      const pushCallsAfterReload: unknown[] = [];
      backend.rpcInterceptor = async (_p, method, params, callNext) => {
        if (method === NOTEBOOK_RPC_METHODS.teamPush) {
          pushCallsAfterReload.push(params);
        }
        return callNext();
      };

      const store2 = createNotebookLocalStore({ dbName: "f2-team-clear-fail", indexedDB: idb });
      const p2 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: store2,
        owner,
        pullIntervalMs: 60_000,
        editBatchMs: 5,
        heartbeatIntervalMs: 60_000,
        initialOnline: true,
        autoPushOnStart: true,
      });
      await p2.start();
      await p2.pushOnce();
      expect(pushCallsAfterReload).toHaveLength(0);
      expect(p2.getState().chainStopped).toBe(true);
      expect(p2.getState().saveStatus.status).toBe("failed");
      expect(p2.exportLocalPendingText().text).toContain("OFFLINE-TO-DISCARD\n");

      // Now storage recovers -> retry resyncFreshFromServer() commits durable clear and swaps cleanly!
      failClear = false;
      const recovered = await p2.resyncFreshFromServer();
      expect(recovered.saveStatus.status).toBe("server");
      expect(recovered.saveStatus.storageUnavailable).toBeUndefined();
      expect(recovered.saveStatus.pendingCount).toBe(0);
      expect(p2.getText()).toBe("SERVER-BASE\n");

      await p2.dispose();
      store2.close();

      // Third reload online -> stays clean server state, zero resurrection!
      const store3 = createNotebookLocalStore({ dbName: "f2-team-clear-fail", indexedDB: idb });
      const p3 = createTeamNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: store3,
        owner,
        pullIntervalMs: 60_000,
        heartbeatIntervalMs: 60_000,
      });
      await p3.start();
      expect(p3.getState().saveStatus.status).toBe("server");
      expect(p3.getState().saveStatus.pendingCount).toBe(0);
      expect(p3.getText()).toBe("SERVER-BASE\n");
      expect(pushCallsAfterReload).toHaveLength(0);

      await p3.dispose();
      store3.close();
    });

    it("Private resolveConflictAcceptServer fails closed on clear failure, keeps honest conflict/draft/export, prevents reload online replay, and succeeds on retry", async () => {
      const backend = new SyntheticBackendRpcHost();
      const idb = new FakeIDBFactory();
      const baseStore = createNotebookLocalStore({ dbName: "f2-priv-clear-fail", indexedDB: idb });

      let failClear = true;
      const wrappedStore: NotebookLocalStore = {
        ...baseStore,
        get available() {
          return baseStore.available;
        },
        async clearPrivateDraftForce(owner) {
          if (failClear) {
            throw new Error("Simulated IndexedDB clearPrivateDraftForce failure");
          }
          return baseStore.clearPrivateDraftForce(owner);
        },
      };

      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: privateNotebookKeyForOwner(ALEX_ID),
        editorId: "alex-f2-priv",
      };

      const replacedWith: string[] = [];
      const p1 = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: wrappedStore,
        owner,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
        onRemoteTextReplace: (t) => replacedWith.push(t),
      });
      await p1.start();

      // Device 1 saves rev 1
      await p1.setLocalText("REV1");
      await p1.flushNow();
      expect(p1.getState().saveStatus.status).toBe("server");

      // Device 2 saves competing rev 2
      const otherClient = backend.clientFor(ALEX_ID);
      await otherClient.request<PrivateSaveResult>(NOTEBOOK_RPC_METHODS.privateSave, {
        epoch: INITIAL_NOTEBOOK_EPOCH,
        baseRevision: 1,
        text: "SERVER-REV2-COMPETING",
        contentHash: sha256Utf8Hex("SERVER-REV2-COMPETING"),
        operationId: "f2-other-dev-op",
        editorId: "alex-other-dev",
        editorSeq: 1,
      });

      // Device 1 edits stale rev 1 -> CAS conflict!
      await p1.setLocalText("LOCAL-DRAFT-TO-DISCARD");
      await p1.flushNow();
      expect(p1.getState().conflict?.currentRevision).toBe(2);

      // User clicks "Accept server" while clearPrivateDraftForce FAILS!
      await p1.resolveConflictAcceptServer();
      const afterFail = p1.getState();
      // MUST fail closed: conflict STILL active, draft NOT swapped, status NOT "server"!
      expect(replacedWith).toHaveLength(0);
      expect(afterFail.conflict).not.toBeNull();
      expect(afterFail.text).toBe("LOCAL-DRAFT-TO-DISCARD");
      expect(afterFail.saveStatus.status).toBe("failed");
      expect(afterFail.saveStatus.storageUnavailable).toBe(true);
      expect(afterFail.saveStatus.errorCode).toBe("STORAGE_UNAVAILABLE");
      expect(p1.exportLocalPendingText().text).toBe("LOCAL-DRAFT-TO-DISCARD");
      p1.dispose();

      // Reload online -> MUST keep conflict honestly and NOT replay private.save!
      const saveCallsAfterReload: unknown[] = [];
      backend.rpcInterceptor = async (_p, method, params, callNext) => {
        if (method === NOTEBOOK_RPC_METHODS.privateSave) {
          saveCallsAfterReload.push(params);
        }
        return callNext();
      };

      const store2 = createNotebookLocalStore({ dbName: "f2-priv-clear-fail", indexedDB: idb });
      const p2 = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: store2,
        owner,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
      });
      await p2.start();
      await p2.flushNow();
      expect(saveCallsAfterReload).toHaveLength(0);
      expect(p2.getState().conflict).not.toBeNull();
      expect(p2.getState().text).toBe("LOCAL-DRAFT-TO-DISCARD");

      // Storage recovers -> retry resolveConflictAcceptServer succeeds!
      failClear = false;
      await p2.resolveConflictAcceptServer();
      expect(p2.getState().conflict).toBeNull();
      expect(p2.getState().text).toBe("SERVER-REV2-COMPETING");
      expect(p2.getState().saveStatus.status).toBe("server");
      p2.dispose();
      store2.close();

      // Reload online again -> stays clean server text, zero draft resurrection!
      const store3 = createNotebookLocalStore({ dbName: "f2-priv-clear-fail", indexedDB: idb });
      const p3 = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: store3,
        owner,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
      });
      await p3.start();
      expect(p3.getState().conflict).toBeNull();
      expect(p3.getState().text).toBe("SERVER-REV2-COMPETING");
      expect(p3.getState().saveStatus.status).toBe("server");
      expect(saveCallsAfterReload).toHaveLength(0);
      p3.dispose();
      store3.close();
    });

    it("prevents new typing and late ACKs from racing while Team or Private reset is in flight", async () => {
      // Part A: Team reset-in-flight fence
      {
        const backend = new SyntheticBackendRpcHost();
        const idb = new FakeIDBFactory();
        const baseStore = createNotebookLocalStore({ dbName: "f2-team-race", indexedDB: idb });
        const owner = {
          gatewayScope: GATEWAY_SCOPE,
          personProfileId: ALEX_ID,
          notebookKey: TEAM_NOTEBOOK_KEY,
          editorId: "alex-f2-team-race",
        };

        let releaseClear!: () => void;
        let clearEntered!: () => void;
        const clearEnteredP = new Promise<void>((r) => {
          clearEntered = r;
        });
        const clearGate = new Promise<void>((r) => {
          releaseClear = r;
        });
        let pauseClear = false;

        const wrappedStore: NotebookLocalStore = {
          ...baseStore,
          get available() {
            return baseStore.available;
          },
          async clearTeamEditorState(o) {
            if (pauseClear) {
              pauseClear = false;
              clearEntered();
              await clearGate;
            }
            return baseStore.clearTeamEditorState(o);
          },
        };

        const p = createTeamNotebookProvider({
          rpc: backend.clientFor(ALEX_ID),
          localStore: wrappedStore,
          owner,
          pullIntervalMs: 60_000,
          editBatchMs: 5,
          heartbeatIntervalMs: 60_000,
        });
        await p.start();
        p.doc.transact(() => {
          p.ytext.insert(0, "BASE-SERVER\n");
        });
        await p.flushLocalEdits();
        await p.pushOnce();

        p.setOnline(false);
        p.doc.transact(() => {
          p.ytext.insert(p.ytext.length, "STALE-OFFLINE\n");
        });
        await p.flushLocalEdits();
        p.setOnline(true);

        pauseClear = true;
        const resyncPromise = p.resyncFreshFromServer();
        await clearEnteredP;

        // While clearTeamEditorState is paused in flight, attempt new typing & flush!
        p.doc.transact(() => {
          p.ytext.insert(p.ytext.length, "TYPED-DURING-RESET\n");
        });
        await p.flushLocalEdits();

        releaseClear();
        const finalState = await resyncPromise;
        expect(finalState.saveStatus.status).toBe("server");
        expect(finalState.saveStatus.pendingCount).toBe(0);
        expect(p.getText()).toBe("BASE-SERVER\n");
        expect((await baseStore.getTeamState(owner)).outbox).toHaveLength(0);
        await p.dispose();
        baseStore.close();
      }

      // Part B: Private reset-in-flight fence
      {
        const backend = new SyntheticBackendRpcHost();
        const idb = new FakeIDBFactory();
        const baseStore = createNotebookLocalStore({ dbName: "f2-priv-race", indexedDB: idb });
        const owner = {
          gatewayScope: GATEWAY_SCOPE,
          personProfileId: ALEX_ID,
          notebookKey: privateNotebookKeyForOwner(ALEX_ID),
          editorId: "alex-f2-priv-race",
        };

        let releaseClear!: () => void;
        let clearEntered!: () => void;
        const clearEnteredP = new Promise<void>((r) => {
          clearEntered = r;
        });
        const clearGate = new Promise<void>((r) => {
          releaseClear = r;
        });
        let pauseClear = false;

        const wrappedStore: NotebookLocalStore = {
          ...baseStore,
          get available() {
            return baseStore.available;
          },
          async clearPrivateDraftForce(o) {
            if (pauseClear) {
              pauseClear = false;
              clearEntered();
              await clearGate;
            }
            return baseStore.clearPrivateDraftForce(o);
          },
        };

        const p = createPrivateNotebookProvider({
          rpc: backend.clientFor(ALEX_ID),
          localStore: wrappedStore,
          owner,
          debounceMs: 5,
          maxWaitMs: 20,
          cleanRefreshMs: 60_000,
        });
        await p.start();
        await p.setLocalText("REV1");
        await p.flushNow();

        await backend.clientFor(ALEX_ID).request(NOTEBOOK_RPC_METHODS.privateSave, {
          epoch: INITIAL_NOTEBOOK_EPOCH,
          baseRevision: 1,
          textEncoding: TEXT_WIRE_ENCODING,
          textBase64: encodeUtf8TextBase64("SERVER-REV2"),
          contentHash: sha256Utf8Hex("SERVER-REV2"),
          operationId: "f2-race-other-op",
          editorId: "other-dev",
          editorSeq: 1,
        });

        await p.setLocalText("LOCAL-CONFLICT");
        await p.flushNow();
        expect(p.getState().conflict).not.toBeNull();

        pauseClear = true;
        const acceptPromise = p.resolveConflictAcceptServer();
        await clearEnteredP;

        // Typing while accept-server clear is in flight MUST be fenced (no race write to IDB)!
        await p.setLocalText("TYPED-DURING-PRIVATE-RESET");

        releaseClear();
        await acceptPromise;

        expect(p.getState().conflict).toBeNull();
        expect(p.getState().text).toBe("SERVER-REV2");
        expect(p.getState().saveStatus.status).toBe("server");
        expect(await baseStore.getPrivateDraft(owner)).toBeNull();
        p.dispose();
        baseStore.close();
      }
    });
  });

  describe("F3: Private history restore durably persists pending op and retries idempotently after lost committed response", () => {
    it("retries exact operationId and editorSeq after lost committed response in same session AND across reload without SEQUENCE_CONFLICT", async () => {
      // Part A: Same-session retry after lost committed response
      {
        const backend = new SyntheticBackendRpcHost();
        const idb = new FakeIDBFactory();
        const store = createNotebookLocalStore({ dbName: "f3-priv-same-session", indexedDB: idb });
        const owner = {
          gatewayScope: GATEWAY_SCOPE,
          personProfileId: ALEX_ID,
          notebookKey: privateNotebookKeyForOwner(ALEX_ID),
          editorId: "alex-f3-same",
        };

        const provider = createPrivateNotebookProvider({
          rpc: backend.clientFor(ALEX_ID),
          localStore: store,
          owner,
          debounceMs: 5,
          maxWaitMs: 20,
          cleanRefreshMs: 60_000,
        });
        await provider.start();

        await provider.setLocalText("PRIVATE-V1");
        await provider.flushNow();
        backend.nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
        await provider.setLocalText("PRIVATE-V2");
        await provider.flushNow();

        const list = await provider.listHistory();
        const v1 = list.entries.find((e) => e.revision === 1)!;
        expect(v1).toBeDefined();

        const restoreCalls: Array<{ operationId: string; editorSeq: number; baseRevision: number }> = [];
        let dropAfterCommit = true;
        backend.rpcInterceptor = async (_p, method, params, callNext) => {
          if (method === NOTEBOOK_RPC_METHODS.privateRestore) {
            restoreCalls.push({
              operationId: String(params.operationId),
              editorSeq: Number(params.editorSeq),
              baseRevision: Number(params.baseRevision),
            });
            if (dropAfterCommit) {
              dropAfterCommit = false;
              await callNext(); // Server COMMITS restore!
              throw new TypeError("Network error after server committed restore");
            }
          }
          return callNext();
        };

        await expect(provider.restoreHistory(v1.historyId, v1.contentHash)).rejects.toThrow();

        // Retry in same session -> MUST reuse exact operationId & editorSeq and receive committed replay!
        const retried = await provider.restoreHistory(v1.historyId, v1.contentHash);
        expect(retried.status).toBe("committed");
        if (retried.status === "committed") {
          expect(retried.replayed).toBe(true);
        }
        expect(restoreCalls).toHaveLength(2);
        expect(restoreCalls[1]).toEqual(restoreCalls[0]);
        expect(provider.getState().text).toBe("PRIVATE-V1");
        expect(provider.getState().saveStatus.status).toBe("server");

        // Subsequent save continues cleanly with next editorSeq!
        await provider.setLocalText("PRIVATE-V3-AFTER-RESTORE");
        await provider.flushNow();
        expect(provider.getState().saveStatus.status).toBe("server");

        provider.dispose();
        store.close();
      }

      // Part B: Reload retry after lost committed response + concurrent draft preservation!
      {
        const backend = new SyntheticBackendRpcHost();
        const idb = new FakeIDBFactory();
        const owner = {
          gatewayScope: GATEWAY_SCOPE,
          personProfileId: ALEX_ID,
          notebookKey: privateNotebookKeyForOwner(ALEX_ID),
          editorId: "alex-f3-reload",
        };

        const store1 = createNotebookLocalStore({ dbName: "f3-priv-reload", indexedDB: idb });
        const p1 = createPrivateNotebookProvider({
          rpc: backend.clientFor(ALEX_ID),
          localStore: store1,
          owner,
          debounceMs: 5,
          maxWaitMs: 20,
          cleanRefreshMs: 60_000,
        });
        await p1.start();

        await p1.setLocalText("RELOAD-V1");
        await p1.flushNow();
        backend.nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
        await p1.setLocalText("RELOAD-V2");
        await p1.flushNow();

        const list = await p1.listHistory();
        const v1 = list.entries.find((e) => e.revision === 1)!;

        const restoreCalls: Array<{ operationId: string; editorSeq: number; baseRevision: number }> = [];
        let dropAfterCommit = true;
        backend.rpcInterceptor = async (_p, method, params, callNext) => {
          if (method === NOTEBOOK_RPC_METHODS.privateRestore) {
            restoreCalls.push({
              operationId: String(params.operationId),
              editorSeq: Number(params.editorSeq),
              baseRevision: Number(params.baseRevision),
            });
            if (dropAfterCommit) {
              dropAfterCommit = false;
              await callNext();
              throw new TypeError("Connection closed after restore commit");
            }
          }
          return callNext();
        };

        await expect(p1.restoreHistory(v1.historyId, v1.contentHash)).rejects.toThrow();

        // User also types a concurrent draft before reload -> MUST NOT overwrite pendingRestoreOp!
        p1.setOnline(false);
        await p1.setLocalText("CONCURRENT-USER-DRAFT");
        p1.dispose();
        store1.close();

        // Reload online -> MUST reconcile exact pendingRestoreOp AND preserve concurrent draft via conflict!
        const store2 = createNotebookLocalStore({ dbName: "f3-priv-reload", indexedDB: idb });
        const p2 = createPrivateNotebookProvider({
          rpc: backend.clientFor(ALEX_ID),
          localStore: store2,
          owner,
          debounceMs: 5,
          maxWaitMs: 20,
          cleanRefreshMs: 60_000,
        });
        await p2.start();

        expect(restoreCalls).toHaveLength(2);
        expect(restoreCalls[1]).toEqual(restoreCalls[0]);
        expect(p2.getState().text).toBe("CONCURRENT-USER-DRAFT");
        expect(p2.getState().conflict).not.toBeNull();
        expect(p2.getState().conflict?.currentText).toBe("RELOAD-V1");

        // User resolves conflict by keeping their draft -> commits cleanly on next seq!
        await p2.resolveConflictKeepMine();
        expect(p2.getState().saveStatus.status).toBe("server");
        expect(p2.getState().text).toBe("CONCURRENT-USER-DRAFT");

        p2.dispose();
        store2.close();
      }
    });

    it("guards pendingRestoreOp against overwrite by another restore, supports offline reload + retryPendingRestore, and clears on definite rejection without advancing seq", async () => {
      const backend = new SyntheticBackendRpcHost();
      const idb = new FakeIDBFactory();
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: privateNotebookKeyForOwner(ALEX_ID),
        editorId: "alex-f3-guard",
      };

      const store1 = createNotebookLocalStore({ dbName: "f3-priv-guard", indexedDB: idb });
      const p1 = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: store1,
        owner,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
      });
      await p1.start();

      await p1.setLocalText("H1-TEXT");
      await p1.flushNow();
      backend.nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
      await p1.setLocalText("H2-TEXT");
      await p1.flushNow();
      backend.nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
      await p1.setLocalText("H3-LIVE");
      await p1.flushNow();

      const list = await p1.listHistory();
      const h1 = list.entries.find((e) => e.revision === 1)!;
      const h2 = list.entries.find((e) => e.revision === 2)!;
      expect(h1).toBeDefined();
      expect(h2).toBeDefined();

      // Drop BEFORE commit so h1 becomes an uncertain pendingRestoreOp
      const calls: Array<{ operationId: string; editorSeq: number; historyId: string }> = [];
      let dropOnce = true;
      backend.rpcInterceptor = async (_p, method, params, callNext) => {
        if (method === NOTEBOOK_RPC_METHODS.privateRestore) {
          calls.push({
            operationId: String(params.operationId),
            editorSeq: Number(params.editorSeq),
            historyId: String(params.historyId),
          });
          if (dropOnce) {
            dropOnce = false;
            throw { code: "NETWORK_ERROR", message: "Dropped before reaching server", retryable: true };
          }
        }
        return callNext();
      };

      await expect(p1.restoreHistory(h1.historyId, h1.contentHash)).rejects.toBeDefined();
      expect(p1.getState().pendingRestoreOp?.historyId).toBe(h1.historyId);

      // Attempting a DIFFERENT history restore MUST fail with CONFLICT and MUST NOT overwrite pendingRestoreOp!
      await expect(p1.restoreHistory(h2.historyId, h2.contentHash)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(p1.getState().pendingRestoreOp?.historyId).toBe(h1.historyId);

      p1.dispose();
      store1.close();

      // Reload OFFLINE -> pendingRestoreOp is still durably loaded!
      const store2 = createNotebookLocalStore({ dbName: "f3-priv-guard", indexedDB: idb });
      const p2 = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: store2,
        owner,
        initialOnline: false,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
      });
      await p2.start();
      expect(p2.getState().pendingRestoreOp?.historyId).toBe(h1.historyId);

      // Explicit retryPendingRestore() reconciles exact op!
      const retried = await p2.retryPendingRestore();
      expect(retried.status).toBe("committed");
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual(calls[0]);
      expect(p2.getState().pendingRestoreOp).toBeNull();
      expect(p2.getState().text).toBe("H1-TEXT");

      // Definite rejection (HASH_MISMATCH) clears pendingRestoreOp WITHOUT advancing editorSeq!
      const seqBeforeDefiniteFail = (await store2.getPrivateState(owner)).meta?.lastAcceptedEditorSeq;
      await expect(p2.restoreHistory(h2.historyId, sha256Utf8Hex("wrong hash"))).rejects.toMatchObject({
        code: "HASH_MISMATCH",
      });
      expect(p2.getState().pendingRestoreOp).toBeNull();
      expect((await store2.getPrivateState(owner)).meta?.lastAcceptedEditorSeq).toBe(
        seqBeforeDefiniteFail,
      );

      // Subsequent normal restore succeeds cleanly using the unconsumed next seq!
      const normalRestore = await p2.restoreHistory(h2.historyId, h2.contentHash);
      expect(normalRestore.status).toBe("committed");
      expect(p2.getState().text).toBe("H2-TEXT");

      p2.dispose();
      store2.close();
    });

    it("fails closed without sending catch-up restore RPC when replacement persistence fails, then durably persists and replays exact catch-up tuple across lost reply and reload", async () => {
      const backend = new SyntheticBackendRpcHost();
      const alex = backend.clientFor(ALEX_ID);
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: privateNotebookKeyForOwner(ALEX_ID),
        editorId: "alex-f3-catchup",
      };

      // Seed server ledger for owner.editorId up to editorSeq = 5 with two distinct history entries
      // (simulates prior commits before IndexedDB eviction while sessionStorage kept editorId).
      await alex.request(NOTEBOOK_RPC_METHODS.privateGet, {});
      for (let seq = 1; seq <= 5; seq += 1) {
        if (seq > 1) {
          backend.nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
        }
        const body = `PRIVATE-V${seq}`;
        const saved = await alex.request<PrivateSaveResult>(NOTEBOOK_RPC_METHODS.privateSave, {
          epoch: INITIAL_NOTEBOOK_EPOCH,
          baseRevision: seq - 1,
          textEncoding: TEXT_WIRE_ENCODING,
          textBase64: encodeUtf8TextBase64(body),
          contentHash: sha256Utf8Hex(body),
          operationId: `seed-op-${seq}`,
          editorId: owner.editorId,
          editorSeq: seq,
        });
        expect(saved.status).toBe("committed");
      }

      const histList = await alex.request<{
        entries: Array<{ historyId: string; revision: number; contentHash: string }>;
      }>(NOTEBOOK_RPC_METHODS.privateHistoryList, {});
      const v1 = histList.entries.find((e) => e.revision === 1)!;
      const v2 = histList.entries.find((e) => e.revision === 2)!;
      expect(v1).toBeDefined();
      expect(v2).toBeDefined();

      // Fresh IndexedDB (evicted local ledger: lastAcceptedEditorSeq = 0 while server has lastAckSeq = 5).
      const idb = new FakeIDBFactory();
      const baseStore = createNotebookLocalStore({ dbName: "f3-priv-catchup-persist", indexedDB: idb });
      let saveRestoreCalls = 0;
      let failReplacementWrite = true;
      const wrappedStore: NotebookLocalStore = {
        ...baseStore,
        get available() {
          return baseStore.available;
        },
        async savePrivatePendingRestoreOp(o, op, lastAckSeq, replaceExpected) {
          saveRestoreCalls += 1;
          if (saveRestoreCalls >= 2 && failReplacementWrite) {
            throw new Error("Simulated IndexedDB catch-up replacement write failure");
          }
          return baseStore.savePrivatePendingRestoreOp(o, op, lastAckSeq, replaceExpected);
        },
      };

      const restoreCalls: Array<{
        operationId: string;
        editorSeq: number;
        baseRevision: number;
        historyId: string;
        expectedPreviewHash: string;
      }> = [];
      let dropNextCommitReply = false;
      const restoreReplies: Array<{ status: string; replayed?: boolean }> = [];

      backend.rpcInterceptor = async (_p, method, params, callNext) => {
        if (method === NOTEBOOK_RPC_METHODS.privateRestore) {
          restoreCalls.push({
            operationId: String(params.operationId),
            editorSeq: Number(params.editorSeq),
            baseRevision: Number(params.baseRevision),
            historyId: String(params.historyId),
            expectedPreviewHash: String(params.expectedPreviewHash),
          });
          if (dropNextCommitReply) {
            dropNextCommitReply = false;
            const committed = (await callNext()) as { status: string; replayed?: boolean };
            expect(committed.status).toBe("committed");
            throw new TypeError("Network error after catch-up restore commit");
          }
          const reply = (await callNext()) as { status: string; replayed?: boolean };
          restoreReplies.push(reply);
          return reply;
        }
        return callNext();
      };

      const p1 = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: wrappedStore,
        owner,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
      });
      await p1.start();
      expect(p1.getState().text).toBe("PRIVATE-V5");

      // 1. Stale local seq (1 vs server 5) -> catch-up replacement write fails -> MUST fail closed & send NO second RPC!
      await expect(p1.restoreHistory(v1.historyId, v1.contentHash)).rejects.toThrow(
        /catch-up replacement write failure/i,
      );
      expect(restoreCalls).toHaveLength(1);
      expect(restoreCalls[0]!.editorSeq).toBe(1);

      const failedState = p1.getState();
      expect(failedState.saveStatus.status).toBe("failed");
      expect(failedState.saveStatus.storageUnavailable).toBe(true);
      expect(failedState.saveStatus.exportRequired).toBe(true);
      expect(failedState.saveStatus.errorCode).toBe("STORAGE_WRITE_FAILED");
      expect(failedState.saveStatus.pendingCount).toBe(1);
      expect(failedState.pendingRestoreOp?.historyId).toBe(v1.historyId);
      expect(p1.exportLocalPendingText().text).toBe("PRIVATE-V5");

      // Durable IDB still holds the untouched original seq-1 record (no delete-then-write gap).
      const durableAfterFail = await baseStore.getPrivateState(owner);
      expect(durableAfterFail.meta?.lastAcceptedEditorSeq).toBe(0);
      expect(durableAfterFail.meta?.pendingRestoreOp?.operationId).toBe(restoreCalls[0]!.operationId);
      expect(durableAfterFail.meta?.pendingRestoreOp?.editorSeq).toBe(1);

      // LocalStore immutability & conditional-replacement invariants:
      // 1) Unconditional overwrite (even with same operationId + mutated editorSeq) MUST abort.
      // 2) Conditional replacement with mismatched expected tuple MUST abort.
      const originalPending = durableAfterFail.meta!.pendingRestoreOp!;
      await expect(
        baseStore.savePrivatePendingRestoreOp(owner, { ...originalPending, editorSeq: 6 }, 5),
      ).rejects.toThrow();
      await expect(
        baseStore.savePrivatePendingRestoreOp(
          owner,
          { ...originalPending, operationId: "rogue-op", editorSeq: 6 },
          5,
          { operationId: "wrong-expected-id", editorSeq: 1 },
        ),
      ).rejects.toThrow();
      const stillUntouched = await baseStore.getPrivateState(owner);
      expect(stillUntouched.meta?.pendingRestoreOp).toEqual(originalPending);
      expect(stillUntouched.meta?.lastAcceptedEditorSeq).toBe(0);

      // Existing pending-op guard still blocks starting a different restore.
      await expect(p1.restoreHistory(v2.historyId, v2.contentHash)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(restoreCalls).toHaveLength(1);

      // 2. Storage recovers -> retryPendingRestore() durably persists replacement tuple BEFORE sending;
      //    server commits seq 6, then reply is lost.
      failReplacementWrite = false;
      dropNextCommitReply = true;
      await expect(p1.retryPendingRestore()).rejects.toThrow(/Network error after catch-up restore commit/);
      expect(restoreCalls).toHaveLength(2);
      expect(restoreCalls[1]!.editorSeq).toBe(6);

      // Durable IDB MUST now hold the exact committed catch-up tuple (seq 6 + exact operationId) and lastAcceptedEditorSeq 5!
      const durableAfterLostReply = await baseStore.getPrivateState(owner);
      expect(durableAfterLostReply.meta?.lastAcceptedEditorSeq).toBe(5);
      expect(durableAfterLostReply.meta?.pendingRestoreOp?.operationId).toBe(restoreCalls[1]!.operationId);
      expect(durableAfterLostReply.meta?.pendingRestoreOp?.editorSeq).toBe(6);

      // Status MUST NOT falsely claim "server" while reply is lost.
      expect(p1.getState().saveStatus.status).not.toBe("server");
      expect(p1.getState().pendingRestoreOp?.historyId).toBe(v1.historyId);

      // Author a concurrent draft before reload -> MUST NOT overwrite pendingRestoreOp!
      p1.setOnline(false);
      await p1.setLocalText("CONCURRENT-DRAFT-AFTER-CATCHUP");
      p1.dispose();
      baseStore.close();

      // 3. Reload online -> MUST replay the EXACT persisted seq-6 tuple (NO [1, 6, 1], NO HASH_MISMATCH, NO false server)
      //    and preserve the concurrent draft via non-destructive conflict!
      const store2 = createNotebookLocalStore({ dbName: "f3-priv-catchup-persist", indexedDB: idb });
      const p2 = createPrivateNotebookProvider({
        rpc: backend.clientFor(ALEX_ID),
        localStore: store2,
        owner,
        debounceMs: 5,
        maxWaitMs: 20,
        cleanRefreshMs: 60_000,
      });
      await p2.start();

      expect(restoreCalls.map((c) => c.editorSeq)).toEqual([1, 6, 6]);
      expect(restoreCalls[2]).toEqual(restoreCalls[1]);
      expect(restoreReplies).toHaveLength(1);
      expect(restoreReplies[0]).toMatchObject({ status: "committed", replayed: true });

      const durableAfterReload = await store2.getPrivateState(owner);
      expect(durableAfterReload.meta?.pendingRestoreOp).toBeNull();
      expect(durableAfterReload.meta?.lastAcceptedEditorSeq).toBe(6);

      expect(p2.getState().pendingRestoreOp).toBeNull();
      expect(p2.getState().text).toBe("CONCURRENT-DRAFT-AFTER-CATCHUP");
      expect(p2.getState().conflict).not.toBeNull();
      expect(p2.getState().conflict?.currentText).toBe("PRIVATE-V1");
      expect(p2.getState().saveStatus.status).toBe("failed");

      // User resolves conflict by keeping their concurrent draft -> commits cleanly on seq 7!
      await p2.resolveConflictKeepMine();
      expect(p2.getState().saveStatus.status).toBe("server");
      expect(p2.getState().text).toBe("CONCURRENT-DRAFT-AFTER-CATCHUP");

      p2.dispose();
      store2.close();
    });

    async function setupCatchUpPersistFailureFixture(tag: string) {
      const backend = new SyntheticBackendRpcHost();
      const alex = backend.clientFor(ALEX_ID);
      const owner = {
        gatewayScope: GATEWAY_SCOPE,
        personProfileId: ALEX_ID,
        notebookKey: privateNotebookKeyForOwner(ALEX_ID),
        editorId: `alex-f3-${tag}`,
      };

      await alex.request(NOTEBOOK_RPC_METHODS.privateGet, {});
      for (let seq = 1; seq <= 5; seq += 1) {
        if (seq > 1) {
          backend.nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
        }
        const body = `PRIVATE-V${seq}`;
        const saved = await alex.request<PrivateSaveResult>(NOTEBOOK_RPC_METHODS.privateSave, {
          epoch: INITIAL_NOTEBOOK_EPOCH,
          baseRevision: seq - 1,
          textEncoding: TEXT_WIRE_ENCODING,
          textBase64: encodeUtf8TextBase64(body),
          contentHash: sha256Utf8Hex(body),
          operationId: `seed-${tag}-${seq}`,
          editorId: owner.editorId,
          editorSeq: seq,
        });
        expect(saved.status).toBe("committed");
      }

      const histList = await alex.request<{
        entries: Array<{ historyId: string; revision: number; contentHash: string }>;
      }>(NOTEBOOK_RPC_METHODS.privateHistoryList, {});
      const v1 = histList.entries.find((e) => e.revision === 1)!;
      const v2 = histList.entries.find((e) => e.revision === 2)!;
      expect(v1).toBeDefined();
      expect(v2).toBeDefined();

      const idb = new FakeIDBFactory();
      const dbName = `f3-lifecycle-${tag}`;
      let failReplacementWrite = true;
      let dropNextCommitReply = false;
      const events: string[] = [];
      const restoreCalls: Array<{
        operationId: string;
        editorSeq: number;
        baseRevision: number;
        historyId: string;
        expectedPreviewHash: string;
      }> = [];
      const restoreReplies: Array<{ status: string; replayed?: boolean }> = [];

      const openStore = () => {
        const raw = createNotebookLocalStore({ dbName, indexedDB: idb });
        const wrapped: NotebookLocalStore = {
          ...raw,
          get available() {
            return raw.available;
          },
          async savePrivatePendingRestoreOp(o, op, lastAckSeq, replaceExpected) {
            if (replaceExpected !== undefined) {
              if (failReplacementWrite) {
                events.push(`persist-replacement-fail:${op.editorSeq}`);
                throw new Error("Simulated IndexedDB catch-up replacement write failure");
              }
              const saved = await raw.savePrivatePendingRestoreOp(o, op, lastAckSeq, replaceExpected);
              events.push(`persist-replacement-ok:${op.editorSeq}`);
              return saved;
            }
            return raw.savePrivatePendingRestoreOp(o, op, lastAckSeq, replaceExpected);
          },
        };
        return { raw, wrapped };
      };

      backend.rpcInterceptor = async (_p, method, params, callNext) => {
        if (method === NOTEBOOK_RPC_METHODS.privateRestore) {
          const seq = Number(params.editorSeq);
          events.push(`rpc-restore:${seq}`);
          restoreCalls.push({
            operationId: String(params.operationId),
            editorSeq: seq,
            baseRevision: Number(params.baseRevision),
            historyId: String(params.historyId),
            expectedPreviewHash: String(params.expectedPreviewHash),
          });
          const reply = (await callNext()) as { status: string; replayed?: boolean };
          if (dropNextCommitReply) {
            dropNextCommitReply = false;
            expect(reply.status).toBe("committed");
            throw new TypeError("Network error after catch-up restore commit");
          }
          restoreReplies.push(reply);
          return reply;
        }
        return callNext();
      };

      const createProvider = (localStore: NotebookLocalStore, initialOnline = true) =>
        createPrivateNotebookProvider({
          rpc: backend.clientFor(ALEX_ID),
          localStore,
          owner,
          initialOnline,
          debounceMs: 5,
          maxWaitMs: 20,
          cleanRefreshMs: 60_000,
        });

      const store1 = openStore();
      const p1 = createProvider(store1.wrapped);
      await p1.start();
      expect(p1.getState().text).toBe("PRIVATE-V5");

      // Trigger stale seq-1 SEQUENCE_CONFLICT(5) with failing replacement persistence.
      await expect(p1.restoreHistory(v1.historyId, v1.contentHash)).rejects.toThrow(
        /catch-up replacement write failure/i,
      );
      expect(restoreCalls.map((c) => c.editorSeq)).toEqual([1]);
      expect(p1.getState().saveStatus).toMatchObject({
        status: "failed",
        storageUnavailable: true,
        exportRequired: true,
        errorCode: "STORAGE_WRITE_FAILED",
        pendingCount: 1,
      });
      expect(p1.getState().pendingRestoreOp?.historyId).toBe(v1.historyId);
      const durable1 = await store1.raw.getPrivateState(owner);
      expect(durable1.meta?.lastAcceptedEditorSeq).toBe(0);
      expect(durable1.meta?.pendingRestoreOp?.operationId).toBe(restoreCalls[0]!.operationId);
      expect(durable1.meta?.pendingRestoreOp?.editorSeq).toBe(1);

      return {
        owner,
        v1,
        v2,
        p1,
        store1,
        events,
        restoreCalls,
        restoreReplies,
        openStore,
        createProvider,
        setFailReplacementWrite(next: boolean) {
          failReplacementWrite = next;
        },
        setDropNextCommitReply(next: boolean) {
          dropNextCommitReply = next;
        },
      };
    }

    it("recovers via conditional durable replacement on reload before storage recovery, survives lost catch-up reply, and replays exact replacement tuple on second reload", async () => {
      const fx = await setupCatchUpPersistFailureFixture("reload-before-recovery");

      // Dispose/reload BEFORE storage recovery while original seq-1 tuple remains durable.
      fx.p1.dispose();
      fx.store1.raw.close();

      // Storage is now working on startup; catch-up commit reply will be lost.
      fx.setFailReplacementWrite(false);
      fx.setDropNextCommitReply(true);

      const store2 = fx.openStore();
      const p2 = fx.createProvider(store2.wrapped);
      await p2.start();

      // Startup replayed exact seq-1 tuple, durably committed replacement BEFORE catch-up RPC, then sent seq-6.
      expect(fx.restoreCalls.map((c) => c.editorSeq)).toEqual([1, 1, 6]);
      expect(fx.restoreCalls[1]).toEqual(fx.restoreCalls[0]);
      expect(fx.restoreCalls[2]!.operationId).not.toBe(fx.restoreCalls[0]!.operationId);
      const persistOkIdx = fx.events.indexOf("persist-replacement-ok:6");
      const seq6RpcIdx = fx.events.indexOf("rpc-restore:6");
      expect(persistOkIdx).toBeGreaterThan(-1);
      expect(seq6RpcIdx).toBeGreaterThan(persistOkIdx);

      // Lost catch-up reply MUST keep pendingRestoreOp intact and MUST NOT falsely claim "server".
      expect(p2.getState().pendingRestoreOp?.historyId).toBe(fx.v1.historyId);
      expect(p2.getState().saveStatus.status).not.toBe("server");
      expect(p2.getState().saveStatus.pendingCount).toBe(1);
      const durableAfterLostReply = await store2.raw.getPrivateState(fx.owner);
      expect(durableAfterLostReply.meta?.lastAcceptedEditorSeq).toBe(5);
      expect(durableAfterLostReply.meta?.pendingRestoreOp?.operationId).toBe(
        fx.restoreCalls[2]!.operationId,
      );
      expect(durableAfterLostReply.meta?.pendingRestoreOp?.editorSeq).toBe(6);

      // Author a concurrent draft offline before second reload -> MUST NOT overwrite pendingRestoreOp.
      p2.setOnline(false);
      await p2.setLocalText("CONCURRENT-DRAFT-RELOAD-RECOVERY");
      p2.dispose();
      store2.raw.close();

      // Second reload -> exact replay of persisted seq-6 tuple, authoritative receipt, concurrent draft preserved.
      const store3 = fx.openStore();
      const p3 = fx.createProvider(store3.wrapped);
      await p3.start();

      expect(fx.restoreCalls.map((c) => c.editorSeq)).toEqual([1, 1, 6, 6]);
      expect(fx.restoreCalls[3]).toEqual(fx.restoreCalls[2]);
      expect(fx.restoreReplies).toHaveLength(1);
      expect(fx.restoreReplies[0]).toMatchObject({ status: "committed", replayed: true });

      const durableAfterSecondReload = await store3.raw.getPrivateState(fx.owner);
      expect(durableAfterSecondReload.meta?.pendingRestoreOp).toBeNull();
      expect(durableAfterSecondReload.meta?.lastAcceptedEditorSeq).toBe(6);

      expect(p3.getState().pendingRestoreOp).toBeNull();
      expect(p3.getState().text).toBe("CONCURRENT-DRAFT-RELOAD-RECOVERY");
      expect(p3.getState().conflict?.currentText).toBe("PRIVATE-V1");
      expect(p3.getState().saveStatus.status).toBe("failed");

      await p3.resolveConflictKeepMine();
      expect(p3.getState().saveStatus.status).toBe("server");
      expect(p3.getState().text).toBe("CONCURRENT-DRAFT-RELOAD-RECOVERY");

      p3.dispose();
      store3.raw.close();
    });

    it.each([
      { mode: "same-session-retry" as const },
      { mode: "same-session-reconnect" as const },
      { mode: "offline-reload-then-reconnect" as const },
      { mode: "reload-still-failing-then-recovery" as const },
    ])(
      "preserves durable-replacement-before-RPC and exact replay invariants across lifecycle path: $mode",
      async ({ mode }) => {
        const fx = await setupCatchUpPersistFailureFixture(mode);

        let activeProvider = fx.p1;
        let activeStore = fx.store1;
        let expectedSeqsBeforeFinalReload: number[];

        if (mode === "same-session-retry") {
          // While storage is still failing, retry MUST fail closed without sending any RPC.
          await expect(activeProvider.retryPendingRestore()).rejects.toThrow(
            /catch-up replacement write failure/i,
          );
          expect(fx.restoreCalls.map((c) => c.editorSeq)).toEqual([1]);

          // Storage recovers -> retry commits replacement before sending, then reply is lost.
          fx.setFailReplacementWrite(false);
          fx.setDropNextCommitReply(true);
          await expect(activeProvider.retryPendingRestore()).rejects.toThrow(
            /Network error after catch-up restore commit/,
          );
          expectedSeqsBeforeFinalReload = [1, 6];
        } else if (mode === "same-session-reconnect") {
          // Reconnect while storage still failing -> fails closed with NO RPC.
          activeProvider.setOnline(false);
          const failEventsBefore = fx.events.length;
          activeProvider.setOnline(true);
          await vi.waitFor(() => {
            expect(fx.events.length).toBeGreaterThan(failEventsBefore);
          });
          // Allow the rejected reconnect attempt's finally { restoreInFlight = false } to settle.
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(fx.restoreCalls.map((c) => c.editorSeq)).toEqual([1]);
          expect(activeProvider.getState().saveStatus).toMatchObject({
            status: "failed",
            storageUnavailable: true,
            errorCode: "STORAGE_WRITE_FAILED",
            pendingCount: 1,
          });

          // Storage recovers -> reconnect commits replacement before sending, then reply is lost.
          activeProvider.setOnline(false);
          fx.setFailReplacementWrite(false);
          fx.setDropNextCommitReply(true);
          activeProvider.setOnline(true);
          await vi.waitFor(() => {
            expect(fx.restoreCalls).toHaveLength(2);
            expect(activeProvider.getState().saveStatus.errorCode).toBe("NETWORK_ERROR");
          });
          expectedSeqsBeforeFinalReload = [1, 6];
        } else if (mode === "offline-reload-then-reconnect") {
          // Dispose/reload offline BEFORE storage recovery.
          activeProvider.dispose();
          activeStore.raw.close();

          activeStore = fx.openStore();
          activeProvider = fx.createProvider(activeStore.wrapped, false);
          await activeProvider.start();
          expect(fx.restoreCalls.map((c) => c.editorSeq)).toEqual([1]);
          expect(activeProvider.getState().pendingRestoreOp?.historyId).toBe(fx.v1.historyId);

          // Storage working -> reconnect replays exact seq-1, conditionally persists seq-6, then reply is lost.
          fx.setFailReplacementWrite(false);
          fx.setDropNextCommitReply(true);
          activeProvider.setOnline(true);
          await vi.waitFor(() => {
            expect(fx.restoreCalls).toHaveLength(3);
            expect(activeProvider.getState().saveStatus.errorCode).toBe("NETWORK_ERROR");
          });
          expect(fx.restoreCalls[1]).toEqual(fx.restoreCalls[0]);
          expectedSeqsBeforeFinalReload = [1, 1, 6];
        } else {
          // Reload while storage is STILL failing -> startup replays seq-1, fails replacement persist closed with NO seq-6 RPC!
          activeProvider.dispose();
          activeStore.raw.close();

          activeStore = fx.openStore();
          activeProvider = fx.createProvider(activeStore.wrapped);
          await activeProvider.start();

          expect(fx.restoreCalls.map((c) => c.editorSeq)).toEqual([1, 1]);
          expect(fx.restoreCalls[1]).toEqual(fx.restoreCalls[0]);
          expect(activeProvider.getState().saveStatus).toMatchObject({
            status: "failed",
            storageUnavailable: true,
            exportRequired: true,
            errorCode: "STORAGE_WRITE_FAILED",
            pendingCount: 1,
          });
          expect(activeProvider.getState().pendingRestoreOp?.historyId).toBe(fx.v1.historyId);
          const stillDurableSeq1 = await activeStore.raw.getPrivateState(fx.owner);
          expect(stillDurableSeq1.meta?.lastAcceptedEditorSeq).toBe(0);
          expect(stillDurableSeq1.meta?.pendingRestoreOp?.operationId).toBe(
            fx.restoreCalls[0]!.operationId,
          );
          expect(stillDurableSeq1.meta?.pendingRestoreOp?.editorSeq).toBe(1);
          await expect(
            activeProvider.restoreHistory(fx.v2.historyId, fx.v2.contentHash),
          ).rejects.toMatchObject({ code: "CONFLICT" });

          // Storage recovers -> retry commits staged replacement before send, then reply is lost.
          fx.setFailReplacementWrite(false);
          fx.setDropNextCommitReply(true);
          await expect(activeProvider.retryPendingRestore()).rejects.toThrow(
            /Network error after catch-up restore commit/,
          );
          expectedSeqsBeforeFinalReload = [1, 1, 6];
        }

        // Common invariant after lost catch-up reply: durable seq-6 persisted BEFORE seq-6 RPC, no false server.
        expect(fx.restoreCalls.map((c) => c.editorSeq)).toEqual(expectedSeqsBeforeFinalReload);
        const persistOkIdx = fx.events.indexOf("persist-replacement-ok:6");
        const seq6RpcIdx = fx.events.indexOf("rpc-restore:6");
        expect(persistOkIdx).toBeGreaterThan(-1);
        expect(seq6RpcIdx).toBeGreaterThan(persistOkIdx);

        const catchUpCall = fx.restoreCalls[fx.restoreCalls.length - 1]!;
        expect(activeProvider.getState().pendingRestoreOp?.historyId).toBe(fx.v1.historyId);
        expect(activeProvider.getState().saveStatus.status).not.toBe("server");
        const durableBeforeFinalReload = await activeStore.raw.getPrivateState(fx.owner);
        expect(durableBeforeFinalReload.meta?.lastAcceptedEditorSeq).toBe(5);
        expect(durableBeforeFinalReload.meta?.pendingRestoreOp?.operationId).toBe(
          catchUpCall.operationId,
        );
        expect(durableBeforeFinalReload.meta?.pendingRestoreOp?.editorSeq).toBe(6);

        activeProvider.dispose();
        activeStore.raw.close();

        // Final reload replays exact persisted seq-6 tuple and settles honestly on server.
        const finalStore = fx.openStore();
        const finalProvider = fx.createProvider(finalStore.wrapped);
        await finalProvider.start();

        expect(fx.restoreCalls.map((c) => c.editorSeq)).toEqual([
          ...expectedSeqsBeforeFinalReload,
          6,
        ]);
        expect(fx.restoreCalls[fx.restoreCalls.length - 1]).toEqual(catchUpCall);
        expect(fx.restoreReplies).toHaveLength(1);
        expect(fx.restoreReplies[0]).toMatchObject({ status: "committed", replayed: true });
        expect(finalProvider.getState().pendingRestoreOp).toBeNull();
        expect(finalProvider.getState().saveStatus.status).toBe("server");
        expect(finalProvider.getState().text).toBe("PRIVATE-V1");
        const durableFinal = await finalStore.raw.getPrivateState(fx.owner);
        expect(durableFinal.meta?.pendingRestoreOp).toBeNull();
        expect(durableFinal.meta?.lastAcceptedEditorSeq).toBe(6);

        finalProvider.dispose();
        finalStore.raw.close();
      },
    );
  });
});
