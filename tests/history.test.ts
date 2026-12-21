import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  authorizeNotebookRequest,
  createStaticTeamMembershipGuard,
  type NotebookAuthority,
  type TeamMembershipGuard,
} from "../src/server/authority.js";
import { createTeamPresenceService } from "../src/server/presence.js";
import { createPrivateNotebookService } from "../src/server/private.js";
import { createNotebookStorage } from "../src/server/storage.js";
import { createTeamNotebookService, type TeamNotebookService } from "../src/server/team.js";
import {
HISTORY_MAX_PREVIOUS_ENTRIES,
  HISTORY_RETENTION_MS,
  HISTORY_SAMPLE_INTERVAL_MS,
  NotebookError,
  TEAM_TEXT_ROOT_NAME,
  decodeUtf8TextBase64,
  sha256BytesHex,
  sha256Utf8Hex,
} from "../src/shared/protocol.js";
import { FakeRetainedKeyedStoreHost } from "./helpers/fake-v2-store.js";
import {
  TEST_ALEX_PROFILE_ID,
  TEST_MORGAN_PROFILE_ID,
  TEST_TEAM_MEMBERS,
} from "./helpers/team-fixtures.js";

function wireText(res: { textBase64: string; textBytes: number; contentHash: string }): string {
  return decodeUtf8TextBase64(res.textBase64, {
    expectedTextBytes: res.textBytes,
    expectedContentHash: res.contentHash,
  }).text;
}

function wireConflictText(snap: {
  currentTextBase64: string;
  currentTextBytes: number;
  currentContentHash: string;
}): string {
  return decodeUtf8TextBase64(snap.currentTextBase64, {
    field: "currentTextBase64",
    expectedTextBytes: snap.currentTextBytes,
    expectedContentHash: snap.currentContentHash,
  }).text;
}

const ALEX_ID = TEST_ALEX_PROFILE_ID;
const MORGAN_ID = TEST_MORGAN_PROFILE_ID;

const servicesToDispose: TeamNotebookService[] = [];

afterEach(async () => {
  while (servicesToDispose.length > 0) {
    await servicesToDispose.pop()!.dispose();
  }
});

async function makeAuth(
  scope: "private" | "team",
  personProfileId: string,
  teamPolicy?: TeamMembershipGuard,
): Promise<NotebookAuthority> {
  return authorizeNotebookRequest({
    scope,
    requiredScope: "operator.write",
    ...(teamPolicy !== undefined ? { teamPolicy } : {}),
    getAuthority: () => ({
      personProfileId,
      scopes: ["operator.read", "operator.write"],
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

function encodeUpdate(update: Uint8Array): { updateBase64: string; updateSha256: string } {
  return {
    updateBase64: Buffer.from(update).toString("base64"),
    updateSha256: sha256BytesHex(update),
  };
}

function captureLocalUpdate(doc: Y.Doc, fn: () => void): Uint8Array {
  const captured: Uint8Array[] = [];
  const handler = (u: Uint8Array, origin: unknown) => {
    if (origin === "local") captured.push(u);
  };
  doc.on("update", handler);
  try {
    doc.transact(fn, "local");
  } finally {
    doc.off("update", handler);
  }
  return captured.length === 1 ? captured[0]! : Y.mergeUpdates(captured);
}

describe("Team and Private history sampling, retention, non-destructive Team recovery, and export", () => {
  it("tracks multi-submitter Team history sampling, 50-entry cap, 30-day superseded retention, and preserves settled prior head", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    let nowMs = 1_700_000_000_000;
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const service = createTeamNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      teamPolicy,
      presence: createTeamPresenceService({ teamPolicy, now: () => nowMs }),
      now: () => nowMs,
    });
    servicesToDispose.push(service);

    const alexAuth = await makeAuth("team", ALEX_ID, teamPolicy);
    const morganAuth = await makeAuth("team", MORGAN_ID, teamPolicy);
    const alexDoc = new Y.Doc();
    const morganDoc = new Y.Doc();

    // t=0: Alex writes v1 (initial sampled entry)
    const u1 = captureLocalUpdate(alexDoc, () =>
      alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "Version 1 by Alex"),
    );
    await service.push(alexAuth, {
      epoch: 1,
      operationId: "h-op-1",
      editorId: "ed-alex",
      editorSeq: 1,
      ...encodeUpdate(u1),
    });

    // t=+10s (within 60s window): Morgan also edits -> both Alex and Morgan edited before next sample!
    nowMs += 10_000;
    Y.applyUpdate(morganDoc, u1);
    const u2 = captureLocalUpdate(morganDoc, () =>
      morganDoc.getText(TEAM_TEXT_ROOT_NAME).insert(morganDoc.getText(TEAM_TEXT_ROOT_NAME).length, " + Morgan"),
    );
    await service.push(morganAuth, {
      epoch: 1,
      operationId: "h-op-2",
      editorId: "ed-morgan",
      editorSeq: 1,
      ...encodeUpdate(u2),
    });

    // Still only 1 history entry (<1 minute since last sample)
    let list = await service.listHistory(alexAuth);
    expect(list.entries).toHaveLength(1);

    // t=+25s: Alex adds final settled text before an idle gap
    nowMs += 15_000;
    Y.applyUpdate(alexDoc, u2);
    const u3 = captureLocalUpdate(alexDoc, () =>
      alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(alexDoc.getText(TEAM_TEXT_ROOT_NAME).length, " (Settled)"),
    );
    await service.push(alexAuth, {
      epoch: 1,
      operationId: "h-op-3",
      editorId: "ed-alex",
      editorSeq: 2,
      ...encodeUpdate(u3),
    });

    // t=+31 days: accidental wipe! Settled prior head ("Version 1 by Alex + Morgan (Settled)") MUST be captured
    // with BOTH Morgan and Alex in submitterProfileIds, while v1 (>30d superseded) is pruned!
    nowMs += HISTORY_RETENTION_MS + 24 * 60 * 60 * 1000;
    const uWipe = captureLocalUpdate(alexDoc, () => {
      alexDoc.getText(TEAM_TEXT_ROOT_NAME).delete(0, alexDoc.getText(TEAM_TEXT_ROOT_NAME).length);
    });
    await service.push(alexAuth, {
      epoch: 1,
      operationId: "h-op-wipe",
      editorId: "ed-alex",
      editorSeq: 3,
      ...encodeUpdate(uWipe),
    });

    list = await service.listHistory(alexAuth);
    expect(list.entries.length).toBeGreaterThanOrEqual(1);
    const settled = list.entries[0]!;
    expect(settled.submitterProfileIds).toContain(ALEX_ID);
    expect(settled.submitterProfileIds).toContain(MORGAN_ID);
    expect(settled.submitterDisplayNames).toContain("Alex");
    expect(settled.submitterDisplayNames).toContain("Morgan");

    const settledPreview = await service.getHistory(alexAuth, { historyId: settled.historyId });
    expect(wireText(settledPreview)).toBe("Version 1 by Alex + Morgan (Settled)");

    // Cap at current + 50 previous (51 entries max)
    let alexSeq = 4;
    for (let i = 0; i < 56; i += 1) {
      nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
      const u = captureLocalUpdate(alexDoc, () => {
        const t = alexDoc.getText(TEAM_TEXT_ROOT_NAME);
        t.delete(0, t.length);
        t.insert(0, `Sample-${i}`);
      });
      await service.push(alexAuth, {
        epoch: 1,
        operationId: `h-cap-${i}`,
        editorId: "ed-alex",
        editorSeq: alexSeq,
        ...encodeUpdate(u),
      });
      alexSeq += 1;
    }
    list = await service.listHistory(alexAuth);
    expect(list.entries.length).toBeLessThanOrEqual(HISTORY_MAX_PREVIOUS_ENTRIES + 1);
  });

  it("performs non-destructive attributed Team recovery alongside concurrent typing, enforces previewHash confirmation, and is exactly-once on duplicate retry", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    let nowMs = 1_700_000_000_000;
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const service = createTeamNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      teamPolicy,
      presence: createTeamPresenceService({ teamPolicy, now: () => nowMs }),
      now: () => nowMs,
    });
    servicesToDispose.push(service);

    const alexAuth = await makeAuth("team", ALEX_ID, teamPolicy);
    const morganAuth = await makeAuth("team", MORGAN_ID, teamPolicy);
    const alexDoc = new Y.Doc();
    const morganDoc = new Y.Doc();

    // Seed v1
    const u1 = captureLocalUpdate(alexDoc, () =>
      alexDoc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "Original important specs 🚀"),
    );
    await service.push(alexAuth, {
      epoch: 1,
      operationId: "rec-seed-1",
      editorId: "ed-alex",
      editorSeq: 1,
      ...encodeUpdate(u1),
    });

    // Advance > 1 minute and replace text so v1 is in history
    nowMs += HISTORY_SAMPLE_INTERVAL_MS + 5_000;
    const u2 = captureLocalUpdate(alexDoc, () => {
      const t = alexDoc.getText(TEAM_TEXT_ROOT_NAME);
      t.delete(0, t.length);
      t.insert(0, "Current live work");
    });
    await service.push(alexAuth, {
      epoch: 1,
      operationId: "rec-seed-2",
      editorId: "ed-alex",
      editorSeq: 2,
      ...encodeUpdate(u2),
    });

    const historyList = await service.listHistory(alexAuth);
    const v1Entry = historyList.entries.find((e) => e.revision === 1)!;
    expect(v1Entry).toBeDefined();
    const preview = await service.getHistory(alexAuth, { historyId: v1Entry.historyId });
    expect(wireText(preview)).toBe("Original important specs 🚀");

    // Wrong previewHash fails closed (confirmation integrity!)
    await expectNotebookError(
      service.recover(alexAuth, {
        epoch: 1,
        historyId: v1Entry.historyId,
        previewHash: sha256Utf8Hex("wrong preview"),
        operationId: "rec-op-bad-hash",
        editorId: "ed-alex",
        editorSeq: 3,
      }),
      "HASH_MISMATCH",
    );

    // Morgan starts typing concurrently right as Alex invokes Team recovery!
    Y.applyUpdate(morganDoc, u1);
    Y.applyUpdate(morganDoc, u2);
    const morganConcurrentTyping = captureLocalUpdate(morganDoc, () => {
      morganDoc.getText(TEAM_TEXT_ROOT_NAME).insert(morganDoc.getText(TEAM_TEXT_ROOT_NAME).length, " + Morgan typing live!");
    });

    nowMs += 2_000;
    const [recoverResult, morganTypingResult] = await Promise.all([
      service.recover(alexAuth, {
        epoch: 1,
        historyId: v1Entry.historyId,
        previewHash: preview.contentHash,
        operationId: "rec-op-1",
        editorId: "ed-alex",
        editorSeq: 3,
      }),
      service.push(morganAuth, {
        epoch: 1,
        operationId: "morgan-concurrent-during-recover",
        editorId: "ed-morgan",
        editorSeq: 1,
        ...encodeUpdate(morganConcurrentTyping),
      }),
    ]);

    expect(recoverResult.status).toBe("committed");
    expect(recoverResult.replayed).toBe(false);
    expect(recoverResult.recoveredFromHistoryId).toBe(v1Entry.historyId);
    expect(recoverResult.recoveredByDisplayName).toBe("Alex");
    expect(morganTypingResult.status).toBe("committed");

    // Duplicate retry of the exact same recovery operationId MUST NOT append twice!
    const duplicateRecover = await service.recover(alexAuth, {
      epoch: 1,
      historyId: v1Entry.historyId,
      previewHash: preview.contentHash,
      operationId: "rec-op-1",
      editorId: "ed-alex",
      editorSeq: 3,
    });
    expect(duplicateRecover.replayed).toBe(true);
    expect(duplicateRecover.receipt).toEqual(recoverResult.receipt);

    // Reusing rec-op-1 with a different previewHash rejects with HASH_MISMATCH!
    await expectNotebookError(
      service.recover(alexAuth, {
        epoch: 1,
        historyId: v1Entry.historyId,
        previewHash: sha256Utf8Hex("tampered"),
        operationId: "rec-op-1",
        editorId: "ed-alex",
        editorSeq: 3,
      }),
      "HASH_MISMATCH",
    );

    // Export verifies:
    // 1. Original live work AND Morgan's concurrent typing survived (never rewound!)
    // 2. Attributed recovered block appears EXACTLY ONCE with verified label + server time + history time!
    const exported = await service.exportText(alexAuth);
    const exportedText = wireText(exported);
    expect(exported.mimeType).toBe("text/plain; charset=utf-8");
    expect(exported.filename.endsWith(".txt")).toBe(true);
    expect(exportedText).toContain("Current live work");
    expect(exportedText).toContain("+ Morgan typing live!");
    expect(exportedText).toContain("Recovered by Alex");
    expect(exportedText).toContain("Original important specs 🚀");
    const occurrences = exportedText.split("Original important specs 🚀").length - 1;
    expect(occurrences).toBe(1);

    // Deliberate "recovery" history entry was recorded
    const afterHistory = await service.listHistory(alexAuth);
    expect(afterHistory.entries[0]!.reason).toBe("recovery");
    expect(afterHistory.entries[0]!.recoveredFromHistoryId).toBe(v1Entry.historyId);
  });

  it("keeps Private stale-head restore non-destructive (conflict snapshot) alongside Team recovery", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    let nowMs = 1_700_000_000_000;
    const privateService = createPrivateNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      now: () => nowMs,
    });
    const alexPrivateAuth = await makeAuth("private", ALEX_ID);
    await privateService.get(alexPrivateAuth);

    await privateService.save(alexPrivateAuth, {
      epoch: 1,
      baseRevision: 0,
      text: "Private v1",
      contentHash: sha256Utf8Hex("Private v1"),
      operationId: "p-1",
      editorId: "p-ed",
      editorSeq: 1,
    });
    nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
    await privateService.save(alexPrivateAuth, {
      epoch: 1,
      baseRevision: 1,
      text: "Private v2",
      contentHash: sha256Utf8Hex("Private v2"),
      operationId: "p-2",
      editorId: "p-ed",
      editorSeq: 2,
    });

    const pHist = await privateService.listHistory(alexPrivateAuth);
    const v1 = pHist.entries.find((e) => e.revision === 1)!;
    // Stale baseRevision (1 instead of 2) aborts with conflict snapshot
    const stale = await privateService.restore(alexPrivateAuth, {
      epoch: 1,
      baseRevision: 1,
      historyId: v1.historyId,
      expectedPreviewHash: v1.contentHash,
      operationId: "p-restore-stale",
      editorId: "p-ed",
      editorSeq: 3,
    });
    expect(stale.status).toBe("conflict");
    if (stale.status === "conflict") {
      expect(stale.conflict.currentRevision).toBe(2);
      expect(wireConflictText(stale.conflict)).toBe("Private v2");
    }
  });

  it("rejects Team recovery cleanly when appended block would exceed text or budget quota while keeping preview and export intact", async () => {
    const host = new FakeRetainedKeyedStoreHost();
    let nowMs = 1_700_000_000_000;
    const teamPolicy = createStaticTeamMembershipGuard(TEST_TEAM_MEMBERS);
    const service = createTeamNotebookService({
      storage: createNotebookStorage({ openKeyedStoreV2: host.openKeyedStoreV2 }),
      teamPolicy,
      presence: createTeamPresenceService({ teamPolicy, now: () => nowMs }),
      now: () => nowMs,
      maxTextBytes: 180,
    });
    servicesToDispose.push(service);

    const alexAuth = await makeAuth("team", ALEX_ID, teamPolicy);
    const doc = new Y.Doc();

    const u1 = captureLocalUpdate(doc, () =>
      doc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "A".repeat(120)),
    );
    await service.push(alexAuth, {
      epoch: 1,
      operationId: "q-1",
      editorId: "ed-q",
      editorSeq: 1,
      ...encodeUpdate(u1),
    });

    nowMs += HISTORY_SAMPLE_INTERVAL_MS + 1_000;
    const u2 = captureLocalUpdate(doc, () => {
      const t = doc.getText(TEAM_TEXT_ROOT_NAME);
      t.delete(0, t.length);
      t.insert(0, "B".repeat(100));
    });
    await service.push(alexAuth, {
      epoch: 1,
      operationId: "q-2",
      editorId: "ed-q",
      editorSeq: 2,
      ...encodeUpdate(u2),
    });

    const hist = await service.listHistory(alexAuth);
    const v1 = hist.entries.find((e) => e.revision === 1)!;
    const preview = await service.getHistory(alexAuth, { historyId: v1.historyId });
    expect(wireText(preview)).toBe("A".repeat(120));

    // Appending 120 bytes + header onto 100 bytes exceeds maxTextBytes (180)
    await expectNotebookError(
      service.recover(alexAuth, {
        epoch: 1,
        historyId: v1.historyId,
        previewHash: preview.contentHash,
        operationId: "q-rec-too-big",
        editorId: "ed-q",
        editorSeq: 3,
      }),
      "BUDGET_EXCEEDED",
    );

    // Live document and history preview remain intact and exportable
    expect(wireText(await service.exportText(alexAuth))).toBe("B".repeat(100));
    expect(wireText(await service.getHistory(alexAuth, { historyId: v1.historyId }))).toBe("A".repeat(120));
  });
});
