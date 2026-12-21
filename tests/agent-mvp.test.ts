import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import type {
  AnyAgentTool,
  GatewayRequestHandlerOptions,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
  OpenClawPluginToolFactory,
} from "openclaw/plugin-sdk/core";
import type { GatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import {
  createUnreadController,
  type ControlUiNavigationItemWithAttention,
} from "../src/browser/unread-controller.js";
import { registerNotebookPlugin } from "../src/index.js";
import {
  DEFAULT_PAGE_ID,
  NOTEBOOK_RPC_METHODS,
  TEAM_NOTEBOOK_KEY,
  agentActorIdFor,
  formatAgentActorLabel,
  type PagesCreateResult,
  type TeamHistoryListResult,
  type UnreadStatusResult,
} from "../src/shared/protocol.js";
import { FakeRetainedKeyedStoreHost } from "./helpers/fake-v2-store.js";
import {
  TEST_ALEX_PROFILE_ID,
  TEST_MORGAN_PROFILE_ID,
  TEST_TEAM_MEMBERS,
} from "./helpers/team-fixtures.js";

const ALEX_ID = TEST_ALEX_PROFILE_ID;
const MORGAN_ID = TEST_MORGAN_PROFILE_ID;
const TEST_AGENT_ID = "assistant";
const TEST_AGENT_DISPLAY_NAME = "Team Assistant";
const TEST_AGENT_ACTOR_ID = agentActorIdFor(TEST_AGENT_ID);
const TEST_AGENT_ACTOR_LABEL = formatAgentActorLabel(TEST_AGENT_ID, TEST_AGENT_DISPLAY_NAME);

type RegisteredHandler = (opts: GatewayRequestHandlerOptions) => Promise<void> | void;

type CapturedToolRegistration = {
  factory: OpenClawPluginToolFactory<2>;
  opts?: { names?: string[]; workspaceAccess?: boolean | "execute" };
};

function createMvpHarness(options?: {
  pluginConfig?: Record<string, unknown>;
  storeHost?: FakeRetainedKeyedStoreHost;
}) {
  const storeHost = options?.storeHost ?? new FakeRetainedKeyedStoreHost();
  const handlers = new Map<string, RegisteredHandler>();
  const authorityStorage = new AsyncLocalStorage<GatewayRequestAuthorityV1>();
  let toolRegistration: CapturedToolRegistration | undefined;
  let nowMs = 1_766_000_000_000;

  const api = {
    id: "openclaw-notebook",
    name: "OpenClaw Notebook",
    pluginConfig: options?.pluginConfig ?? {
      teamMembers: [...TEST_TEAM_MEMBERS],
      agentAccess: {
        enabled: true,
        agentId: TEST_AGENT_ID,
        displayName: TEST_AGENT_DISPLAY_NAME,
      },
    },
    runtime: {
      state: {
        openKeyedStoreV2: storeHost.openKeyedStoreV2,
      },
    },
    registerGatewayMethod: (method: string, handler: RegisteredHandler) => {
      handlers.set(method, handler);
    },
    registerTool: (
      tool: OpenClawPluginToolFactory<2>,
      opts?: { names?: string[]; workspaceAccess?: boolean | "execute" },
    ) => {
      toolRegistration = { factory: tool, ...(opts !== undefined ? { opts } : {}) };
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
    const authority: GatewayRequestAuthorityV1 | undefined =
      profileId !== undefined
        ? {
            personProfileId: profileId,
            scopes: [...scopes],
            assertCurrent() {},
            async revalidate() {},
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
        assertHandlerCurrent() {},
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

  function createToolsFor(
    ctxOverrides: Omit<Partial<OpenClawPluginToolContext<2>>, "agentId"> & {
      agentId?: string | undefined;
    } = {},
  ) {
    if (!toolRegistration) {
      return null;
    }
    const { agentId, ...rest } = ctxOverrides;
    const effectiveAgentId = "agentId" in ctxOverrides ? agentId : TEST_AGENT_ID;
    const ctx: OpenClawPluginToolContext<2> = {
      assertInvocationCurrent() {},
      ...rest,
      ...(effectiveAgentId !== undefined ? { agentId: effectiveAgentId } : {}),
    };
    return toolRegistration.factory.create(ctx);
  }

  return {
    storeHost,
    toolRegistration,
    callRpc,
    createToolsFor,
    get nowMs() {
      return nowMs;
    },
    set nowMs(value: number) {
      nowMs = value;
    },
  };
}

function getToolByName(tools: ReturnType<OpenClawPluginToolFactory<2>["create"]>, name: string): AnyAgentTool {
  if (!Array.isArray(tools)) {
    throw new Error(`Expected tool array, received ${String(tools)}`);
  }
  const found = tools.find((tool) => tool.name === name);
  if (!found) {
    throw new Error(`Missing tool: ${name}`);
  }
  return found;
}

describe("Notebook MVP: opt-in Team-only agent tools & sidebar unread label fallback", () => {
  it("disables tools by default, requires explicit agentId, and gates tools strictly to configured agent", () => {
    // Disabled by default when agentAccess is omitted
    const defaultHarness = createMvpHarness({
      pluginConfig: {
        teamMembers: [...TEST_TEAM_MEMBERS],
      },
    });
    expect(defaultHarness.toolRegistration).toBeUndefined();
    expect(defaultHarness.createToolsFor({ agentId: TEST_AGENT_ID })).toBeNull();

    // Enabling without explicit agentId fails closed at config parse time
    expect(() =>
      createMvpHarness({
        pluginConfig: {
          teamMembers: [...TEST_TEAM_MEMBERS],
          agentAccess: { enabled: true },
        },
      }),
    ).toThrow(/agentId/i);

    const h = createMvpHarness();
    expect(h.toolRegistration?.factory.contextVersion).toBe(2);
    expect(h.toolRegistration?.opts).toEqual({
      names: ["notebook_team_read", "notebook_team_append"],
      workspaceAccess: false,
    });

    // Unconfigured agents get null tools
    expect(h.createToolsFor({ agentId: "helper" })).toBeNull();
    expect(h.createToolsFor({ agentId: "other-agent" })).toBeNull();
    expect(h.createToolsFor({ agentId: undefined })).toBeNull();

    // Configured agent receives both Team-only tools
    const agentTools = h.createToolsFor({ agentId: TEST_AGENT_ID });
    expect(Array.isArray(agentTools)).toBe(true);
    expect((agentTools as AnyAgentTool[]).map((t) => t.name)).toEqual([
      "notebook_team_read",
      "notebook_team_append",
    ]);

    // Config kill-switch disables tools even when agentId is present
    const disabledHarness = createMvpHarness({
      pluginConfig: {
        teamMembers: [...TEST_TEAM_MEMBERS],
        agentAccess: { enabled: false, agentId: TEST_AGENT_ID },
      },
    });
    expect(disabledHarness.toolRegistration).toBeUndefined();
    expect(disabledHarness.createToolsFor({ agentId: TEST_AGENT_ID })).toBeNull();
  });

  it("supports append on brand-new uninitialized store, read-back, idempotent replay, unread for Alex & Morgan, and configured agent history attribution", async () => {
    const h = createMvpHarness();
    const tools = h.createToolsFor({
      agentId: TEST_AGENT_ID,
      requesterProfile: { id: ALEX_ID },
    });
    const readTool = getToolByName(tools, "notebook_team_read");
    const appendTool = getToolByName(tools, "notebook_team_append");

    // 1. Read on brand-new uninitialized store succeeds without writing
    const initialRead = await readTool.execute("tc-read-0", {});
    const initialDetails = initialRead.details as {
      pageId: string;
      committedSeq: number;
      text: string;
      truncated: boolean;
      pages: Array<{ pageId: string; title: string }>;
    };
    expect(initialDetails.pageId).toBe(DEFAULT_PAGE_ID);
    expect(initialDetails.committedSeq).toBe(0);
    expect(initialDetails.text).toBe("");
    expect(initialDetails.truncated).toBe(false);
    expect(initialDetails.pages.map((p) => p.pageId)).toEqual([DEFAULT_PAGE_ID]);

    // 2. Append on brand-new uninitialized store succeeds
    const appendRes1 = await appendTool.execute("tc-append-1", {
      text: "First note from configured assistant",
      operationId: "agent-mvp-op-1",
    });
    const appendDetails1 = appendRes1.details as {
      status: string;
      replayed: boolean;
      pageId: string;
      notebookKey: string;
      epoch: number;
      committedSeq: number;
      attribution: string;
    };
    expect(appendDetails1.status).toBe("committed");
    expect(appendDetails1.replayed).toBe(false);
    expect(appendDetails1.pageId).toBe(DEFAULT_PAGE_ID);
    expect(appendDetails1.notebookKey).toBe(TEAM_NOTEBOOK_KEY);
    expect(appendDetails1.committedSeq).toBe(1);
    expect(appendDetails1.attribution).toBe(`${TEST_AGENT_ACTOR_LABEL} · requested by Alex`);

    // 3. Idempotent replay with same operationId does NOT duplicate
    const appendReplay = await appendTool.execute("tc-append-1-retry", {
      text: "First note from configured assistant",
      operationId: "agent-mvp-op-1",
    });
    const replayDetails = appendReplay.details as {
      status: string;
      replayed: boolean;
      committedSeq: number;
    };
    expect(replayDetails.status).toBe("committed");
    expect(replayDetails.replayed).toBe(true);
    expect(replayDetails.committedSeq).toBe(1);

    // 4. Read returns the appended block exactly once
    const readAfter = await readTool.execute("tc-read-1", {});
    const readAfterDetails = readAfter.details as {
      committedSeq: number;
      text: string;
      truncated: boolean;
    };
    expect(readAfterDetails.committedSeq).toBe(1);
    expect(readAfterDetails.truncated).toBe(false);
    expect(readAfterDetails.text).toContain(`${TEST_AGENT_ACTOR_LABEL} · requested by Alex`);
    expect(readAfterDetails.text).toContain("First note from configured assistant");
    expect(readAfterDetails.text.match(/First note from configured assistant/g)?.length).toBe(1);

    // 5. BOTH Alex and Morgan see unread: true, and reading via notebook_team_read leaves unread: true intact!
    expect(
      await h.callRpc<UnreadStatusResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.unreadStatus, {}),
    ).toEqual({ unread: true, enabled: true });
    expect(
      await h.callRpc<UnreadStatusResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.unreadStatus, {}),
    ).toEqual({ unread: true, enabled: true });

    await readTool.execute("tc-read-2", {});

    expect(
      await h.callRpc<UnreadStatusResult>(ALEX_ID, NOTEBOOK_RPC_METHODS.unreadStatus, {}),
    ).toEqual({ unread: true, enabled: true });
    expect(
      await h.callRpc<UnreadStatusResult>(MORGAN_ID, NOTEBOOK_RPC_METHODS.unreadStatus, {}),
    ).toEqual({ unread: true, enabled: true });

    // 6. Team history displays configured truthful agent label, never "Former team member"
    const history = await h.callRpc<TeamHistoryListResult>(
      ALEX_ID,
      NOTEBOOK_RPC_METHODS.teamHistoryList,
      {},
    );
    expect(history.entries.length).toBeGreaterThan(0);
    expect(history.entries[0]?.submitterProfileIds).toEqual([TEST_AGENT_ACTOR_ID]);
    expect(history.entries[0]?.submitterDisplayNames).toEqual([TEST_AGENT_ACTOR_LABEL]);

    // 7. Unverified/A2A relayed attribution & human RPC still rejects agent:<id>
    const relayedTools = h.createToolsFor({ agentId: TEST_AGENT_ID });
    const relayedAppend = getToolByName(relayedTools, "notebook_team_append");
    h.nowMs += 5_000;
    const appendRes2 = await relayedAppend.execute("tc-append-2", {
      text: "Second relayed note",
      requestedBy: "Morgan via Helper\ncontrol",
      operationId: "agent-mvp-op-2",
    });
    expect((appendRes2.details as { attribution: string }).attribution).toBe(
      `${TEST_AGENT_ACTOR_LABEL} · relayed: Morgan via Helper control`,
    );

    await expect(
      h.callRpc(TEST_AGENT_ACTOR_ID, NOTEBOOK_RPC_METHODS.teamOpen, {}),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("enforces allowedPageIds restriction and invocation revocation", async () => {
    const storeHost = new FakeRetainedKeyedStoreHost();
    const h = createMvpHarness({
      storeHost,
      pluginConfig: {
        teamMembers: [...TEST_TEAM_MEMBERS],
        agentAccess: {
          enabled: true,
          agentId: TEST_AGENT_ID,
          allowedPageIds: [DEFAULT_PAGE_ID],
        },
      },
    });

    const created = await h.callRpc<PagesCreateResult>(
      ALEX_ID,
      NOTEBOOK_RPC_METHODS.teamPagesCreate,
      { title: "Restricted Page", operationId: "create-restricted" },
    );
    const otherPageId = created.page.pageId;

    let revoked = false;
    const tools = h.createToolsFor({
      agentId: TEST_AGENT_ID,
      assertInvocationCurrent() {
        if (revoked) {
          throw new Error("Invocation expired");
        }
      },
    });
    const readTool = getToolByName(tools, "notebook_team_read");
    const appendTool = getToolByName(tools, "notebook_team_append");

    // Non-allowlisted page rejected on both read & append
    await expect(readTool.execute("tc-forbid-read", { pageId: otherPageId })).rejects.toMatchObject(
      { code: "FORBIDDEN" },
    );
    await expect(
      appendTool.execute("tc-forbid-append", { pageId: otherPageId, text: "Blocked" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Revoked invocation rejects cleanly
    revoked = true;
    await expect(readTool.execute("tc-revoked", {})).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
  });

  it("renders sidebar unread label fallback ('Notebook ●') and restores base label when cleared or disposed", async () => {
    let unread = true;
    const abortController = new AbortController();
    let invalidations = 0;

    const host = {
      connection: { connected: true },
      signal: abortController.signal,
      ui: {
        invalidate() {
          invalidations += 1;
        },
      },
      subscribe: () => () => {},
      async request<T>(method: string): Promise<T> {
        if (method === NOTEBOOK_RPC_METHODS.sessionOpen) {
          return {
            personProfileId: ALEX_ID,
            privateNotebookKey: `private:${ALEX_ID}`,
            team: { authorized: true, implemented: true, notebookKey: TEAM_NOTEBOOK_KEY },
          } as T;
        }
        if (method === NOTEBOOK_RPC_METHODS.unreadStatus) {
          return { unread, enabled: true } as T;
        }
        throw new Error(`Unexpected method ${method}`);
      },
    } as unknown as ControlUiHost;

    const navItem: ControlUiNavigationItemWithAttention = {
      id: "notebook",
      label: "Notebook",
      page: { id: "notebook" },
    };

    const controller = createUnreadController(host, { navItem, pollIntervalMs: 60_000 });
    controller.start();
    await controller.refreshNow();

    expect(navItem.attention).toEqual({ label: "Unread Team Notebook changes" });
    expect(navItem.label).toBe("Notebook ●");
    expect(invalidations).toBeGreaterThan(0);

    // Clearing unread restores base label and deletes attention
    unread = false;
    await controller.refreshNow();
    expect(navItem.attention).toBeUndefined();
    expect(navItem.label).toBe("Notebook");

    // Re-trigger unread, then dispose -> restores base label and clears attention
    unread = true;
    await controller.refreshNow();
    expect(navItem.label).toBe("Notebook ●");
    controller.dispose();
    expect(navItem.attention).toBeUndefined();
    expect(navItem.label).toBe("Notebook");
  });
});
