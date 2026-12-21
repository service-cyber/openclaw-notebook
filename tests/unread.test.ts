import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { GatewayRequestHandlerOptions, OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { GatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import { registerNotebookPlugin } from "../src/index.js";
import {
  CHUNK_STORE_NAMESPACE,
  MANIFEST_STORE_NAMESPACE,
  type TeamNotebookManifest,
} from "../src/server/storage.js";
import {
  DEFAULT_PAGE_ID,
INITIAL_NOTEBOOK_EPOCH,
  NOTEBOOK_RPC_METHODS,
  TEAM_NOTEBOOK_KEY,
  TEAM_TEXT_ROOT_NAME,
  sha256BytesHex,
  type PagesCreateResult,
  type PagesDeleteResult,
  type TeamHistoryListResult,
  type TeamPushResult,
  type TeamRecoverResult,
} from "../src/shared/protocol.js";
import { FakeRetainedKeyedStoreHost } from "./helpers/fake-v2-store.js";
import {
  TEST_OUTSIDER_PROFILE_ID,
  TEST_TEAM_MEMBERS,
} from "./helpers/team-fixtures.js";

const ALEX_ID = TEST_TEAM_MEMBERS[0].profileId;
const MORGAN_ID = TEST_TEAM_MEMBERS[1].profileId;
const OUTSIDER_ID = TEST_OUTSIDER_PROFILE_ID;

const UNREAD_STATUS_METHOD = "notebook.unread.status";
const UNREAD_SEEN_METHOD = "notebook.unread.seen";
const UNREAD_CONFIGURE_METHOD = "notebook.unread.configure";

type UnreadStatusResponse = {
  unread: boolean;
  enabled: boolean;
};

type RegisteredHandler = (opts: GatewayRequestHandlerOptions) => Promise<void> | void;

function encodeTeamInsert(text: string, clientId: number): {
  updateBase64: string;
  updateSha256: string;
  clientId: number;
} {
  const doc = new Y.Doc({ gc: true });
  doc.clientID = clientId;
  doc.getText(TEAM_TEXT_ROOT_NAME).insert(0, text);
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return {
    updateBase64: Buffer.from(update).toString("base64"),
    updateSha256: sha256BytesHex(update),
    clientId,
  };
}

function encodeInsertDeleteNoOpUpdate(clientId: number): {
  updateBase64: string;
  updateSha256: string;
  clientId: number;
} {
  const doc = new Y.Doc({ gc: true });
  doc.clientID = clientId;
  const ytext = doc.getText(TEAM_TEXT_ROOT_NAME);
  doc.transact(() => {
    ytext.insert(0, "temp");
    ytext.delete(0, 4);
  });
  // Valid non-empty Yjs update (contains real structs + delete set) whose net text change is zero.
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return {
    updateBase64: Buffer.from(update).toString("base64"),
    updateSha256: sha256BytesHex(update),
    clientId,
  };
}

function createPluginHarness(options?: { storeHost?: FakeRetainedKeyedStoreHost }) {
  const storeHost = options?.storeHost ?? new FakeRetainedKeyedStoreHost();
  const handlers = new Map<string, RegisteredHandler>();
  const authorityStorage = new AsyncLocalStorage<GatewayRequestAuthorityV1>();
  let nowMs = 1_765_000_000_000;
  const revokedProfiles = new Set<string>();

  const api = {
    id: "openclaw-notebook",
    name: "OpenClaw Notebook",
    pluginConfig: {
      teamMembers: [...TEST_TEAM_MEMBERS],
    },
    runtime: {
      state: {
        openKeyedStoreV2: storeHost.openKeyedStoreV2,
      },
    },
    registerGatewayMethod: (method: string, handler: RegisteredHandler) => {
      handlers.set(method, handler);
    },
  } as unknown as OpenClawPluginApi;

  registerNotebookPlugin(api, {
    getAuthority: () => authorityStorage.getStore(),
    now: () => nowMs,
  });

  async function callRpc<T = unknown>(
    profileId: string | undefined,
    method: string,
    params: Record<string, unknown> = {},
    scopes: readonly string[] = ["operator.read", "operator.write"],
  ): Promise<T> {
    const handler = handlers.get(method);
    if (!handler) {
      throw { code: "NOT_FOUND", message: `Missing handler for ${method}` };
    }
    const assertCurrent = () => {
      if (profileId && revokedProfiles.has(profileId)) {
        throw new Error("Authority revoked");
      }
    };
    const authority: GatewayRequestAuthorityV1 | undefined =
      profileId !== undefined
        ? {
            personProfileId: profileId,
            scopes: [...scopes],
            assertCurrent,
            async revalidate() {
              assertCurrent();
            },
          }
        : undefined;

    let ok = false;
    let payload: unknown;
    let err: unknown;

    const invoke = async () => {
      await handler({
        method,
        params,
        client: { connId: `conn-${profileId ?? "anon"}` },
        respond: (isOk: boolean, resPayload: unknown, resErr: unknown) => {
          ok = isOk;
          payload = resPayload;
          err = resErr;
        },
        assertHandlerCurrent: assertCurrent,
      } as unknown as GatewayRequestHandlerOptions);
    };

    if (authority) {
      await authorityStorage.run(authority, invoke);
    } else {
      await invoke();
    }

    if (!ok) {
      throw err;
    }
    return payload as T;
  }

  let seqCounter = 1;
  async function pushTeamEdit(args: {
    profileId: string;
    text: string;
    pageId?: string;
    editorId?: string;
    editorSeq?: number;
    operationId?: string;
    clientId?: number;
  }): Promise<TeamPushResult> {
    const id = seqCounter;
    seqCounter += 1;
    const encoded = encodeTeamInsert(args.text, args.clientId ?? 10_000 + id);
    const params: Record<string, unknown> = {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      operationId: args.operationId ?? `op-${id}`,
      editorId: args.editorId ?? `ed-${id}`,
      editorSeq: args.editorSeq ?? 1,
      updateBase64: encoded.updateBase64,
      updateSha256: encoded.updateSha256,
      clientId: encoded.clientId,
    };
    if (args.pageId && args.pageId !== DEFAULT_PAGE_ID) {
      params.pageId = args.pageId;
    }
    return callRpc<TeamPushResult>(args.profileId, NOTEBOOK_RPC_METHODS.teamPush, params);
  }

  return {
    storeHost,
    handlers,
    revokedProfiles,
    get nowMs() {
      return nowMs;
    },
    set nowMs(value: number) {
      nowMs = value;
    },
    callRpc,
    pushTeamEdit,
  };
}

async function expectRpcError(
  promise: Promise<unknown>,
  expectedCode: string,
): Promise<{ code: string; message: string }> {
  try {
    await promise;
    throw new Error(`Expected RPC error ${expectedCode}, but resolved`);
  } catch (error) {
    expect(error).toMatchObject({ code: expectedCode });
    return error as { code: string; message: string };
  }
}

describe("Task 2: Durable authorized unread metadata", () => {
  it("sets unread on teammate commit, never on own commit, coalesces multiple teammate edits, and preserves unseen teammate write after own later write", async () => {
    const h = createPluginHarness();

    // Initial state: no edits -> unread false, enabled default true
    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });
    expect(await h.callRpc<UnreadStatusResponse>(MORGAN_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });

    // Morgan commits two edits (coalesced into unread: true for Alex, false for Morgan)
    const morganPush1 = await h.pushTeamEdit({
      profileId: MORGAN_ID,
      text: "Morgan first line\n",
      editorId: "morgan-ed-1",
      editorSeq: 1,
      operationId: "morgan-op-1",
      clientId: 2001,
    });
    const morganPush2 = await h.pushTeamEdit({
      profileId: MORGAN_ID,
      text: "Morgan second line\n",
      editorId: "morgan-ed-1",
      editorSeq: 2,
      operationId: "morgan-op-2",
      clientId: 2002,
    });
    expect(morganPush2.committedSeq).toBe(2);

    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: true,
      enabled: true,
    });
    expect(await h.callRpc<UnreadStatusResponse>(MORGAN_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });

    // Review Focus #1: Alex pushes his OWN edit BEFORE seeing Morgan's edits.
    // Alex's later own write MUST NOT erase Morgan's unseen edits for Alex!
    const alexPush = await h.pushTeamEdit({
      profileId: ALEX_ID,
      text: "Alex own line\n",
      editorId: "alex-ed-1",
      editorSeq: 1,
      operationId: "alex-op-1",
      clientId: 1001,
    });
    expect(alexPush.committedSeq).toBe(3);

    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: true,
      enabled: true,
    });
    // Morgan now also sees Alex's edit as unread
    expect(await h.callRpc<UnreadStatusResponse>(MORGAN_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: true,
      enabled: true,
    });

    // Alex acknowledges ONLY through seq 1 (Morgan's first edit) -> Morgan's seq 2 still unread!
    expect(
      await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_SEEN_METHOD, {
        pageId: DEFAULT_PAGE_ID,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        sequence: morganPush1.committedSeq,
      }),
    ).toEqual({ unread: true, enabled: true });

    // Alex acknowledges through seq 2 -> Morgan's edits seen, Alex's own seq 3 does NOT keep dot lit!
    expect(
      await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_SEEN_METHOD, {
        pageId: DEFAULT_PAGE_ID,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        sequence: morganPush2.committedSeq,
      }),
    ).toEqual({ unread: false, enabled: true });

    // Alex pushes another own edit -> still NOT unread for Alex!
    await h.pushTeamEdit({
      profileId: ALEX_ID,
      text: "Alex follow-up\n",
      editorId: "alex-ed-1",
      editorSeq: 2,
      operationId: "alex-op-2",
      clientId: 1002,
    });
    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });
  });

  it("tracks multi-page unread independently, removes deleted page contribution, and counts recovery mutations", async () => {
    const h = createPluginHarness();

    const created = await h.callRpc<PagesCreateResult>(
      MORGAN_ID,
      NOTEBOOK_RPC_METHODS.teamPagesCreate,
      { title: "Field Notes", operationId: "create-pg-2" },
    );
    const page2Id = created.page.pageId;

    // Creating an empty page with no content change does not light dot
    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });

    // Morgan edits both default page and page2
    const p1 = await h.pushTeamEdit({ profileId: MORGAN_ID, text: "Main update" });
    const p2 = await h.pushTeamEdit({ profileId: MORGAN_ID, pageId: page2Id, text: "Page 2 update" });

    // Alex marks ONLY default page seen -> page2 keeps unread true!
    expect(
      await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_SEEN_METHOD, {
        pageId: DEFAULT_PAGE_ID,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        sequence: p1.committedSeq,
      }),
    ).toEqual({ unread: true, enabled: true });

    // Deleting page2 removes its unread contribution immediately!
    await h.callRpc<PagesDeleteResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPagesDelete, {
      pageId: page2Id,
      confirm: true,
      operationId: "del-pg-2",
    });
    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });

    // Deleted page rejects seen acknowledgement
    await expectRpcError(
      h.callRpc(ALEX_ID, UNREAD_SEEN_METHOD, {
        pageId: page2Id,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        sequence: p2.committedSeq,
      }),
      "PAGE_DELETED",
    );

    // Recovery action by Morgan marks default page unread for Alex (and NOT for Morgan)
    const history = await h.callRpc<TeamHistoryListResult>(
      MORGAN_ID,
      NOTEBOOK_RPC_METHODS.teamHistoryList,
      {},
    );
    expect(history.entries.length).toBeGreaterThan(0);
    const targetHistory = history.entries[0]!;
    const rec = await h.callRpc<TeamRecoverResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamRecover, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      historyId: targetHistory.historyId,
      previewHash: targetHistory.contentHash,
      operationId: "rec-op-1",
      editorId: "morgan-rec-ed",
      editorSeq: 1,
    });
    expect(rec.replayed).toBe(false);

    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: true,
      enabled: true,
    });
    expect(await h.callRpc<UnreadStatusResponse>(MORGAN_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });

    // Alex sees recovery, then Morgan replays exact duplicate recovery operation -> no phantom unread!
    expect(
      await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_SEEN_METHOD, {
        pageId: DEFAULT_PAGE_ID,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        sequence: rec.committedSeq,
      }),
    ).toEqual({ unread: false, enabled: true });

    const recReplay = await h.callRpc<TeamRecoverResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamRecover, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      historyId: targetHistory.historyId,
      previewHash: targetHistory.contentHash,
      operationId: "rec-op-1",
      editorId: "morgan-rec-ed",
      editorSeq: 1,
    });
    expect(recReplay.replayed).toBe(true);
    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });
  });

  it("ignores duplicate retries, unchanged/no-op saves, and presence; enforces monotonic seen and rejects over-head/invalid epoch", async () => {
    const h = createPluginHarness();

    // Presence heartbeat alone never creates unread activity
    await h.callRpc(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamOpen, {});
    await h.callRpc(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPresenceHeartbeat, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      editorId: "morgan-pres-1",
      leaseSeq: 1,
      selection: null,
    });
    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });

    // Accepted unchanged-text CRDT update (insert + delete in one op: textChanged === false) never creates unread activity
    const noop = encodeInsertDeleteNoOpUpdate(5555);
    const noopRes = await h.callRpc<TeamPushResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPush, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      operationId: "morgan-noop-1",
      editorId: "morgan-noop-ed",
      editorSeq: 1,
      updateBase64: noop.updateBase64,
      updateSha256: noop.updateSha256,
      clientId: noop.clientId,
    });
    expect(noopRes.committedSeq).toBe(1);
    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });

    // Content-changing edit by Morgan at seq 2
    const encoded = encodeTeamInsert("Real edit", 5556);
    const push1 = await h.callRpc<TeamPushResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPush, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      operationId: "morgan-real-1",
      editorId: "morgan-real-ed",
      editorSeq: 1,
      updateBase64: encoded.updateBase64,
      updateSha256: encoded.updateSha256,
      clientId: encoded.clientId,
    });
    expect(push1.committedSeq).toBe(2);

    // Alex marks seq 2 seen
    expect(
      await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_SEEN_METHOD, {
        pageId: DEFAULT_PAGE_ID,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        sequence: 2,
      }),
    ).toEqual({ unread: false, enabled: true });

    // Duplicate retry of morgan-real-1 adds NO new activity
    const replay = await h.callRpc<TeamPushResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPush, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      operationId: "morgan-real-1",
      editorId: "morgan-real-ed",
      editorSeq: 1,
      updateBase64: encoded.updateBase64,
      updateSha256: encoded.updateSha256,
      clientId: encoded.clientId,
    });
    expect(replay.replayed).toBe(true);
    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });

    // Stale seen (sequence 1 < already seen 2) NEVER regresses Alex's cursor!
    expect(
      await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_SEEN_METHOD, {
        pageId: DEFAULT_PAGE_ID,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        sequence: 1,
      }),
    ).toEqual({ unread: false, enabled: true });
    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });

    // Over-head sequence rejects
    await expectRpcError(
      h.callRpc(ALEX_ID, UNREAD_SEEN_METHOD, {
        pageId: DEFAULT_PAGE_ID,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        sequence: 99,
      }),
      "INVALID_REQUEST",
    );

    // Invalid/mismatched epoch rejects
    await expectRpcError(
      h.callRpc(ALEX_ID, UNREAD_SEEN_METHOD, {
        pageId: DEFAULT_PAGE_ID,
        epoch: 2,
        sequence: 1,
      }),
      "EPOCH_MISMATCH",
    );
    await expectRpcError(
      h.callRpc(ALEX_ID, UNREAD_SEEN_METHOD, {
        pageId: DEFAULT_PAGE_ID,
        epoch: "1" as unknown as number,
        sequence: 1,
      }),
      "INVALID_REQUEST",
    );

    // Unseen later edit (seq 3) survives earlier seen (seq 2)
    await h.pushTeamEdit({ profileId: MORGAN_ID, text: "Later edit" });
    expect(
      await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_SEEN_METHOD, {
        pageId: DEFAULT_PAGE_ID,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        sequence: 2,
      }),
    ).toEqual({ unread: true, enabled: true });
  });

  it("enforces strict authority/membership boundaries and never reads note chunks during status checks", async () => {
    const h = createPluginHarness();
    await h.pushTeamEdit({ profileId: MORGAN_ID, text: "Top secret team text" });

    // Missing identity -> UNAUTHORIZED
    await expectRpcError(h.callRpc(undefined, UNREAD_STATUS_METHOD, {}), "UNAUTHORIZED");
    // Synthetic identity -> UNAUTHORIZED
    await expectRpcError(h.callRpc("shared", UNREAD_STATUS_METHOD, {}), "UNAUTHORIZED");
    // Non-team member -> FORBIDDEN without leaking unread status
    await expectRpcError(h.callRpc(OUTSIDER_ID, UNREAD_STATUS_METHOD, {}), "FORBIDDEN");
    await expectRpcError(
      h.callRpc(OUTSIDER_ID, UNREAD_SEEN_METHOD, {
        pageId: DEFAULT_PAGE_ID,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        sequence: 1,
      }),
      "FORBIDDEN",
    );
    await expectRpcError(
      h.callRpc(OUTSIDER_ID, UNREAD_CONFIGURE_METHOD, { enabled: false }),
      "FORBIDDEN",
    );

    // Read-only scope can read status, but cannot write seen or configure
    expect(
      await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {}, ["operator.read"]),
    ).toEqual({ unread: true, enabled: true });
    await expectRpcError(
      h.callRpc(
        ALEX_ID,
        UNREAD_CONFIGURE_METHOD,
        { enabled: false },
        ["operator.read"],
      ),
      "FORBIDDEN",
    );
    await expectRpcError(
      h.callRpc(
        ALEX_ID,
        UNREAD_SEEN_METHOD,
        { pageId: DEFAULT_PAGE_ID, epoch: INITIAL_NOTEBOOK_EPOCH, sequence: 1 },
        ["operator.read"],
      ),
      "FORBIDDEN",
    );

    // Wire profile tampering rejected
    await expectRpcError(
      h.callRpc(ALEX_ID, UNREAD_CONFIGURE_METHOD, { enabled: false, profileId: MORGAN_ID }),
      "FORBIDDEN",
    );
    await expectRpcError(
      h.callRpc(ALEX_ID, UNREAD_STATUS_METHOD, { personProfileId: MORGAN_ID }),
      "FORBIDDEN",
    );

    // Status NEVER opens notebook-chunks store!
    const openCallsBefore = h.storeHost.stats.openCalls.length;
    const status = await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {});
    expect(status).toEqual({ unread: true, enabled: true });
    const statusOpens = h.storeHost.stats.openCalls.slice(openCallsBefore);
    expect(statusOpens.some((c) => c.namespace === CHUNK_STORE_NAMESPACE)).toBe(false);
  });

  it("persists per-person Team Notebook notifications preference (default on, off hides without seen loss, read while off still advances, malformed rejected)", async () => {
    const sharedStore = new FakeRetainedKeyedStoreHost();
    const h1 = createPluginHarness({ storeHost: sharedStore });

    // Unset resolves enabled: true
    expect(await h1.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });

    // Morgan commits an edit -> Alex has unread: true, enabled: true
    const edit1 = await h1.pushTeamEdit({ profileId: MORGAN_ID, text: "Unread before off" });
    expect(await h1.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: true,
      enabled: true,
    });

    // Alex turns notifications OFF -> enabled: false, unread STILL true (seen cursor NOT moved!)
    expect(
      await h1.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_CONFIGURE_METHOD, { enabled: false }),
    ).toEqual({ unread: true, enabled: false });

    // Morgan's preference is unaffected (still default true)
    expect(await h1.callRpc<UnreadStatusResponse>(MORGAN_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });

    // Simulate reload / second device sharing the same retained V2 store
    const h2 = createPluginHarness({ storeHost: sharedStore });
    expect(await h2.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: true,
      enabled: false,
    });

    // Turning back ON still shows unread: true (proving turning off did not erase unread!)
    expect(
      await h2.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_CONFIGURE_METHOD, { enabled: true }),
    ).toEqual({ unread: true, enabled: true });

    // Turn OFF again, then Alex reads the page while OFF -> advances seen cursor!
    expect(
      await h2.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_CONFIGURE_METHOD, { enabled: false }),
    ).toEqual({ unread: true, enabled: false });
    expect(
      await h2.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_SEEN_METHOD, {
        pageId: DEFAULT_PAGE_ID,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        sequence: edit1.committedSeq,
      }),
    ).toEqual({ unread: false, enabled: false });

    // Re-enabling shows unread: false because it was read while off!
    expect(
      await h2.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_CONFIGURE_METHOD, { enabled: true }),
    ).toEqual({ unread: false, enabled: true });

    // Malformed / non-boolean configure rejects
    await expectRpcError(
      h2.callRpc(ALEX_ID, UNREAD_CONFIGURE_METHOD, { enabled: "false" }),
      "INVALID_REQUEST",
    );
    await expectRpcError(
      h2.callRpc(ALEX_ID, UNREAD_CONFIGURE_METHOD, {}),
      "INVALID_REQUEST",
    );
    await expectRpcError(
      h2.callRpc(ALEX_ID, UNREAD_CONFIGURE_METHOD, { enabled: true, extra: 1 }),
      "INVALID_REQUEST",
    );
  });

  it("establishes atomic rollout baseline without historical flood and loses no post-baseline edit when baseline races a push", async () => {
    const h = createPluginHarness();

    // Seed a legacy pre-feature manifest with committedSeq = 1 and NO authorHighWaterSeq / unreadBaselineSeq
    await h.pushTeamEdit({ profileId: MORGAN_ID, text: "Pre-feature historical note" });
    h.storeHost.tamperRaw<TeamNotebookManifest>(
      MANIFEST_STORE_NAMESPACE,
      TEAM_NOTEBOOK_KEY,
      (manifest) => {
        const legacy = { ...manifest } as Record<string, unknown>;
        delete legacy.authorHighWaterSeq;
        delete legacy.unreadBaselineSeq;
        return legacy as unknown as TeamNotebookManifest;
      },
    );

    // 1. Pre-feature edits MUST NOT trigger a notification flood
    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: false,
      enabled: true,
    });

    // 2. Post-baseline edit by Morgan becomes unread for Alex even before Alex ever visits Notes!
    await h.pushTeamEdit({ profileId: MORGAN_ID, text: "Post-baseline edit 1" });
    expect(await h.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {})).toEqual({
      unread: true,
      enabled: true,
    });

    // 3. Migration baseline racing a concurrent push loses NO post-baseline edit!
    const raceHarness = createPluginHarness();
    await raceHarness.pushTeamEdit({ profileId: MORGAN_ID, text: "Legacy content" });
    raceHarness.storeHost.tamperRaw<TeamNotebookManifest>(
      MANIFEST_STORE_NAMESPACE,
      TEAM_NOTEBOOK_KEY,
      (manifest) => {
        const legacy = { ...manifest } as Record<string, unknown>;
        delete legacy.authorHighWaterSeq;
        delete legacy.unreadBaselineSeq;
        return legacy as unknown as TeamNotebookManifest;
      },
    );

    // Inject a hook: right as rollout baseline CAS is about to commit, Morgan pushes a post-baseline edit!
    let injectedPushDone = false;
    raceHarness.storeHost.onBeforeCompareAndApply(async (ctx) => {
      if (ctx.key.endsWith(":rollout-baseline") && !injectedPushDone) {
        injectedPushDone = true;
        await raceHarness.pushTeamEdit({ profileId: MORGAN_ID, text: "Racing post-baseline edit" });
      }
      return undefined;
    });

    const raceStatus = await raceHarness.callRpc<UnreadStatusResponse>(
      ALEX_ID,
      UNREAD_STATUS_METHOD,
      {},
    );
    raceHarness.storeHost.onBeforeCompareAndApply(undefined);

    expect(injectedPushDone).toBe(true);
    // After the racing push, Alex MUST see unread: true (post-baseline edit was NOT swallowed)!
    expect(
      await raceHarness.callRpc<UnreadStatusResponse>(ALEX_ID, UNREAD_STATUS_METHOD, {}),
    ).toEqual({
      unread: true,
      enabled: true,
    });
    expect(typeof raceStatus.unread).toBe("boolean");
  });
});
