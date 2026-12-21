import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import {
  authorizeNotebookRequest,
  createStaticTeamMembershipGuard,
  type NotebookAuthority,
  type TeamMembershipGuard,
} from "../src/server/authority.js";
import { createTeamPresenceService } from "../src/server/presence.js";
import { createTeamAwarenessAdapter } from "../src/shared/presence-awareness.js";
import {
NotebookError,
  TEAM_PRESENCE_LEASE_TTL_MS,
  TEAM_TEXT_ROOT_NAME,
  parseTeamPresenceHeartbeatParams,
  type TeamMemberPolicy,
} from "../src/shared/protocol.js";
import {
  TEST_ALEX_PROFILE_ID,
  TEST_MORGAN_PROFILE_ID,
  TEST_TEAM_MEMBERS,
} from "./helpers/team-fixtures.js";

const ALEX_ID = TEST_ALEX_PROFILE_ID;
const MORGAN_ID = TEST_MORGAN_PROFILE_ID;

async function makeTeamAuth(
  personProfileId: string,
  options?: {
    scopes?: readonly string[];
    requiredScope?: "operator.read" | "operator.write";
    teamPolicy?: TeamMembershipGuard;
  },
): Promise<NotebookAuthority> {
  return authorizeNotebookRequest({
    scope: "team",
    requiredScope: options?.requiredScope ?? "operator.write",
    ...(options?.teamPolicy !== undefined ? { teamPolicy: options.teamPolicy } : {}),
    getAuthority: () => ({
      personProfileId,
      scopes: options?.scopes ?? ["operator.read", "operator.write"],
      assertCurrent: vi.fn(),
      revalidate: vi.fn(async () => undefined),
    }),
  });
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
    const err = error as NotebookError;
    expect(err.code).toBe(code);
    return err;
  }
}

function encodeSelection(doc: Y.Doc, anchorIndex: number, headIndex: number) {
  const ytext = doc.getText(TEAM_TEXT_ROOT_NAME);
  const anchor = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(ytext, anchorIndex));
  const head = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(ytext, headIndex));
  return {
    anchorBase64: Buffer.from(anchor).toString("base64"),
    headBase64: Buffer.from(head).toString("base64"),
  };
}

describe("server/presence lease protocol and binding-compatible awareness adapter", () => {
  it("rejects forged lease, name, color, and awareness IDs, arbitrary removal, wrong epoch, and stale ordering", async () => {
    let nowMs = 1_700_000_000_000;
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const presence = createTeamPresenceService({ teamPolicy, now: () => nowMs });

    // Wire parser rejects forged name/color/awarenessClientId fields
    for (const forged of [
      { epoch: 1, editorId: "ed-1", leaseSeq: 1, displayName: "Alex" },
      { epoch: 1, editorId: "ed-1", leaseSeq: 1, color: "#ff0000" },
      { epoch: 1, editorId: "ed-1", leaseSeq: 1, awarenessClientId: 42 },
      { epoch: 1, editorId: "ed-1", leaseSeq: 1, awareness: { clientID: 42 } },
    ]) {
      expect(() => parseTeamPresenceHeartbeatParams(forged)).toThrow(NotebookError);
    }

    const alexAuth = await makeTeamAuth(ALEX_ID, { teamPolicy });
    const morganAuth = await makeTeamAuth(MORGAN_ID, { teamPolicy });

    const doc = new Y.Doc();
    doc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "Hello Team Notebook");

    // Alex acquires a server-issued lease
    const alexBeat1 = await presence.heartbeat(
      alexAuth,
      {
        epoch: 1,
        editorId: "alex-tab-1",
        leaseSeq: 1,
        selection: encodeSelection(doc, 0, 5),
      },
      1,
    );
    expect(alexBeat1.leaseId.length).toBeGreaterThan(8);
    expect(alexBeat1.lease.displayName).toBe("Alex");
    expect(alexBeat1.lease.color).toBe("#2563eb");
    expect(alexBeat1.lease.awarenessClientId).toBeGreaterThan(0);

    // Public presence snapshot must NOT leak Alex's secret leaseId to Morgan
    const morganList = await presence.listAuthorized(morganAuth, 1);
    expect(morganList).toHaveLength(1);
    expect(morganList[0]!.displayName).toBe("Alex");
    expect(morganList[0]!.isSelf).toBe(false);
    expect("leaseId" in morganList[0]!).toBe(false);

    // Morgan cannot hijack Alex's leaseId on heartbeat or remove it via leave!
    await expectNotebookError(
      presence.heartbeat(
        morganAuth,
        {
          epoch: 1,
          editorId: "alex-tab-1",
          leaseId: alexBeat1.leaseId,
          leaseSeq: 2,
          selection: null,
        },
        1,
      ),
      "FORBIDDEN",
    );
    await expectNotebookError(
      presence.leave(
        morganAuth,
        {
          epoch: 1,
          editorId: "alex-tab-1",
          leaseId: alexBeat1.leaseId,
        },
        1,
      ),
      "FORBIDDEN",
    );

    // Forged unknown leaseId rejected with LEASE_INVALID
    await expectNotebookError(
      presence.heartbeat(
        alexAuth,
        {
          epoch: 1,
          editorId: "alex-tab-1",
          leaseId: "forged-lease-id-999",
          leaseSeq: 2,
          selection: null,
        },
        1,
      ),
      "LEASE_INVALID",
    );

    // Wrong epoch rejected with EPOCH_MISMATCH
    await expectNotebookError(
      presence.heartbeat(
        alexAuth,
        {
          epoch: 2,
          editorId: "alex-tab-1",
          leaseId: alexBeat1.leaseId,
          leaseSeq: 2,
          selection: null,
        },
        1,
      ),
      "EPOCH_MISMATCH",
    );

    // Monotonic leaseSeq: advance to 3, then reject stale 2 without regressing selection!
    nowMs += 1_000;
    const selAt3 = encodeSelection(doc, 6, 13);
    const alexBeat3 = await presence.heartbeat(
      alexAuth,
      {
        epoch: 1,
        editorId: "alex-tab-1",
        leaseId: alexBeat1.leaseId,
        leaseSeq: 3,
        selection: selAt3,
      },
      1,
    );
    expect(alexBeat3.lease.leaseSeq).toBe(3);

    await expectNotebookError(
      presence.heartbeat(
        alexAuth,
        {
          epoch: 1,
          editorId: "alex-tab-1",
          leaseId: alexBeat1.leaseId,
          leaseSeq: 2,
          selection: encodeSelection(doc, 0, 1),
        },
        1,
      ),
      "SEQUENCE_CONFLICT",
    );
    const afterStale = await presence.listAuthorized(morganAuth, 1);
    expect(afterStale[0]!.leaseSeq).toBe(3);
    expect(afterStale[0]!.selection).toEqual(selAt3);

    // Two tabs for Alex get distinct instances with the same verified name
    const alexTab2 = await presence.heartbeat(
      alexAuth,
      {
        epoch: 1,
        editorId: "alex-tab-2",
        leaseSeq: 1,
        selection: null,
      },
      1,
    );
    expect(alexTab2.lease.awarenessClientId).not.toBe(alexBeat1.lease.awarenessClientId);
    expect(alexTab2.lease.displayName).toBe("Alex");
    expect((await presence.listAuthorized(morganAuth, 1)).length).toBe(2);
  });

  it("clears presence on leave, disconnect signal, membership revocation, 30s expiry, and restart", async () => {
    let nowMs = 1_700_000_000_000;
    const activeMembers = new Map<string, TeamMemberPolicy>(
      TEST_TEAM_MEMBERS.map((m) => [m.profileId, m]),
    );
    const livePolicy: TeamMembershipGuard = {
      getMember: (id) => activeMembers.get(id),
    };
    const presence = createTeamPresenceService({ teamPolicy: livePolicy, now: () => nowMs });

    const alexAuth = await makeTeamAuth(ALEX_ID, { teamPolicy: livePolicy });
    const morganAuth = await makeTeamAuth(MORGAN_ID, { teamPolicy: livePolicy });

    // 1. Disconnect cleanup via host connectionSignal
    const abortController = new AbortController();
    const morganTab1 = await presence.heartbeat(
      morganAuth,
      { epoch: 1, editorId: "morgan-conn-1", leaseSeq: 1, selection: null },
      1,
      { connectionSignal: abortController.signal, connId: "conn-morgan-1" },
    );
    expect((await presence.listAuthorized(alexAuth, 1)).some((p) => p.displayName === "Morgan")).toBe(true);

    abortController.abort();
    expect((await presence.listAuthorized(alexAuth, 1)).some((p) => p.displayName === "Morgan")).toBe(false);

    // 2. Explicit leave
    const morganTab2 = await presence.heartbeat(
      morganAuth,
      { epoch: 1, editorId: "morgan-leave-1", leaseSeq: 1, selection: null },
      1,
    );
    expect(morganTab2.leaseId).not.toBe(morganTab1.leaseId);
    const left = await presence.leave(
      morganAuth,
      { epoch: 1, editorId: "morgan-leave-1", leaseId: morganTab2.leaseId },
      1,
    );
    expect(left.removed).toBe(true);
    expect((await presence.listAuthorized(alexAuth, 1)).some((p) => p.displayName === "Morgan")).toBe(false);

    // 3. Membership revocation purges Morgan's live presence immediately from Alex's view
    await presence.heartbeat(
      morganAuth,
      { epoch: 1, editorId: "morgan-revoked", leaseSeq: 1, selection: null },
      1,
    );
    expect((await presence.listAuthorized(alexAuth, 1)).some((p) => p.displayName === "Morgan")).toBe(true);
    activeMembers.delete(MORGAN_ID);
    expect((await presence.listAuthorized(alexAuth, 1)).some((p) => p.displayName === "Morgan")).toBe(false);

    // 4. 30s TTL expiry
    await presence.heartbeat(
      alexAuth,
      { epoch: 1, editorId: "alex-ttl", leaseSeq: 1, selection: null },
      1,
    );
    expect((await presence.listAuthorized(alexAuth, 1)).length).toBe(1);
    nowMs += TEAM_PRESENCE_LEASE_TTL_MS + 1;
    expect((await presence.listAuthorized(alexAuth, 1)).length).toBe(0);

    // 5. Server restart creates a fresh presence service with zero stale presence
    const restartedPresence = createTeamPresenceService({ teamPolicy: livePolicy, now: () => nowMs });
    expect((await restartedPresence.listAuthorized(alexAuth, 1)).length).toBe(0);
  });

  it("projects sanitized relative-position anchors to y-protocols Awareness, hides unresolvable or wrong-epoch anchors, and resolves after sync", async () => {
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const presence = createTeamPresenceService({ teamPolicy });
    const alexAuth = await makeTeamAuth(ALEX_ID, { teamPolicy });
    const morganAuth = await makeTeamAuth(MORGAN_ID, { teamPolicy });

    const alexDoc = new Y.Doc();
    const morganDoc = new Y.Doc();
    const alexText = alexDoc.getText(TEAM_TEXT_ROOT_NAME);
    const morganText = morganDoc.getText(TEAM_TEXT_ROOT_NAME);

    // Alex types ahead of Morgan (Morgan has not synced yet!)
    alexText.insert(0, "Ahead-of-sync text");
    const aheadUpdate = Y.encodeStateAsUpdate(alexDoc);

    await presence.heartbeat(
      alexAuth,
      {
        epoch: 1,
        editorId: "alex-ed",
        leaseSeq: 1,
        selection: encodeSelection(alexDoc, 6, 13),
      },
      1,
    );

    const morganEntries = await presence.listAuthorized(morganAuth, 1);
    const morganAwareness = new Awareness(morganDoc);
    const adapter = createTeamAwarenessAdapter(morganAwareness);

    // Before Morgan receives Alex's update, anchor is UNRESOLVABLE -> must hide cursor, never guess index 0!
    const beforeSync = adapter.syncFromServer({
      doc: morganDoc,
      ytext: morganText,
      localEpoch: 1,
      entries: morganEntries,
    });
    expect(beforeSync.unresolvedClientIds).toHaveLength(1);
    const stateBefore = morganAwareness.getStates().get(morganEntries[0]!.awarenessClientId) as
      | { user?: { name: string }; cursor?: unknown }
      | undefined;
    expect(stateBefore?.cursor).toBeUndefined();

    // Wrong epoch entries must be ignored/removed entirely
    const wrongEpochSync = adapter.syncFromServer({
      doc: morganDoc,
      ytext: morganText,
      localEpoch: 2,
      entries: morganEntries,
    });
    expect(wrongEpochSync.appliedClientIds).toHaveLength(0);
    expect(morganAwareness.getStates().has(morganEntries[0]!.awarenessClientId)).toBe(false);

    // Now Morgan applies Alex's doc update -> anchor resolves cleanly onto morganText!
    Y.applyUpdate(morganDoc, aheadUpdate, "remote");
    const afterSync = adapter.syncFromServer({
      doc: morganDoc,
      ytext: morganText,
      localEpoch: 1,
      entries: morganEntries,
    });
    expect(afterSync.appliedClientIds).toEqual([morganEntries[0]!.awarenessClientId]);
    expect(afterSync.unresolvedClientIds).toHaveLength(0);
    const stateAfter = morganAwareness.getStates().get(morganEntries[0]!.awarenessClientId) as {
      user: { name: string; color: string };
      cursor: { anchor: Y.RelativePosition; head: Y.RelativePosition };
    };
    expect(stateAfter.user.name).toBe("Alex");
    expect(stateAfter.user.color).toBe("#2563eb");
    const absAnchor = Y.createAbsolutePositionFromRelativePosition(stateAfter.cursor.anchor, morganDoc);
    const absHead = Y.createAbsolutePositionFromRelativePosition(stateAfter.cursor.head, morganDoc);
    expect(morganText.toString().slice(absAnchor!.index, absHead!.index)).toBe("of-sync");

    // clearRemote removes remote awareness immediately
    adapter.clearRemote();
    expect(morganAwareness.getStates().has(morganEntries[0]!.awarenessClientId)).toBe(false);
    adapter.destroy();
    morganAwareness.destroy();
  });

  it("rejects malformed/disallowed-root anchors and enforces per-user active presence instance caps", async () => {
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const presence = createTeamPresenceService({
      teamPolicy,
      maxInstancesPerUser: 2,
      maxTotalInstances: 4,
    });
    const alexAuth = await makeTeamAuth(ALEX_ID, { teamPolicy });

    // Malformed RelativePosition bytes rejected
    await expectNotebookError(
      presence.heartbeat(
        alexAuth,
        {
          epoch: 1,
          editorId: "ed-bad-anchor",
          leaseSeq: 1,
          selection: {
            anchorBase64: Buffer.from([0xff, 0xff, 0xff]).toString("base64"),
            headBase64: Buffer.from([0xff, 0xff, 0xff]).toString("base64"),
          },
        },
        1,
      ),
      "INVALID_REQUEST",
    );

    // Anchor targeting a disallowed root name rejected
    const otherRootDoc = new Y.Doc();
    const otherAnchor = Y.encodeRelativePosition(
      Y.createRelativePositionFromTypeIndex(otherRootDoc.getText("other-root"), 0),
    );
    await expectNotebookError(
      presence.heartbeat(
        alexAuth,
        {
          epoch: 1,
          editorId: "ed-other-root",
          leaseSeq: 1,
          selection: {
            anchorBase64: Buffer.from(otherAnchor).toString("base64"),
            headBase64: Buffer.from(otherAnchor).toString("base64"),
          },
        },
        1,
      ),
      "INVALID_REQUEST",
    );

    // Per-user instance cap (2) enforced cleanly
    await presence.heartbeat(alexAuth, { epoch: 1, editorId: "tab-1", leaseSeq: 1 }, 1);
    await presence.heartbeat(alexAuth, { epoch: 1, editorId: "tab-2", leaseSeq: 1 }, 1);
    await expectNotebookError(
      presence.heartbeat(alexAuth, { epoch: 1, editorId: "tab-3", leaseSeq: 1 }, 1),
      "BUDGET_EXCEEDED",
    );
  });
});
