import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import * as Y from "yjs";
import type { GatewayRequestHandlerOptions, OpenClawPluginApi } from "openclaw/plugin-sdk/core";
import type { GatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import { createNotebookLocalStore } from "../src/browser/local-store.js";
import { createPrivateNotebookProvider } from "../src/browser/private-provider.js";
import { createTeamNotebookProvider } from "../src/browser/team-provider.js";
import { registerNotebookPlugin } from "../src/index.js";
import { authorizeNotebookRequest, createStaticTeamMembershipGuard } from "../src/server/authority.js";
import { createNotebookPagesService } from "../src/server/pages.js";
import {
  MANIFEST_STORE_NAMESPACE,
  PAGE_INDEX_STORE_NAMESPACE,
  createNotebookStorage,
} from "../src/server/storage.js";
import {
  DEFAULT_PAGE_ID,
INITIAL_NOTEBOOK_EPOCH,
  NOTEBOOK_RPC_METHODS,
  NotebookError,
  TEAM_NOTEBOOK_KEY,
  TEAM_TEXT_ROOT_NAME,
  TEXT_WIRE_ENCODING,
  encodeUtf8TextBase64,
  notebookKeyForPage,
  pageIndexKeyForRoot,
  privateNotebookKeyForOwner,
  sha256BytesHex,
  sha256Utf8Hex,
  type PagesCreateResult,
  type PagesDeleteResult,
  type PagesListResult,
  type PagesRenameResult,
  type PrivateExportResult,
  type PrivateGetResult,
  type PrivateHistoryListResult,
  type PrivateSaveResult,
  type TeamExportResult,
  type TeamHistoryListResult,
  type TeamOpenResult,
  type TeamPresenceHeartbeatResult,
  type TeamPullResult,
  type TeamPushResult,
} from "../src/shared/protocol.js";
import { FakeRetainedKeyedStoreHost } from "./helpers/fake-v2-store.js";
import {
  TEST_OUTSIDER_PROFILE_ID,
  TEST_TEAM_MEMBERS,
} from "./helpers/team-fixtures.js";

const ALEX_ID = TEST_TEAM_MEMBERS[0].profileId;
const MORGAN_ID = TEST_TEAM_MEMBERS[1].profileId;
const OUTSIDER_ID = TEST_OUTSIDER_PROFILE_ID;

type RegisteredHandler = (opts: GatewayRequestHandlerOptions) => Promise<void> | void;

function createPluginHarness() {
  const storeHost = new FakeRetainedKeyedStoreHost();
  const handlers = new Map<string, RegisteredHandler>();
  const authorityStorage = new AsyncLocalStorage<GatewayRequestAuthorityV1>();
  let nowMs = 1_765_000_000_000;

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
    profileId: string,
    method: string,
    params: Record<string, unknown> = {},
    scopes: readonly string[] = ["operator.read", "operator.write"],
  ): Promise<T> {
    const handler = handlers.get(method);
    if (!handler) {
      throw new Error(`Missing handler for ${method}`);
    }
    const authority: GatewayRequestAuthorityV1 = {
      personProfileId: profileId,
      scopes: [...scopes],
      assertCurrent() {},
      async revalidate() {},
    };
    let ok = false;
    let payload: unknown;
    let err: unknown;
    await authorityStorage.run(authority, async () => {
      await handler({
        method,
        params,
        client: { connId: `conn-${profileId}` },
        respond(isOk: boolean, resPayload: unknown, resErr: unknown) {
          ok = isOk;
          payload = resPayload;
          err = resErr;
        },
      } as unknown as GatewayRequestHandlerOptions);
    });
    if (!ok) {
      throw err;
    }
    return payload as T;
  }

  return {
    storeHost,
    callRpc,
    get nowMs() {
      return nowMs;
    },
    set nowMs(v: number) {
      nowMs = v;
    },
  };
}

function makeYjsUpdate(text: string, clientId?: number): {
  updateBase64: string;
  updateSha256: string;
  clientId: number;
} {
  const doc = new Y.Doc({ gc: true });
  if (clientId !== undefined) {
    doc.clientID = clientId;
  }
  let captured: Uint8Array | undefined;
  doc.once("update", (u: Uint8Array) => {
    captured = new Uint8Array(u);
  });
  doc.transact(() => {
    doc.getText(TEAM_TEXT_ROOT_NAME).insert(0, text);
  });
  const cid = doc.clientID;
  doc.destroy();
  const raw = captured!;
  return {
    updateBase64: Buffer.from(raw).toString("base64"),
    updateSha256: sha256BytesHex(raw),
    clientId: cid,
  };
}

describe("multi-page CRUD, validation, access isolation, migration, anti-resurrection & concurrency", () => {
  it("supports Private and Team page CRUD, title validation, and delete confirmation guards", async () => {
    const h = createPluginHarness();

    // Private list lazily initializes default page
    const privList0 = await h.callRpc<PagesListResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesList);
    expect(privList0.pages).toHaveLength(1);
    expect(privList0.pages[0]?.pageId).toBe(DEFAULT_PAGE_ID);
    expect(privList0.pages[0]?.title).toBe("Main");

    // Title validation rejects empty, whitespace, control chars, and >80 chars
    for (const badTitle of ["", "   ", "line1\nline2", "bad\u0000char", "x".repeat(81)]) {
      await expect(
        h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesCreate, { title: badTitle }),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }

    // Create trims surrounding whitespace
    const created = await h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesCreate, {
      title: "  Project Alpha  ",
      operationId: "op-create-1",
    });
    expect(created.replayed).toBe(false);
    expect(created.page.title).toBe("Project Alpha");
    expect(created.page.pageId).toMatch(/^pg_[0-9a-f]{24}$/);
    expect(created.pages).toHaveLength(2);

    // Rename page
    const renamed = await h.callRpc<PagesRenameResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesRename, {
      pageId: created.page.pageId,
      title: "Project Alpha v2",
      operationId: "op-rename-1",
    });
    expect(renamed.page.title).toBe("Project Alpha v2");
    expect(renamed.replayed).toBe(false);

    // Delete requires explicit confirm: true
    await expect(
      h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesDelete, {
        pageId: created.page.pageId,
        confirm: false,
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    // Confirmed delete succeeds
    const deleted = await h.callRpc<PagesDeleteResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesDelete, {
      pageId: created.page.pageId,
      confirm: true,
      operationId: "op-del-1",
    });
    expect(deleted.deleted).toBe(true);
    expect(deleted.deletedPageId).toBe(created.page.pageId);
    expect(deleted.pages).toHaveLength(1);

    // Deleting the last remaining page is rejected
    await expect(
      h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesDelete, {
        pageId: DEFAULT_PAGE_ID,
        confirm: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    // Team CRUD works coherently across Alex and Morgan
    const teamCreated = await h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesCreate, {
      title: "Ops Runbook",
    });
    const morganList = await h.callRpc<PagesListResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPagesList);
    expect(morganList.pages.map((p) => p.title)).toEqual(["Team Main", "Ops Runbook"]);

    const morganRenamed = await h.callRpc<PagesRenameResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPagesRename, {
      pageId: teamCreated.page.pageId,
      title: "Field Ops Runbook",
    });
    expect(morganRenamed.page.title).toBe("Field Ops Runbook");
  });

  it("enforces private ownership isolation, team membership policy, scopes, and safe pageId validation", async () => {
    const h = createPluginHarness();

    const alexPage = await h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesCreate, {
      title: "Alex Private Plan",
    });
    const text = "Alex secret plan";
    await h.callRpc<PrivateSaveResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privateSave, {
      pageId: alexPage.page.pageId,
      epoch: INITIAL_NOTEBOOK_EPOCH,
      baseRevision: 0,
      textEncoding: TEXT_WIRE_ENCODING,
      textBase64: encodeUtf8TextBase64(text),
      contentHash: sha256Utf8Hex(text),
      operationId: "s-save-1",
      editorId: "s-ed",
      editorSeq: 1,
    });

    // Morgan cannot access Alex's pageId (gets NOT_FOUND in Morgan's own isolated private scope)
    await expect(
      h.callRpc(MORGAN_ID, NOTEBOOK_RPC_METHODS.privateGet, { pageId: alexPage.page.pageId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Morgan cannot pass Alex's notebookId (FORBIDDEN)
    await expect(
      h.callRpc(MORGAN_ID, NOTEBOOK_RPC_METHODS.privateGet, {
        notebookId: notebookKeyForPage(privateNotebookKeyForOwner(ALEX_ID), alexPage.page.pageId),
        pageId: alexPage.page.pageId,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Malformed / traversal / separator pageIds rejected with INVALID_REQUEST
    for (const badId of ["../other", "private:other", "a:b", "pg/1", "__proto__", "has space", "a".repeat(65)]) {
      await expect(
        h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privateGet, { pageId: badId }),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    }

    // Outsider denied all Team page RPCs
    await expect(
      h.callRpc(OUTSIDER_ID, NOTEBOOK_RPC_METHODS.teamPagesList),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      h.callRpc(OUTSIDER_ID, NOTEBOOK_RPC_METHODS.teamPagesCreate, { title: "Intruder" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Read-only operator scope can list pages but cannot create/rename/delete
    await expect(
      h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesList, {}, ["operator.read"]),
    ).resolves.toMatchObject({ scope: "private" });
    await expect(
      h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesCreate, { title: "Denied" }, ["operator.read"]),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("preserves existing v1 default notebook text, history, and offline drafts without migration loss", async () => {
    const h = createPluginHarness();

    // 1. Seed v1 Private & Team notebooks directly WITHOUT ever calling pages.list (exact v1 state!)
    const v1PrivText = "Legacy v1 private content";
    await h.callRpc<PrivateSaveResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privateSave, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      baseRevision: 0,
      textEncoding: TEXT_WIRE_ENCODING,
      textBase64: encodeUtf8TextBase64(v1PrivText),
      contentHash: sha256Utf8Hex(v1PrivText),
      operationId: "v1-priv-1",
      editorId: "v1-ed",
      editorSeq: 1,
    });

    const v1TeamUpd = makeYjsUpdate("Legacy v1 team content", 91001);
    await h.callRpc<TeamPushResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPush, {
      epoch: INITIAL_NOTEBOOK_EPOCH,
      operationId: "v1-team-1",
      editorId: "v1-team-ed",
      editorSeq: 1,
      updateBase64: v1TeamUpd.updateBase64,
      updateSha256: v1TeamUpd.updateSha256,
      clientId: v1TeamUpd.clientId,
    });

    // Confirm no :pages index exists yet, and v1 keys are exact
    expect(
      h.storeHost.readRaw(
        PAGE_INDEX_STORE_NAMESPACE,
        pageIndexKeyForRoot(privateNotebookKeyForOwner(ALEX_ID)),
      ),
    ).toBeUndefined();
    expect(
      h.storeHost.readRaw(
        MANIFEST_STORE_NAMESPACE,
        pageIndexKeyForRoot(privateNotebookKeyForOwner(ALEX_ID)),
      ),
    ).toBeUndefined();
    expect(
      h.storeHost.readRaw(MANIFEST_STORE_NAMESPACE, privateNotebookKeyForOwner(ALEX_ID)),
    ).toBeDefined();
    expect(h.storeHost.readRaw(MANIFEST_STORE_NAMESPACE, TEAM_NOTEBOOK_KEY)).toBeDefined();

    // 2. Upgrade path: list pages & create second page in both scopes
    const privList = await h.callRpc<PagesListResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesList);
    expect(privList.pages[0]?.pageId).toBe(DEFAULT_PAGE_ID);
    const privP2 = await h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesCreate, {
      title: "Second Private Page",
    });

    // Existing v1 text & history are intact on default page and completely isolated from Page 2
    const gotDefault = await h.callRpc<PrivateGetResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privateGet, {
      pageId: DEFAULT_PAGE_ID,
    });
    expect(Buffer.from(gotDefault.textBase64, "base64").toString("utf8")).toBe(v1PrivText);
    expect(gotDefault.revision).toBe(1);
    const histDefault = await h.callRpc<PrivateHistoryListResult>(
      ALEX_ID,
      NOTEBOOK_RPC_METHODS.privateHistoryList,
    );
    expect(histDefault.entries.length).toBeGreaterThanOrEqual(1);

    const gotP2 = await h.callRpc<PrivateGetResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privateGet, {
      pageId: privP2.page.pageId,
    });
    expect(Buffer.from(gotP2.textBase64, "base64").toString("utf8")).toBe("");
    expect(gotP2.revision).toBe(0);

    // Team v1 content intact after pages.list + second page creation
    await h.callRpc<PagesListResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesList);
    const teamP2 = await h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesCreate, {
      title: "Second Team Page",
    });
    const teamDefaultExport = await h.callRpc<TeamExportResult>(
      MORGAN_ID,
      NOTEBOOK_RPC_METHODS.teamExport,
    );
    expect(Buffer.from(teamDefaultExport.textBase64, "base64").toString("utf8")).toBe(
      "Legacy v1 team content",
    );
    const teamP2Export = await h.callRpc<TeamExportResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamExport, {
      pageId: teamP2.page.pageId,
    });
    expect(Buffer.from(teamP2Export.textBase64, "base64").toString("utf8")).toBe("");
  });

  it("prevents deleted-page resurrection by stale writes, racing saves/pushes, and deleted default page", async () => {
    const h = createPluginHarness();

    // Private: create Page B, save text, then delete Page B
    const privB = await h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesCreate, {
      title: "Disposable Private",
    });
    const privText = "Before delete";
    await h.callRpc<PrivateSaveResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privateSave, {
      pageId: privB.page.pageId,
      epoch: INITIAL_NOTEBOOK_EPOCH,
      baseRevision: 0,
      textEncoding: TEXT_WIRE_ENCODING,
      textBase64: encodeUtf8TextBase64(privText),
      contentHash: sha256Utf8Hex(privText),
      operationId: "p-b-1",
      editorId: "ed-1",
      editorSeq: 1,
    });

    await h.callRpc<PagesDeleteResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesDelete, {
      pageId: privB.page.pageId,
      confirm: true,
    });

    // Stale client cannot get or save to deleted Private page (never resurrects!)
    await expect(
      h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privateGet, { pageId: privB.page.pageId }),
    ).rejects.toMatchObject({ code: "PAGE_DELETED" });
    await expect(
      h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privateSave, {
        pageId: privB.page.pageId,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        baseRevision: 1,
        textEncoding: TEXT_WIRE_ENCODING,
        textBase64: encodeUtf8TextBase64("Stale resurrection attempt"),
        contentHash: sha256Utf8Hex("Stale resurrection attempt"),
        operationId: "p-b-2",
        editorId: "ed-1",
        editorSeq: 2,
      }),
    ).rejects.toMatchObject({ code: "PAGE_DELETED" });

    // Confirm manifest & chunks for deleted Private page remain absent
    const deletedPrivKey = notebookKeyForPage(privateNotebookKeyForOwner(ALEX_ID), privB.page.pageId);
    expect(h.storeHost.readRaw(MANIFEST_STORE_NAMESPACE, deletedPrivKey)).toBeUndefined();

    // Race test: delete commits right BEFORE a racing private.save calls compareAndApply
    const privRace = await h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesCreate, {
      title: "Race Private",
    });
    await h.callRpc<PrivateGetResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privateGet, {
      pageId: privRace.page.pageId,
    });
    const racePageKey = notebookKeyForPage(privateNotebookKeyForOwner(ALEX_ID), privRace.page.pageId);
    let injectedRace = false;
    let concurrentDeletePromise: Promise<PagesDeleteResult> | undefined;
    h.storeHost.onBeforeCompareAndApply(async (ctx) => {
      if (!injectedRace && ctx.namespace === MANIFEST_STORE_NAMESPACE && ctx.key === racePageKey) {
        injectedRace = true;
        // Start concurrent delete: it commits the index tombstone BEFORE this save's compareAndApply runs,
        // while its post-commit storage cleanup waits for racePageKey's lock to release.
        concurrentDeletePromise = h.callRpc<PagesDeleteResult>(
          ALEX_ID,
          NOTEBOOK_RPC_METHODS.privatePagesDelete,
          { pageId: privRace.page.pageId, confirm: true },
        );
        // Yield until the delete's index tombstone has committed to the store.
        const indexKey = pageIndexKeyForRoot(privateNotebookKeyForOwner(ALEX_ID));
        for (let i = 0; i < 50; i += 1) {
          const idx = h.storeHost.readRaw<{ deletedPages?: Record<string, unknown> }>(
            PAGE_INDEX_STORE_NAMESPACE,
            indexKey,
          );
          if (idx?.deletedPages && Object.hasOwn(idx.deletedPages, privRace.page.pageId)) {
            break;
          }
          await new Promise((r) => setTimeout(r, 5));
        }
      }
      return undefined;
    });
    try {
      await expect(
        h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privateSave, {
          pageId: privRace.page.pageId,
          epoch: INITIAL_NOTEBOOK_EPOCH,
          baseRevision: 0,
          textEncoding: TEXT_WIRE_ENCODING,
          textBase64: encodeUtf8TextBase64("Racing save"),
          contentHash: sha256Utf8Hex("Racing save"),
          operationId: "race-save-1",
          editorId: "ed-race",
          editorSeq: 1,
        }),
      ).rejects.toMatchObject({ code: "PAGE_DELETED" });
      await concurrentDeletePromise;
    } finally {
      h.storeHost.onBeforeCompareAndApply(undefined);
    }
    expect(h.storeHost.readRaw(MANIFEST_STORE_NAMESPACE, racePageKey)).toBeUndefined();

    // Deleting the "default" page when another page exists prevents omitted-pageId resurrection!
    const privSurvivor = await h.callRpc<PagesCreateResult>(
      ALEX_ID,
      NOTEBOOK_RPC_METHODS.privatePagesCreate,
      { title: "Survivor" },
    );
    expect(privSurvivor.pages.length).toBe(2);
    await h.callRpc<PagesDeleteResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesDelete, {
      pageId: DEFAULT_PAGE_ID,
      confirm: true,
    });
    await expect(
      h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privateGet, {}),
    ).rejects.toMatchObject({ code: "PAGE_DELETED" });

    // Team: create Page B, push update, delete Page B -> stale push/pull/heartbeat all rejected!
    const teamB = await h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesCreate, {
      title: "Disposable Team",
    });
    const upd1 = makeYjsUpdate("Team page B text", 92001);
    await h.callRpc<TeamPushResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPush, {
      pageId: teamB.page.pageId,
      epoch: INITIAL_NOTEBOOK_EPOCH,
      operationId: "tb-1",
      editorId: "s-tb",
      editorSeq: 1,
      updateBase64: upd1.updateBase64,
      updateSha256: upd1.updateSha256,
      clientId: upd1.clientId,
    });

    await h.callRpc<PagesDeleteResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPagesDelete, {
      pageId: teamB.page.pageId,
      confirm: true,
    });

    const upd2 = makeYjsUpdate("Stale offline team push", 92002);
    await expect(
      h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPush, {
        pageId: teamB.page.pageId,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        operationId: "tb-2",
        editorId: "s-tb",
        editorSeq: 2,
        updateBase64: upd2.updateBase64,
        updateSha256: upd2.updateSha256,
        clientId: upd2.clientId,
      }),
    ).rejects.toMatchObject({ code: "PAGE_DELETED" });
    await expect(
      h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPull, { pageId: teamB.page.pageId }),
    ).rejects.toMatchObject({ code: "PAGE_DELETED" });
    await expect(
      h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPresenceHeartbeat, {
        pageId: teamB.page.pageId,
        epoch: INITIAL_NOTEBOOK_EPOCH,
        editorId: "s-tb",
        leaseSeq: 1,
      }),
    ).rejects.toMatchObject({ code: "PAGE_DELETED" });
  });

  it("handles concurrent metadata writes, uncertain operationId retries, and bounded caps safely", async () => {
    const h = createPluginHarness();

    // Concurrent creates via Promise.all preserve every created page without clobbering
    const [c1, c2, c3] = await Promise.all([
      h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesCreate, {
        title: "Concurrent A",
        operationId: "cc-a",
      }),
      h.callRpc<PagesCreateResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPagesCreate, {
        title: "Concurrent B",
        operationId: "cc-b",
      }),
      h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesCreate, {
        title: "Concurrent C",
        operationId: "cc-c",
      }),
    ]);

    const listed = await h.callRpc<PagesListResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesList);
    expect(listed.pages.map((p) => p.title).sort()).toEqual([
      "Concurrent A",
      "Concurrent B",
      "Concurrent C",
      "Team Main",
    ]);

    // Concurrent renames of different pages both persist
    await Promise.all([
      h.callRpc<PagesRenameResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesRename, {
        pageId: c1.page.pageId,
        title: "Renamed A",
        operationId: "rn-a",
      }),
      h.callRpc<PagesRenameResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPagesRename, {
        pageId: c2.page.pageId,
        title: "Renamed B",
        operationId: "rn-b",
      }),
    ]);
    const afterRenames = await h.callRpc<PagesListResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesList);
    expect(afterRenames.pages.find((p) => p.pageId === c1.page.pageId)?.title).toBe("Renamed A");
    expect(afterRenames.pages.find((p) => p.pageId === c2.page.pageId)?.title).toBe("Renamed B");

    // Uncertain retry (exact same operationId) replays idempotently for create, rename, and delete!
    const createReplay = await h.callRpc<PagesCreateResult>(
      ALEX_ID,
      NOTEBOOK_RPC_METHODS.teamPagesCreate,
      { title: "Concurrent A", operationId: "cc-a" },
    );
    expect(createReplay.replayed).toBe(true);
    expect(createReplay.page.pageId).toBe(c1.page.pageId);

    const renameReplay = await h.callRpc<PagesRenameResult>(
      ALEX_ID,
      NOTEBOOK_RPC_METHODS.teamPagesRename,
      { pageId: c1.page.pageId, title: "Renamed A", operationId: "rn-a" },
    );
    expect(renameReplay.replayed).toBe(true);

    // Simulate STORAGE_OUTCOME_UNKNOWN after commit on delete, then replay with exact operationId!
    let injectedUnknown = false;
    const teamIndexKey = pageIndexKeyForRoot(TEAM_NOTEBOOK_KEY);
    h.storeHost.onBeforeCompareAndApply((ctx) => {
      if (!injectedUnknown && ctx.key === teamIndexKey) {
        injectedUnknown = true;
        ctx.commit(); // Actually committed durably, then transport fails with outcome-unknown!
        const err = new Error("Simulated unknown outcome") as Error & { code: string };
        err.code = "SQLITE_WORKER_OUTCOME_UNKNOWN";
        throw err;
      }
      return undefined;
    });
    try {
      await expect(
        h.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesDelete, {
          pageId: c3.page.pageId,
          confirm: true,
          operationId: "del-c-uncertain",
        }),
      ).rejects.toMatchObject({ code: "STORAGE_OUTCOME_UNKNOWN" });
    } finally {
      h.storeHost.onBeforeCompareAndApply(undefined);
    }

    const deleteReplay = await h.callRpc<PagesDeleteResult>(
      ALEX_ID,
      NOTEBOOK_RPC_METHODS.teamPagesDelete,
      {
        pageId: c3.page.pageId,
        confirm: true,
        operationId: "del-c-uncertain",
      },
    );
    expect(deleteReplay.replayed).toBe(true);
    expect(deleteReplay.deletedPageId).toBe(c3.page.pageId);

    // Bounded storage: maxActivePages enforced and default tombstone never evicted
    const boundedStoreHost = new FakeRetainedKeyedStoreHost();
    const boundedStorage = createNotebookStorage({ openKeyedStoreV2: boundedStoreHost.openKeyedStoreV2 });
    const boundedPages = createNotebookPagesService({
      storage: boundedStorage,
      teamPolicy: createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS),
      maxActivePages: 3,
      maxDeletedTombstones: 2,
    });
    const auth = await authorizeNotebookRequest({
      scope: "private",
      requiredScope: "operator.write",
      catalogScope: true,
      getAuthority: () => ({
        personProfileId: ALEX_ID,
        scopes: ["operator.read", "operator.write"],
        assertCurrent() {},
        async revalidate() {},
      }),
    });
    const b1 = await boundedPages.createPage(auth, { title: "B1" });
    const b2 = await boundedPages.createPage(auth, { title: "B2" });
    await expect(boundedPages.createPage(auth, { title: "Overflow" })).rejects.toThrow(NotebookError);
    // Delete default + b1 + b2 (after creating b3) -> default tombstone must survive pruning!
    await boundedPages.deletePage(auth, { pageId: DEFAULT_PAGE_ID, confirm: true });
    await boundedPages.createPage(auth, { title: "B3" });
    await boundedPages.deletePage(auth, { pageId: b1.page.pageId, confirm: true });
    await boundedPages.createPage(auth, { title: "B4" });
    await boundedPages.deletePage(auth, { pageId: b2.page.pageId, confirm: true });

    await expect(
      boundedPages.assertPageActiveWithCondition(auth.forPage(DEFAULT_PAGE_ID)),
    ).rejects.toMatchObject({ code: "PAGE_DELETED" });
  });

  it("isolates Team per-page presence, history, and export and purges presence on delete", async () => {
    const h = createPluginHarness();
    const pageB = await h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesCreate, {
      title: "Architecture Notes",
    });

    // Open both pages
    await h.callRpc<TeamOpenResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamOpen, { pageId: DEFAULT_PAGE_ID });
    await h.callRpc<TeamOpenResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamOpen, { pageId: pageB.page.pageId });

    // Alex heartbeats on Default; Morgan heartbeats on Page B -> neither sees the other on their page!
    const alexHb = await h.callRpc<TeamPresenceHeartbeatResult>(
      ALEX_ID,
      NOTEBOOK_RPC_METHODS.teamPresenceHeartbeat,
      { pageId: DEFAULT_PAGE_ID, epoch: INITIAL_NOTEBOOK_EPOCH, editorId: "s-ed", leaseSeq: 1 },
    );
    const morganHb = await h.callRpc<TeamPresenceHeartbeatResult>(
      MORGAN_ID,
      NOTEBOOK_RPC_METHODS.teamPresenceHeartbeat,
      { pageId: pageB.page.pageId, epoch: INITIAL_NOTEBOOK_EPOCH, editorId: "r-ed", leaseSeq: 1 },
    );
    expect(alexHb.presence.filter((p) => !p.isSelf)).toHaveLength(0);
    expect(morganHb.presence.filter((p) => !p.isSelf)).toHaveLength(0);

    // Alex ALSO opens Page B (side-by-side pane with same tab editorId!) -> now sees Morgan on Page B!
    const alexOnB = await h.callRpc<TeamPresenceHeartbeatResult>(
      ALEX_ID,
      NOTEBOOK_RPC_METHODS.teamPresenceHeartbeat,
      { pageId: pageB.page.pageId, epoch: INITIAL_NOTEBOOK_EPOCH, editorId: "s-ed", leaseSeq: 1 },
    );
    expect(alexOnB.presence.filter((p) => !p.isSelf).map((p) => p.displayName)).toEqual(["Morgan"]);

    // Independent content, history, and export filenames
    const uDefault = makeYjsUpdate("Default page text", 93001);
    const uPageB = makeYjsUpdate("Architecture page text", 93002);
    await h.callRpc<TeamPushResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPush, {
      pageId: DEFAULT_PAGE_ID,
      epoch: INITIAL_NOTEBOOK_EPOCH,
      operationId: "u-def-1",
      editorId: "s-ed",
      editorSeq: 1,
      updateBase64: uDefault.updateBase64,
      updateSha256: uDefault.updateSha256,
      clientId: uDefault.clientId,
    });
    await h.callRpc<TeamPushResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPush, {
      pageId: pageB.page.pageId,
      epoch: INITIAL_NOTEBOOK_EPOCH,
      operationId: "u-b-1",
      editorId: "r-ed",
      editorSeq: 1,
      updateBase64: uPageB.updateBase64,
      updateSha256: uPageB.updateSha256,
      clientId: uPageB.clientId,
    });

    const histB = await h.callRpc<TeamHistoryListResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamHistoryList, {
      pageId: pageB.page.pageId,
    });
    expect(histB.entries).toHaveLength(1);
    const expB = await h.callRpc<TeamExportResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamExport, {
      pageId: pageB.page.pageId,
    });
    expect(expB.filename).toContain("architecture-notes");
    expect(Buffer.from(expB.textBase64, "base64").toString("utf8")).toBe("Architecture page text");

    // Delete Page B -> purges Page B presence while keeping Default page presence alive!
    await h.callRpc<PagesDeleteResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesDelete, {
      pageId: pageB.page.pageId,
      confirm: true,
    });
    const pullDef = await h.callRpc<TeamPullResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPull, {
      pageId: DEFAULT_PAGE_ID,
    });
    expect(pullDef.presence.filter((p) => !p.isSelf).map((p) => p.displayName)).toEqual(["Alex"]);
  });

  it("quarantines offline unsaved Private and Team provider drafts cleanly without resurrecting deleted pages", async () => {
    const h = createPluginHarness();
    const idb = new IDBFactory();
    const localStore = createNotebookLocalStore({ indexedDB: idb, dbName: "pages-deleted-test" });

    const privPage = await h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesCreate, {
      title: "Offline Private",
    });
    const teamPage = await h.callRpc<PagesCreateResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.teamPagesCreate, {
      title: "Offline Team",
    });

    const rpc = {
      request: <T = unknown>(method: string, params?: Record<string, unknown>) =>
        h.callRpc<T>(ALEX_ID, method, params ?? {}),
    };

    const privDeletedCallbacks: string[] = [];
    const privProvider = createPrivateNotebookProvider({
      rpc,
      localStore,
      owner: {
        gatewayScope: "https://test.local",
        personProfileId: ALEX_ID,
        notebookKey: notebookKeyForPage(privateNotebookKeyForOwner(ALEX_ID), privPage.page.pageId),
        editorId: "ed-stale",
      },
      pageId: privPage.page.pageId,
      debounceMs: 20,
      maxWaitMs: 50,
      onPageDeleted: (id) => privDeletedCallbacks.push(id),
    });

    const teamDeletedCallbacks: string[] = [];
    const teamProvider = createTeamNotebookProvider({
      rpc,
      localStore,
      owner: {
        gatewayScope: "https://test.local",
        personProfileId: ALEX_ID,
        notebookKey: notebookKeyForPage(TEAM_NOTEBOOK_KEY, teamPage.page.pageId),
        editorId: "ed-stale",
      },
      pageId: teamPage.page.pageId,
      editBatchMs: 20,
      pullIntervalMs: 5_000,
      onPageDeleted: (id) => teamDeletedCallbacks.push(id),
    });

    try {
      await privProvider.start();
      await teamProvider.start();

      // Go offline and author unsaved edits on BOTH pages
      privProvider.setOnline(false);
      teamProvider.setOnline(false);
      await privProvider.setLocalText("Unsaved offline private note");
      teamProvider.ytext.insert(0, "Unsaved offline team note");
      await teamProvider.flushLocalEdits();

      // Another device deletes both pages on the server!
      await h.callRpc<PagesDeleteResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesDelete, {
        pageId: privPage.page.pageId,
        confirm: true,
      });
      await h.callRpc<PagesDeleteResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPagesDelete, {
        pageId: teamPage.page.pageId,
        confirm: true,
      });

      // Reconnect -> providers attempt flush/push, receive PAGE_DELETED, stop retrying, quarantine text!
      privProvider.setOnline(true);
      await privProvider.flushNow();
      expect(privProvider.getState().pageDeleted).toBe(true);
      expect(privProvider.getState().quarantinedText).toBe("Unsaved offline private note");
      expect(privProvider.exportLocalPendingText().text).toBe("Unsaved offline private note");
      expect(privDeletedCallbacks).toEqual([privPage.page.pageId]);

      teamProvider.setOnline(true);
      await teamProvider.pushOnce();
      expect(teamProvider.getState().pageDeleted).toBe(true);
      expect(teamProvider.getState().chainStopped).toBe(true);
      expect(teamProvider.getState().quarantinedText).toBe("Unsaved offline team note");
      expect(teamProvider.exportLocalPendingText().text).toBe("Unsaved offline team note");
      expect(teamDeletedCallbacks).toEqual([teamPage.page.pageId]);

      // Verify BOTH live PAGE_DELETED quarantines were durably persisted in owner recovery exports
      // and cleared from active draft/outbox caches so reload cannot replay or lose them!
      const alexRecovery = await localStore.listOwnerRecoveryExports("https://test.local", ALEX_ID);
      expect(alexRecovery.map((r) => r.text).sort()).toEqual([
        "Unsaved offline private note",
        "Unsaved offline team note",
      ]);
      expect(await localStore.hasPendingForAccount("https://test.local", ALEX_ID)).toBe(false);
      // Cross-account isolation: Morgan sees ZERO of Alex's recovery exports!
      expect(await localStore.listOwnerRecoveryExports("https://test.local", MORGAN_ID)).toEqual([]);

      // Confirm neither deleted page was resurrected on the server!
      await expect(
        h.callRpc<PrivateExportResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.privateExport, {
          pageId: privPage.page.pageId,
        }),
      ).rejects.toMatchObject({ code: "PAGE_DELETED" });
      await expect(
        h.callRpc<TeamExportResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamExport, {
          pageId: teamPage.page.pageId,
        }),
      ).rejects.toMatchObject({ code: "PAGE_DELETED" });
    } finally {
      privProvider.dispose();
      await teamProvider.dispose();
      localStore.close();
    }
  });

  it("discovers and durably quarantines orphaned Private drafts and Team outboxes for missing pages strictly per owner", async () => {
    const idb = new IDBFactory();
    const localStore = createNotebookLocalStore({ indexedDB: idb, dbName: "pages-orphan-recovery" });
    const gatewayScope = "https://test.local";
    const alexRoot = privateNotebookKeyForOwner(ALEX_ID);
    const morganRoot = privateNotebookKeyForOwner(MORGAN_ID);

    try {
      // Seed Alex's active Private page + deleted Private page draft, plus Morgan's deleted Private page draft
      await localStore.savePrivateDraft(
        {
          gatewayScope,
          personProfileId: ALEX_ID,
          notebookKey: notebookKeyForPage(alexRoot, DEFAULT_PAGE_ID),
          editorId: "ed-1",
        },
        {
          epoch: 1,
          baseRevision: 1,
          localGeneration: 1,
          text: "Alex active default draft",
          contentHash: "h1",
          operationId: "op-1",
          editorSeq: 1,
        },
      );
      await localStore.savePrivateDraft(
        {
          gatewayScope,
          personProfileId: ALEX_ID,
          notebookKey: notebookKeyForPage(alexRoot, "pg_deleted_priv"),
          editorId: "ed-1",
        },
        {
          epoch: 1,
          baseRevision: 1,
          localGeneration: 1,
          text: "Alex orphaned private text",
          contentHash: "h2",
          operationId: "op-2",
          editorSeq: 1,
        },
      );
      await localStore.savePrivateDraft(
        {
          gatewayScope,
          personProfileId: MORGAN_ID,
          notebookKey: notebookKeyForPage(morganRoot, "pg_morgan_secret"),
          editorId: "ed-morgan",
        },
        {
          epoch: 1,
          baseRevision: 1,
          localGeneration: 1,
          text: "Morgan private draft must stay untouched",
          contentHash: "h3",
          operationId: "op-3",
          editorSeq: 1,
        },
      );

      // Seed Alex's orphaned Team outbox for a deleted Team page
      const teamDelUpdate = makeYjsUpdate("Alex orphaned team CRDT text", 98111);
      await localStore.appendTeamOutboxOp(
        {
          gatewayScope,
          personProfileId: ALEX_ID,
          notebookKey: notebookKeyForPage(TEAM_NOTEBOOK_KEY, "pg_deleted_team"),
          editorId: "ed-1",
        },
        {
          epoch: 1,
          operationId: "tm-1",
          editorSeq: 1,
          localGeneration: 1,
          clientId: teamDelUpdate.clientId,
          updateBytes: Buffer.from(teamDelUpdate.updateBase64, "base64"),
          updateBase64: teamDelUpdate.updateBase64,
          updateSha256: teamDelUpdate.updateSha256,
        },
      );

      // Reconcile Alex's private and team scopes (only "default" is active on server)
      const qPriv = await localStore.quarantineMissingPagesForScope({
        gatewayScope,
        personProfileId: ALEX_ID,
        scope: "private",
        rootNotebookKey: alexRoot,
        activePageIds: [DEFAULT_PAGE_ID],
      });
      const qTeam = await localStore.quarantineMissingPagesForScope({
        gatewayScope,
        personProfileId: ALEX_ID,
        scope: "team",
        rootNotebookKey: TEAM_NOTEBOOK_KEY,
        activePageIds: [DEFAULT_PAGE_ID],
      });
      expect(qPriv).toHaveLength(1);
      expect(qPriv[0]!.text).toBe("Alex orphaned private text");
      expect(qTeam).toHaveLength(1);
      expect(qTeam[0]!.text).toBe("Alex orphaned team CRDT text");

      // Active default page draft for Alex was NOT touched; deleted page drafts WERE cleared!
      const activeDraft = await localStore.getPrivateDraft({
        gatewayScope,
        personProfileId: ALEX_ID,
        notebookKey: notebookKeyForPage(alexRoot, DEFAULT_PAGE_ID),
        editorId: "ed-1",
      });
      expect(activeDraft?.text).toBe("Alex active default draft");
      const deletedDraft = await localStore.getPrivateDraft({
        gatewayScope,
        personProfileId: ALEX_ID,
        notebookKey: notebookKeyForPage(alexRoot, "pg_deleted_priv"),
        editorId: "ed-1",
      });
      expect(deletedDraft).toBeNull();
      expect(await localStore.hasPendingForScope(gatewayScope, ALEX_ID, "team")).toBe(false);

      // Morgan's records are completely untouched & Morgan cannot see Alex's recovery exports!
      const morganDraft = await localStore.getPrivateDraft({
        gatewayScope,
        personProfileId: MORGAN_ID,
        notebookKey: notebookKeyForPage(morganRoot, "pg_morgan_secret"),
        editorId: "ed-morgan",
      });
      expect(morganDraft?.text).toBe("Morgan private draft must stay untouched");
      expect(await localStore.listOwnerRecoveryExports(gatewayScope, MORGAN_ID)).toEqual([]);

      // Alex sees both quarantined records and can explicitly delete them!
      const alexRecs = await localStore.listOwnerRecoveryExports(gatewayScope, ALEX_ID);
      expect(alexRecs.map((r) => r.text).sort()).toEqual([
        "Alex orphaned private text",
        "Alex orphaned team CRDT text",
      ]);
      // Cross-account deletion attempt by Morgan deletes 0 records
      expect(
        await localStore.deleteQuarantineExports(
          gatewayScope,
          MORGAN_ID,
          alexRecs.map((r) => r.quarantineId),
        ),
      ).toBe(0);
      // Owner deletion removes both cleanly
      expect(
        await localStore.deleteQuarantineExports(
          gatewayScope,
          ALEX_ID,
          alexRecs.map((r) => r.quarantineId),
        ),
      ).toBe(2);
      expect(await localStore.listOwnerRecoveryExports(gatewayScope, ALEX_ID)).toEqual([]);
    } finally {
      localStore.close();
    }
  });
});
