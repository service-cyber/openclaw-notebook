import { describe, expect, it, vi } from "vitest";
import type { GatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import {
  authorizeNotebookRequest,
  createStaticTeamMembershipGuard,
  type TeamMembershipGuard,
} from "../src/server/authority.js";
import {
  DEFAULT_TEAM_MEMBERS,
  NotebookError,
  TEAM_NOTEBOOK_KEY,
  type TeamMemberPolicy,
} from "../src/shared/protocol.js";
import {
  TEST_ALEX_PROFILE_ID,
  TEST_MORGAN_PROFILE_ID,
  TEST_OUTSIDER_PROFILE_ID,
  TEST_TEAM_MEMBERS,
} from "./helpers/team-fixtures.js";

const ALEX_ID = TEST_ALEX_PROFILE_ID;
const MORGAN_ID = TEST_MORGAN_PROFILE_ID;
const OUTSIDER_ID = TEST_OUTSIDER_PROFILE_ID;
const TEST_TEAM_POLICY = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);

function makeHostAuthority(
  overrides: Partial<{
    scopes: readonly string[];
    clientIp?: string;
    attributionProfileId?: string;
    personProfileId?: string;
    requiredGrantPluginId?: string;
    assertCurrent: (requiredGrantPluginId?: string) => void;
    revalidate: (requiredGrantPluginId?: string) => Promise<void>;
  }> = {},
): GatewayRequestAuthorityV1 {
  const assertCurrent = overrides.assertCurrent ?? vi.fn();
  const revalidate = overrides.revalidate ?? vi.fn(async () => undefined);
  return {
    scopes: overrides.scopes ?? ["operator.read", "operator.write"],
    ...(overrides.clientIp !== undefined ? { clientIp: overrides.clientIp } : {}),
    ...(overrides.attributionProfileId !== undefined
      ? { attributionProfileId: overrides.attributionProfileId }
      : {}),
    ...(overrides.personProfileId !== undefined
      ? { personProfileId: overrides.personProfileId }
      : {}),
    ...(overrides.requiredGrantPluginId !== undefined
      ? { requiredGrantPluginId: overrides.requiredGrantPluginId }
      : {}),
    assertCurrent,
    revalidate,
  };
}

async function expectNotebookError(
  promise: Promise<unknown>,
  code: NotebookError["code"],
): Promise<NotebookError> {
  try {
    await promise;
    throw new Error(`Expected NotebookError(${code}) but resolved`);
  } catch (error) {
    expect(error).toBeInstanceOf(NotebookError);
    const notebookErr = error as NotebookError;
    expect(notebookErr.code).toBe(code);
    return notebookErr;
  }
}

describe("server/authority", () => {
  it("fails closed when host request authority is absent", async () => {
    const err = await expectNotebookError(
      authorizeNotebookRequest({
        scope: "private",
        requiredScope: "operator.read",
        getAuthority: () => undefined,
      }),
      "UNAUTHORIZED",
    );
    expect(err.message.toLowerCase()).toContain("sign");
  });

  it("rejects missing personProfileId even when attributionProfileId is present (Shared owner)", async () => {
    const sharedOwnerAuthority = makeHostAuthority({
      attributionProfileId: ALEX_ID,
      scopes: ["operator.read", "operator.write"],
    });

    const err = await expectNotebookError(
      authorizeNotebookRequest({
        scope: "private",
        requiredScope: "operator.read",
        getAuthority: () => sharedOwnerAuthority,
      }),
      "UNAUTHORIZED",
    );
    expect(err.message.toLowerCase()).toContain("individual");
  });

  it.each([
    "",
    "   ",
    "shared",
    "shared-owner",
    "Shared:owner",
    "system:gateway",
    "synthetic:caller-1",
    "agent:assistant:main",
    "bot:assistant",
    "service:sync",
    "anonymous",
    "guest",
    "conn:12345",
    "profile\nnewline",
  ])("rejects synthetic or malformed personProfileId: %j", async (badId) => {
    const authority = makeHostAuthority({
      personProfileId: badId,
      scopes: ["operator.read", "operator.write"],
    });

    await expectNotebookError(
      authorizeNotebookRequest({
        scope: "private",
        requiredScope: "operator.read",
        getAuthority: () => authority,
      }),
      "UNAUTHORIZED",
    );
  });

  it("enforces host operator scope implications (admin->all, write->read) and denies missing/unrelated scopes", async () => {
    const readOnly = makeHostAuthority({
      personProfileId: ALEX_ID,
      scopes: ["operator.read"],
    });
    const writeOnly = makeHostAuthority({
      personProfileId: ALEX_ID,
      scopes: ["operator.write"],
    });
    const adminOnly = makeHostAuthority({
      personProfileId: ALEX_ID,
      scopes: ["operator.admin"],
    });

    // operator.read allows read, denies write
    const readOk = await authorizeNotebookRequest({
      scope: "private",
      requiredScope: "operator.read",
      getAuthority: () => readOnly,
    });
    expect(readOk.requiredScope).toBe("operator.read");

    await expectNotebookError(
      authorizeNotebookRequest({
        scope: "private",
        requiredScope: "operator.write",
        getAuthority: () => readOnly,
      }),
      "FORBIDDEN",
    );

    // operator.write satisfies both operator.write and operator.read per host docs/gateway/operator-scopes.md
    const writeOnRead = await authorizeNotebookRequest({
      scope: "private",
      requiredScope: "operator.read",
      getAuthority: () => writeOnly,
    });
    expect(writeOnRead.context.personProfileId).toBe(ALEX_ID);

    const writeOnWrite = await authorizeNotebookRequest({
      scope: "private",
      requiredScope: "operator.write",
      getAuthority: () => writeOnly,
    });
    expect(writeOnWrite.context.personProfileId).toBe(ALEX_ID);

    // operator.admin satisfies every operator.* scope (both read and write, private and team)
    const adminOnRead = await authorizeNotebookRequest({
      scope: "private",
      requiredScope: "operator.read",
      getAuthority: () => adminOnly,
    });
    expect(adminOnRead.context.personProfileId).toBe(ALEX_ID);

    const adminOnTeamWrite = await authorizeNotebookRequest({
      scope: "team",
      requiredScope: "operator.write",
      getAuthority: () => adminOnly,
      teamPolicy: TEST_TEAM_POLICY,
    });
    expect(adminOnTeamWrite.teamMember?.displayName).toBe("Alex");

    // Empty or unrelated narrow scopes are still denied on both read and write
    for (const insufficientScopes of [
      [],
      ["operator.sessions.read"],
      ["operator.sessions.write"],
      ["operator.cron"],
      ["operator.pairing"],
      ["operator.talk"],
      ["admin"],
    ]) {
      const insufficient = makeHostAuthority({
        personProfileId: ALEX_ID,
        scopes: insufficientScopes,
      });
      await expectNotebookError(
        authorizeNotebookRequest({
          scope: "private",
          requiredScope: "operator.read",
          getAuthority: () => insufficient,
        }),
        "FORBIDDEN",
      );
      await expectNotebookError(
        authorizeNotebookRequest({
          scope: "private",
          requiredScope: "operator.write",
          getAuthority: () => insufficient,
        }),
        "FORBIDDEN",
      );
    }
  });

  it("denies cross-owner notebookId and wire principal payloads without existence leakage", async () => {
    const alex = makeHostAuthority({
      personProfileId: ALEX_ID,
      scopes: ["operator.read", "operator.write"],
    });

    const crossNotebookErr = await expectNotebookError(
      authorizeNotebookRequest({
        scope: "private",
        requiredScope: "operator.read",
        params: { notebookId: `private:${MORGAN_ID}` },
        getAuthority: () => alex,
      }),
      "FORBIDDEN",
    );
    expect(crossNotebookErr.message).not.toContain(MORGAN_ID);

    for (const principalField of [
      "ownerProfileId",
      "personProfileId",
      "profileId",
      "attributionProfileId",
      "submitterProfileId",
    ]) {
      await expectNotebookError(
        authorizeNotebookRequest({
          scope: "private",
          requiredScope: "operator.read",
          params: { [principalField]: MORGAN_ID },
          getAuthority: () => alex,
        }),
        "FORBIDDEN",
      );

      // Even supplying own profileId on the wire is rejected; authority comes strictly from host.
      await expectNotebookError(
        authorizeNotebookRequest({
          scope: "private",
          requiredScope: "operator.read",
          params: { [principalField]: ALEX_ID },
          getAuthority: () => alex,
        }),
        "FORBIDDEN",
      );
    }
  });

  it("resolves private notebook strictly to authenticated personProfileId", async () => {
    const alex = makeHostAuthority({
      personProfileId: ALEX_ID,
      attributionProfileId: ALEX_ID,
      scopes: ["operator.read"],
    });

    const auth = await authorizeNotebookRequest({
      scope: "private",
      requiredScope: "operator.read",
      params: { notebookId: `private:${ALEX_ID}` },
      getAuthority: () => alex,
    });

    expect(auth.scope).toBe("private");
    expect(auth.ownerProfileId).toBe(ALEX_ID);
    expect(auth.notebookKey).toBe(`private:${ALEX_ID}`);
    expect(auth.context.personProfileId).toBe(ALEX_ID);
  });

  it("rejects non-members from Team scope and admits only explicitly configured Alex and Morgan", async () => {
    const outsider = makeHostAuthority({
      personProfileId: OUTSIDER_ID,
      scopes: ["operator.read", "operator.write"],
    });

    await expectNotebookError(
      authorizeNotebookRequest({
        scope: "team",
        requiredScope: "operator.read",
        getAuthority: () => outsider,
        teamPolicy: TEST_TEAM_POLICY,
      }),
      "FORBIDDEN",
    );

    const alex = makeHostAuthority({
      personProfileId: ALEX_ID,
      scopes: ["operator.read", "operator.write"],
    });
    // Default shipped policy has no team members and fails closed.
    await expectNotebookError(
      authorizeNotebookRequest({
        scope: "team",
        requiredScope: "operator.read",
        getAuthority: () => alex,
      }),
      "FORBIDDEN",
    );

    const alexAuth = await authorizeNotebookRequest({
      scope: "team",
      requiredScope: "operator.write",
      getAuthority: () => alex,
      teamPolicy: TEST_TEAM_POLICY,
    });
    expect(alexAuth.notebookKey).toBe(TEAM_NOTEBOOK_KEY);
    expect(alexAuth.teamMember).toEqual(TEST_TEAM_MEMBERS[0]);
    expect(alexAuth.context.displayName).toBe("Alex");

    const morgan = makeHostAuthority({
      personProfileId: MORGAN_ID,
      scopes: ["operator.read"],
    });
    const morganAuth = await authorizeNotebookRequest({
      scope: "team",
      requiredScope: "operator.read",
      getAuthority: () => morgan,
      teamPolicy: TEST_TEAM_POLICY,
    });
    expect(morganAuth.teamMember).toEqual(TEST_TEAM_MEMBERS[1]);
    expect(morganAuth.context.displayName).toBe("Morgan");
  });

  it("rejects tampered display names, colors, and awareness/principal fields in params", async () => {
    const morgan = makeHostAuthority({
      personProfileId: MORGAN_ID,
      scopes: ["operator.read", "operator.write"],
    });

    for (const payload of [
      { displayName: "Alex" },
      { authorName: "Alex" },
      { userName: "Alex" },
      { color: "#ff0000" },
      { authorColor: "#ff0000" },
      { awareness: { user: { name: "Alex" } } },
      { meta: { displayName: "Spoofed" } },
      { principal: { personProfileId: ALEX_ID } },
      { scopes: ["operator.admin"] },
    ]) {
      await expectNotebookError(
        authorizeNotebookRequest({
          scope: "team",
          requiredScope: "operator.write",
          params: payload,
          getAuthority: () => morgan,
          teamPolicy: TEST_TEAM_POLICY,
        }),
        "INVALID_REQUEST",
      );
    }
  });

  it("forwards requiredGrantPluginId to host assertCurrent/revalidate and fails closed when revoked", async () => {
    let revoked = false;
    const assertCurrent = vi.fn((grantId?: string) => {
      if (grantId !== "team-access-policy") {
        throw new Error("Missing requiredGrantPluginId");
      }
      if (revoked) {
        throw new Error("Grant revoked");
      }
    });
    const revalidate = vi.fn(async (grantId?: string) => {
      assertCurrent(grantId);
    });
    const hostAuth = makeHostAuthority({
      personProfileId: ALEX_ID,
      scopes: ["operator.write"],
      requiredGrantPluginId: "team-access-policy",
      assertCurrent,
      revalidate,
    });

    const auth = await authorizeNotebookRequest({
      scope: "private",
      requiredScope: "operator.write",
      getAuthority: () => hostAuth,
    });

    expect(assertCurrent).toHaveBeenCalledWith("team-access-policy");
    expect(revalidate).toHaveBeenCalledWith("team-access-policy");

    revoked = true;
    expect(() => auth.assertCurrent()).toThrow(NotebookError);
    await expectNotebookError(auth.revalidate(), "UNAUTHORIZED");
    expect(() => auth.toStoreAuthority().assertCurrent()).toThrow(NotebookError);
  });

  it("denies disclosure and final storage admission when team membership is revoked during await", async () => {
    const activeMembers = new Map<string, TeamMemberPolicy>(
      TEST_TEAM_MEMBERS.map((member) => [member.profileId, member]),
    );
    const livePolicy: TeamMembershipGuard = {
      getMember: (profileId) => activeMembers.get(profileId),
    };

    const morgan = makeHostAuthority({
      personProfileId: MORGAN_ID,
      scopes: ["operator.read", "operator.write"],
    });

    const auth = await authorizeNotebookRequest({
      scope: "team",
      requiredScope: "operator.write",
      getAuthority: () => morgan,
      teamPolicy: livePolicy,
    });

    // Initially valid before await
    expect(() => auth.assertCurrent()).not.toThrow();
    const storeAuthority = auth.toStoreAuthority();
    expect(() => storeAuthority.assertCurrent()).not.toThrow();

    // Simulate async work during which Morgan's team membership is revoked
    await Promise.resolve();
    activeMembers.delete(MORGAN_ID);

    // Recheck after await before disclosure fails closed
    await expectNotebookError(auth.revalidate(), "FORBIDDEN");

    // Final storage admission callback rejects before commit
    expect(() => storeAuthority.assertCurrent()).toThrow(NotebookError);
    try {
      storeAuthority.assertCurrent();
    } catch (error) {
      expect((error as NotebookError).code).toBe("FORBIDDEN");
    }
  });

  it("enforces handler fence revocation and obtains fresh host authority per RPC", async () => {
    let handlerAlive = true;
    let currentAuth: GatewayRequestAuthorityV1 | undefined = makeHostAuthority({
      personProfileId: ALEX_ID,
      scopes: ["operator.read"],
    });
    const getAuthority = vi.fn(() => currentAuth);

    const first = await authorizeNotebookRequest({
      scope: "private",
      requiredScope: "operator.read",
      getAuthority,
      assertHandlerCurrent: () => {
        if (!handlerAlive) {
          throw new Error("Handler retired");
        }
      },
    });
    expect(getAuthority).toHaveBeenCalledTimes(1);

    handlerAlive = false;
    expect(() => first.assertCurrent()).toThrow(NotebookError);
    expect(() => first.toStoreAuthority().assertCurrent()).toThrow(NotebookError);

    // Next RPC fetches fresh host authority (no stale cached authority)
    currentAuth = undefined;
    await expectNotebookError(
      authorizeNotebookRequest({
        scope: "private",
        requiredScope: "operator.read",
        getAuthority,
      }),
      "UNAUTHORIZED",
    );
    expect(getAuthority).toHaveBeenCalledTimes(2);
  });

  it("creates static team membership guard from explicit policy without default members or auto-admitting others", () => {
    expect(DEFAULT_TEAM_MEMBERS).toEqual([]);
    const defaultGuard = createStaticTeamMembershipGuard();
    expect(defaultGuard.getMember(ALEX_ID)).toBeUndefined();
    expect(defaultGuard.getMember(MORGAN_ID)).toBeUndefined();
    expect(defaultGuard.getMember(OUTSIDER_ID)).toBeUndefined();

    const guard = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    expect(guard.getMember(ALEX_ID)?.displayName).toBe("Alex");
    expect(guard.getMember(MORGAN_ID)?.displayName).toBe("Morgan");
    expect(guard.getMember(OUTSIDER_ID)).toBeUndefined();
  });
});
