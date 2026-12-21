import {
  definePluginEntry,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk/plugin-entry";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/core";
import type { GatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import {
  authorizeNotebookRequest,
  createStaticTeamMembershipGuard,
  type NotebookAuthority,
  type TeamMembershipGuard,
} from "./server/authority.js";
import {
  createTeamPresenceService,
  type PresenceConnectionContext,
} from "./server/presence.js";
import { createNotebookPagesService } from "./server/pages.js";
import { createPrivateNotebookService } from "./server/private.js";
import {
  createNotebookStorage,
  type OpenRetainedKeyedStoreV2Fn,
} from "./server/storage.js";
import { createTeamNotebookService, type TeamNotebookService } from "./server/team.js";
import { createTeamAgentTools, TEAM_AGENT_TOOL_NAMES } from "./server/agent-tools.js";
import { createTeamUnreadService } from "./server/unread.js";
import type { TeamCrdtWorker } from "./server/team-worker.js";
import {
  NOTEBOOK_PLUGIN_ID,
  NOTEBOOK_RPC_METHODS,
  NotebookError,
  TEAM_NOTEBOOK_KEY,
  assertSerializedRpcValueWithinBudget,
  parsePagesCreateParams,
  parsePagesDeleteParams,
  parsePagesListParams,
  parsePagesRenameParams,
  parsePluginConfig,
  parsePrivateExportParams,
  parsePrivateGetParams,
  parsePrivateHistoryGetParams,
  parsePrivateHistoryListParams,
  parsePrivateRestoreParams,
  parsePrivateSaveParams,
  parseSessionOpenParams,
  parseTeamExportParams,
  parseTeamHistoryGetParams,
  parseTeamHistoryListParams,
  parseTeamInksGetParams,
  parseTeamInksSetParams,
  parseTeamOpenParams,
  parseTeamPresenceHeartbeatParams,
  parseTeamPresenceLeaveParams,
  parseTeamPullParams,
  parseTeamPushParams,
  parseTeamRecoverParams,
  parseUnreadConfigureParams,
  parseUnreadSeenParams,
  parseUnreadStatusParams,
  type NotebookErrorShape,
  type NotebookScope,
  type RequiredOperatorScope,
  type SessionOpenResult,
} from "./shared/protocol.js";

export type RegisterNotebookPluginOptions = {
  getAuthority?: () => GatewayRequestAuthorityV1 | undefined;
  teamPolicy?: TeamMembershipGuard;
  teamWorker?: TeamCrdtWorker;
  now?: () => number;
};

function toCallerSafeErrorShape(error: unknown): NotebookErrorShape {
  if (error instanceof NotebookError) {
    const shape = error.toErrorShape();
    if (shape.details && Object.hasOwn(shape.details, "chunkKey")) {
      const sanitized: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(shape.details)) {
        if (key !== "chunkKey") {
          sanitized[key] = value;
        }
      }
      return {
        code: shape.code,
        message: shape.message,
        ...(shape.retryable !== undefined ? { retryable: shape.retryable } : {}),
        ...(Object.keys(sanitized).length > 0 ? { details: sanitized } : {}),
      };
    }
    return shape;
  }
  return {
    code: "INTERNAL_ERROR",
    message: "Notebook request failed",
    retryable: false,
  };
}

function extractConnectionContext(
  opts: GatewayRequestHandlerOptions,
): PresenceConnectionContext | undefined {
  const client = opts.client as
    | {
        connectionSignal?: AbortSignal;
        connId?: string;
        presenceKey?: string;
      }
    | null
    | undefined;
  if (!client || typeof client !== "object") {
    return undefined;
  }
  const connectionSignal =
    client.connectionSignal instanceof AbortSignal ? client.connectionSignal : undefined;
  const connId =
    typeof client.connId === "string"
      ? client.connId
      : typeof client.presenceKey === "string"
        ? client.presenceKey
        : undefined;
  if (connectionSignal === undefined && connId === undefined) {
    return undefined;
  }
  return {
    ...(connectionSignal !== undefined ? { connectionSignal } : {}),
    ...(connId !== undefined ? { connId } : {}),
  };
}

function registerAuthorizedMethod<TResult>(
  api: OpenClawPluginApi,
  config: {
    method: string;
    scope: NotebookScope;
    requiredScope: RequiredOperatorScope;
    catalogScope?: boolean;
    getAuthority?: () => GatewayRequestAuthorityV1 | undefined;
    teamPolicy: TeamMembershipGuard;
    execute: (
      authority: NotebookAuthority,
      params: Record<string, unknown>,
      opts: GatewayRequestHandlerOptions,
    ) => Promise<TResult>;
  },
): void {
  api.registerGatewayMethod(
    config.method,
    async (opts: GatewayRequestHandlerOptions) => {
      try {
        const authority = await authorizeNotebookRequest({
          scope: config.scope,
          requiredScope: config.requiredScope,
          params: opts.params,
          ...(config.catalogScope !== undefined ? { catalogScope: config.catalogScope } : {}),
          teamPolicy: config.teamPolicy,
          ...(config.getAuthority !== undefined ? { getAuthority: config.getAuthority } : {}),
          ...(opts.assertHandlerCurrent !== undefined
            ? { assertHandlerCurrent: opts.assertHandlerCurrent }
            : {}),
        });
        assertSerializedRpcValueWithinBudget(opts.params ?? {}, `${config.method} params`);
        const result = await config.execute(authority, opts.params, opts);
        assertSerializedRpcValueWithinBudget(result, `${config.method} result`);
        // Final authority fence immediately before sending response payload.
        authority.assertCurrent();
        opts.respond(true, result, undefined);
      } catch (error) {
        opts.respond(false, undefined, toCallerSafeErrorShape(error));
      }
    },
    {
      scope: config.requiredScope,
      profileAccess: "required",
      // Intentionally omit shareKey/shareMaxAgeMs: caller-specific notebook responses are never shared-cached.
    },
  );
}

export function registerNotebookPlugin(
  api: OpenClawPluginApi,
  options: RegisterNotebookPluginOptions = {},
): void {
  const parsedConfig = parsePluginConfig(api.pluginConfig);
  const teamPolicy =
    options.teamPolicy ?? createStaticTeamMembershipGuard(parsedConfig.teamMembers);

  const openKeyedStoreV2 = api.runtime?.state?.openKeyedStoreV2 as unknown as
    | OpenRetainedKeyedStoreV2Fn
    | undefined;
  const storage = createNotebookStorage({ openKeyedStoreV2 });
  const teamServiceRef: { current?: TeamNotebookService } = {};
  const pagesService = createNotebookPagesService({
    storage,
    teamPolicy,
    agentAccess: parsedConfig.agentAccess,
    ...(options.now !== undefined ? { now: options.now } : {}),
    onPageDeleted: async (pageAuthority) => {
      if (pageAuthority.scope === "team") {
        teamServiceRef.current?.purgePageState(pageAuthority.notebookKey);
      }
    },
  });
  const privateService = createPrivateNotebookService({
    storage,
    pages: pagesService,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const presenceService = createTeamPresenceService({
    teamPolicy,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const teamService = createTeamNotebookService({
    storage,
    teamPolicy,
    presence: presenceService,
    pages: pagesService,
    agentAccess: parsedConfig.agentAccess,
    ...(options.teamWorker !== undefined ? { worker: options.teamWorker } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  teamServiceRef.current = teamService;
  const unreadService = createTeamUnreadService({
    storage,
    teamPolicy,
    pages: pagesService,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  // Session/identity discovery (authenticated individual only; reveals only caller's own eligibility).
  registerAuthorizedMethod<SessionOpenResult>(api, {
    method: NOTEBOOK_RPC_METHODS.sessionOpen,
    scope: "private",
    requiredScope: "operator.read",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      parseSessionOpenParams(rawParams);
      const member = teamPolicy.getMember(authority.context.personProfileId);
      await authority.revalidate();
      return {
        personProfileId: authority.context.personProfileId,
        privateNotebookKey: authority.rootNotebookKey,
        team: member
          ? {
              authorized: true,
              implemented: true,
              notebookKey: TEAM_NOTEBOOK_KEY,
              displayName: member.displayName,
              color: member.color,
            }
          : {
              authorized: false,
              implemented: true,
            },
      };
    },
  });

  // Private page catalog RPCs
  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.privatePagesList,
    scope: "private",
    requiredScope: "operator.read",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePagesListParams(rawParams);
      return pagesService.listPages(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.privatePagesCreate,
    scope: "private",
    requiredScope: "operator.write",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePagesCreateParams(rawParams);
      return pagesService.createPage(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.privatePagesRename,
    scope: "private",
    requiredScope: "operator.write",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePagesRenameParams(rawParams);
      return pagesService.renamePage(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.privatePagesDelete,
    scope: "private",
    requiredScope: "operator.write",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePagesDeleteParams(rawParams);
      return pagesService.deletePage(authority, params);
    },
  });

  // Private notebook vertical slice RPCs
  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.privateGet,
    scope: "private",
    requiredScope: "operator.read",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePrivateGetParams(rawParams);
      return privateService.get(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.privateSave,
    scope: "private",
    requiredScope: "operator.write",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePrivateSaveParams(rawParams);
      return privateService.save(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.privateHistoryList,
    scope: "private",
    requiredScope: "operator.read",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePrivateHistoryListParams(rawParams);
      return privateService.listHistory(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.privateHistoryGet,
    scope: "private",
    requiredScope: "operator.read",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePrivateHistoryGetParams(rawParams);
      return privateService.getHistory(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.privateRestore,
    scope: "private",
    requiredScope: "operator.write",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePrivateRestoreParams(rawParams);
      return privateService.restore(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.privateExport,
    scope: "private",
    requiredScope: "operator.read",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePrivateExportParams(rawParams);
      return privateService.exportText(authority, params);
    },
  });

  // Team page catalog RPCs
  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamPagesList,
    scope: "team",
    requiredScope: "operator.read",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePagesListParams(rawParams);
      return pagesService.listPages(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamPagesCreate,
    scope: "team",
    requiredScope: "operator.write",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePagesCreateParams(rawParams);
      return pagesService.createPage(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamPagesRename,
    scope: "team",
    requiredScope: "operator.write",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePagesRenameParams(rawParams);
      return pagesService.renamePage(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamPagesDelete,
    scope: "team",
    requiredScope: "operator.write",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parsePagesDeleteParams(rawParams);
      return pagesService.deletePage(authority, params);
    },
  });

  // Team notebook CRDT, presence lease, history, recovery, and export RPCs
  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamOpen,
    scope: "team",
    requiredScope: "operator.read",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseTeamOpenParams(rawParams);
      return teamService.open(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamPull,
    scope: "team",
    requiredScope: "operator.read",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseTeamPullParams(rawParams);
      return teamService.pull(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamPush,
    scope: "team",
    requiredScope: "operator.write",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseTeamPushParams(rawParams);
      return teamService.push(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamPresenceHeartbeat,
    scope: "team",
    requiredScope: "operator.write",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams, opts) => {
      const params = parseTeamPresenceHeartbeatParams(rawParams);
      return teamService.presenceHeartbeat(authority, params, extractConnectionContext(opts));
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamPresenceLeave,
    scope: "team",
    requiredScope: "operator.write",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseTeamPresenceLeaveParams(rawParams);
      return teamService.presenceLeave(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamHistoryList,
    scope: "team",
    requiredScope: "operator.read",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseTeamHistoryListParams(rawParams);
      return teamService.listHistory(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamHistoryGet,
    scope: "team",
    requiredScope: "operator.read",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseTeamHistoryGetParams(rawParams);
      return teamService.getHistory(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamRecover,
    scope: "team",
    requiredScope: "operator.write",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseTeamRecoverParams(rawParams);
      return teamService.recover(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamExport,
    scope: "team",
    requiredScope: "operator.read",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseTeamExportParams(rawParams);
      return teamService.exportText(authority, params);
    },
  });

  // Team personal ink preference RPCs (team-scoped, per authenticated member, visual only)
  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamInksGet,
    scope: "team",
    requiredScope: "operator.read",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseTeamInksGetParams(rawParams);
      return teamService.getInks(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.teamInksSet,
    scope: "team",
    requiredScope: "operator.write",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseTeamInksSetParams(rawParams);
      return teamService.setMyInk(authority, params);
    },
  });

  // Team unread status, visible-read acknowledgement, and per-person notification preference RPCs
  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.unreadStatus,
    scope: "team",
    requiredScope: "operator.read",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseUnreadStatusParams(rawParams);
      return unreadService.status(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.unreadSeen,
    scope: "team",
    requiredScope: "operator.write",
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseUnreadSeenParams(rawParams);
      return unreadService.seen(authority, params);
    },
  });

  registerAuthorizedMethod(api, {
    method: NOTEBOOK_RPC_METHODS.unreadConfigure,
    scope: "team",
    requiredScope: "operator.write",
    catalogScope: true,
    teamPolicy,
    ...(options.getAuthority !== undefined ? { getAuthority: options.getAuthority } : {}),
    execute: async (authority, rawParams) => {
      const params = parseUnreadConfigureParams(rawParams);
      return unreadService.configure(authority, params);
    },
  });

  // Opt-in Team-only agent read & append tools (disabled by default; never references privateService).
  if (
    parsedConfig.agentAccess.enabled &&
    parsedConfig.agentAccess.agentId !== undefined &&
    typeof api.registerTool === "function"
  ) {
    const configuredAgentId = parsedConfig.agentAccess.agentId;
    api.registerTool(
      {
        contextVersion: 2,
        create: (ctx) => {
          if (!parsedConfig.agentAccess.enabled || ctx.agentId !== configuredAgentId) {
            return null;
          }
          return createTeamAgentTools({
            ctx,
            teamService,
            pagesService,
            teamPolicy,
            agentAccess: parsedConfig.agentAccess,
          });
        },
      },
      {
        names: [...TEAM_AGENT_TOOL_NAMES],
        workspaceAccess: false,
      },
    );
  }
}

export default definePluginEntry({
  id: NOTEBOOK_PLUGIN_ID,
  name: "OpenClaw Notebook",
  description:
    "Authenticated personal and shared team notebooks for OpenClaw multiplayer Gateways, backed by retained OpenClaw V2 keyed storage.",
  register(api: OpenClawPluginApi): void {
    registerNotebookPlugin(api);
  },
});
