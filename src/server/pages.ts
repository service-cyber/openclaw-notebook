import { randomBytes } from "node:crypto";
import {
  DEFAULT_PAGE_ID,
  DEFAULT_PRIVATE_PAGE_TITLE,
  DEFAULT_TEAM_PAGE_TITLE,
  MAX_ACTIVE_PAGES_PER_SCOPE,
  MAX_DELETED_TOMBSTONES_PER_SCOPE,
  MAX_RECENT_PAGE_OPS,
  NotebookError,
  TEAM_NOTEBOOK_KEY,
  agentActorIdFor,
  isValidPageId,
  pageIndexKeyForRoot,
  validatePageTitle,
  type NotebookAgentAccessConfig,
  type NotebookPageMeta,
  type PagesCreateParams,
  type PagesCreateResult,
  type PagesDeleteParams,
  type PagesDeleteResult,
  type PagesListParams,
  type PagesListResult,
  type PagesRenameParams,
  type PagesRenameResult,
} from "../shared/protocol.js";
import type { NotebookAuthority, TeamMembershipGuard } from "./authority.js";
import {
  PAGE_INDEX_STORE_NAMESPACE,
  type DeletedPageTombstone,
  type KeyedStoreComparisonCondition,
  type KeyedStoreObservation,
  type NotebookPageIndex,
  type NotebookStorage,
  type PageOperationReceipt,
} from "./storage.js";

const MAX_INDEX_CAS_ATTEMPTS = 6;

export type PageAccessCheckResult = Readonly<{
  pageMeta: NotebookPageMeta | undefined;
  condition: KeyedStoreComparisonCondition;
}>;

export type NotebookPagesServiceOptions = {
  storage: NotebookStorage;
  teamPolicy?: TeamMembershipGuard;
  agentAccess?: NotebookAgentAccessConfig;
  now?: () => number;
  maxActivePages?: number;
  maxDeletedTombstones?: number;
  onPageDeleted?: (pageAuthority: NotebookAuthority) => Promise<void>;
};

export type AgentTeamPagesSnapshot = Readonly<{
  pages: readonly NotebookPageMeta[];
  deletedPageIds: ReadonlySet<string>;
  initialized: boolean;
}>;

export interface NotebookPagesService {
  assertPageActiveWithCondition(authority: NotebookAuthority): Promise<PageAccessCheckResult>;
  listTeamPagesReadOnlyForAgent(authority: NotebookAuthority): Promise<AgentTeamPagesSnapshot>;
  ensureTeamPageIndexInitializedForAgent(authority: NotebookAuthority): Promise<NotebookPageIndex>;
  assertTeamPageActiveWithConditionForAgent(
    authority: NotebookAuthority,
  ): Promise<PageAccessCheckResult>;
  listPages(authority: NotebookAuthority, params?: PagesListParams): Promise<PagesListResult>;
  createPage(authority: NotebookAuthority, params: PagesCreateParams): Promise<PagesCreateResult>;
  renamePage(authority: NotebookAuthority, params: PagesRenameParams): Promise<PagesRenameResult>;
  deletePage(authority: NotebookAuthority, params: PagesDeleteParams): Promise<PagesDeleteResult>;
}

function assertTeamAgentAuthority(
  authority: NotebookAuthority,
  agentAccess: NotebookAgentAccessConfig | undefined,
): void {
  const expectedActorId =
    agentAccess?.enabled && agentAccess.agentId !== undefined
      ? agentActorIdFor(agentAccess.agentId)
      : undefined;
  if (
    expectedActorId === undefined ||
    authority.scope !== "team" ||
    authority.rootNotebookKey !== TEAM_NOTEBOOK_KEY ||
    authority.context.personProfileId !== expectedActorId
  ) {
    throw new NotebookError("FORBIDDEN", "Team agent authority is required");
  }
  authority.assertCurrent();
}

function assertScopeAuthority(
  authority: NotebookAuthority,
  teamPolicy?: TeamMembershipGuard,
): void {
  if (authority.scope === "private") {
    if (!authority.ownerProfileId || authority.rootNotebookKey !== `private:${authority.ownerProfileId}`) {
      throw new NotebookError("FORBIDDEN", "Private notebook authority is required");
    }
    return;
  }
  if (authority.scope !== "team" || authority.rootNotebookKey !== TEAM_NOTEBOOK_KEY) {
    throw new NotebookError("FORBIDDEN", "Team notebook authority is required");
  }
  if (teamPolicy) {
    const member = teamPolicy.getMember(authority.context.personProfileId);
    if (!member || member.profileId !== authority.context.personProfileId) {
      throw new NotebookError("FORBIDDEN", "Active Team notebook membership is required");
    }
  }
}

function isValidPageMeta(value: unknown): value is NotebookPageMeta {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    isValidPageId(r.pageId) &&
    typeof r.title === "string" &&
    r.title.trim().length > 0 &&
    typeof r.createdAtMs === "number" &&
    typeof r.updatedAtMs === "number" &&
    typeof r.createdByProfileId === "string" &&
    typeof r.updatedByProfileId === "string"
  );
}

function validatePageIndex(
  index: NotebookPageIndex | undefined,
  authority: NotebookAuthority,
): NotebookPageIndex {
  if (
    !index ||
    index.schemaVersion !== 1 ||
    index.scope !== authority.scope ||
    index.rootNotebookKey !== authority.rootNotebookKey ||
    (authority.scope === "private" && index.ownerProfileId !== authority.ownerProfileId) ||
    !Number.isSafeInteger(index.indexSeq) ||
    index.indexSeq < 1 ||
    typeof index.updatedAtMs !== "number" ||
    !Array.isArray(index.pages) ||
    !index.pages.every(isValidPageMeta) ||
    typeof index.deletedPages !== "object" ||
    index.deletedPages === null ||
    !Array.isArray(index.recentOps)
  ) {
    throw new NotebookError("STORAGE_CORRUPT", "Stored notebook page index is corrupt", {
      details: { rootNotebookKey: authority.rootNotebookKey },
    });
  }
  return index;
}

function makeInitialPageIndex(authority: NotebookAuthority, nowMs: number): NotebookPageIndex {
  const actorId = authority.context.personProfileId;
  const defaultTitle =
    authority.scope === "team" ? DEFAULT_TEAM_PAGE_TITLE : DEFAULT_PRIVATE_PAGE_TITLE;
  const defaultPage: NotebookPageMeta = {
    pageId: DEFAULT_PAGE_ID,
    title: defaultTitle,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    createdByProfileId: actorId,
    updatedByProfileId: actorId,
    isDefault: true,
  };
  return {
    schemaVersion: 1,
    scope: authority.scope,
    rootNotebookKey: authority.rootNotebookKey,
    ...(authority.scope === "private" && authority.ownerProfileId !== undefined
      ? { ownerProfileId: authority.ownerProfileId }
      : {}),
    indexSeq: 1,
    updatedAtMs: nowMs,
    pages: [defaultPage],
    deletedPages: {},
    recentOps: [],
  };
}

function findRecentOp(
  index: NotebookPageIndex,
  operationId: string | undefined,
): PageOperationReceipt | undefined {
  if (!operationId) {
    return undefined;
  }
  return index.recentOps.find((op) => op.operationId === operationId);
}

function appendRecentOp(
  current: readonly PageOperationReceipt[],
  next: PageOperationReceipt | undefined,
): readonly PageOperationReceipt[] {
  if (!next) {
    return current;
  }
  return [...current, next].slice(-MAX_RECENT_PAGE_OPS);
}

function pruneDeletedTombstones(
  deletedPages: Readonly<Record<string, DeletedPageTombstone>>,
  maxDeletedTombstones: number,
): Record<string, DeletedPageTombstone> {
  const next: Record<string, DeletedPageTombstone> = { ...deletedPages };
  const keys = Object.keys(next);
  if (keys.length <= maxDeletedTombstones) {
    return next;
  }
  // Never evict the default-page tombstone so legacy v1 omitted-pageId callers can never resurrect it.
  const evictable = keys
    .filter((id) => id !== DEFAULT_PAGE_ID)
    .sort((a, b) => next[a]!.deletedAtMs - next[b]!.deletedAtMs);
  const toRemove = Math.max(0, keys.length - maxDeletedTombstones);
  for (const id of evictable.slice(0, toRemove)) {
    delete next[id];
  }
  return next;
}

export function createNotebookPagesService(
  options: NotebookPagesServiceOptions,
): NotebookPagesService {
  const { storage, teamPolicy, agentAccess, onPageDeleted } = options;
  const now = options.now ?? (() => Date.now());
  const maxActivePages = options.maxActivePages ?? MAX_ACTIVE_PAGES_PER_SCOPE;
  const maxDeletedTombstones = options.maxDeletedTombstones ?? MAX_DELETED_TOMBSTONES_PER_SCOPE;

  async function observeOrMigratePageIndex(
    authority: NotebookAuthority,
  ): Promise<KeyedStoreObservation<NotebookPageIndex>> {
    for (let attempt = 0; attempt < MAX_INDEX_CAS_ATTEMPTS; attempt += 1) {
      const obs = await storage.observePageIndex(authority);
      if (obs.value !== undefined) {
        return obs;
      }
      const legacy = await storage.lookupLegacyPageIndex(authority);
      if (legacy === undefined) {
        return obs;
      }
      const validated = validatePageIndex(legacy, authority);
      authority.assertCurrent();
      const migrated = await storage.compareAndPublishPageIndex(
        authority,
        obs.comparison,
        validated,
      );
      if (migrated.status === "applied") {
        const refreshed = await storage.observePageIndex(authority);
        if (refreshed.value !== undefined) {
          return refreshed;
        }
        continue;
      }
      if (migrated.status === "conflict") {
        if (migrated.current.value !== undefined) {
          return migrated.current;
        }
        continue;
      }
    }
    throw new NotebookError(
      "CONFLICT",
      "Page index migration experienced concurrent CAS contention; retry shortly",
      { retryable: true },
    );
  }

  async function ensureIndexInitializedLocked(
    authority: NotebookAuthority,
  ): Promise<{ index: NotebookPageIndex; comparison: string }> {
    for (let attempt = 0; attempt < MAX_INDEX_CAS_ATTEMPTS; attempt += 1) {
      const obs = await observeOrMigratePageIndex(authority);
      if (obs.value !== undefined) {
        return {
          index: validatePageIndex(obs.value, authority),
          comparison: obs.comparison,
        };
      }
      const initial = makeInitialPageIndex(authority, now());
      authority.assertCurrent();
      const publish = await storage.compareAndPublishPageIndex(authority, obs.comparison, initial);
      if (publish.status === "applied") {
        const refreshed = await storage.observePageIndex(authority);
        return {
          index: validatePageIndex(refreshed.value, authority),
          comparison: refreshed.comparison,
        };
      }
      if (publish.status === "conflict") {
        if (publish.current.value !== undefined) {
          return {
            index: validatePageIndex(publish.current.value, authority),
            comparison: publish.current.comparison,
          };
        }
        continue;
      }
    }
    throw new NotebookError(
      "CONFLICT",
      "Page index initialization experienced concurrent CAS contention; retry shortly",
      { retryable: true },
    );
  }

  async function cleanupDeletedPageStorage(pageAuthority: NotebookAuthority): Promise<void> {
    await storage.withNotebookLock(pageAuthority.notebookKey, async () => {
      try {
        await onPageDeleted?.(pageAuthority);
      } catch {
        // Best-effort post-commit runtime cleanup (presence/pinned reads).
      }
      try {
        await storage.deleteManifest(pageAuthority);
      } catch {
        // Non-fatal: index tombstone already blocks all access and prevents resurrection.
      }
      try {
        let remaining = await storage.listNotebookChunkKeys(pageAuthority, 1_000);
        let guard = 0;
        while (remaining.length > 0 && guard < 20) {
          guard += 1;
          const deleted = await storage.deleteUnreferencedChunks(pageAuthority, remaining);
          if (deleted === 0) {
            break;
          }
          remaining = await storage.listNotebookChunkKeys(pageAuthority, 1_000);
        }
      } catch {
        // Non-fatal best-effort orphan chunk cleanup.
      }
    });
  }

  return {
    async assertPageActiveWithCondition(
      authority: NotebookAuthority,
    ): Promise<PageAccessCheckResult> {
      assertScopeAuthority(authority, teamPolicy);
      const indexKey = pageIndexKeyForRoot(authority.rootNotebookKey);
      const obs = await observeOrMigratePageIndex(authority);
      const condition: KeyedStoreComparisonCondition = {
        namespace: PAGE_INDEX_STORE_NAMESPACE,
        key: indexKey,
        comparison: obs.comparison,
      };

      if (obs.value === undefined) {
        if (authority.pageId === DEFAULT_PAGE_ID) {
          return { pageMeta: undefined, condition };
        }
        throw new NotebookError("NOT_FOUND", "Notebook page does not exist", {
          details: { pageId: authority.pageId },
        });
      }

      const index = validatePageIndex(obs.value, authority);
      if (Object.hasOwn(index.deletedPages, authority.pageId)) {
        throw new NotebookError("PAGE_DELETED", "This notebook page was deleted", {
          details: { pageId: authority.pageId, deleted: true },
        });
      }
      const pageMeta = index.pages.find((page) => page.pageId === authority.pageId);
      if (!pageMeta) {
        throw new NotebookError("NOT_FOUND", "Notebook page does not exist", {
          details: { pageId: authority.pageId },
        });
      }
      return { pageMeta, condition };
    },

    async listTeamPagesReadOnlyForAgent(
      authority: NotebookAuthority,
    ): Promise<AgentTeamPagesSnapshot> {
      assertTeamAgentAuthority(authority, agentAccess);
      const index =
        (await storage.lookupPageIndex(authority)) ??
        (await storage.lookupLegacyPageIndex(authority));
      authority.assertCurrent();
      if (index === undefined) {
        const actorId = authority.context.personProfileId;
        return {
          pages: [
            {
              pageId: DEFAULT_PAGE_ID,
              title: DEFAULT_TEAM_PAGE_TITLE,
              createdAtMs: 0,
              updatedAtMs: 0,
              createdByProfileId: actorId,
              updatedByProfileId: actorId,
              isDefault: true,
            },
          ],
          deletedPageIds: new Set<string>(),
          initialized: false,
        };
      }
      const validated = validatePageIndex(index, authority);
      return {
        pages: validated.pages,
        deletedPageIds: new Set<string>(Object.keys(validated.deletedPages)),
        initialized: true,
      };
    },

    async ensureTeamPageIndexInitializedForAgent(
      authority: NotebookAuthority,
    ): Promise<NotebookPageIndex> {
      assertTeamAgentAuthority(authority, agentAccess);
      const indexKey = pageIndexKeyForRoot(authority.rootNotebookKey);
      return storage.withNotebookLock(indexKey, async () => {
        const { index } = await ensureIndexInitializedLocked(authority);
        authority.assertCurrent();
        return index;
      });
    },

    async assertTeamPageActiveWithConditionForAgent(
      authority: NotebookAuthority,
    ): Promise<PageAccessCheckResult> {
      assertTeamAgentAuthority(authority, agentAccess);
      const indexKey = pageIndexKeyForRoot(authority.rootNotebookKey);
      const obs = await observeOrMigratePageIndex(authority);
      const condition: KeyedStoreComparisonCondition = {
        namespace: PAGE_INDEX_STORE_NAMESPACE,
        key: indexKey,
        comparison: obs.comparison,
      };

      if (obs.value === undefined) {
        if (authority.pageId === DEFAULT_PAGE_ID) {
          return { pageMeta: undefined, condition };
        }
        throw new NotebookError("NOT_FOUND", "Notebook page does not exist", {
          details: { pageId: authority.pageId },
        });
      }

      const index = validatePageIndex(obs.value, authority);
      if (Object.hasOwn(index.deletedPages, authority.pageId)) {
        throw new NotebookError("PAGE_DELETED", "This notebook page was deleted", {
          details: { pageId: authority.pageId, deleted: true },
        });
      }
      const pageMeta = index.pages.find((page) => page.pageId === authority.pageId);
      if (!pageMeta) {
        throw new NotebookError("NOT_FOUND", "Notebook page does not exist", {
          details: { pageId: authority.pageId },
        });
      }
      return { pageMeta, condition };
    },

    async listPages(
      authority: NotebookAuthority,
      _params?: PagesListParams,
    ): Promise<PagesListResult> {
      assertScopeAuthority(authority, teamPolicy);
      await authority.revalidate();
      const indexKey = pageIndexKeyForRoot(authority.rootNotebookKey);
      return storage.withNotebookLock(indexKey, async () => {
        const { index } = await ensureIndexInitializedLocked(authority);
        await authority.revalidate();
        return {
          rootNotebookKey: index.rootNotebookKey,
          scope: index.scope,
          indexSeq: index.indexSeq,
          updatedAtMs: index.updatedAtMs,
          pages: index.pages,
        };
      });
    },

    async createPage(
      authority: NotebookAuthority,
      params: PagesCreateParams,
    ): Promise<PagesCreateResult> {
      assertScopeAuthority(authority, teamPolicy);
      const title = validatePageTitle(params.title);
      const actorId = authority.context.personProfileId;
      await authority.revalidate();

      const indexKey = pageIndexKeyForRoot(authority.rootNotebookKey);
      return storage.withNotebookLock(indexKey, async () => {
        for (let attempt = 0; attempt < MAX_INDEX_CAS_ATTEMPTS; attempt += 1) {
          const { index, comparison } = await ensureIndexInitializedLocked(authority);

          const existingOp = findRecentOp(index, params.operationId);
          if (existingOp !== undefined) {
            if (existingOp.actorProfileId !== actorId) {
              throw new NotebookError(
                "FORBIDDEN",
                "Operation ID belongs to another user",
              );
            }
            if (existingOp.kind !== "create" || existingOp.title !== title) {
              throw new NotebookError(
                "HASH_MISMATCH",
                "Operation ID was already committed with different create parameters",
                { details: { operationId: params.operationId } },
              );
            }
            const existingPage = index.pages.find((p) => p.pageId === existingOp.pageId);
            if (!existingPage) {
              throw new NotebookError(
                "PAGE_DELETED",
                "Page created by this operation was subsequently deleted",
                { details: { pageId: existingOp.pageId, deleted: true } },
              );
            }
            await authority.revalidate();
            return {
              rootNotebookKey: index.rootNotebookKey,
              scope: index.scope,
              indexSeq: index.indexSeq,
              page: existingPage,
              pages: index.pages,
              replayed: true,
            };
          }

          if (index.pages.length >= maxActivePages) {
            throw new NotebookError(
              "BUDGET_EXCEEDED",
              `Maximum active notebook pages (${maxActivePages}) reached for this notebook`,
              { details: { maxActivePages, currentPages: index.pages.length } },
            );
          }

          let pageId = `pg_${randomBytes(12).toString("hex")}`;
          while (
            index.pages.some((p) => p.pageId === pageId) ||
            Object.hasOwn(index.deletedPages, pageId)
          ) {
            pageId = `pg_${randomBytes(12).toString("hex")}`;
          }

          const nowMs = now();
          const createdPage: NotebookPageMeta = {
            pageId,
            title,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
            createdByProfileId: actorId,
            updatedByProfileId: actorId,
          };

          const opReceipt: PageOperationReceipt | undefined = params.operationId
            ? {
                operationId: params.operationId,
                kind: "create",
                pageId,
                title,
                performedAtMs: nowMs,
                actorProfileId: actorId,
              }
            : undefined;

          const nextIndex: NotebookPageIndex = {
            ...index,
            indexSeq: index.indexSeq + 1,
            updatedAtMs: nowMs,
            pages: [...index.pages, createdPage],
            recentOps: appendRecentOp(index.recentOps, opReceipt),
          };

          authority.assertCurrent();
          const publish = await storage.compareAndPublishPageIndex(authority, comparison, nextIndex);
          if (publish.status === "applied") {
            await authority.revalidate();
            return {
              rootNotebookKey: nextIndex.rootNotebookKey,
              scope: nextIndex.scope,
              indexSeq: nextIndex.indexSeq,
              page: createdPage,
              pages: nextIndex.pages,
              replayed: false,
            };
          }
          if (publish.status === "conflict") {
            continue;
          }
        }

        throw new NotebookError(
          "CONFLICT",
          "Page creation experienced concurrent CAS contention; retry with the same operationId",
          { retryable: true },
        );
      });
    },

    async renamePage(
      authority: NotebookAuthority,
      params: PagesRenameParams,
    ): Promise<PagesRenameResult> {
      assertScopeAuthority(authority, teamPolicy);
      const title = validatePageTitle(params.title);
      const actorId = authority.context.personProfileId;
      await authority.revalidate();

      const indexKey = pageIndexKeyForRoot(authority.rootNotebookKey);
      return storage.withNotebookLock(indexKey, async () => {
        for (let attempt = 0; attempt < MAX_INDEX_CAS_ATTEMPTS; attempt += 1) {
          const { index, comparison } = await ensureIndexInitializedLocked(authority);

          const existingOp = findRecentOp(index, params.operationId);
          if (existingOp !== undefined) {
            if (existingOp.actorProfileId !== actorId) {
              throw new NotebookError("FORBIDDEN", "Operation ID belongs to another user");
            }
            if (
              existingOp.kind !== "rename" ||
              existingOp.pageId !== params.pageId ||
              existingOp.title !== title
            ) {
              throw new NotebookError(
                "HASH_MISMATCH",
                "Operation ID was already committed with different rename parameters",
                { details: { operationId: params.operationId } },
              );
            }
            const existingPage = index.pages.find((p) => p.pageId === params.pageId);
            if (!existingPage) {
              throw new NotebookError("PAGE_DELETED", "This notebook page was deleted", {
                details: { pageId: params.pageId, deleted: true },
              });
            }
            await authority.revalidate();
            return {
              rootNotebookKey: index.rootNotebookKey,
              scope: index.scope,
              indexSeq: index.indexSeq,
              page: existingPage,
              pages: index.pages,
              replayed: true,
            };
          }

          if (Object.hasOwn(index.deletedPages, params.pageId)) {
            throw new NotebookError("PAGE_DELETED", "This notebook page was deleted", {
              details: { pageId: params.pageId, deleted: true },
            });
          }
          const targetIdx = index.pages.findIndex((p) => p.pageId === params.pageId);
          if (targetIdx === -1) {
            throw new NotebookError("NOT_FOUND", "Notebook page does not exist", {
              details: { pageId: params.pageId },
            });
          }

          const nowMs = now();
          const prevPage = index.pages[targetIdx]!;
          const updatedPage: NotebookPageMeta = {
            ...prevPage,
            title,
            updatedAtMs: nowMs,
            updatedByProfileId: actorId,
          };
          const nextPages = index.pages.map((p, idx) => (idx === targetIdx ? updatedPage : p));

          const opReceipt: PageOperationReceipt | undefined = params.operationId
            ? {
                operationId: params.operationId,
                kind: "rename",
                pageId: params.pageId,
                title,
                performedAtMs: nowMs,
                actorProfileId: actorId,
              }
            : undefined;

          const nextIndex: NotebookPageIndex = {
            ...index,
            indexSeq: index.indexSeq + 1,
            updatedAtMs: nowMs,
            pages: nextPages,
            recentOps: appendRecentOp(index.recentOps, opReceipt),
          };

          authority.assertCurrent();
          const publish = await storage.compareAndPublishPageIndex(authority, comparison, nextIndex);
          if (publish.status === "applied") {
            await authority.revalidate();
            return {
              rootNotebookKey: nextIndex.rootNotebookKey,
              scope: nextIndex.scope,
              indexSeq: nextIndex.indexSeq,
              page: updatedPage,
              pages: nextIndex.pages,
              replayed: false,
            };
          }
          if (publish.status === "conflict") {
            continue;
          }
        }

        throw new NotebookError(
          "CONFLICT",
          "Page rename experienced concurrent CAS contention; retry with the same operationId",
          { retryable: true },
        );
      });
    },

    async deletePage(
      authority: NotebookAuthority,
      params: PagesDeleteParams,
    ): Promise<PagesDeleteResult> {
      assertScopeAuthority(authority, teamPolicy);
      if (params.confirm !== true) {
        throw new NotebookError(
          "INVALID_REQUEST",
          "Page deletion requires explicit confirmation (confirm: true)",
        );
      }
      const actorId = authority.context.personProfileId;
      await authority.revalidate();

      const indexKey = pageIndexKeyForRoot(authority.rootNotebookKey);
      const outcome = await storage.withNotebookLock(indexKey, async () => {
        for (let attempt = 0; attempt < MAX_INDEX_CAS_ATTEMPTS; attempt += 1) {
          const { index, comparison } = await ensureIndexInitializedLocked(authority);

          const existingOp = findRecentOp(index, params.operationId);
          if (existingOp !== undefined) {
            if (existingOp.actorProfileId !== actorId) {
              throw new NotebookError("FORBIDDEN", "Operation ID belongs to another user");
            }
            if (existingOp.kind !== "delete" || existingOp.pageId !== params.pageId) {
              throw new NotebookError(
                "HASH_MISMATCH",
                "Operation ID was already committed with different delete parameters",
                { details: { operationId: params.operationId } },
              );
            }
            return {
              result: {
                rootNotebookKey: index.rootNotebookKey,
                scope: index.scope,
                indexSeq: index.indexSeq,
                deletedPageId: params.pageId,
                deleted: true as const,
                pages: index.pages,
                replayed: true,
              },
              needsCleanup: false,
            };
          }

          if (Object.hasOwn(index.deletedPages, params.pageId)) {
            throw new NotebookError("PAGE_DELETED", "This notebook page was already deleted", {
              details: { pageId: params.pageId, deleted: true },
            });
          }

          const targetIdx = index.pages.findIndex((p) => p.pageId === params.pageId);
          if (targetIdx === -1) {
            throw new NotebookError("NOT_FOUND", "Notebook page does not exist", {
              details: { pageId: params.pageId },
            });
          }

          if (index.pages.length <= 1) {
            throw new NotebookError(
              "INVALID_REQUEST",
              "Cannot delete the last remaining notebook page",
            );
          }

          const nowMs = now();
          const nextPages = index.pages.filter((p) => p.pageId !== params.pageId);
          const nextDeleted = pruneDeletedTombstones(
            {
              ...index.deletedPages,
              [params.pageId]: {
                pageId: params.pageId,
                deletedAtMs: nowMs,
                deletedByProfileId: actorId,
                ...(params.operationId !== undefined ? { operationId: params.operationId } : {}),
              },
            },
            maxDeletedTombstones,
          );

          const opReceipt: PageOperationReceipt | undefined = params.operationId
            ? {
                operationId: params.operationId,
                kind: "delete",
                pageId: params.pageId,
                performedAtMs: nowMs,
                actorProfileId: actorId,
              }
            : undefined;

          const nextIndex: NotebookPageIndex = {
            ...index,
            indexSeq: index.indexSeq + 1,
            updatedAtMs: nowMs,
            pages: nextPages,
            deletedPages: nextDeleted,
            recentOps: appendRecentOp(index.recentOps, opReceipt),
          };

          authority.assertCurrent();
          const publish = await storage.compareAndPublishPageIndex(authority, comparison, nextIndex);
          if (publish.status === "applied") {
            return {
              result: {
                rootNotebookKey: nextIndex.rootNotebookKey,
                scope: nextIndex.scope,
                indexSeq: nextIndex.indexSeq,
                deletedPageId: params.pageId,
                deleted: true as const,
                pages: nextIndex.pages,
                replayed: false,
              },
              needsCleanup: true,
            };
          }
          if (publish.status === "conflict") {
            continue;
          }
        }

        throw new NotebookError(
          "CONFLICT",
          "Page deletion experienced concurrent CAS contention; retry with the same operationId",
          { retryable: true },
        );
      });

      if (outcome.needsCleanup) {
        const pageAuthority = authority.forPage(params.pageId);
        await cleanupDeletedPageStorage(pageAuthority);
      }

      await authority.revalidate();
      return outcome.result;
    },
  };
}
