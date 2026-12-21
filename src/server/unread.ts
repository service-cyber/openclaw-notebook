import {
  DEFAULT_PAGE_ID,
  INITIAL_NOTEBOOK_EPOCH,
  NotebookError,
  TEAM_NOTEBOOK_KEY,
  isValidPageId,
  type UnreadConfigureParams,
  type UnreadSeenParams,
  type UnreadStatusParams,
  type UnreadStatusResult,
} from "../shared/protocol.js";
import type { NotebookAuthority, TeamMembershipGuard } from "./authority.js";
import type { NotebookPagesService } from "./pages.js";
import type {
  NotebookPageIndex,
  NotebookStorage,
  TeamNotebookManifest,
  TeamUnreadPersonRecord,
  TeamUnreadRolloutBaselineEntry,
  TeamUnreadRolloutBaselineRecord,
  UnreadPageSeenCursor,
} from "./storage.js";

const MAX_UNREAD_CAS_ATTEMPTS = 6;

export type TeamUnreadServiceOptions = {
  storage: NotebookStorage;
  teamPolicy: TeamMembershipGuard;
  pages: NotebookPagesService;
  now?: () => number;
};

export interface TeamUnreadService {
  status(authority: NotebookAuthority, params?: UnreadStatusParams): Promise<UnreadStatusResult>;
  seen(authority: NotebookAuthority, params: UnreadSeenParams): Promise<UnreadStatusResult>;
  configure(
    authority: NotebookAuthority,
    params: UnreadConfigureParams,
  ): Promise<UnreadStatusResult>;
}

function assertTeamUnreadAuthority(
  authority: NotebookAuthority,
  teamPolicy: TeamMembershipGuard,
): void {
  if (authority.scope !== "team" || authority.rootNotebookKey !== TEAM_NOTEBOOK_KEY) {
    throw new NotebookError("FORBIDDEN", "Team notebook authority is required");
  }
  authority.assertCurrent();
  const member = teamPolicy.getMember(authority.context.personProfileId);
  if (!member || member.profileId !== authority.context.personProfileId) {
    throw new NotebookError("FORBIDDEN", "Active Team notebook membership is required");
  }
}

function isValidSeenCursor(value: unknown): value is UnreadPageSeenCursor {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r.epoch === "number" &&
    Number.isSafeInteger(r.epoch) &&
    r.epoch >= 1 &&
    typeof r.sequence === "number" &&
    Number.isSafeInteger(r.sequence) &&
    r.sequence >= 0 &&
    typeof r.updatedAtMs === "number"
  );
}

function validatePersonRecord(
  record: TeamUnreadPersonRecord | undefined,
  authority: NotebookAuthority,
): TeamUnreadPersonRecord | undefined {
  if (record === undefined) {
    return undefined;
  }
  if (
    record.schemaVersion !== 1 ||
    record.rootNotebookKey !== authority.rootNotebookKey ||
    record.personProfileId !== authority.context.personProfileId ||
    (record.notificationsEnabled !== undefined && typeof record.notificationsEnabled !== "boolean") ||
    typeof record.seenByPageId !== "object" ||
    record.seenByPageId === null ||
    Array.isArray(record.seenByPageId) ||
    typeof record.updatedAtMs !== "number"
  ) {
    throw new NotebookError("STORAGE_CORRUPT", "Stored Team unread person record is corrupt");
  }
  for (const [pageId, cursor] of Object.entries(record.seenByPageId)) {
    if (!isValidPageId(pageId) || !isValidSeenCursor(cursor)) {
      throw new NotebookError("STORAGE_CORRUPT", "Stored Team unread seen cursor is corrupt");
    }
  }
  return record;
}

function validateRolloutBaseline(
  baseline: TeamUnreadRolloutBaselineRecord | undefined,
  authority: NotebookAuthority,
): TeamUnreadRolloutBaselineRecord | undefined {
  if (baseline === undefined) {
    return undefined;
  }
  if (
    baseline.schemaVersion !== 1 ||
    baseline.rootNotebookKey !== authority.rootNotebookKey ||
    typeof baseline.establishedAtMs !== "number" ||
    typeof baseline.pageBaselines !== "object" ||
    baseline.pageBaselines === null ||
    Array.isArray(baseline.pageBaselines)
  ) {
    throw new NotebookError("STORAGE_CORRUPT", "Stored Team unread rollout baseline is corrupt");
  }
  for (const [pageId, entry] of Object.entries(baseline.pageBaselines)) {
    if (
      !isValidPageId(pageId) ||
      typeof entry !== "object" ||
      entry === null ||
      !Number.isSafeInteger(entry.epoch) ||
      entry.epoch < 1 ||
      !Number.isSafeInteger(entry.baselineSeq) ||
      entry.baselineSeq < 0
    ) {
      throw new NotebookError("STORAGE_CORRUPT", "Stored Team unread baseline entry is corrupt");
    }
  }
  return baseline;
}

function extractActivePageIds(index: NotebookPageIndex | undefined): readonly string[] {
  if (index === undefined) {
    return [DEFAULT_PAGE_ID];
  }
  if (index.schemaVersion !== 1 || index.scope !== "team" || !Array.isArray(index.pages)) {
    throw new NotebookError("STORAGE_CORRUPT", "Stored Team notebook page index is corrupt");
  }
  return index.pages.map((page) => page.pageId);
}

function resolveEnabledPreference(record: TeamUnreadPersonRecord | undefined): boolean {
  return record?.notificationsEnabled ?? true;
}

function isPageUnreadForPerson(args: {
  pageId: string;
  manifest: TeamNotebookManifest | undefined;
  callerProfileId: string;
  personRecord: TeamUnreadPersonRecord | undefined;
  baseline: TeamUnreadRolloutBaselineRecord | undefined;
}): boolean {
  const { pageId, manifest, callerProfileId, personRecord, baseline } = args;
  if (!manifest || !manifest.authorHighWaterSeq) {
    return false;
  }

  const seenCursor = Object.hasOwn(personRecord?.seenByPageId ?? {}, pageId)
    ? personRecord?.seenByPageId[pageId]
    : undefined;
  const callerSeenSeq =
    seenCursor !== undefined && seenCursor.epoch === manifest.epoch ? seenCursor.sequence : 0;

  const baselineEntry =
    baseline && Object.hasOwn(baseline.pageBaselines, pageId)
      ? baseline.pageBaselines[pageId]
      : undefined;
  const baselineRecordSeq =
    baselineEntry !== undefined && baselineEntry.epoch === manifest.epoch
      ? baselineEntry.baselineSeq
      : 0;
  const manifestBaselineSeq = manifest.unreadBaselineSeq ?? 0;
  const effectiveFloor = Math.max(callerSeenSeq, manifestBaselineSeq, baselineRecordSeq);

  for (const [authorProfileId, authorHighWaterSeq] of Object.entries(manifest.authorHighWaterSeq)) {
    if (authorProfileId === callerProfileId) {
      continue;
    }
    if (
      typeof authorHighWaterSeq === "number" &&
      Number.isSafeInteger(authorHighWaterSeq) &&
      authorHighWaterSeq > effectiveFloor
    ) {
      return true;
    }
  }

  return false;
}

export function createTeamUnreadService(options: TeamUnreadServiceOptions): TeamUnreadService {
  const { storage, teamPolicy, pages } = options;
  const now = options.now ?? (() => Date.now());

  async function listActiveTeamPageIds(authority: NotebookAuthority): Promise<readonly string[]> {
    const index =
      (await storage.lookupPageIndex(authority)) ??
      (await storage.lookupLegacyPageIndex(authority));
    return extractActivePageIds(index);
  }

  async function loadActivePageManifests(
    authority: NotebookAuthority,
    activePageIds: readonly string[],
  ): Promise<ReadonlyMap<string, TeamNotebookManifest | undefined>> {
    const entries = await Promise.all(
      activePageIds.map(async (pageId) => {
        const pageAuth = authority.forPage(pageId);
        const manifest = await storage.lookupTeamManifest(pageAuth);
        return [pageId, manifest] as const;
      }),
    );
    return new Map(entries);
  }

  async function ensureRolloutBaseline(
    authority: NotebookAuthority,
    activePageIds: readonly string[],
    manifests: ReadonlyMap<string, TeamNotebookManifest | undefined>,
  ): Promise<TeamUnreadRolloutBaselineRecord> {
    const existing = validateRolloutBaseline(
      await storage.lookupUnreadRolloutBaseline(authority),
      authority,
    );
    if (existing !== undefined) {
      return existing;
    }

    const baselineLockKey = `${authority.rootNotebookKey}:unread:rollout-baseline`;
    return storage.withNotebookLock(baselineLockKey, async () => {
      for (let attempt = 0; attempt < MAX_UNREAD_CAS_ATTEMPTS; attempt += 1) {
        const obs = await storage.observeUnreadRolloutBaseline(authority);
        if (obs.value !== undefined) {
          return validateRolloutBaseline(obs.value, authority)!;
        }

        // Build durable pre-rollout baseline without ever swallowing post-rollout writes:
        // - If a post-rollout write already committed unreadBaselineSeq, preserve THAT pre-write baseline.
        // - If a manifest already carries authorHighWaterSeq without unreadBaselineSeq, baseline is 0.
        // - If a legacy manifest has no authorHighWaterSeq, its current committedSeq is pre-rollout history.
        const pageBaselines: Record<string, TeamUnreadRolloutBaselineEntry> = {};
        for (const pageId of activePageIds) {
          const manifest =
            attempt === 0
              ? manifests.get(pageId)
              : await storage.lookupTeamManifest(authority.forPage(pageId));
          if (!manifest) {
            continue;
          }
          const baselineSeq =
            manifest.unreadBaselineSeq !== undefined
              ? manifest.unreadBaselineSeq
              : manifest.authorHighWaterSeq !== undefined
                ? 0
                : manifest.committedSeq;
          pageBaselines[pageId] = {
            epoch: manifest.epoch,
            baselineSeq,
          };
        }

        const candidate: TeamUnreadRolloutBaselineRecord = {
          schemaVersion: 1,
          rootNotebookKey: authority.rootNotebookKey,
          establishedAtMs: now(),
          pageBaselines,
        };

        authority.assertCurrent();
        const publish = await storage.compareAndPublishUnreadRolloutBaseline(
          authority,
          obs.comparison,
          candidate,
        );
        if (publish.status === "applied") {
          return candidate;
        }
        if (publish.status === "conflict" && publish.current.value !== undefined) {
          return validateRolloutBaseline(publish.current.value, authority)!;
        }
      }

      throw new NotebookError(
        "CONFLICT",
        "Team unread rollout baseline experienced concurrent CAS contention; retry shortly",
        { retryable: true },
      );
    });
  }

  async function computeStatus(
    authority: NotebookAuthority,
    preloadedPersonRecord?: TeamUnreadPersonRecord | undefined,
  ): Promise<UnreadStatusResult> {
    const activePageIds = await listActiveTeamPageIds(authority);
    const manifests = await loadActivePageManifests(authority, activePageIds);
    const baseline = await ensureRolloutBaseline(authority, activePageIds, manifests);
    const personRecord =
      preloadedPersonRecord !== undefined
        ? preloadedPersonRecord
        : validatePersonRecord(await storage.lookupUnreadPersonRecord(authority), authority);

    const callerProfileId = authority.context.personProfileId;
    let unread = false;
    for (const pageId of activePageIds) {
      if (
        isPageUnreadForPerson({
          pageId,
          manifest: manifests.get(pageId),
          callerProfileId,
          personRecord,
          baseline,
        })
      ) {
        unread = true;
        break;
      }
    }

    await authority.revalidate();
    return {
      unread,
      enabled: resolveEnabledPreference(personRecord),
    };
  }

  return {
    async status(
      authority: NotebookAuthority,
      _params?: UnreadStatusParams,
    ): Promise<UnreadStatusResult> {
      assertTeamUnreadAuthority(authority, teamPolicy);
      await authority.revalidate();
      return computeStatus(authority);
    },

    async seen(
      authority: NotebookAuthority,
      params: UnreadSeenParams,
    ): Promise<UnreadStatusResult> {
      assertTeamUnreadAuthority(authority, teamPolicy);
      await authority.revalidate();

      const pageAuthority = authority.forPage(params.pageId);
      // Verify the page is currently active (rejects deleted / nonexistent pages).
      await pages.assertPageActiveWithCondition(pageAuthority);

      const manifest = await storage.lookupTeamManifest(pageAuthority);
      const currentEpoch = manifest?.epoch ?? INITIAL_NOTEBOOK_EPOCH;
      const currentCommittedSeq = manifest?.committedSeq ?? 0;

      if (params.epoch !== currentEpoch) {
        throw new NotebookError(
          "EPOCH_MISMATCH",
          `Team notebook epoch mismatch: expected ${currentEpoch}, received ${params.epoch}`,
          {
            details: {
              pageId: params.pageId,
              expectedEpoch: currentEpoch,
              receivedEpoch: params.epoch,
            },
          },
        );
      }

      if (params.sequence > currentCommittedSeq) {
        throw new NotebookError(
          "INVALID_REQUEST",
          `Acknowledged sequence (${params.sequence}) exceeds committed head (${currentCommittedSeq})`,
          {
            details: {
              pageId: params.pageId,
              receivedSequence: params.sequence,
              committedSeq: currentCommittedSeq,
            },
          },
        );
      }

      const personLockKey = `${authority.rootNotebookKey}:unread:user:${authority.context.personProfileId}`;
      const updatedRecord = await storage.withNotebookLock(personLockKey, async () => {
        for (let attempt = 0; attempt < MAX_UNREAD_CAS_ATTEMPTS; attempt += 1) {
          const obs = await storage.observeUnreadPersonRecord(authority);
          const current = validatePersonRecord(obs.value, authority);
          const existingCursor =
            current && Object.hasOwn(current.seenByPageId, params.pageId)
              ? current.seenByPageId[params.pageId]
              : undefined;

          if (existingCursor !== undefined && existingCursor.epoch > params.epoch) {
            throw new NotebookError(
              "EPOCH_MISMATCH",
              `Seen cursor epoch (${existingCursor.epoch}) is ahead of acknowledged epoch (${params.epoch})`,
              {
                details: {
                  pageId: params.pageId,
                  expectedEpoch: existingCursor.epoch,
                  receivedEpoch: params.epoch,
                },
              },
            );
          }

          // Monotonic guarantee: never regress an already-higher seen cursor for the same epoch!
          if (
            existingCursor !== undefined &&
            existingCursor.epoch === params.epoch &&
            existingCursor.sequence >= params.sequence
          ) {
            return current;
          }

          const activePageIds = await listActiveTeamPageIds(authority);
          const activeSet = new Set(activePageIds);
          const nowMs = now();
          const nextSeenByPageId: Record<string, UnreadPageSeenCursor> = {};
          if (current) {
            for (const [existingPageId, cursor] of Object.entries(current.seenByPageId)) {
              if (activeSet.has(existingPageId)) {
                nextSeenByPageId[existingPageId] = cursor;
              }
            }
          }
          nextSeenByPageId[params.pageId] = {
            epoch: params.epoch,
            sequence: params.sequence,
            updatedAtMs: nowMs,
          };

          const candidate: TeamUnreadPersonRecord = {
            schemaVersion: 1,
            rootNotebookKey: authority.rootNotebookKey,
            personProfileId: authority.context.personProfileId,
            ...(current?.notificationsEnabled !== undefined
              ? { notificationsEnabled: current.notificationsEnabled }
              : {}),
            seenByPageId: nextSeenByPageId,
            updatedAtMs: nowMs,
          };

          authority.assertCurrent();
          const publish = await storage.compareAndPublishUnreadPersonRecord(
            authority,
            obs.comparison,
            candidate,
          );
          if (publish.status === "applied") {
            return candidate;
          }
          if (publish.status === "conflict") {
            continue;
          }
        }

        throw new NotebookError(
          "CONFLICT",
          "Team unread seen update experienced concurrent CAS contention; retry shortly",
          { retryable: true },
        );
      });

      return computeStatus(authority, updatedRecord);
    },

    async configure(
      authority: NotebookAuthority,
      params: UnreadConfigureParams,
    ): Promise<UnreadStatusResult> {
      assertTeamUnreadAuthority(authority, teamPolicy);
      await authority.revalidate();

      const personLockKey = `${authority.rootNotebookKey}:unread:user:${authority.context.personProfileId}`;
      const updatedRecord = await storage.withNotebookLock(personLockKey, async () => {
        for (let attempt = 0; attempt < MAX_UNREAD_CAS_ATTEMPTS; attempt += 1) {
          const obs = await storage.observeUnreadPersonRecord(authority);
          const current = validatePersonRecord(obs.value, authority);
          if (current !== undefined && current.notificationsEnabled === params.enabled) {
            return current;
          }

          const nowMs = now();
          // Turning notifications off or on NEVER modifies seenByPageId!
          const candidate: TeamUnreadPersonRecord = {
            schemaVersion: 1,
            rootNotebookKey: authority.rootNotebookKey,
            personProfileId: authority.context.personProfileId,
            notificationsEnabled: params.enabled,
            seenByPageId: current?.seenByPageId ?? {},
            updatedAtMs: nowMs,
          };

          authority.assertCurrent();
          const publish = await storage.compareAndPublishUnreadPersonRecord(
            authority,
            obs.comparison,
            candidate,
          );
          if (publish.status === "applied") {
            return candidate;
          }
          if (publish.status === "conflict") {
            continue;
          }
        }

        throw new NotebookError(
          "CONFLICT",
          "Team unread preference update experienced concurrent CAS contention; retry shortly",
          { retryable: true },
        );
      });

      return computeStatus(authority, updatedRecord);
    },
  };
}
