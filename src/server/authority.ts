import {
  getGatewayRequestAuthorityV1,
  type GatewayRequestAuthorityV1,
} from "openclaw/plugin-sdk/gateway-request-authority";
import {
  DEFAULT_PAGE_ID,
  DEFAULT_TEAM_MEMBERS,
  MAX_IDENTIFIER_LENGTH,
  NotebookError,
  TEAM_NOTEBOOK_KEY,
  isValidPageId,
  notebookKeyForPage,
  privateNotebookKeyForOwner,
  type NotebookScope,
  type RequestContext,
  type RequiredOperatorScope,
  type TeamMemberPolicy,
} from "../shared/protocol.js";

export type StoreActionAuthority = Readonly<{
  assertCurrent: () => void;
}>;

export interface TeamMembershipGuard {
  getMember(profileId: string): TeamMemberPolicy | undefined;
  listMembers?(): readonly TeamMemberPolicy[];
}

export interface NotebookAuthority {
  readonly context: RequestContext;
  readonly scope: NotebookScope;
  readonly requiredScope: RequiredOperatorScope;
  readonly rootNotebookKey: string;
  readonly pageId: string;
  readonly notebookKey: string;
  readonly ownerProfileId?: string;
  readonly teamMember?: TeamMemberPolicy;
  assertCurrent(): void;
  revalidate(): Promise<void>;
  toStoreAuthority(): StoreActionAuthority;
  forPage(pageId: string): NotebookAuthority;
}

export type AuthorizeNotebookRequestInput = {
  scope: NotebookScope;
  requiredScope: RequiredOperatorScope;
  params?: Record<string, unknown>;
  catalogScope?: boolean;
  getAuthority?: () => GatewayRequestAuthorityV1 | undefined;
  assertHandlerCurrent?: () => void;
  teamPolicy?: TeamMembershipGuard;
};

const SYNTHETIC_EXACT_IDS = new Set([
  "shared",
  "shared-owner",
  "shared_owner",
  "system",
  "synthetic",
  "anonymous",
  "anon",
  "guest",
  "bot",
  "service",
  "agent",
  "gateway",
  "local",
]);

const SYNTHETIC_PREFIXES = [
  "shared:",
  "shared-",
  "system:",
  "synthetic:",
  "agent:",
  "bot:",
  "service:",
  "anon:",
  "anonymous:",
  "guest:",
  "conn:",
  "session:",
  "gateway:",
];

const FORBIDDEN_PRINCIPAL_KEYS = new Set([
  "ownerProfileId",
  "personProfileId",
  "profileId",
  "attributionProfileId",
  "submitterProfileId",
]);

const FORBIDDEN_IDENTITY_METADATA_KEYS = new Set([
  "displayName",
  "authorName",
  "userName",
  "submitterDisplayName",
  "color",
  "authorColor",
  "awareness",
  "awarenessClientId",
  "awarenessId",
  "principal",
  "scopes",
]);

const MAX_PARAM_SCAN_DEPTH = 6;
const MAX_PARAM_SCAN_NODES = 256;

const DEFAULT_TEAM_POLICY = createStaticTeamMembershipGuard(DEFAULT_TEAM_MEMBERS);

/**
 * Matches OpenClaw host operator scope implications (docs/gateway/operator-scopes.md):
 * - `operator.admin` satisfies every `operator.*` scope
 * - `operator.write` also satisfies `operator.read`
 * - narrower scopes (e.g. `operator.sessions.*`, `operator.cron`, `operator.talk`) do not
 */
export function hasRequiredOperatorScope(
  scopes: readonly string[],
  requiredScope: RequiredOperatorScope,
): boolean {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    return false;
  }
  if (scopes.includes("operator.admin")) {
    return true;
  }
  if (requiredScope === "operator.read") {
    return scopes.includes("operator.read") || scopes.includes("operator.write");
  }
  return scopes.includes(requiredScope);
}

export function isValidPersonProfileId(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  if (value.length === 0 || value.length > MAX_IDENTIFIER_LENGTH) {
    return false;
  }
  if (value !== value.trim()) {
    return false;
  }
  // Reject whitespace and control characters.
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return false;
    }
  }
  const lowered = value.toLowerCase();
  if (SYNTHETIC_EXACT_IDS.has(lowered)) {
    return false;
  }
  for (const prefix of SYNTHETIC_PREFIXES) {
    if (lowered.startsWith(prefix)) {
      return false;
    }
  }
  return true;
}

export function createStaticTeamMembershipGuard(
  members: readonly TeamMemberPolicy[] = DEFAULT_TEAM_MEMBERS,
): TeamMembershipGuard {
  const byProfileId = new Map<string, TeamMemberPolicy>();
  for (const member of members) {
    if (!isValidPersonProfileId(member.profileId)) {
      throw new NotebookError(
        "INVALID_REQUEST",
        "Configured team member profileId is invalid",
      );
    }
    byProfileId.set(
      member.profileId,
      Object.freeze({
        profileId: member.profileId,
        displayName: member.displayName,
        color: member.color,
      }),
    );
  }
  return {
    getMember(profileId: string): TeamMemberPolicy | undefined {
      return byProfileId.get(profileId);
    },
    listMembers(): readonly TeamMemberPolicy[] {
      return Object.freeze([...byProfileId.values()]);
    },
  };
}

function scanParamsForTampering(params: Record<string, unknown> | undefined): void {
  if (params === undefined) {
    return;
  }
  let visited = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: params, depth: 0 }];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      break;
    }
    visited += 1;
    if (visited > MAX_PARAM_SCAN_NODES) {
      throw new NotebookError("INVALID_REQUEST", "Request payload exceeds maximum inspection depth");
    }
    const { value, depth } = current;
    if (typeof value !== "object" || value === null) {
      continue;
    }
    if (depth > MAX_PARAM_SCAN_DEPTH) {
      throw new NotebookError("INVALID_REQUEST", "Request payload nesting is too deep");
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "object" && entry !== null) {
          stack.push({ value: entry, depth: depth + 1 });
        }
      }
      continue;
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (FORBIDDEN_PRINCIPAL_KEYS.has(key)) {
        throw new NotebookError(
          "FORBIDDEN",
          "Caller identity must come from Gateway authority, not request payloads",
        );
      }
      if (FORBIDDEN_IDENTITY_METADATA_KEYS.has(key)) {
        throw new NotebookError(
          "INVALID_REQUEST",
          "Client-supplied identity or presentation metadata is not allowed",
        );
      }
      const child = record[key];
      if (typeof child === "object" && child !== null) {
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }
}

function assertNotebookTargetMatches(
  params: Record<string, unknown> | undefined,
  expectedNotebookKey: string,
): void {
  if (params === undefined || params.notebookId === undefined) {
    return;
  }
  if (typeof params.notebookId !== "string" || params.notebookId !== expectedNotebookKey) {
    // Generic denial without revealing whether another notebook or owner exists.
    throw new NotebookError("FORBIDDEN", "Access denied");
  }
}

function runHandlerFence(assertHandlerCurrent: (() => void) | undefined): void {
  if (!assertHandlerCurrent) {
    return;
  }
  try {
    assertHandlerCurrent();
  } catch (error) {
    if (error instanceof NotebookError) {
      throw error;
    }
    throw new NotebookError("UNAUTHORIZED", "Request handler authority is no longer current", {
      cause: error,
    });
  }
}

function runHostAssertCurrent(
  hostAuthority: GatewayRequestAuthorityV1,
  requiredGrantPluginId: string | undefined,
): void {
  try {
    if (requiredGrantPluginId !== undefined) {
      hostAuthority.assertCurrent(requiredGrantPluginId);
    } else {
      hostAuthority.assertCurrent();
    }
  } catch (error) {
    if (error instanceof NotebookError) {
      throw error;
    }
    throw new NotebookError("UNAUTHORIZED", "Request authority is no longer current", {
      cause: error,
    });
  }
}

async function runHostRevalidate(
  hostAuthority: GatewayRequestAuthorityV1,
  requiredGrantPluginId: string | undefined,
): Promise<void> {
  try {
    if (requiredGrantPluginId !== undefined) {
      await hostAuthority.revalidate(requiredGrantPluginId);
    } else {
      await hostAuthority.revalidate();
    }
  } catch (error) {
    if (error instanceof NotebookError) {
      throw error;
    }
    throw new NotebookError("UNAUTHORIZED", "Request authority revalidation failed", {
      cause: error,
    });
  }
}

export async function authorizeNotebookRequest(
  input: AuthorizeNotebookRequestInput,
): Promise<NotebookAuthority> {
  runHandlerFence(input.assertHandlerCurrent);

  const readAuthority = input.getAuthority ?? getGatewayRequestAuthorityV1;
  const hostAuthority = readAuthority();
  if (!hostAuthority) {
    throw new NotebookError(
      "UNAUTHORIZED",
      "Personal sign-in is required. Open Notebook from an individually authenticated OpenClaw session.",
    );
  }

  const rawPersonId = hostAuthority.personProfileId;
  if (!isValidPersonProfileId(rawPersonId)) {
    throw new NotebookError(
      "UNAUTHORIZED",
      "An individually authenticated operator profile is required. Shared owner and synthetic credentials cannot access Notebook.",
    );
  }
  const personProfileId = rawPersonId;

  const requiredGrantPluginId = hostAuthority.requiredGrantPluginId;
  runHostAssertCurrent(hostAuthority, requiredGrantPluginId);

  if (!hasRequiredOperatorScope(hostAuthority.scopes, input.requiredScope)) {
    throw new NotebookError(
      "FORBIDDEN",
      `Missing required Gateway scope: ${input.requiredScope}`,
    );
  }

  const rootNotebookKey =
    input.scope === "private"
      ? privateNotebookKeyForOwner(personProfileId)
      : TEAM_NOTEBOOK_KEY;

  let pageId = DEFAULT_PAGE_ID;
  if (!input.catalogScope && input.params?.pageId !== undefined) {
    if (!isValidPageId(input.params.pageId)) {
      throw new NotebookError(
        "INVALID_REQUEST",
        "pageId must be a valid page identifier (1-64 alphanumeric, hyphen, or underscore characters)",
      );
    }
    pageId = input.params.pageId;
  }
  const notebookKey = input.catalogScope
    ? rootNotebookKey
    : notebookKeyForPage(rootNotebookKey, pageId);

  scanParamsForTampering(input.params);
  assertNotebookTargetMatches(input.params, notebookKey);

  const teamPolicy = input.teamPolicy ?? DEFAULT_TEAM_POLICY;
  let initialTeamMember: TeamMemberPolicy | undefined;
  if (input.scope === "team") {
    initialTeamMember = teamPolicy.getMember(personProfileId);
    if (!initialTeamMember) {
      throw new NotebookError("FORBIDDEN", "Team notebook membership is required");
    }
  }

  // Revalidate asynchronously against the host transport/grant before admitting the request.
  await runHostRevalidate(hostAuthority, requiredGrantPluginId);

  const assertCurrent = (): void => {
    runHandlerFence(input.assertHandlerCurrent);
    runHostAssertCurrent(hostAuthority, requiredGrantPluginId);
    if (input.scope === "team") {
      const currentMember = teamPolicy.getMember(personProfileId);
      if (!currentMember || currentMember.profileId !== personProfileId) {
        throw new NotebookError("FORBIDDEN", "Team notebook membership is no longer active");
      }
    }
  };

  // Re-check live state immediately after the awaited revalidation.
  assertCurrent();

  const revalidate = async (): Promise<void> => {
    runHandlerFence(input.assertHandlerCurrent);
    await runHostRevalidate(hostAuthority, requiredGrantPluginId);
    assertCurrent();
  };

  const context: RequestContext = Object.freeze({
    personProfileId,
    scopes: Object.freeze([...hostAuthority.scopes]),
    ...(hostAuthority.attributionProfileId !== undefined
      ? { attributionProfileId: hostAuthority.attributionProfileId }
      : {}),
    ...(hostAuthority.clientIp !== undefined ? { clientIp: hostAuthority.clientIp } : {}),
    ...(requiredGrantPluginId !== undefined ? { requiredGrantPluginId } : {}),
    ...(initialTeamMember !== undefined
      ? {
          displayName: initialTeamMember.displayName,
          color: initialTeamMember.color,
        }
      : {}),
  });

  const storeAuthority: StoreActionAuthority = Object.freeze({
    assertCurrent,
  });

  const makeAuthority = (targetPageId: string, targetNotebookKey: string): NotebookAuthority =>
    Object.freeze({
      context,
      scope: input.scope,
      requiredScope: input.requiredScope,
      rootNotebookKey,
      pageId: targetPageId,
      notebookKey: targetNotebookKey,
      ...(input.scope === "private" ? { ownerProfileId: personProfileId } : {}),
      ...(initialTeamMember !== undefined ? { teamMember: initialTeamMember } : {}),
      assertCurrent,
      revalidate,
      toStoreAuthority: () => storeAuthority,
      forPage(nextPageId: string): NotebookAuthority {
        if (!isValidPageId(nextPageId)) {
          throw new NotebookError(
            "INVALID_REQUEST",
            "pageId must be a valid page identifier (1-64 alphanumeric, hyphen, or underscore characters)",
          );
        }
        return makeAuthority(nextPageId, notebookKeyForPage(rootNotebookKey, nextPageId));
      },
    });

  return makeAuthority(pageId, notebookKey);
}
