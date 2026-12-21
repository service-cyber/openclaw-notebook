import { randomUUID } from "node:crypto";
import type { AnyAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  DEFAULT_PAGE_ID,
  IDENTIFIER_PATTERN,
  NotebookError,
  TEAM_NOTEBOOK_KEY,
  agentActorIdFor,
  formatAgentActorLabel,
  isValidPageId,
  notebookKeyForPage,
  utf8ByteLength,
  type NotebookAgentAccessConfig,
  type RequestContext,
  type RequiredOperatorScope,
} from "../shared/protocol.js";
import type {
  NotebookAuthority,
  StoreActionAuthority,
  TeamMembershipGuard,
} from "./authority.js";
import type { NotebookPagesService } from "./pages.js";
import type { TeamNotebookService } from "./team.js";

export const TEAM_AGENT_READ_TOOL_NAME = "notebook_team_read";
export const TEAM_AGENT_APPEND_TOOL_NAME = "notebook_team_append";
export const TEAM_AGENT_TOOL_NAMES = [
  TEAM_AGENT_READ_TOOL_NAME,
  TEAM_AGENT_APPEND_TOOL_NAME,
] as const;

const READ_MIN_MAX_CHARS = 1_000;
const READ_MAX_MAX_CHARS = 32_000;
const READ_DEFAULT_MAX_CHARS = 16_000;
const APPEND_MAX_TEXT_BYTES = 8_192;
const REQUESTED_BY_MAX_CHARS = 80;

const FORBIDDEN_OPERATION_IDS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

export type TeamAgentToolsDeps = {
  ctx: OpenClawPluginToolContext<2>;
  teamService: TeamNotebookService;
  pagesService: NotebookPagesService;
  teamPolicy: TeamMembershipGuard;
  agentAccess: NotebookAgentAccessConfig;
};

const READ_PARAMETERS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    pageId: {
      type: "string",
      description:
        "Optional active Team Notebook page ID to read. Defaults to the default Team page (or first active page).",
    },
    maxChars: {
      type: "integer",
      minimum: READ_MIN_MAX_CHARS,
      maximum: READ_MAX_MAX_CHARS,
      default: READ_DEFAULT_MAX_CHARS,
      description: `Maximum characters of page text to return (${READ_MIN_MAX_CHARS}-${READ_MAX_MAX_CHARS}, default ${READ_DEFAULT_MAX_CHARS}).`,
    },
  },
} as const;

const APPEND_PARAMETERS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["text"],
  properties: {
    text: {
      type: "string",
      minLength: 1,
      description: `Non-blank UTF-8 text block to append non-destructively to the Team Notebook (max ${APPEND_MAX_TEXT_BYTES} UTF-8 bytes).`,
    },
    pageId: {
      type: "string",
      description: `Optional active Team Notebook page ID to append to. Defaults to "${DEFAULT_PAGE_ID}".`,
    },
    requestedBy: {
      type: "string",
      maxLength: REQUESTED_BY_MAX_CHARS,
      description:
        "Optional single-line attribution note when relaying a teammate request (sanitized, max 80 chars).",
    },
    operationId: {
      type: "string",
      pattern: "^[A-Za-z0-9._:-]{1,128}$",
      description:
        "Optional idempotency key (1-128 safe characters). Replaying the same operationId will not duplicate the append.",
    },
  },
} as const;

function asToolParamsObject(raw: unknown, toolName: string): Record<string, unknown> {
  if (raw === undefined) {
    return {};
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new NotebookError("INVALID_REQUEST", `${toolName} arguments must be a JSON object`);
  }
  return raw as Record<string, unknown>;
}

function assertAllowedToolKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  toolName: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new NotebookError("INVALID_REQUEST", `${toolName} received unsupported argument: ${key}`);
    }
  }
}

function assertAllowedPageId(
  pageId: string,
  allowedPageIds: readonly string[] | undefined,
): void {
  if (allowedPageIds !== undefined && allowedPageIds.length > 0 && !allowedPageIds.includes(pageId)) {
    throw new NotebookError(
      "FORBIDDEN",
      `Team Notebook page "${pageId}" is not permitted by agentAccess.allowedPageIds`,
      { details: { pageId } },
    );
  }
}

function sanitizeRequestedBy(raw: unknown): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string") {
    throw new NotebookError("INVALID_REQUEST", "requestedBy must be a string");
  }
  let cleaned = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      cleaned += " ";
    } else if (code >= 0x20 && code !== 0x7f) {
      cleaned += raw[i]!;
    }
  }
  const normalized = cleaned.replace(/\s+/g, " ").trim().slice(0, REQUESTED_BY_MAX_CHARS).trim();
  return normalized.length > 0 ? normalized : undefined;
}

function resolveAttributionLabel(
  ctx: OpenClawPluginToolContext<2>,
  teamPolicy: TeamMembershipGuard,
  actorLabel: string,
  sanitizedRequestedBy: string | undefined,
): string {
  const verifiedProfileId = ctx.requesterProfile?.id;
  const verifiedMember =
    typeof verifiedProfileId === "string" ? teamPolicy.getMember(verifiedProfileId) : undefined;

  if (verifiedMember !== undefined) {
    if (
      sanitizedRequestedBy !== undefined &&
      sanitizedRequestedBy.toLowerCase() !== verifiedMember.displayName.toLowerCase()
    ) {
      return `${actorLabel} · requested by ${verifiedMember.displayName} (${sanitizedRequestedBy})`;
    }
    return `${actorLabel} · requested by ${verifiedMember.displayName}`;
  }

  if (sanitizedRequestedBy !== undefined) {
    return `${actorLabel} · relayed: ${sanitizedRequestedBy}`;
  }

  return actorLabel;
}

function createTeamAgentAuthority(
  ctx: OpenClawPluginToolContext<2>,
  agentAccess: NotebookAgentAccessConfig,
  requiredScope: RequiredOperatorScope,
  initialPageId: string = DEFAULT_PAGE_ID,
): NotebookAuthority {
  const assertCurrent = (): void => {
    if (!agentAccess.enabled || !agentAccess.agentId || ctx.agentId !== agentAccess.agentId) {
      throw new NotebookError(
        "FORBIDDEN",
        "Only the configured Team Notebook agent may access Team Notebook tools",
      );
    }
    try {
      ctx.assertInvocationCurrent();
    } catch (error) {
      if (error instanceof NotebookError) {
        throw error;
      }
      throw new NotebookError("UNAUTHORIZED", "Tool invocation authority is no longer current", {
        cause: error,
      });
    }
  };

  assertCurrent();

  const configuredAgentId = agentAccess.agentId!;
  const actorId = agentActorIdFor(configuredAgentId);
  const actorLabel = formatAgentActorLabel(configuredAgentId, agentAccess.displayName);

  const revalidate = async (): Promise<void> => {
    assertCurrent();
  };

  const context: RequestContext = Object.freeze({
    personProfileId: actorId,
    scopes: Object.freeze([requiredScope]),
    displayName: actorLabel,
  });

  const storeAuthority: StoreActionAuthority = Object.freeze({
    assertCurrent,
  });

  const makeAuthority = (targetPageId: string): NotebookAuthority => {
    if (!isValidPageId(targetPageId)) {
      throw new NotebookError(
        "INVALID_REQUEST",
        "pageId must be a valid page identifier (1-64 alphanumeric, hyphen, or underscore characters)",
      );
    }
    const targetNotebookKey = notebookKeyForPage(TEAM_NOTEBOOK_KEY, targetPageId);
    return Object.freeze({
      context,
      scope: "team" as const,
      requiredScope,
      rootNotebookKey: TEAM_NOTEBOOK_KEY,
      pageId: targetPageId,
      notebookKey: targetNotebookKey,
      assertCurrent,
      revalidate,
      toStoreAuthority: () => storeAuthority,
      forPage(nextPageId: string): NotebookAuthority {
        return makeAuthority(nextPageId);
      },
    });
  };

  return makeAuthority(initialPageId);
}

export function createTeamAgentTools(deps: TeamAgentToolsDeps): AnyAgentTool[] {
  const { ctx, teamService, pagesService, teamPolicy, agentAccess } = deps;
  const allowedPageIds =
    agentAccess.allowedPageIds !== undefined && agentAccess.allowedPageIds.length > 0
      ? agentAccess.allowedPageIds
      : undefined;

  const readTool: AnyAgentTool = {
    name: TEAM_AGENT_READ_TOOL_NAME,
    label: "Read Team Notebook",
    description:
      "Read active Team Notebook pages and the current text of a Team Notebook page without clearing anyone's unread indicator. Team Notebook only (no private notebooks).",
    parameters: READ_PARAMETERS_SCHEMA as unknown as AnyAgentTool["parameters"],
    async execute(_toolCallId, rawParams) {
      if (!agentAccess.enabled || !agentAccess.agentId) {
        throw new NotebookError("FORBIDDEN", "Team Notebook agent access is disabled");
      }
      const rootAuthority = createTeamAgentAuthority(
        ctx,
        agentAccess,
        "operator.read",
        DEFAULT_PAGE_ID,
      );
      const obj = asToolParamsObject(rawParams, TEAM_AGENT_READ_TOOL_NAME);
      assertAllowedToolKeys(obj, ["pageId", "maxChars"], TEAM_AGENT_READ_TOOL_NAME);

      let requestedPageId: string | undefined;
      if (obj.pageId !== undefined) {
        if (!isValidPageId(obj.pageId)) {
          throw new NotebookError(
            "INVALID_REQUEST",
            "pageId must be a valid page identifier (1-64 alphanumeric, hyphen, or underscore characters)",
          );
        }
        requestedPageId = obj.pageId;
      }

      let maxChars = READ_DEFAULT_MAX_CHARS;
      if (obj.maxChars !== undefined) {
        if (
          typeof obj.maxChars !== "number" ||
          !Number.isSafeInteger(obj.maxChars) ||
          obj.maxChars < READ_MIN_MAX_CHARS ||
          obj.maxChars > READ_MAX_MAX_CHARS
        ) {
          throw new NotebookError(
            "INVALID_REQUEST",
            `maxChars must be an integer between ${READ_MIN_MAX_CHARS} and ${READ_MAX_MAX_CHARS}`,
          );
        }
        maxChars = obj.maxChars;
      }

      const catalog = await pagesService.listTeamPagesReadOnlyForAgent(rootAuthority);
      const visiblePages =
        allowedPageIds !== undefined
          ? catalog.pages.filter((page) => allowedPageIds.includes(page.pageId))
          : catalog.pages;

      let targetPage;
      if (requestedPageId !== undefined) {
        assertAllowedPageId(requestedPageId, allowedPageIds);
        if (catalog.deletedPageIds.has(requestedPageId)) {
          throw new NotebookError(
            "PAGE_DELETED",
            `Team Notebook page "${requestedPageId}" was deleted`,
            { details: { pageId: requestedPageId, deleted: true } },
          );
        }
        targetPage = visiblePages.find((page) => page.pageId === requestedPageId);
        if (!targetPage) {
          throw new NotebookError(
            "NOT_FOUND",
            `Team Notebook page "${requestedPageId}" does not exist`,
            { details: { pageId: requestedPageId } },
          );
        }
      } else {
        targetPage =
          visiblePages.find((page) => page.pageId === DEFAULT_PAGE_ID) ?? visiblePages[0];
        if (!targetPage) {
          throw new NotebookError(
            "FORBIDDEN",
            "No active Team Notebook pages are permitted by agentAccess.allowedPageIds",
          );
        }
      }

      const pageAuthority = rootAuthority.forPage(targetPage.pageId);
      const pageState = await teamService.readPageForAgent(pageAuthority);
      pageAuthority.assertCurrent();

      const truncated = pageState.text.length > maxChars;
      const text = truncated ? pageState.text.slice(0, maxChars) : pageState.text;

      const payload = {
        scope: "team" as const,
        notebookKey: pageState.notebookKey,
        pageId: targetPage.pageId,
        title: targetPage.title,
        epoch: pageState.epoch,
        committedSeq: pageState.committedSeq,
        textBytes: pageState.textBytes,
        contentHash: pageState.contentHash,
        updatedAtMs: pageState.updatedAtMs || targetPage.updatedAtMs,
        text,
        truncated,
        totalChars: pageState.text.length,
        maxChars,
        pages: visiblePages.map((page) => ({
          pageId: page.pageId,
          title: page.title,
          isDefault: Boolean(page.isDefault || page.pageId === DEFAULT_PAGE_ID),
          updatedAtMs: page.updatedAtMs,
        })),
      };

      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        details: payload,
      };
    },
  };

  const appendTool: AnyAgentTool = {
    name: TEAM_AGENT_APPEND_TOOL_NAME,
    label: "Append to Team Notebook",
    description:
      "Append an attributed, timestamped note block non-destructively to an active Team Notebook page. Team Notebook only (no private notebooks).",
    parameters: APPEND_PARAMETERS_SCHEMA as unknown as AnyAgentTool["parameters"],
    async execute(_toolCallId, rawParams) {
      if (!agentAccess.enabled || !agentAccess.agentId) {
        throw new NotebookError("FORBIDDEN", "Team Notebook agent access is disabled");
      }
      const rootAuthority = createTeamAgentAuthority(
        ctx,
        agentAccess,
        "operator.write",
        DEFAULT_PAGE_ID,
      );
      const obj = asToolParamsObject(rawParams, TEAM_AGENT_APPEND_TOOL_NAME);
      assertAllowedToolKeys(
        obj,
        ["text", "pageId", "requestedBy", "operationId"],
        TEAM_AGENT_APPEND_TOOL_NAME,
      );

      if (typeof obj.text !== "string") {
        throw new NotebookError("INVALID_REQUEST", "text must be a non-blank string");
      }
      const trimmedText = obj.text.trim();
      if (trimmedText.length === 0) {
        throw new NotebookError("INVALID_REQUEST", "text must not be blank");
      }
      const rawBytes = utf8ByteLength(obj.text);
      if (rawBytes > APPEND_MAX_TEXT_BYTES) {
        throw new NotebookError(
          "BUDGET_EXCEEDED",
          `text exceeds maximum ${APPEND_MAX_TEXT_BYTES} UTF-8 bytes (${rawBytes} bytes provided)`,
          { details: { maxBytes: APPEND_MAX_TEXT_BYTES, actualBytes: rawBytes } },
        );
      }

      let targetPageId = DEFAULT_PAGE_ID;
      if (obj.pageId !== undefined) {
        if (!isValidPageId(obj.pageId)) {
          throw new NotebookError(
            "INVALID_REQUEST",
            "pageId must be a valid page identifier (1-64 alphanumeric, hyphen, or underscore characters)",
          );
        }
        targetPageId = obj.pageId;
      }
      assertAllowedPageId(targetPageId, allowedPageIds);

      const sanitizedRequestedBy = sanitizeRequestedBy(obj.requestedBy);

      let effectiveOperationId: string;
      if (obj.operationId !== undefined) {
        if (
          typeof obj.operationId !== "string" ||
          !IDENTIFIER_PATTERN.test(obj.operationId) ||
          FORBIDDEN_OPERATION_IDS.has(obj.operationId)
        ) {
          throw new NotebookError(
            "INVALID_REQUEST",
            "operationId must be 1-128 safe identifier characters (/^[A-Za-z0-9._:-]{1,128}$/)",
          );
        }
        effectiveOperationId = obj.operationId;
      } else {
        effectiveOperationId = `agent-${randomUUID()}`;
      }

      const actorLabel = formatAgentActorLabel(agentAccess.agentId, agentAccess.displayName);
      const attributionLabel = resolveAttributionLabel(
        ctx,
        teamPolicy,
        actorLabel,
        sanitizedRequestedBy,
      );
      const pageAuthority = rootAuthority.forPage(targetPageId);
      const result = await teamService.appendForAgent(pageAuthority, {
        trimmedText,
        attributionLabel,
        operationId: effectiveOperationId,
      });
      pageAuthority.assertCurrent();

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  };

  return [readTool, appendTool];
}
