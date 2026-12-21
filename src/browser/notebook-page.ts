import type {
  HistoryEntrySummary,
  Ink,
  NotebookPageMeta,
  PagesCreateResult,
  PagesDeleteResult,
  PagesListResult,
  PagesRenameResult,
  SessionOpenResult,
  TeamHistoryEntrySummary,
  TeamInkMemberInfo,
  TeamInksSetResult,
} from "../shared/protocol.js";
import {
  createPrivateEditor,
  createTeamEditor,
  type NotebookEditorHandle,
  type PrivateEditorHandle,
  type TeamActiveAuthorInfo,
  type TeamEditorHandle,
  type TeamInkDisplayState,
} from "./editor.js";
import {
  createNotebookLocalStore,
  type CachedPageSummary,
  type NotebookLocalStore,
  type NotebookUiPrefsRecord,
  type PageViewStateEntry,
  type QuarantineExportRecord,
} from "./local-store.js";
import {
  createPrivateNotebookProvider,
  type PrivateNotebookProvider,
} from "./private-provider.js";
import {
  DEFAULT_PAGE_ID,
  NOTEBOOK_RPC_METHODS,
  PAGE_TITLE_MAX_LENGTH,
  TEAM_INK_VALUES,
  TEAM_NOTEBOOK_KEY,
  computeBackoffDelayMs,
  generateSafeId,
  isValidInk,
  notebookKeyForPage,
  parseRpcError,
  teamAuthorKeyForProfile,
  type HostRpcClient,
  type SaveStatusSnapshot,
} from "./protocol-helpers.js";
import {
  createTeamNotebookProvider,
  type TeamNotebookProvider,
  type TeamProviderState,
} from "./team-provider.js";
import type { NotebookUnreadController } from "./unread-controller.js";

export type NotebookTab = "private" | "team";
export type PaneLayoutCount = 1 | 2 | 3;

export type NotebookPageNavigationHost = {
  openPage: (
    target: { id: string; params?: Readonly<Record<string, string>> },
    options?: { replace?: boolean; preserveSearch?: boolean },
  ) => void;
  pageHref?: (target: { id: string; params?: Readonly<Record<string, string>> }) => string;
};

export type NotebookPageHost = HostRpcClient & {
  readonly connection: {
    readonly connected: boolean;
    readonly canRead: boolean;
    readonly canWrite: boolean;
  };
  readonly basePath?: string;
  readonly navigation?: NotebookPageNavigationHost;
  subscribe?: (listener: () => void) => () => void;
};

export type NotebookPageMountOptions = {
  container: HTMLElement;
  host: NotebookPageHost;
  initialProps?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  presented?: boolean;
  gatewayScope?: string;
  editorId?: string;
  localStore?: NotebookLocalStore;
  unreadController?: NotebookUnreadController;
  timings?: {
    privateDebounceMs?: number;
    privateMaxWaitMs?: number;
    privateCleanRefreshMs?: number;
    teamPullIntervalMs?: number;
    teamEditBatchMs?: number;
    teamCursorMinIntervalMs?: number;
    teamHeartbeatIntervalMs?: number;
    reconnectBackoffBaseMs?: number;
    reconnectBackoffMaxMs?: number;
    slowSaveDelayMs?: number;
  };
  onExportDownload?: (filename: string, text: string) => void;
};

export type MountedNotebookPage = {
  update: (next: { props?: Readonly<Record<string, string>>; presented?: boolean }) => void;
  focus: () => void;
  switchTab: (tab: NotebookTab) => Promise<void>;
  refreshSessionForAccountChange: () => Promise<void>;
  prepareAccountSwitch: () => Promise<{ exportedCount: number }>;
  dispose: () => Promise<void>;
};

type ScopeWorkspaceState = {
  loaded: boolean;
  pages: NotebookPageMeta[];
  paneCount: PaneLayoutCount;
  openPageIds: Array<string | null>;
  focusedPaneIndex: number;
};

type SavePresentation =
  | "saved"
  | "pending-quiet"
  | "saving-slow"
  | "offline"
  | "busy"
  | "failed"
  | "loading";

type SaveIconKind = "check" | "pending" | "offline" | "alert";

type PaneSaveUiState = {
  wrapEl: HTMLElement | null;
  buttonEl: HTMLButtonElement | null;
  iconEl: HTMLElement | null;
  iconKind: SaveIconKind | null;
  labelEl: HTMLElement | null;
  tooltipEl: HTMLElement | null;
  tooltipTitleEl: HTMLElement | null;
  tooltipMetaEl: HTMLElement | null;
  liveEl: HTMLElement | null;
  boundKey: string | null;
  slowSaveVisible: boolean;
  slowSaveTimer: ReturnType<typeof setTimeout> | null;
  slowSaveGeneration: number | null;
  lastPresentation: SavePresentation | null;
  lastAnnouncedText: string;
};

type MountedPaneSlot = {
  paneIndex: number;
  tab: NotebookTab;
  pageId: string | null;
  rootEl: HTMLElement;
  headerEl: HTMLElement;
  presenceEl: HTMLElement | null;
  activeAuthorEl: HTMLElement | null;
  activeAuthor: TeamActiveAuthorInfo | null;
  confirmEl: HTMLElement;
  bannersEl: HTMLElement;
  editorHostEl: HTMLElement;
  editor: NotebookEditorHandle | null;
  privateEditor: PrivateEditorHandle | null;
  teamEditor: TeamEditorHandle | null;
  lastPresenceSignature: string;
  lastBannerSignature: string;
  saveUi: PaneSaveUiState;
  renaming: boolean;
  renameDraft: string;
  renameError: string | null;
  renameBusy: boolean;
  renameOperationId: string | null;
  confirmingDelete: boolean;
  deleteBusy: boolean;
  deleteError: string | null;
  deleteOperationId: string | null;
};

const EDITOR_ID_STORAGE_KEY = "openclaw-notebook:editor-id";
const DEFAULT_SLOW_SAVE_DELAY_MS = 1_000;
const SVG_NS = "http://www.w3.org/2000/svg";
const TEAM_INK_LABELS: Readonly<Record<Ink, string>> = {
  default: "Default",
  sky: "Sky",
  sage: "Sage",
  lavender: "Lavender",
  amber: "Amber",
};

function createEmptyPaneSaveUi(): PaneSaveUiState {
  return {
    wrapEl: null,
    buttonEl: null,
    iconEl: null,
    iconKind: null,
    labelEl: null,
    tooltipEl: null,
    tooltipTitleEl: null,
    tooltipMetaEl: null,
    liveEl: null,
    boundKey: null,
    slowSaveVisible: false,
    slowSaveTimer: null,
    slowSaveGeneration: null,
    lastPresentation: null,
    lastAnnouncedText: "",
  };
}

function createSaveIconSvg(kind: SaveIconKind): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");

  if (kind === "check") {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", "M3.25 8.5l3 3 6.5-6.75");
    svg.append(path);
  } else if (kind === "pending") {
    const circle = document.createElementNS(SVG_NS, "circle");
    circle.setAttribute("cx", "8");
    circle.setAttribute("cy", "8");
    circle.setAttribute("r", "4.25");
    circle.setAttribute("stroke-width", "1.6");
    svg.append(circle);
  } else if (kind === "offline") {
    const cloud = document.createElementNS(SVG_NS, "path");
    cloud.setAttribute(
      "d",
      "M4.5 11.75h7a2.5 2.5 0 0 0 .4-4.96 3.75 3.75 0 0 0-7.05-1.02A2.5 2.5 0 0 0 4.5 11.75Z",
    );
    cloud.setAttribute("stroke-width", "1.4");
    const slash = document.createElementNS(SVG_NS, "path");
    slash.setAttribute("d", "M2.5 2.5l11 11");
    slash.setAttribute("stroke-width", "1.5");
    svg.append(cloud, slash);
  } else {
    const circle = document.createElementNS(SVG_NS, "circle");
    circle.setAttribute("cx", "8");
    circle.setAttribute("cy", "8");
    circle.setAttribute("r", "5.75");
    circle.setAttribute("stroke-width", "1.5");
    const stem = document.createElementNS(SVG_NS, "path");
    stem.setAttribute("d", "M8 5v3.5");
    const dot = document.createElementNS(SVG_NS, "circle");
    dot.setAttribute("cx", "8");
    dot.setAttribute("cy", "11");
    dot.setAttribute("r", "0.75");
    dot.setAttribute("fill", "currentColor");
    dot.setAttribute("stroke", "none");
    svg.append(circle, stem, dot);
  }
  return svg;
}

function resolveTabEditorId(explicitId?: string): string {
  if (explicitId) {
    return explicitId;
  }
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      const existing = window.sessionStorage.getItem(EDITOR_ID_STORAGE_KEY);
      if (existing && /^[A-Za-z0-9._:-]{1,128}$/.test(existing)) {
        return existing;
      }
      const created = generateSafeId("tab");
      window.sessionStorage.setItem(EDITOR_ID_STORAGE_KEY, created);
      return created;
    }
  } catch {
    // Fallback to ephemeral in-memory ID if sessionStorage is denied.
  }
  return generateSafeId("tab");
}

function resolveGatewayScope(host: NotebookPageHost, explicit?: string): string {
  if (explicit) {
    return explicit;
  }
  const origin = typeof window !== "undefined" && window.location ? window.location.origin : "local";
  const basePath = host.basePath ?? "";
  return `${origin}${basePath}`;
}

function parseTabParam(props?: Readonly<Record<string, string>>): NotebookTab | null {
  const fromProps = props?.tab;
  if (fromProps === "private" || fromProps === "team") {
    return fromProps;
  }
  if (typeof window !== "undefined" && window.location) {
    const queryTab = new URLSearchParams(window.location.search).get("tab");
    if (queryTab === "private" || queryTab === "team") {
      return queryTab;
    }
  }
  return null;
}

function triggerUtf8TextDownload(
  filename: string,
  text: string,
  override?: (filename: string, text: string) => void,
): void {
  if (override) {
    override(filename, text);
    return;
  }
  if (typeof document === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined") {
    return;
  }
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

function formatServerTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

function formatLastSavedTime(ms: number): string {
  try {
    const date = new Date(ms);
    const now = new Date();
    const sameDay =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    if (sameDay) {
      return date.toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
      });
    }
    return date.toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return String(ms);
  }
}

function clampPaneCount(value: number | undefined): PaneLayoutCount {
  if (value === 2 || value === 3) {
    return value;
  }
  return 1;
}

function validateTitleClient(raw: string): { ok: true; title: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "Title cannot be empty." };
  }
  if (trimmed.length > PAGE_TITLE_MAX_LENGTH) {
    return { ok: false, error: `Title cannot exceed ${PAGE_TITLE_MAX_LENGTH} characters.` };
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return { ok: false, error: "Title cannot contain line breaks or control characters." };
    }
  }
  return { ok: true, title: trimmed };
}

export function mountNotebookPage(options: NotebookPageMountOptions): MountedNotebookPage {
  const { container, host, unreadController } = options;
  const gatewayScope = resolveGatewayScope(host, options.gatewayScope);
  const editorId = resolveTabEditorId(options.editorId);
  const localStore = options.localStore ?? createNotebookLocalStore();
  const ownsLocalStore = options.localStore === undefined;
  const slowSaveDelayMs = Math.max(
    0,
    options.timings?.slowSaveDelayMs ?? DEFAULT_SLOW_SAVE_DELAY_MS,
  );
  const instanceId = generateSafeId("nb");

  let disposed = false;
  let presented = options.presented ?? true;
  let activeTab: NotebookTab = parseTabParam(options.initialProps) ?? "private";
  let session: SessionOpenResult | null = null;
  let cachedPrefs: NotebookUiPrefsRecord | null = null;
  let authBlockedMessage: string | null = null;
  let globalNotice: string | null = null;
  let ownerRecoveryExports: readonly QuarantineExportRecord[] = [];
  let lastConnected = false;
  let reconnectVerified = false;
  let reconnectVerifyInFlight: Promise<void> | null = null;
  let reconnectRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectVerifyAttempt = 0;

  const scopeState: Record<NotebookTab, ScopeWorkspaceState> = {
    private: {
      loaded: false,
      pages: [],
      paneCount: 1,
      openPageIds: [DEFAULT_PAGE_ID],
      focusedPaneIndex: 0,
    },
    team: {
      loaded: false,
      pages: [],
      paneCount: 1,
      openPageIds: [DEFAULT_PAGE_ID],
      focusedPaneIndex: 0,
    },
  };

  // Per-page provider pools (keyed by pageId within each scope)
  const privateProviders = new Map<string, PrivateNotebookProvider>();
  const teamProviders = new Map<string, TeamNotebookProvider>();
  const providerStartPromises = new Map<string, Promise<void>>();
  let mountedPanes: MountedPaneSlot[] = [];
  let paneRenderGeneration = 0;

  // Create-page inline form state
  let createFormOpen = false;
  let createFormTargetPane: number | null = null;
  let createFormDraft = "";
  let createFormError: string | null = null;
  let createFormBusy = false;
  let createFormOperationId: string | null = null;

  // History drawer state (bound to a specific scope + pageId)
  let historyOpen = false;
  let historyScope: NotebookTab = "private";
  let historyPageId: string = DEFAULT_PAGE_ID;
  let historyLoading = false;
  let historyError: string | null = null;
  let historyEntries: readonly (HistoryEntrySummary | TeamHistoryEntrySummary)[] = [];
  let selectedHistoryId: string | null = null;
  let selectedHistoryPreview: {
    historyId: string;
    text: string;
    contentHash: string;
    createdAtMs: number;
    submittersLabel: string;
  } | null = null;
  let historyActionError: string | null = null;
  let historyConfirming = false;
  let historyBusy = false;
  let lastHistoryProviderSignature = "";

  // Team personal ink state (team-only, visual only)
  let teamInks: Readonly<Record<string, Ink>> = {};
  let teamInkMembers: readonly TeamInkMemberInfo[] = [];
  let myTeamAuthorKey: string | null = null;
  let myTeamInk: Ink = "default";
  let latestTeamInksSyncedAtMs = 0;
  let teamInkSaving = false;
  let teamInkError: string | null = null;
  let pendingFocusSwatchInk: Ink | null = null;
  let lastTeamInkBarSignature = "";

  let prefsSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingPrefsPatch: Partial<{
    lastTab: NotebookTab;
    privateSelection: { anchor: number; head: number };
    privateScrollTop: number;
    teamSelection: { anchor: number; head: number };
    teamScrollTop: number;
    privatePaneCount: PaneLayoutCount;
    privateOpenPageIds: readonly string[];
    privateFocusedPane: number;
    privateCachedPages: readonly CachedPageSummary[];
    teamPaneCount: PaneLayoutCount;
    teamOpenPageIds: readonly string[];
    teamFocusedPane: number;
    teamCachedPages: readonly CachedPageSummary[];
    pageViewState: Record<string, PageViewStateEntry>;
  }> = {};

  // Build root DOM skeleton
  container.replaceChildren();
  const root = document.createElement("div");
  root.className = "oc-nb-root";
  root.dataset.testid = "notebook-root";

  const header = document.createElement("header");
  header.className = "oc-nb-header";

  const headerLeft = document.createElement("div");
  headerLeft.className = "oc-nb-header-left";

  const tabList = document.createElement("div");
  tabList.className = "oc-nb-tabs";
  tabList.setAttribute("role", "tablist");
  tabList.setAttribute("aria-label", "Notebook destination");

  const privateTabBtn = document.createElement("button");
  privateTabBtn.type = "button";
  privateTabBtn.className = "oc-nb-tab";
  privateTabBtn.setAttribute("role", "tab");
  privateTabBtn.dataset.tab = "private";
  privateTabBtn.dataset.testid = "tab-private";
  privateTabBtn.textContent = "My Notebook";

  const teamTabBtn = document.createElement("button");
  teamTabBtn.type = "button";
  teamTabBtn.className = "oc-nb-tab";
  teamTabBtn.setAttribute("role", "tab");
  teamTabBtn.dataset.tab = "team";
  teamTabBtn.dataset.testid = "tab-team";
  teamTabBtn.textContent = "Team Notebook";

  tabList.append(privateTabBtn, teamTabBtn);

  const layoutSwitch = document.createElement("div");
  layoutSwitch.className = "oc-nb-layout-switch";
  layoutSwitch.setAttribute("role", "group");
  layoutSwitch.setAttribute("aria-label", "Pane layout");
  layoutSwitch.dataset.testid = "pane-layout-switch";

  const layoutLabel = document.createElement("span");
  layoutLabel.className = "oc-nb-layout-label";
  layoutLabel.textContent = "Panes";
  layoutSwitch.append(layoutLabel);

  const layoutBtns: Record<PaneLayoutCount, HTMLButtonElement> = {
    1: document.createElement("button"),
    2: document.createElement("button"),
    3: document.createElement("button"),
  };
  for (const count of [1, 2, 3] as const) {
    const btn = layoutBtns[count];
    btn.type = "button";
    btn.className = "oc-nb-layout-btn";
    btn.dataset.testid = `layout-${count}`;
    btn.textContent = String(count);
    btn.title = `Show ${count} ${count === 1 ? "pane" : "panes"}`;
    btn.setAttribute("aria-pressed", count === 1 ? "true" : "false");
    btn.addEventListener("click", () => {
      void setPaneLayoutCount(count);
    });
    layoutSwitch.append(btn);
  }

  headerLeft.append(tabList, layoutSwitch);

  const meta = document.createElement("div");
  meta.className = "oc-nb-meta";
  meta.hidden = true;

  const presenceBar = document.createElement("div");
  presenceBar.className = "oc-nb-presence";
  presenceBar.dataset.testid = "team-presence-bar";
  presenceBar.setAttribute("aria-live", "polite");

  meta.append(presenceBar);
  let lastHeaderPresenceSignature = "";

  const actions = document.createElement("div");
  actions.className = "oc-nb-actions";

  const notifySwitchBtn = document.createElement("button");
  notifySwitchBtn.type = "button";
  notifySwitchBtn.className = "oc-nb-notify-switch";
  notifySwitchBtn.dataset.testid = "team-notifications-switch";
  notifySwitchBtn.setAttribute("role", "switch");
  notifySwitchBtn.setAttribute("aria-label", "Team Notebook notifications");
  notifySwitchBtn.setAttribute("aria-checked", "true");
  notifySwitchBtn.hidden = true;
  notifySwitchBtn.disabled = true;

  const notifySwitchTrack = document.createElement("span");
  notifySwitchTrack.className = "oc-nb-notify-switch-track";
  notifySwitchTrack.setAttribute("aria-hidden", "true");
  const notifySwitchThumb = document.createElement("span");
  notifySwitchThumb.className = "oc-nb-notify-switch-thumb";
  notifySwitchTrack.append(notifySwitchThumb);

  const notifySwitchLabel = document.createElement("span");
  notifySwitchLabel.className = "oc-nb-notify-switch-label";
  notifySwitchLabel.textContent = "Team Notebook notifications";
  notifySwitchBtn.append(notifySwitchTrack, notifySwitchLabel);

  const findBtn = document.createElement("button");
  findBtn.type = "button";
  findBtn.className = "oc-nb-btn";
  findBtn.dataset.testid = "btn-find";
  findBtn.textContent = "Find";

  const historyBtn = document.createElement("button");
  historyBtn.type = "button";
  historyBtn.className = "oc-nb-btn";
  historyBtn.dataset.testid = "btn-history";
  historyBtn.textContent = "History";

  const exportBtn = document.createElement("button");
  exportBtn.type = "button";
  exportBtn.className = "oc-nb-btn";
  exportBtn.dataset.testid = "btn-export";
  exportBtn.textContent = "Export .txt";

  actions.append(notifySwitchBtn, findBtn, historyBtn, exportBtn);
  header.append(headerLeft, meta, actions);

  const inkBar = document.createElement("div");
  inkBar.className = "oc-nb-ink-bar";
  inkBar.dataset.testid = "team-ink-bar";
  inkBar.hidden = true;

  const pagesBar = document.createElement("nav");
  pagesBar.className = "oc-nb-pages-bar";
  pagesBar.dataset.testid = "pages-bar";
  pagesBar.setAttribute("aria-label", "Notebook pages");

  const banners = document.createElement("div");
  banners.className = "oc-nb-banners";
  banners.dataset.testid = "notebook-banners";

  const workspace = document.createElement("div");
  workspace.className = "oc-nb-workspace";

  const editorPane = document.createElement("main");
  editorPane.className = "oc-nb-editor-pane";

  const panesGrid = document.createElement("div");
  panesGrid.className = "oc-nb-panes-grid";
  panesGrid.dataset.testid = "panes-grid";
  panesGrid.dataset.paneCount = "1";

  editorPane.append(panesGrid);

  const historyDrawer = document.createElement("aside");
  historyDrawer.className = "oc-nb-drawer";
  historyDrawer.dataset.testid = "history-drawer";
  historyDrawer.setAttribute("aria-label", "Notebook history");
  historyDrawer.hidden = true;

  workspace.append(editorPane, historyDrawer);
  root.append(header, inkBar, pagesBar, banners, workspace);
  container.append(root);

  function rootKeyForTab(tab: NotebookTab): string {
    if (!session) {
      return tab === "team" ? TEAM_NOTEBOOK_KEY : "private:unknown";
    }
    return tab === "team" ? (session.team.notebookKey ?? TEAM_NOTEBOOK_KEY) : session.privateNotebookKey;
  }

  function pageTitleFor(tab: NotebookTab, pageId: string): string {
    const found = scopeState[tab].pages.find((p) => p.pageId === pageId);
    if (found) {
      return found.title;
    }
    return tab === "team" ? "Team Main" : "Main";
  }

  function getFocusedPane(): MountedPaneSlot | null {
    const st = scopeState[activeTab];
    return mountedPanes[st.focusedPaneIndex] ?? mountedPanes[0] ?? null;
  }

  function getFocusedPageId(): string | null {
    const st = scopeState[activeTab];
    return st.openPageIds[st.focusedPaneIndex] ?? st.openPageIds[0] ?? null;
  }

  function isBrowserOnline(): boolean {
    if (!host.connection.connected) {
      return false;
    }
    if (typeof navigator !== "undefined" && typeof navigator.onLine === "boolean") {
      return navigator.onLine;
    }
    return true;
  }

  function isViewVisible(): boolean {
    if (!presented) {
      return false;
    }
    if (typeof document !== "undefined" && document.hidden) {
      return false;
    }
    return true;
  }

  function isPageDisplayedInActiveTab(tab: NotebookTab, pageId: string): boolean {
    if (tab !== activeTab) {
      return false;
    }
    return scopeState[tab].openPageIds.includes(pageId);
  }

  function maybeAcknowledgeVisibleTeamPage(pageId: string): void {
    if (
      !unreadController ||
      disposed ||
      !session ||
      !session.team.authorized ||
      authBlockedMessage !== null ||
      activeTab !== "team" ||
      !isViewVisible() ||
      !isBrowserOnline()
    ) {
      return;
    }
    const isRenderedInVisiblePane = mountedPanes.some(
      (slot) => slot.tab === "team" && slot.pageId === pageId && slot.editor !== null,
    );
    if (!isRenderedInVisiblePane) {
      return;
    }
    const teamState = teamProviders.get(pageId)?.getState();
    if (
      !teamState ||
      teamState.pageDeleted ||
      teamState.quarantinedText !== null ||
      teamState.resyncing ||
      teamState.appliedServerRevision === null ||
      teamState.appliedServerRevision.sequence < 1
    ) {
      return;
    }
    void unreadController.acknowledgeVisible(
      pageId,
      teamState.appliedServerRevision.epoch,
      teamState.appliedServerRevision.sequence,
    );
  }

  function acknowledgeAllVisibleTeamPanes(): void {
    if (activeTab !== "team") {
      return;
    }
    for (const slot of mountedPanes) {
      if (slot.tab === "team" && slot.pageId && slot.editor !== null) {
        maybeAcknowledgeVisibleTeamPage(slot.pageId);
      }
    }
  }

  function renderNotificationSwitch(): void {
    const teamAllowed = Boolean(
      unreadController &&
        session?.team.authorized &&
        session.team.implemented &&
        authBlockedMessage === null,
    );
    if (!teamAllowed || !unreadController) {
      notifySwitchBtn.hidden = true;
      notifySwitchBtn.disabled = true;
      return;
    }
    const snap = unreadController.getSnapshot();
    notifySwitchBtn.hidden = !snap.authorized;
    notifySwitchBtn.setAttribute("aria-checked", snap.enabled ? "true" : "false");
    notifySwitchBtn.setAttribute("aria-busy", snap.savingEnabled ? "true" : "false");
    notifySwitchBtn.disabled = !snap.loaded || snap.savingEnabled || !isBrowserOnline();
  }

  function syncAllProviderVisibility(): void {
    const viewVis = isViewVisible();
    for (const [pageId, provider] of privateProviders.entries()) {
      provider.setVisible(viewVis && isPageDisplayedInActiveTab("private", pageId));
    }
    for (const [pageId, provider] of teamProviders.entries()) {
      const shouldShow = viewVis && isPageDisplayedInActiveTab("team", pageId);
      if (!shouldShow) {
        void provider.flushLocalEdits();
      }
      provider.setVisible(shouldShow);
    }
    if (viewVis) {
      acknowledgeAllVisibleTeamPanes();
    }
  }

  function buildTeamInkDisplayState(): TeamInkDisplayState {
    const authorNames: Record<string, string> = {};
    for (const memberInfo of teamInkMembers) {
      authorNames[memberInfo.authorKey] = memberInfo.displayName;
    }
    const effectiveAuthorKey =
      myTeamAuthorKey ??
      (session?.team.authorized ? teamAuthorKeyForProfile(session.personProfileId) : null);
    if (
      effectiveAuthorKey !== null &&
      !Object.hasOwn(authorNames, effectiveAuthorKey) &&
      session?.team.displayName
    ) {
      authorNames[effectiveAuthorKey] = session.team.displayName;
    }
    return {
      myAuthorKey: effectiveAuthorKey,
      inks: teamInks,
      authorNames,
    };
  }

  function syncMountedTeamEditorInks(): void {
    const displayState = buildTeamInkDisplayState();
    for (const slot of mountedPanes) {
      if (slot.tab === "team" && slot.teamEditor) {
        slot.teamEditor.updateInkState(displayState);
      }
    }
  }

  function resetTeamInkUiState(): void {
    teamInks = {};
    teamInkMembers = [];
    myTeamAuthorKey = null;
    myTeamInk = "default";
    latestTeamInksSyncedAtMs = 0;
    teamInkSaving = false;
    teamInkError = null;
    pendingFocusSwatchInk = null;
    lastTeamInkBarSignature = "";
    inkBar.hidden = true;
    inkBar.replaceChildren();
  }

  function updatePaneActiveAuthor(slot: MountedPaneSlot): void {
    const el = slot.activeAuthorEl;
    if (!el) {
      return;
    }
    if (slot.tab !== "team" || !slot.activeAuthor) {
      el.hidden = true;
      el.replaceChildren();
      return;
    }
    el.hidden = false;
    el.dataset.ink = slot.activeAuthor.ink;
    el.setAttribute("aria-label", `Written by ${slot.activeAuthor.displayName}`);
    el.replaceChildren();
    const dot = document.createElement("span");
    dot.className = "oc-nb-ink-dot";
    dot.dataset.ink = slot.activeAuthor.ink;
    dot.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.textContent = slot.activeAuthor.displayName;
    el.append(dot, name);
  }

  function syncTeamInksFromProviderState(teamState: TeamProviderState | null): void {
    if (!teamState || teamState.inksSyncedAtMs <= 0) {
      return;
    }
    if (teamState.inksSyncedAtMs < latestTeamInksSyncedAtMs) {
      return;
    }
    const nextInks = teamState.inks;
    const nextMembers = teamState.inkMembers;
    const nextMyKey = teamState.myAuthorKey;
    const nextMyInk = teamState.myInk;
    const changed =
      myTeamAuthorKey !== nextMyKey ||
      myTeamInk !== nextMyInk ||
      JSON.stringify(teamInks) !== JSON.stringify(nextInks) ||
      JSON.stringify(teamInkMembers) !== JSON.stringify(nextMembers);
    latestTeamInksSyncedAtMs = teamState.inksSyncedAtMs;
    if (!changed) {
      return;
    }
    teamInks = nextInks;
    teamInkMembers = nextMembers;
    myTeamAuthorKey = nextMyKey;
    myTeamInk = nextMyInk;
    if (teamInkMembers.length > 0) {
      teamInkError = null;
    }
    syncMountedTeamEditorInks();
    renderTeamInkBar();
  }

  async function selectMyTeamInk(ink: Ink, restoreFocus = false): Promise<void> {
    if (
      disposed ||
      !session ||
      !session.team.authorized ||
      activeTab !== "team" ||
      teamInkSaving ||
      !isBrowserOnline()
    ) {
      return;
    }
    if (restoreFocus) {
      pendingFocusSwatchInk = ink;
    }
    teamInkSaving = true;
    teamInkError = null;
    renderTeamInkBar();
    try {
      const focusedId = getFocusedPageId();
      const provider =
        (focusedId ? teamProviders.get(focusedId) : undefined) ??
        teamProviders.values().next().value;
      const res: TeamInksSetResult = provider
        ? await provider.setMyInk(ink)
        : await host.request<TeamInksSetResult>(NOTEBOOK_RPC_METHODS.teamInksSet, { ink });
      if (disposed) {
        return;
      }
      teamInks = res.inks;
      teamInkMembers = res.members;
      myTeamAuthorKey = res.myAuthorKey;
      myTeamInk = res.myInk;
      latestTeamInksSyncedAtMs = Date.now();
      teamInkError = null;
      for (const other of teamProviders.values()) {
        other.applyInksSnapshot(res);
      }
      syncMountedTeamEditorInks();
      for (const slot of mountedPanes) {
        if (slot.tab === "team") {
          updatePanePresence(slot);
        }
      }
      renderHeaderStatusAndPresence();
    } catch (error) {
      if (!disposed) {
        teamInkError = parseRpcError(error).message;
      }
    } finally {
      teamInkSaving = false;
      if (!disposed) {
        renderTeamInkBar(true);
      }
    }
  }

  function renderTeamInkBar(force = false): void {
    const show = Boolean(
      activeTab === "team" &&
        session !== null &&
        session.team.authorized &&
        session.team.implemented &&
        authBlockedMessage === null,
    );
    inkBar.hidden = !show;
    if (!show) {
      lastTeamInkBarSignature = "hidden";
      return;
    }

    const onlineNow = isBrowserOnline();
    const membersToDisplay: readonly TeamInkMemberInfo[] =
      teamInkMembers.length > 0
        ? teamInkMembers
        : session?.team.displayName
          ? [
              {
                authorKey:
                  myTeamAuthorKey ?? teamAuthorKeyForProfile(session.personProfileId),
                displayName: session.team.displayName,
                ink: myTeamInk,
                isSelf: true,
              },
            ]
          : [];

    const sig = JSON.stringify({
      myInk: myTeamInk,
      saving: teamInkSaving,
      online: onlineNow,
      error: teamInkError,
      members: membersToDisplay,
    });
    if (!force && sig === lastTeamInkBarSignature) {
      return;
    }
    lastTeamInkBarSignature = sig;

    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const focusedSwatchInk =
      activeEl instanceof HTMLElement && inkBar.contains(activeEl)
        ? (activeEl.dataset.ink ?? null)
        : null;

    inkBar.replaceChildren();

    const picker = document.createElement("div");
    picker.className = "oc-nb-ink-picker";
    picker.dataset.testid = "team-ink-picker";
    picker.setAttribute("role", "radiogroup");
    picker.setAttribute("aria-label", "My Ink");

    const pickerLabel = document.createElement("span");
    pickerLabel.className = "oc-nb-ink-picker-label";
    pickerLabel.textContent = "My Ink";
    picker.append(pickerLabel);

    const swatchButtons: HTMLButtonElement[] = [];

    for (let i = 0; i < TEAM_INK_VALUES.length; i += 1) {
      const ink = TEAM_INK_VALUES[i]!;
      const label = TEAM_INK_LABELS[ink];
      const othersUsing = membersToDisplay.filter((m) => !m.isSelf && m.ink === ink);
      const isSelected = myTeamInk === ink;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "oc-nb-ink-swatch";
      btn.dataset.testid = `ink-swatch-${ink}`;
      btn.dataset.ink = ink;
      btn.dataset.inUse = othersUsing.length > 0 ? "true" : "false";
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", isSelected ? "true" : "false");
      btn.tabIndex = isSelected ? 0 : -1;
      btn.disabled = teamInkSaving || !onlineNow;

      const inUseText =
        othersUsing.length > 0
          ? ` (in use by ${othersUsing.map((m) => m.displayName).join(", ")})`
          : "";
      const fullLabel =
        ink === "default"
          ? `Default ink (theme text)${inUseText}`
          : `${label} ink${inUseText}`;
      btn.setAttribute("aria-label", fullLabel);
      btn.title = fullLabel;

      const dot = document.createElement("span");
      dot.className = "oc-nb-ink-swatch-dot";
      dot.dataset.ink = ink;
      dot.setAttribute("aria-hidden", "true");

      const textSpan = document.createElement("span");
      textSpan.className = "oc-nb-ink-swatch-label";
      textSpan.textContent = label;

      btn.append(dot, textSpan);

      if (othersUsing.length > 0) {
        const inUseDot = document.createElement("span");
        inUseDot.className = "oc-nb-ink-in-use";
        inUseDot.setAttribute("aria-hidden", "true");
        btn.append(inUseDot);
      }

      btn.addEventListener("click", () => {
        void selectMyTeamInk(ink);
      });

      btn.addEventListener("keydown", (event) => {
        let targetIndex: number | null = null;
        if (event.key === "ArrowRight" || event.key === "ArrowDown") {
          targetIndex = (i + 1) % TEAM_INK_VALUES.length;
        } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
          targetIndex = (i - 1 + TEAM_INK_VALUES.length) % TEAM_INK_VALUES.length;
        } else if (event.key === "Home") {
          targetIndex = 0;
        } else if (event.key === "End") {
          targetIndex = TEAM_INK_VALUES.length - 1;
        }
        if (targetIndex !== null) {
          event.preventDefault();
          const targetInk = TEAM_INK_VALUES[targetIndex]!;
          swatchButtons[targetIndex]?.focus();
          void selectMyTeamInk(targetInk, true);
        }
      });

      swatchButtons.push(btn);
      picker.append(btn);
    }

    inkBar.append(picker);

    if (membersToDisplay.length > 0) {
      const legend = document.createElement("div");
      legend.className = "oc-nb-ink-legend";
      legend.dataset.testid = "team-ink-legend";
      legend.setAttribute("aria-label", "Team ink legend");

      for (const m of membersToDisplay) {
        const item = document.createElement("span");
        item.className = "oc-nb-ink-member";
        item.dataset.testid = `ink-member-${m.authorKey}`;
        item.dataset.ink = m.ink;
        item.dataset.self = m.isSelf ? "true" : "false";

        const dot = document.createElement("span");
        dot.className = "oc-nb-ink-dot";
        dot.dataset.ink = m.ink;
        dot.setAttribute("aria-hidden", "true");

        const name = document.createElement("span");
        name.className = "oc-nb-ink-member-name";
        name.textContent = m.isSelf ? `${m.displayName} (You)` : m.displayName;

        item.append(dot, name);
        legend.append(item);
      }
      inkBar.append(legend);
    }

    if (teamInkError) {
      const err = document.createElement("span");
      err.className = "oc-nb-inline-error";
      err.dataset.testid = "team-ink-error";
      err.setAttribute("role", "alert");
      err.textContent = teamInkError;
      inkBar.append(err);
    }

    const restoreInk = !teamInkSaving ? (pendingFocusSwatchInk ?? focusedSwatchInk) : focusedSwatchInk;
    if (!teamInkSaving) {
      pendingFocusSwatchInk = null;
    }
    if (restoreInk !== null) {
      const target = swatchButtons.find((btn) => btn.dataset.ink === restoreInk);
      target?.focus();
    }
  }

  function setAllProvidersOnline(nextOnline: boolean): void {
    for (const provider of privateProviders.values()) {
      provider.setOnline(nextOnline);
    }
    for (const provider of teamProviders.values()) {
      provider.setOnline(nextOnline);
    }
    renderNotificationSwitch();
    renderTeamInkBar();
  }

  async function flushUiPrefsSaveNow(): Promise<void> {
    if (!session) {
      pendingPrefsPatch = {};
      return;
    }
    if (prefsSaveTimer !== null) {
      clearTimeout(prefsSaveTimer);
      prefsSaveTimer = null;
    }
    const keys = Object.keys(pendingPrefsPatch);
    if (keys.length === 0) {
      return;
    }
    const toSave = pendingPrefsPatch;
    pendingPrefsPatch = {};
    const profileId = session.personProfileId;
    try {
      const saved = await localStore.saveUiPrefs(gatewayScope, profileId, toSave);
      cachedPrefs = saved;
    } catch {
      // Ignore best-effort UI preference persistence errors.
    }
  }

  function queueUiPrefsSave(patch: typeof pendingPrefsPatch): void {
    if (!session || disposed) {
      return;
    }
    const mergedPageViewState =
      patch.pageViewState || pendingPrefsPatch.pageViewState
        ? {
            ...(pendingPrefsPatch.pageViewState ?? {}),
            ...(patch.pageViewState ?? {}),
          }
        : undefined;
    pendingPrefsPatch = {
      ...pendingPrefsPatch,
      ...patch,
      ...(mergedPageViewState !== undefined ? { pageViewState: mergedPageViewState } : {}),
    };
    if (prefsSaveTimer !== null) {
      return;
    }
    prefsSaveTimer = setTimeout(() => {
      prefsSaveTimer = null;
      void flushUiPrefsSaveNow();
    }, 180);
  }

  function persistScopeLayoutPrefs(tab: NotebookTab): Promise<void> {
    const st = scopeState[tab];
    const cleanIds = st.openPageIds.filter((id): id is string => typeof id === "string" && id.length > 0);
    if (tab === "private") {
      queueUiPrefsSave({
        privatePaneCount: st.paneCount,
        privateOpenPageIds: cleanIds,
        privateFocusedPane: st.focusedPaneIndex,
      });
    } else {
      queueUiPrefsSave({
        teamPaneCount: st.paneCount,
        teamOpenPageIds: cleanIds,
        teamFocusedPane: st.focusedPaneIndex,
      });
    }
    return flushUiPrefsSaveNow();
  }

  function updateTabRoute(tab: NotebookTab): void {
    if (host.navigation) {
      host.navigation.openPage({ id: "notebook", params: { tab } }, { replace: true });
      return;
    }
    if (typeof window !== "undefined" && window.history && window.location) {
      try {
        const url = new URL(window.location.href);
        url.searchParams.set("tab", tab);
        window.history.replaceState(null, "", url.toString());
      } catch {
        // Ignore history restrictions in non-HTTP test environments.
      }
    }
  }

  function getProviderStatus(tab: NotebookTab, pageId: string | null): SaveStatusSnapshot | null {
    if (!pageId) {
      return null;
    }
    if (tab === "private") {
      return privateProviders.get(pageId)?.getState().saveStatus ?? null;
    }
    return teamProviders.get(pageId)?.getState().saveStatus ?? null;
  }

  function isCapacityOrMaintenanceStatus(saveStatus: SaveStatusSnapshot | null): boolean {
    if (!saveStatus) {
      return false;
    }
    return Boolean(
      saveStatus.maintenanceRequired ||
        saveStatus.errorCode === "SERVER_CAPACITY_EXCEEDED" ||
        saveStatus.errorCode === "WORKER_TIMEOUT",
    );
  }

  function shouldShowPageChipDirty(tab: NotebookTab, pageId: string): boolean {
    const st = getProviderStatus(tab, pageId);
    if (!st) {
      return false;
    }
    if (st.status === "offline-device" || st.status === "failed" || isCapacityOrMaintenanceStatus(st)) {
      return true;
    }
    if (st.pendingCount <= 0) {
      return false;
    }
    const mountedSlot = mountedPanes.find((slot) => slot.tab === tab && slot.pageId === pageId);
    if (!mountedSlot) {
      return true;
    }
    return mountedSlot.saveUi.slowSaveVisible;
  }

  function syncPageChipDirty(tab: NotebookTab, pageId: string): void {
    if (tab !== activeTab) {
      return;
    }
    const chip = Array.from(
      pagesBar.querySelectorAll<HTMLButtonElement>("button.oc-nb-page-chip"),
    ).find((el) => el.dataset.pageId === pageId);
    if (!chip) {
      return;
    }
    const showDirty = shouldShowPageChipDirty(tab, pageId);
    const existingDot = chip.querySelector(".oc-nb-page-chip-dirty");
    if (showDirty && !existingDot) {
      const dot = document.createElement("span");
      dot.className = "oc-nb-page-chip-dirty";
      dot.title = "Unsaved local changes";
      dot.setAttribute("aria-label", "Unsaved local changes");
      const badge = chip.querySelector(".oc-nb-page-chip-badge");
      if (badge) {
        chip.insertBefore(dot, badge);
      } else {
        chip.append(dot);
      }
    } else if (!showDirty && existingDot) {
      existingDot.remove();
    }
  }

  function computePresenceSignature(
    teamState: TeamProviderState | null,
    showPrefix: boolean,
  ): string {
    if (activeTab !== "team" || !teamState) {
      return "none";
    }
    if (!teamState.online) {
      return `offline:${showPrefix ? "1" : "0"}`;
    }
    if (teamState.resyncing) {
      return `resync:${showPrefix ? "1" : "0"}`;
    }
    const remote = teamState.presence
      .filter((entry) => !entry.isSelf)
      .map((entry) => {
        const ink =
          entry.authorKey !== undefined && Object.hasOwn(teamInks, entry.authorKey)
            ? teamInks[entry.authorKey]!
            : "";
        return `${entry.instanceId}|${entry.displayName}|${entry.color}|${ink}`;
      })
      .join(",");
    return `online:${showPrefix ? "1" : "0"}:${remote}`;
  }

  function clearSlotSaveTimer(slot: MountedPaneSlot): void {
    if (slot.saveUi.slowSaveTimer !== null) {
      clearTimeout(slot.saveUi.slowSaveTimer);
      slot.saveUi.slowSaveTimer = null;
    }
    slot.saveUi.slowSaveVisible = false;
    slot.saveUi.slowSaveGeneration = null;
  }

  function alignSaveTooltip(slot: MountedPaneSlot): void {
    const wrap = slot.saveUi.wrapEl;
    if (!wrap) {
      return;
    }
    const wrapRect = wrap.getBoundingClientRect();
    const paneRect = slot.rootEl.getBoundingClientRect();
    const roomOnLeft = wrapRect.right - paneRect.left;
    const roomOnRight = paneRect.right - wrapRect.left;
    wrap.dataset.tooltipAlign = roomOnLeft < 240 && roomOnRight > roomOnLeft ? "left" : "right";
  }

  function ensurePaneSaveUi(slot: MountedPaneSlot): HTMLElement {
    if (slot.saveUi.wrapEl) {
      return slot.saveUi.wrapEl;
    }
    const wrapEl = document.createElement("span");
    wrapEl.className = "oc-nb-save-wrap";
    wrapEl.dataset.tooltipAlign = "right";

    const tooltipId = `oc-nb-save-tip-${instanceId}-${slot.paneIndex}`;

    const buttonEl = document.createElement("button");
    buttonEl.type = "button";
    buttonEl.className = "oc-nb-save-indicator";
    buttonEl.dataset.testid = `pane-status-${slot.paneIndex}`;
    buttonEl.setAttribute("aria-describedby", tooltipId);

    const iconEl = document.createElement("span");
    iconEl.className = "oc-nb-save-icon";
    iconEl.setAttribute("aria-hidden", "true");

    const labelEl = document.createElement("span");
    labelEl.className = "oc-nb-save-label";
    labelEl.hidden = true;

    buttonEl.append(iconEl, labelEl);

    const tooltipEl = document.createElement("div");
    tooltipEl.className = "oc-nb-save-tooltip";
    tooltipEl.id = tooltipId;
    tooltipEl.dataset.testid = `pane-status-tooltip-${slot.paneIndex}`;
    tooltipEl.setAttribute("role", "tooltip");

    const tooltipTitleEl = document.createElement("div");
    tooltipTitleEl.className = "oc-nb-save-tooltip-title";

    const tooltipMetaEl = document.createElement("div");
    tooltipMetaEl.className = "oc-nb-save-tooltip-meta";

    tooltipEl.append(tooltipTitleEl, tooltipMetaEl);

    const liveEl = document.createElement("span");
    liveEl.className = "oc-nb-sr-only";
    liveEl.setAttribute("role", "status");
    liveEl.setAttribute("aria-live", "polite");
    liveEl.setAttribute("aria-atomic", "true");

    wrapEl.addEventListener("mouseenter", () => {
      delete wrapEl.dataset.tooltipDismissed;
      alignSaveTooltip(slot);
    });
    wrapEl.addEventListener("mouseleave", () => {
      delete wrapEl.dataset.tooltipDismissed;
    });
    buttonEl.addEventListener("focus", () => {
      delete wrapEl.dataset.tooltipDismissed;
      alignSaveTooltip(slot);
    });
    buttonEl.addEventListener("blur", () => {
      delete wrapEl.dataset.tooltipDismissed;
    });
    buttonEl.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        wrapEl.dataset.tooltipDismissed = "true";
      }
    });

    wrapEl.append(buttonEl, tooltipEl, liveEl);

    slot.saveUi.wrapEl = wrapEl;
    slot.saveUi.buttonEl = buttonEl;
    slot.saveUi.iconEl = iconEl;
    slot.saveUi.labelEl = labelEl;
    slot.saveUi.tooltipEl = tooltipEl;
    slot.saveUi.tooltipTitleEl = tooltipTitleEl;
    slot.saveUi.tooltipMetaEl = tooltipMetaEl;
    slot.saveUi.liveEl = liveEl;
    return wrapEl;
  }

  function resolvePaneSaveView(slot: MountedPaneSlot): {
    dataStatus: string;
    presentation: SavePresentation;
    icon: SaveIconKind;
    visibleLabel: string;
    tooltipTitle: string;
    tooltipMeta: string;
    ariaLabel: string;
    announce: string | null;
    generation?: number;
    ackedGeneration?: number;
    lastConfirmedSaveAtMs?: number;
  } {
    if (!slot.pageId) {
      return {
        dataStatus: "connecting",
        presentation: "loading",
        icon: "pending",
        visibleLabel: "",
        tooltipTitle: "Select a page",
        tooltipMeta: "",
        ariaLabel: "Select a page",
        announce: null,
      };
    }

    const privState =
      slot.tab === "private" ? (privateProviders.get(slot.pageId)?.getState() ?? null) : null;
    const teamState =
      slot.tab === "team" ? (teamProviders.get(slot.pageId)?.getState() ?? null) : null;
    const saveStatus = slot.tab === "private" ? (privState?.saveStatus ?? null) : (teamState?.saveStatus ?? null);
    const providerOnline = slot.tab === "private" ? (privState?.online ?? isBrowserOnline()) : (teamState?.online ?? isBrowserOnline());
    const pageDeleted = slot.tab === "private" ? Boolean(privState?.pageDeleted) : Boolean(teamState?.pageDeleted);

    if (!saveStatus) {
      return {
        dataStatus: "connecting",
        presentation: "loading",
        icon: "pending",
        visibleLabel: "",
        tooltipTitle: "Connecting…",
        tooltipMeta: "Syncing page state with server",
        ariaLabel: "Connecting to server",
        announce: null,
      };
    }

    const savedTime =
      saveStatus.lastConfirmedSaveAtMs !== undefined
        ? formatLastSavedTime(saveStatus.lastConfirmedSaveAtMs)
        : null;
    const commonMeta = {
      generation: saveStatus.generation,
      ackedGeneration: saveStatus.ackedGeneration,
      ...(saveStatus.lastConfirmedSaveAtMs !== undefined
        ? { lastConfirmedSaveAtMs: saveStatus.lastConfirmedSaveAtMs }
        : {}),
    };

    if (saveStatus.status === "failed") {
      let visibleLabel = "Save failed";
      let tooltipTitle = "Save failed";
      let tooltipMeta =
        saveStatus.errorMessage ?? "Keep this tab open to retry or export a .txt copy.";

      if (saveStatus.conflictActive) {
        visibleLabel = "Conflict";
        tooltipTitle = "Save conflict — choose a version";
        tooltipMeta = "Another device saved a newer revision. Review options below.";
      } else if (saveStatus.storageUnavailable) {
        visibleLabel = "Storage error";
        tooltipTitle = "Browser local storage unavailable";
        tooltipMeta = "Offline durability is inactive. Keep this tab open and export a .txt copy.";
      } else if (pageDeleted) {
        visibleLabel = "Page deleted";
        tooltipTitle = "This page was deleted on another device";
        tooltipMeta = "Export any unsaved edits before refreshing pages.";
      } else if (saveStatus.quarantined) {
        visibleLabel = "Sync stopped";
        tooltipTitle = "Sync stopped — export pending edits";
        tooltipMeta =
          saveStatus.errorMessage ?? "Pending edits could not be synced. Export a .txt copy.";
      }

      const ariaLabel = `${tooltipTitle}. ${tooltipMeta}`;
      return {
        ...commonMeta,
        dataStatus: "failed",
        presentation: "failed",
        icon: "alert",
        visibleLabel,
        tooltipTitle,
        tooltipMeta,
        ariaLabel,
        announce: ariaLabel,
      };
    }

    if (isCapacityOrMaintenanceStatus(saveStatus)) {
      const tooltipTitle = "Server busy — retrying automatically";
      const tooltipMeta = savedTime
        ? `Local edits are preserved. Last saved ${savedTime}.`
        : "Local edits are preserved. You can retry or export below.";
      return {
        ...commonMeta,
        dataStatus: saveStatus.status,
        presentation: "busy",
        icon: "alert",
        visibleLabel: "Server busy",
        tooltipTitle,
        tooltipMeta,
        ariaLabel: `${tooltipTitle}. ${tooltipMeta}`,
        announce: tooltipTitle,
      };
    }

    if (saveStatus.status === "offline-device") {
      const tooltipTitle = "Offline — saved on this device";
      const tooltipMeta = savedTime
        ? `Pending changes will sync when reconnected. Last server save ${savedTime}.`
        : "Pending changes will sync automatically when you reconnect.";
      return {
        ...commonMeta,
        dataStatus: "offline-device",
        presentation: "offline",
        icon: "offline",
        visibleLabel: "Offline · Saved locally",
        tooltipTitle,
        tooltipMeta,
        ariaLabel: `${tooltipTitle}. ${tooltipMeta}`,
        announce: `${tooltipTitle}. Pending changes will sync when reconnected.`,
      };
    }

    if (saveStatus.status === "saving-locally" || saveStatus.status === "device-syncing") {
      if (slot.saveUi.slowSaveVisible) {
        const tooltipTitle = "Saving…";
        const tooltipMeta =
          saveStatus.status === "device-syncing"
            ? savedTime
              ? `Saved on this device, syncing to server. Last server save ${savedTime}.`
              : "Saved on this device, syncing to server."
            : "Saving changes to server…";
        return {
          ...commonMeta,
          dataStatus: saveStatus.status,
          presentation: "saving-slow",
          icon: "pending",
          visibleLabel: "Saving…",
          tooltipTitle,
          tooltipMeta,
          ariaLabel: `${tooltipTitle} ${tooltipMeta}`,
          announce: "Saving changes…",
        };
      }

      const tooltipTitle =
        saveStatus.status === "device-syncing"
          ? "Saved on this device · Syncing"
          : "Changes pending";
      const tooltipMeta = savedTime
        ? `Syncing to server. Last server save ${savedTime}.`
        : "Syncing changes to server.";
      return {
        ...commonMeta,
        dataStatus: saveStatus.status,
        presentation: "pending-quiet",
        icon: "pending",
        visibleLabel: "",
        tooltipTitle,
        tooltipMeta,
        ariaLabel: `${tooltipTitle}. ${tooltipMeta}`,
        announce: null,
      };
    }

    if (!providerOnline && savedTime === null) {
      const tooltipTitle = "Offline";
      const tooltipMeta = "Not yet connected to server. New edits will be saved on this device.";
      return {
        ...commonMeta,
        dataStatus: "server",
        presentation: "offline",
        icon: "offline",
        visibleLabel: "Offline",
        tooltipTitle,
        tooltipMeta,
        ariaLabel: `${tooltipTitle}. ${tooltipMeta}`,
        announce: "Offline.",
      };
    }

    if (saveStatus.errorCode !== undefined && savedTime === null) {
      const tooltipTitle = "Unable to confirm server sync";
      const tooltipMeta = saveStatus.errorMessage ?? "Check your connection or retry.";
      return {
        ...commonMeta,
        dataStatus: "server",
        presentation: "failed",
        icon: "alert",
        visibleLabel: "Sync error",
        tooltipTitle,
        tooltipMeta,
        ariaLabel: `${tooltipTitle}. ${tooltipMeta}`,
        announce: `${tooltipTitle}. ${tooltipMeta}`,
      };
    }

    const tooltipTitle = "All changes saved";
    const tooltipMeta = !providerOnline
      ? savedTime
        ? `Offline · Last saved ${savedTime}`
        : "Offline · No unsaved changes"
      : savedTime
        ? `Last saved ${savedTime}`
        : "Confirmed by server";
    const ariaLabel = savedTime
      ? !providerOnline
        ? `All changes saved. Offline. Last saved ${savedTime}`
        : `All changes saved. Last saved ${savedTime}`
      : "All changes saved";
    const shouldAnnounceRecovery =
      slot.saveUi.lastPresentation === "saving-slow" ||
      slot.saveUi.lastPresentation === "offline" ||
      slot.saveUi.lastPresentation === "busy" ||
      slot.saveUi.lastPresentation === "failed";

    return {
      ...commonMeta,
      dataStatus: "server",
      presentation: "saved",
      icon: "check",
      visibleLabel: "",
      tooltipTitle,
      tooltipMeta,
      ariaLabel,
      announce: shouldAnnounceRecovery ? ariaLabel : null,
    };
  }

  function updatePaneSaveIndicator(slot: MountedPaneSlot): void {
    const nextKey = slot.pageId ? `${slot.tab}:${slot.pageId}` : null;
    if (slot.saveUi.boundKey !== nextKey) {
      clearSlotSaveTimer(slot);
      slot.saveUi.boundKey = nextKey;
      slot.saveUi.lastPresentation = null;
      slot.saveUi.lastAnnouncedText = "";
    }

    if (!slot.pageId) {
      clearSlotSaveTimer(slot);
      return;
    }

    const saveStatus = getProviderStatus(slot.tab, slot.pageId);
    const isOnlinePending = Boolean(
      saveStatus &&
        !isCapacityOrMaintenanceStatus(saveStatus) &&
        (saveStatus.status === "saving-locally" || saveStatus.status === "device-syncing"),
    );

    if (isOnlinePending && saveStatus) {
      if (!slot.saveUi.slowSaveVisible) {
        const currentGeneration = saveStatus.generation;
        if (
          slot.saveUi.slowSaveTimer === null ||
          slot.saveUi.slowSaveGeneration !== currentGeneration
        ) {
          if (slot.saveUi.slowSaveTimer !== null) {
            clearTimeout(slot.saveUi.slowSaveTimer);
            slot.saveUi.slowSaveTimer = null;
          }
          const expectedKey = nextKey;
          slot.saveUi.slowSaveGeneration = currentGeneration;
          slot.saveUi.slowSaveTimer = setTimeout(() => {
            slot.saveUi.slowSaveTimer = null;
            if (
              disposed ||
              slot.tab !== activeTab ||
              slot.saveUi.boundKey !== expectedKey ||
              !mountedPanes.includes(slot)
            ) {
              return;
            }
            const latestStatus = slot.pageId ? getProviderStatus(slot.tab, slot.pageId) : null;
            const stillOnlinePending = Boolean(
              latestStatus &&
                !isCapacityOrMaintenanceStatus(latestStatus) &&
                (latestStatus.status === "saving-locally" ||
                  latestStatus.status === "device-syncing"),
            );
            if (!stillOnlinePending) {
              clearSlotSaveTimer(slot);
              return;
            }
            if (latestStatus && latestStatus.generation !== currentGeneration) {
              updatePaneSaveIndicator(slot);
              return;
            }
            slot.saveUi.slowSaveVisible = true;
            updatePaneSaveIndicator(slot);
            if (slot.pageId) {
              syncPageChipDirty(slot.tab, slot.pageId);
            }
          }, slowSaveDelayMs);
        }
      }
    } else {
      clearSlotSaveTimer(slot);
    }

    const buttonEl = slot.saveUi.buttonEl;
    const iconEl = slot.saveUi.iconEl;
    const labelEl = slot.saveUi.labelEl;
    const tooltipTitleEl = slot.saveUi.tooltipTitleEl;
    const tooltipMetaEl = slot.saveUi.tooltipMetaEl;
    const liveEl = slot.saveUi.liveEl;
    if (!buttonEl || !iconEl || !labelEl || !tooltipTitleEl || !tooltipMetaEl || !liveEl) {
      return;
    }

    const view = resolvePaneSaveView(slot);
    buttonEl.dataset.testid = `pane-status-${slot.paneIndex}`;
    buttonEl.dataset.status = view.dataStatus;
    buttonEl.dataset.presentation = view.presentation;
    buttonEl.dataset.icon = view.icon;
    if (view.generation !== undefined) {
      buttonEl.dataset.generation = String(view.generation);
    } else {
      delete buttonEl.dataset.generation;
    }
    if (view.ackedGeneration !== undefined) {
      buttonEl.dataset.ackedGeneration = String(view.ackedGeneration);
    } else {
      delete buttonEl.dataset.ackedGeneration;
    }
    if (view.lastConfirmedSaveAtMs !== undefined) {
      buttonEl.dataset.lastSavedMs = String(view.lastConfirmedSaveAtMs);
    } else {
      delete buttonEl.dataset.lastSavedMs;
    }
    buttonEl.setAttribute("aria-label", view.ariaLabel);

    if (slot.saveUi.iconKind !== view.icon) {
      iconEl.replaceChildren(createSaveIconSvg(view.icon));
      slot.saveUi.iconKind = view.icon;
    }

    if (view.visibleLabel.length > 0) {
      if (labelEl.textContent !== view.visibleLabel) {
        labelEl.textContent = view.visibleLabel;
      }
      labelEl.hidden = false;
    } else {
      if (labelEl.textContent !== "") {
        labelEl.textContent = "";
      }
      labelEl.hidden = true;
    }

    if (tooltipTitleEl.textContent !== view.tooltipTitle) {
      tooltipTitleEl.textContent = view.tooltipTitle;
    }
    if (tooltipMetaEl.textContent !== view.tooltipMeta) {
      tooltipMetaEl.textContent = view.tooltipMeta;
    }
    tooltipMetaEl.hidden = view.tooltipMeta.length === 0;

    if (view.announce && view.announce !== slot.saveUi.lastAnnouncedText) {
      slot.saveUi.lastAnnouncedText = view.announce;
      liveEl.textContent = view.announce;
    } else if (view.presentation === "saved" && !view.announce) {
      slot.saveUi.lastAnnouncedText = "";
    }

    slot.saveUi.lastPresentation = view.presentation;
  }

  function updatePanePresence(slot: MountedPaneSlot, force = false): void {
    if (slot.tab !== "team" || !slot.pageId || !slot.presenceEl) {
      return;
    }
    const teamState = teamProviders.get(slot.pageId)?.getState() ?? null;
    const sig = computePresenceSignature(teamState, false);
    if (!force && sig === slot.lastPresenceSignature) {
      return;
    }
    slot.lastPresenceSignature = sig;
    renderPresenceInto(slot.presenceEl, teamState, false);
  }

  function renderHeaderStatusAndPresence(): void {
    const focusedPageId = getFocusedPageId();
    const showTeamMeta = activeTab === "team" && session !== null && authBlockedMessage === null;
    meta.hidden = !showTeamMeta;

    const teamState =
      showTeamMeta && focusedPageId
        ? (teamProviders.get(focusedPageId)?.getState() ?? null)
        : null;
    const sig = computePresenceSignature(teamState, true);
    if (sig === lastHeaderPresenceSignature) {
      return;
    }
    lastHeaderPresenceSignature = sig;
    renderPresenceInto(presenceBar, teamState, true);
  }

  function renderPresenceInto(
    targetEl: HTMLElement,
    teamState: TeamProviderState | null,
    showPrefix: boolean,
  ): void {
    targetEl.replaceChildren();
    if (activeTab !== "team" || !teamState) {
      return;
    }
    if (!teamState.online) {
      const offlineBadge = document.createElement("span");
      offlineBadge.className = "oc-nb-presence-pill";
      offlineBadge.textContent = showPrefix ? "Team offline (live cursors paused)" : "Offline";
      targetEl.append(offlineBadge);
      return;
    }
    if (teamState.resyncing) {
      const syncingBadge = document.createElement("span");
      syncingBadge.className = "oc-nb-presence-pill";
      syncingBadge.textContent = showPrefix ? "Team resyncing…" : "Resyncing…";
      targetEl.append(syncingBadge);
      return;
    }

    const remoteEntries = teamState.presence.filter((entry) => !entry.isSelf);
    if (remoteEntries.length === 0) {
      if (showPrefix) {
        const solo = document.createElement("span");
        solo.textContent = "Team Notebook · Only you here";
        targetEl.append(solo);
      }
      return;
    }

    if (showPrefix) {
      const label = document.createElement("span");
      label.textContent = "Team Notebook ·";
      targetEl.append(label);
    }

    const counts = new Map<string, number>();
    for (const entry of remoteEntries) {
      counts.set(entry.displayName, (counts.get(entry.displayName) ?? 0) + 1);
    }
    const seen = new Map<string, number>();

    for (const entry of remoteEntries) {
      const pill = document.createElement("span");
      pill.className = "oc-nb-presence-pill";
      pill.dataset.instanceId = entry.instanceId;

      const dot = document.createElement("span");
      const entryInk =
        entry.authorKey !== undefined && Object.hasOwn(teamInks, entry.authorKey)
          ? teamInks[entry.authorKey]
          : undefined;
      if (isValidInk(entryInk)) {
        dot.className = "oc-nb-presence-dot oc-nb-ink-dot";
        dot.dataset.ink = entryInk;
      } else {
        dot.className = "oc-nb-presence-dot";
        dot.style.backgroundColor = entry.color;
      }
      dot.setAttribute("aria-hidden", "true");

      const totalForUser = counts.get(entry.displayName) ?? 1;
      const idx = (seen.get(entry.displayName) ?? 0) + 1;
      seen.set(entry.displayName, idx);
      const nameText = document.createElement("span");
      nameText.textContent =
        totalForUser > 1 ? `${entry.displayName} (${idx}) online` : `${entry.displayName} online`;

      pill.append(dot, nameText);
      targetEl.append(pill);
    }
  }

  function renderTabsAndLayoutControls(): void {
    privateTabBtn.setAttribute("aria-selected", activeTab === "private" ? "true" : "false");
    teamTabBtn.setAttribute("aria-selected", activeTab === "team" ? "true" : "false");
    const teamAllowed = Boolean(session?.team.authorized && session.team.implemented);
    teamTabBtn.hidden = !teamAllowed;
    teamTabBtn.disabled = !teamAllowed;

    const st = scopeState[activeTab];
    for (const count of [1, 2, 3] as const) {
      const btn = layoutBtns[count];
      btn.setAttribute("aria-pressed", st.paneCount === count ? "true" : "false");
      btn.disabled = !session || authBlockedMessage !== null;
    }
    panesGrid.dataset.paneCount = String(st.paneCount);
    renderNotificationSwitch();
    renderTeamInkBar();
  }

  function recoveryExportFilename(rec: QuarantineExportRecord): string {
    const prefix = rec.scope === "private" ? "private-notebook" : "team-notebook";
    const pageMarker = ":page:";
    const pageIdx = rec.notebookKey.indexOf(pageMarker);
    if (pageIdx !== -1) {
      const pageSlug = rec.notebookKey.slice(pageIdx + pageMarker.length).replace(/[^A-Za-z0-9_-]/g, "");
      if (pageSlug.length > 0) {
        return `${prefix}-recovered-${pageSlug}-${rec.editorId}.txt`;
      }
    }
    return `${prefix}-recovered-${rec.editorId}.txt`;
  }

  async function refreshOwnerRecoveryExports(): Promise<void> {
    if (disposed || !session) {
      return;
    }
    const profileId = session.personProfileId;
    try {
      const next = await localStore.listOwnerRecoveryExports(gatewayScope, profileId);
      if (!disposed && session?.personProfileId === profileId) {
        ownerRecoveryExports = next;
        renderGlobalBanners();
      }
    } catch {
      // Ignore best-effort recovery list errors.
    }
  }

  async function dismissDeletedPageRecovery(tab: NotebookTab, pageId: string): Promise<void> {
    if (disposed || !session) {
      return;
    }
    const profileId = session.personProfileId;
    const targetNotebookKey = notebookKeyForPage(rootKeyForTab(tab), pageId);
    try {
      const own = await localStore.listOwnerRecoveryExports(gatewayScope, profileId);
      const matchingIds = own
        .filter(
          (rec) =>
            rec.personProfileId === profileId &&
            rec.scope === tab &&
            rec.notebookKey === targetNotebookKey &&
            rec.reason === "PAGE_DELETED",
        )
        .map((rec) => rec.quarantineId);
      if (matchingIds.length > 0) {
        await localStore.deleteQuarantineExports(gatewayScope, profileId, matchingIds);
      }
    } catch {
      // Ignore cleanup errors.
    }
    await disposeSingleProvider(tab, pageId);
    await loadPageCatalog(tab, true);
    if (disposed) {
      return;
    }
    reconcileOpenPanesWithCatalog(tab);
    if (tab === activeTab) {
      await Promise.all([persistScopeLayoutPrefs(tab), renderActivePanes()]);
    } else {
      await persistScopeLayoutPrefs(tab);
    }
    await refreshOwnerRecoveryExports();
  }

  function renderGlobalBanners(): void {
    banners.replaceChildren();

    const unreadError = unreadController?.getSnapshot().error ?? null;
    if (unreadError && session?.team.authorized && authBlockedMessage === null) {
      const card = document.createElement("div");
      card.className = "oc-nb-banner oc-nb-banner-danger";
      card.dataset.testid = "team-notifications-error";
      card.setAttribute("role", "alert");
      const body = document.createElement("div");
      body.className = "oc-nb-banner-body";
      body.textContent = `Could not save Team Notebook notifications setting: ${unreadError}`;
      card.append(body);
      banners.append(card);
    }

    if (globalNotice) {
      const card = document.createElement("div");
      card.className = "oc-nb-banner oc-nb-banner-info";
      card.dataset.testid = "notebook-notice-banner";
      const body = document.createElement("div");
      body.className = "oc-nb-banner-body";
      body.textContent = globalNotice;
      const dismissBtn = document.createElement("button");
      dismissBtn.type = "button";
      dismissBtn.className = "oc-nb-btn oc-nb-btn-sm";
      dismissBtn.textContent = "Dismiss";
      dismissBtn.addEventListener("click", () => {
        globalNotice = null;
        renderGlobalBanners();
      });
      card.append(body, dismissBtn);
      banners.append(card);
    }

    // F5 + F1 Owner-ONLY bounded recovery banner (account-switch AND remotely deleted pages)
    if (session && ownerRecoveryExports.length > 0) {
      const authenticatedProfileId = session.personProfileId;
      const mountedDeletedKeys = new Set<string>();
      for (const slot of mountedPanes) {
        if (!slot.pageId) {
          continue;
        }
        const isLiveDeletedQuarantine =
          slot.tab === "private"
            ? Boolean(
                privateProviders.get(slot.pageId)?.getState().pageDeleted &&
                  privateProviders.get(slot.pageId)?.getState().quarantinedText !== null,
              )
            : Boolean(
                teamProviders.get(slot.pageId)?.getState().pageDeleted &&
                  teamProviders.get(slot.pageId)?.getState().quarantinedText !== null,
              );
        if (isLiveDeletedQuarantine) {
          mountedDeletedKeys.add(notebookKeyForPage(rootKeyForTab(slot.tab), slot.pageId));
        }
      }

      const ownRecords = ownerRecoveryExports.filter(
        (rec) =>
          rec.personProfileId === authenticatedProfileId &&
          !mountedDeletedKeys.has(rec.notebookKey),
      );
      if (ownRecords.length > 0) {
        const card = document.createElement("div");
        card.className = "oc-nb-banner oc-nb-banner-warn";
        card.dataset.testid = "owner-recovery-banner";

        const hasDeletedPageRec = ownRecords.some((r) => r.reason === "PAGE_DELETED");
        const allDeletedPageRec = ownRecords.every((r) => r.reason === "PAGE_DELETED");
        const body = document.createElement("div");
        body.className = "oc-nb-banner-body";
        body.textContent = allDeletedPageRec
          ? `You have ${ownRecords.length} unsynced local draft(s) from page(s) deleted on another device. Export a .txt backup or dismiss to permanently delete them from this device.`
          : hasDeletedPageRec
            ? `You have ${ownRecords.length} unsynced local draft(s) from an earlier session or deleted page on this browser. Export a .txt backup or dismiss to permanently delete them from this device.`
            : `You have ${ownRecords.length} unsynced local draft(s) from an earlier session on this browser. Export a .txt backup or dismiss to permanently delete them from this device.`;

        const btnGroup = document.createElement("div");
        btnGroup.className = "oc-nb-banner-actions";

        const expBtn = document.createElement("button");
        expBtn.type = "button";
        expBtn.className = "oc-nb-btn oc-nb-btn-primary";
        expBtn.dataset.testid = "btn-export-owner-recovery";
        expBtn.textContent = "Export recovered pending .txt";
        expBtn.addEventListener("click", () => {
          const ids = ownRecords.map((r) => r.quarantineId);
          for (const rec of ownRecords) {
            triggerUtf8TextDownload(
              recoveryExportFilename(rec),
              rec.text,
              options.onExportDownload,
            );
          }
          void localStore
            .deleteQuarantineExports(gatewayScope, authenticatedProfileId, ids)
            .catch(() => {})
            .finally(() => {
              ownerRecoveryExports = ownerRecoveryExports.filter(
                (r) => !ids.includes(r.quarantineId),
              );
              renderGlobalBanners();
            });
        });

        const dismissBtn = document.createElement("button");
        dismissBtn.type = "button";
        dismissBtn.className = "oc-nb-btn";
        dismissBtn.dataset.testid = "btn-dismiss-owner-recovery";
        dismissBtn.textContent = "Dismiss & delete";
        dismissBtn.addEventListener("click", () => {
          const ids = ownRecords.map((r) => r.quarantineId);
          void localStore
            .deleteQuarantineExports(gatewayScope, authenticatedProfileId, ids)
            .catch(() => {})
            .finally(() => {
              ownerRecoveryExports = ownerRecoveryExports.filter(
                (r) => !ids.includes(r.quarantineId),
              );
              renderGlobalBanners();
            });
        });

        btnGroup.append(expBtn, dismissBtn);
        card.append(body, btnGroup);
        banners.append(card);
      }
    }
  }

  function renderPagesBar(): void {
    pagesBar.replaceChildren();
    if (!session || authBlockedMessage) {
      pagesBar.hidden = true;
      return;
    }
    pagesBar.hidden = false;

    const st = scopeState[activeTab];
    const list = document.createElement("div");
    list.className = "oc-nb-pages-list";

    for (const page of st.pages) {
      const openIdx = st.openPageIds.indexOf(page.pageId);
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "oc-nb-page-chip";
      chip.dataset.testid = `page-chip-${page.pageId}`;
      chip.dataset.pageId = page.pageId;
      chip.dataset.open = openIdx !== -1 ? "true" : "false";
      chip.setAttribute("aria-current", openIdx === st.focusedPaneIndex ? "page" : "false");

      const titleSpan = document.createElement("span");
      titleSpan.className = "oc-nb-page-chip-title";
      titleSpan.textContent = page.title;
      chip.append(titleSpan);

      if (shouldShowPageChipDirty(activeTab, page.pageId)) {
        const dot = document.createElement("span");
        dot.className = "oc-nb-page-chip-dirty";
        dot.title = "Unsaved local changes";
        dot.setAttribute("aria-label", "Unsaved local changes");
        chip.append(dot);
      }

      if (openIdx !== -1 && st.paneCount > 1) {
        const badge = document.createElement("span");
        badge.className = "oc-nb-page-chip-badge";
        badge.textContent = `P${openIdx + 1}`;
        chip.append(badge);
      }

      chip.addEventListener("click", () => {
        void openPageInFocusedOrFocusExisting(page.pageId);
      });
      list.append(chip);
    }

    pagesBar.append(list);

    if (createFormOpen) {
      const form = document.createElement("form");
      form.className = "oc-nb-inline-form";
      form.dataset.testid = "create-page-form";

      const input = document.createElement("input");
      input.type = "text";
      input.className = "oc-nb-input";
      input.dataset.testid = "new-page-title-input";
      input.placeholder = "New page title…";
      input.maxLength = PAGE_TITLE_MAX_LENGTH;
      input.value = createFormDraft;
      input.disabled = createFormBusy;
      input.setAttribute("aria-label", "New page title");
      input.addEventListener("input", () => {
        createFormDraft = input.value;
        createFormOperationId = null;
        if (createFormError) {
          createFormError = null;
          const errEl = form.querySelector('[data-testid="page-form-error"]');
          errEl?.remove();
        }
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          createFormOpen = false;
          createFormTargetPane = null;
          createFormDraft = "";
          createFormError = null;
          createFormOperationId = null;
          renderPagesBar();
        }
      });

      const submitBtn = document.createElement("button");
      submitBtn.type = "submit";
      submitBtn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
      submitBtn.dataset.testid = "btn-create-page-submit";
      submitBtn.disabled = createFormBusy;
      submitBtn.textContent = createFormBusy ? "Creating…" : "Create";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "oc-nb-btn oc-nb-btn-sm";
      cancelBtn.dataset.testid = "btn-create-page-cancel";
      cancelBtn.disabled = createFormBusy;
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => {
        createFormOpen = false;
        createFormTargetPane = null;
        createFormDraft = "";
        createFormError = null;
        createFormOperationId = null;
        renderPagesBar();
      });

      form.append(input, submitBtn, cancelBtn);
      if (createFormError) {
        const err = document.createElement("span");
        err.className = "oc-nb-inline-error";
        err.dataset.testid = "page-form-error";
        err.setAttribute("role", "alert");
        err.textContent = createFormError;
        form.append(err);
      }

      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void submitCreatePage();
      });
      pagesBar.append(form);
      queueMicrotask(() => input.focus());
    } else {
      const newBtn = document.createElement("button");
      newBtn.type = "button";
      newBtn.className = "oc-nb-btn oc-nb-btn-sm";
      newBtn.dataset.testid = "btn-new-page";
      newBtn.textContent = "+ New page";
      newBtn.addEventListener("click", () => {
        createFormOpen = true;
        createFormTargetPane = null;
        createFormDraft = "";
        createFormError = null;
        createFormOperationId = null;
        renderPagesBar();
      });
      pagesBar.append(newBtn);
    }
  }

  function computeHistoryProviderSignature(tab: NotebookTab, pageId: string): string {
    if (tab === "private") {
      const st = privateProviders.get(pageId)?.getState();
      return [
        (st?.saveStatus.pendingCount ?? 0) > 0 ? "1" : "0",
        st?.conflict ? "1" : "0",
        st?.pendingRestoreOp ? st.pendingRestoreOp.historyId : "",
      ].join("|");
    }
    const st = teamProviders.get(pageId)?.getState();
    return st?.pendingRecoveryOp ? st.pendingRecoveryOp.historyId : "";
  }

  function renderPaneBanners(slot: MountedPaneSlot, force = false): void {
    if (!slot.pageId) {
      if (force || slot.lastBannerSignature !== "empty") {
        slot.lastBannerSignature = "empty";
        slot.bannersEl.replaceChildren();
      }
      return;
    }

    const privState =
      slot.tab === "private" ? (privateProviders.get(slot.pageId)?.getState() ?? null) : null;
    const teamState =
      slot.tab === "team" ? (teamProviders.get(slot.pageId)?.getState() ?? null) : null;
    const activeStatus = slot.tab === "private" ? privState?.saveStatus : teamState?.saveStatus;
    const isFocused = slot.paneIndex === scopeState[activeTab].focusedPaneIndex;

    const bannerSig = [
      slot.tab,
      slot.pageId,
      isFocused ? "1" : "0",
      activeStatus?.status ?? "",
      activeStatus?.storageUnavailable ? "1" : "0",
      activeStatus?.maintenanceRequired ? "1" : "0",
      activeStatus?.errorCode ?? "",
      activeStatus?.errorMessage ?? "",
      privState?.conflict ? `${privState.conflict.currentRevision}:${privState.conflict.currentContentHash}` : "",
      privState?.quarantinedText !== null && privState?.quarantinedText !== undefined ? "1" : "0",
      privState?.quarantineReason ?? "",
      privState?.pageDeleted ? "1" : "0",
      teamState?.chainStopped ? "1" : "0",
      teamState?.quarantinedText !== null && teamState?.quarantinedText !== undefined ? "1" : "0",
      teamState?.quarantineReason ?? "",
      teamState?.pageDeleted ? "1" : "0",
      teamState?.resyncing ? "1" : "0",
    ].join("|");

    if (!force && bannerSig === slot.lastBannerSignature) {
      return;
    }
    slot.lastBannerSignature = bannerSig;
    slot.bannersEl.replaceChildren();

    const exportLocalForSlot = () => {
      if (!slot.pageId) return;
      if (slot.tab === "team") {
        const p = teamProviders.get(slot.pageId);
        if (p) {
          const local = p.exportLocalPendingText();
          triggerUtf8TextDownload(local.filename, local.text, options.onExportDownload);
        }
      } else {
        const p = privateProviders.get(slot.pageId);
        if (p) {
          const local = p.exportLocalPendingText();
          triggerUtf8TextDownload(local.filename, local.text, options.onExportDownload);
        }
      }
    };

    let hasFailureBanner = false;

    // 1. Storage denied / quota warning
    if (activeStatus?.storageUnavailable) {
      hasFailureBanner = true;
      const card = document.createElement("div");
      card.className = "oc-nb-banner oc-nb-banner-danger";
      card.setAttribute("role", "alert");
      if (isFocused) card.dataset.testid = "storage-warning-banner";

      const body = document.createElement("div");
      body.className = "oc-nb-banner-body";
      body.textContent =
        "Browser local storage is unavailable or full. Offline durability is NOT active — keep this tab open and export your text.";

      const btnGroup = document.createElement("div");
      btnGroup.className = "oc-nb-banner-actions";
      const expBtn = document.createElement("button");
      expBtn.type = "button";
      expBtn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
      expBtn.textContent = "Export pending .txt";
      expBtn.addEventListener("click", exportLocalForSlot);
      btnGroup.append(expBtn);
      card.append(body, btnGroup);
      slot.bannersEl.append(card);
    }

    // 2. Private CAS conflict banner
    if (slot.tab === "private" && privState?.conflict) {
      hasFailureBanner = true;
      const conflict = privState.conflict;
      const card = document.createElement("div");
      card.className = "oc-nb-banner oc-nb-banner-warn";
      card.setAttribute("role", "status");
      if (isFocused) card.dataset.testid = "private-conflict-banner";

      const body = document.createElement("div");
      body.className = "oc-nb-banner-body";
      const title = document.createElement("div");
      title.textContent = `Another device saved revision ${conflict.currentRevision} while you edited. Both drafts are preserved below — choose how to resolve:`;
      const preview = document.createElement("pre");
      preview.className = "oc-nb-conflict-preview";
      if (isFocused) preview.dataset.testid = "private-conflict-server-preview";
      preview.textContent = conflict.currentText;
      body.append(title, preview);

      const btnGroup = document.createElement("div");
      btnGroup.className = "oc-nb-banner-actions";

      const keepMineBtn = document.createElement("button");
      keepMineBtn.type = "button";
      keepMineBtn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
      if (isFocused) keepMineBtn.dataset.testid = "btn-conflict-keep-mine";
      keepMineBtn.textContent = "Keep my draft";
      keepMineBtn.addEventListener("click", () => {
        if (slot.pageId) {
          void privateProviders.get(slot.pageId)?.resolveConflictKeepMine();
        }
      });

      const acceptServerBtn = document.createElement("button");
      acceptServerBtn.type = "button";
      acceptServerBtn.className = "oc-nb-btn oc-nb-btn-danger oc-nb-btn-sm";
      if (isFocused) acceptServerBtn.dataset.testid = "btn-conflict-accept-server";
      acceptServerBtn.textContent = "Use server version";
      acceptServerBtn.addEventListener("click", () => {
        if (slot.pageId) {
          void privateProviders.get(slot.pageId)?.resolveConflictAcceptServer();
        }
      });

      const exportServerBtn = document.createElement("button");
      exportServerBtn.type = "button";
      exportServerBtn.className = "oc-nb-btn oc-nb-btn-sm";
      exportServerBtn.textContent = "Export server copy";
      exportServerBtn.addEventListener("click", () => {
        triggerUtf8TextDownload(
          `my-notebook-server-rev${conflict.currentRevision}.txt`,
          conflict.currentText,
          options.onExportDownload,
        );
      });

      btnGroup.append(keepMineBtn, exportServerBtn, acceptServerBtn);
      card.append(body, btnGroup);
      slot.bannersEl.append(card);
    }

    // 3. Capacity / Maintenance retryable backoff banner
    if (
      activeStatus?.maintenanceRequired ||
      activeStatus?.errorCode === "SERVER_CAPACITY_EXCEEDED" ||
      activeStatus?.errorCode === "WORKER_TIMEOUT"
    ) {
      hasFailureBanner = true;
      const card = document.createElement("div");
      card.className = "oc-nb-banner oc-nb-banner-warn";
      card.setAttribute("role", "status");
      if (isFocused) card.dataset.testid = "capacity-banner";

      const body = document.createElement("div");
      body.className = "oc-nb-banner-body";
      body.textContent = `Server is temporarily busy or near capacity (${activeStatus.errorCode ?? "busy"}). Your local edits are preserved and will retry automatically; you can also export a .txt backup.`;

      const btnGroup = document.createElement("div");
      btnGroup.className = "oc-nb-banner-actions";
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "oc-nb-btn oc-nb-btn-sm";
      retryBtn.textContent = "Retry now";
      retryBtn.addEventListener("click", () => {
        if (!slot.pageId) return;
        if (slot.tab === "team") {
          void teamProviders.get(slot.pageId)?.pushOnce();
        } else {
          void privateProviders.get(slot.pageId)?.flushNow();
        }
      });
      const expBtn = document.createElement("button");
      expBtn.type = "button";
      expBtn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
      expBtn.textContent = "Export pending .txt";
      expBtn.addEventListener("click", exportLocalForSlot);
      btnGroup.append(retryBtn, expBtn);
      card.append(body, btnGroup);
      slot.bannersEl.append(card);
    }

    // 4. Team stopped causal chain / epoch mismatch / deletion / revocation quarantine banner
    if (
      slot.tab === "team" &&
      teamState &&
      (teamState.chainStopped || teamState.quarantinedText !== null || teamState.pageDeleted)
    ) {
      hasFailureBanner = true;
      const card = document.createElement("div");
      card.className = "oc-nb-banner oc-nb-banner-danger";
      card.setAttribute("role", "alert");
      if (isFocused) card.dataset.testid = "team-quarantine-banner";

      const body = document.createElement("div");
      body.className = "oc-nb-banner-body";
      body.textContent = teamState.pageDeleted
        ? "This Team page was deleted on another device. Unsaved edits cannot be synced; export a .txt copy before switching pages."
        : `Team sync stopped (${teamState.quarantineReason ?? "REJECTED"}): ${teamState.saveStatus.errorMessage ?? "Pending edits cannot be replayed on this chain."} Export your pending text before resyncing.`;

      const btnGroup = document.createElement("div");
      btnGroup.className = "oc-nb-banner-actions";

      const expBtn = document.createElement("button");
      expBtn.type = "button";
      expBtn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
      if (isFocused) expBtn.dataset.testid = "btn-export-team-pending";
      expBtn.textContent = "Export pending .txt";
      expBtn.addEventListener("click", exportLocalForSlot);
      btnGroup.append(expBtn);

      if (!teamState.pageDeleted) {
        const resyncBtn = document.createElement("button");
        resyncBtn.type = "button";
        resyncBtn.className = "oc-nb-btn oc-nb-btn-sm";
        if (isFocused) resyncBtn.dataset.testid = "btn-team-resync-fresh";
        resyncBtn.disabled = teamState.resyncing;
        resyncBtn.textContent = teamState.resyncing ? "Resyncing…" : "Resync fresh from server";
        resyncBtn.addEventListener("click", () => {
          if (slot.pageId) {
            void teamProviders.get(slot.pageId)?.resyncFreshFromServer();
          }
        });
        btnGroup.append(resyncBtn);
      } else {
        const switchBtn = document.createElement("button");
        switchBtn.type = "button";
        switchBtn.className = "oc-nb-btn oc-nb-btn-sm";
        if (isFocused) switchBtn.dataset.testid = "btn-refresh-deleted-pages";
        switchBtn.textContent = "Refresh pages";
        switchBtn.addEventListener("click", () => {
          void refreshPagesAfterDeletion("team", slot.pageId ?? undefined);
        });
        btnGroup.append(switchBtn);

        if (teamState.quarantinedText !== null && slot.pageId) {
          const targetId = slot.pageId;
          const dismissBtn = document.createElement("button");
          dismissBtn.type = "button";
          dismissBtn.className = "oc-nb-btn oc-nb-btn-sm";
          if (isFocused) dismissBtn.dataset.testid = "btn-dismiss-deleted-draft";
          dismissBtn.textContent = "Dismiss & delete";
          dismissBtn.addEventListener("click", () => {
            void dismissDeletedPageRecovery("team", targetId);
          });
          btnGroup.append(dismissBtn);
        }
      }

      card.append(body, btnGroup);
      slot.bannersEl.append(card);
    }

    // 5. Private quarantine / deletion / revocation banner
    if (slot.tab === "private" && privState && (privState.quarantinedText !== null || privState.pageDeleted)) {
      hasFailureBanner = true;
      const card = document.createElement("div");
      card.className = "oc-nb-banner oc-nb-banner-danger";
      card.setAttribute("role", "alert");
      if (isFocused) card.dataset.testid = "private-quarantine-banner";

      const body = document.createElement("div");
      body.className = "oc-nb-banner-body";
      body.textContent = privState.pageDeleted
        ? "This page was deleted on another device. Export your unsaved local draft before switching pages."
        : `Private notebook sync stopped (${privState.quarantineReason ?? "DENIED"}): export your local text to keep a copy.`;

      const btnGroup = document.createElement("div");
      btnGroup.className = "oc-nb-banner-actions";
      const expBtn = document.createElement("button");
      expBtn.type = "button";
      expBtn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
      if (isFocused) expBtn.dataset.testid = "btn-export-private-pending";
      expBtn.textContent = "Export pending .txt";
      expBtn.addEventListener("click", exportLocalForSlot);
      btnGroup.append(expBtn);

      if (privState.pageDeleted) {
        const refreshBtn = document.createElement("button");
        refreshBtn.type = "button";
        refreshBtn.className = "oc-nb-btn oc-nb-btn-sm";
        if (isFocused) refreshBtn.dataset.testid = "btn-refresh-deleted-pages";
        refreshBtn.textContent = "Refresh pages";
        refreshBtn.addEventListener("click", () => {
          void refreshPagesAfterDeletion("private", slot.pageId ?? undefined);
        });
        btnGroup.append(refreshBtn);

        if (privState.quarantinedText !== null && slot.pageId) {
          const targetId = slot.pageId;
          const dismissBtn = document.createElement("button");
          dismissBtn.type = "button";
          dismissBtn.className = "oc-nb-btn oc-nb-btn-sm";
          if (isFocused) dismissBtn.dataset.testid = "btn-dismiss-deleted-draft";
          dismissBtn.textContent = "Dismiss & delete";
          dismissBtn.addEventListener("click", () => {
            void dismissDeletedPageRecovery("private", targetId);
          });
          btnGroup.append(dismissBtn);
        }
      }

      card.append(body, btnGroup);
      slot.bannersEl.append(card);
    }

    // 6. Generic persistent save failure banner (ensures genuine failures always offer retry/export)
    if (!hasFailureBanner && activeStatus?.status === "failed") {
      const card = document.createElement("div");
      card.className = "oc-nb-banner oc-nb-banner-danger";
      card.setAttribute("role", "alert");
      if (isFocused) card.dataset.testid = "save-error-banner";

      const body = document.createElement("div");
      body.className = "oc-nb-banner-body";
      const detail = activeStatus.errorMessage?.trim();
      const detailSentence = detail
        ? /[.!?]$/.test(detail)
          ? detail
          : `${detail}.`
        : null;
      body.textContent = detailSentence
        ? `Save failed: ${detailSentence} Your edits remain in this tab — retry or export a .txt copy.`
        : "Save failed. Your edits remain in this tab — keep this tab open to retry or export a .txt copy.";

      const btnGroup = document.createElement("div");
      btnGroup.className = "oc-nb-banner-actions";

      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "oc-nb-btn oc-nb-btn-sm";
      if (isFocused) retryBtn.dataset.testid = "btn-retry-save";
      retryBtn.textContent = "Retry now";
      retryBtn.addEventListener("click", () => {
        if (!slot.pageId) return;
        if (slot.tab === "team") {
          void teamProviders.get(slot.pageId)?.pushOnce();
        } else {
          void privateProviders.get(slot.pageId)?.flushNow();
        }
      });

      const expBtn = document.createElement("button");
      expBtn.type = "button";
      expBtn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
      if (isFocused) expBtn.dataset.testid = "btn-export-failed-pending";
      expBtn.textContent = "Export pending .txt";
      expBtn.addEventListener("click", exportLocalForSlot);

      btnGroup.append(retryBtn, expBtn);
      card.append(body, btnGroup);
      slot.bannersEl.append(card);
    }
  }

  function renderPaneHeaderAndConfirm(slot: MountedPaneSlot): void {
    const st = scopeState[slot.tab];
    slot.rootEl.dataset.focused = slot.paneIndex === st.focusedPaneIndex ? "true" : "false";
    slot.rootEl.dataset.pageId = slot.pageId ?? "";
    slot.headerEl.replaceChildren();
    slot.confirmEl.replaceChildren();
    slot.confirmEl.hidden = !slot.confirmingDelete;

    const titleGroup = document.createElement("div");
    titleGroup.className = "oc-nb-pane-title-group";

    if (st.paneCount > 1) {
      const badge = document.createElement("span");
      badge.className = "oc-nb-pane-badge";
      badge.textContent = `P${slot.paneIndex + 1}`;
      titleGroup.append(badge);
    }

    if (slot.renaming && slot.pageId) {
      const renameForm = document.createElement("form");
      renameForm.className = "oc-nb-inline-form";

      const input = document.createElement("input");
      input.type = "text";
      input.className = "oc-nb-input";
      input.dataset.testid = `pane-rename-input-${slot.paneIndex}`;
      input.maxLength = PAGE_TITLE_MAX_LENGTH;
      input.value = slot.renameDraft;
      input.disabled = slot.renameBusy;
      input.setAttribute("aria-label", `Rename page in pane ${slot.paneIndex + 1}`);
      input.addEventListener("input", () => {
        slot.renameDraft = input.value;
        slot.renameError = null;
        slot.renameOperationId = null;
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          slot.renaming = false;
          slot.renameError = null;
          slot.renameOperationId = null;
          renderPaneHeaderAndConfirm(slot);
        }
      });

      const saveBtn = document.createElement("button");
      saveBtn.type = "submit";
      saveBtn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
      saveBtn.dataset.testid = `pane-rename-save-${slot.paneIndex}`;
      saveBtn.disabled = slot.renameBusy;
      saveBtn.textContent = slot.renameBusy ? "Saving…" : "Save";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "oc-nb-btn oc-nb-btn-sm";
      cancelBtn.dataset.testid = `pane-rename-cancel-${slot.paneIndex}`;
      cancelBtn.disabled = slot.renameBusy;
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => {
        slot.renaming = false;
        slot.renameError = null;
        slot.renameOperationId = null;
        renderPaneHeaderAndConfirm(slot);
      });

      renameForm.append(input, saveBtn, cancelBtn);
      if (slot.renameError) {
        const err = document.createElement("span");
        err.className = "oc-nb-inline-error";
        err.dataset.testid = `pane-rename-error-${slot.paneIndex}`;
        err.setAttribute("role", "alert");
        err.textContent = slot.renameError;
        renameForm.append(err);
      }
      renameForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void submitRenameForSlot(slot);
      });
      titleGroup.append(renameForm);
      queueMicrotask(() => input.focus());
    } else if (slot.pageId) {
      const select = document.createElement("select");
      select.className = "oc-nb-pane-select";
      select.dataset.testid = `pane-page-select-${slot.paneIndex}`;
      select.setAttribute("aria-label", `Select page for pane ${slot.paneIndex + 1}`);
      for (const page of st.pages) {
        const opt = document.createElement("option");
        opt.value = page.pageId;
        const otherIdx = st.openPageIds.indexOf(page.pageId);
        opt.textContent =
          otherIdx !== -1 && otherIdx !== slot.paneIndex
            ? `${page.title} (Pane ${otherIdx + 1})`
            : page.title;
        opt.selected = page.pageId === slot.pageId;
        select.append(opt);
      }
      select.addEventListener("change", () => {
        void assignPageToPane(slot.paneIndex, select.value);
      });
      titleGroup.append(select);
    } else {
      const emptyLabel = document.createElement("span");
      emptyLabel.style.fontSize = "13px";
      emptyLabel.style.color = "var(--oc-nb-muted)";
      emptyLabel.textContent = `Pane ${slot.paneIndex + 1} (empty)`;
      titleGroup.append(emptyLabel);
    }

    const controls = document.createElement("div");
    controls.className = "oc-nb-pane-controls";

    if (slot.pageId) {
      if (slot.tab === "team") {
        const paneAuthor = document.createElement("span");
        paneAuthor.className = "oc-nb-pane-author";
        paneAuthor.dataset.testid = `pane-active-author-${slot.paneIndex}`;
        paneAuthor.hidden = true;
        slot.activeAuthorEl = paneAuthor;
        updatePaneActiveAuthor(slot);
        controls.append(paneAuthor);

        const panePresence = document.createElement("div");
        panePresence.className = "oc-nb-presence";
        panePresence.dataset.testid = `pane-presence-${slot.paneIndex}`;
        slot.presenceEl = panePresence;
        updatePanePresence(slot, true);
        controls.append(panePresence);
      } else {
        slot.activeAuthorEl = null;
        slot.presenceEl = null;
      }

      const saveWrap = ensurePaneSaveUi(slot);
      updatePaneSaveIndicator(slot);
      controls.append(saveWrap);

      if (!slot.renaming) {
        const renameBtn = document.createElement("button");
        renameBtn.type = "button";
        renameBtn.className = "oc-nb-btn oc-nb-btn-sm";
        renameBtn.dataset.testid = `pane-rename-${slot.paneIndex}`;
        renameBtn.textContent = "Rename";
        renameBtn.addEventListener("click", () => {
          setFocusedPane(slot.paneIndex);
          slot.renaming = true;
          slot.confirmingDelete = false;
          slot.renameDraft = slot.pageId ? pageTitleFor(slot.tab, slot.pageId) : "";
          slot.renameError = null;
          slot.renameOperationId = null;
          renderPaneHeaderAndConfirm(slot);
        });
        controls.append(renameBtn);
      }

      const paneHistBtn = document.createElement("button");
      paneHistBtn.type = "button";
      paneHistBtn.className = "oc-nb-btn oc-nb-btn-sm";
      paneHistBtn.dataset.testid = `pane-history-${slot.paneIndex}`;
      paneHistBtn.textContent = "History";
      paneHistBtn.addEventListener("click", () => {
        setFocusedPane(slot.paneIndex);
        if (slot.pageId) {
          void openHistoryDrawerForPage(slot.tab, slot.pageId);
        }
      });
      controls.append(paneHistBtn);

      const paneExpBtn = document.createElement("button");
      paneExpBtn.type = "button";
      paneExpBtn.className = "oc-nb-btn oc-nb-btn-sm";
      paneExpBtn.dataset.testid = `pane-export-${slot.paneIndex}`;
      paneExpBtn.textContent = "Export";
      paneExpBtn.addEventListener("click", () => {
        setFocusedPane(slot.paneIndex);
        if (slot.pageId) {
          void handleExportForPage(slot.tab, slot.pageId);
        }
      });
      controls.append(paneExpBtn);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "oc-nb-btn oc-nb-btn-danger oc-nb-btn-sm";
      delBtn.dataset.testid = `pane-delete-${slot.paneIndex}`;
      delBtn.textContent = "Delete";
      delBtn.disabled = st.pages.length <= 1;
      delBtn.title =
        st.pages.length <= 1 ? "At least one page must remain" : "Delete this page";
      delBtn.addEventListener("click", () => {
        setFocusedPane(slot.paneIndex);
        slot.confirmingDelete = !slot.confirmingDelete;
        slot.renaming = false;
        slot.deleteError = null;
        slot.deleteOperationId = null;
        renderPaneHeaderAndConfirm(slot);
      });
      controls.append(delBtn);
    } else {
      slot.activeAuthorEl = null;
      slot.activeAuthor = null;
      slot.presenceEl = null;
      clearSlotSaveTimer(slot);
      slot.saveUi.boundKey = null;
    }

    if (st.paneCount > 1) {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "oc-nb-btn oc-nb-btn-sm";
      closeBtn.dataset.testid = `pane-close-${slot.paneIndex}`;
      closeBtn.setAttribute("aria-label", `Close pane ${slot.paneIndex + 1}`);
      closeBtn.textContent = "×";
      closeBtn.addEventListener("click", () => {
        void closePaneAt(slot.paneIndex);
      });
      controls.append(closeBtn);
    }

    slot.headerEl.append(titleGroup, controls);

    // Explicit delete confirmation bar
    if (slot.confirmingDelete && slot.pageId) {
      const msg = document.createElement("span");
      msg.textContent = `Delete "${pageTitleFor(slot.tab, slot.pageId)}" permanently? This removes the page and its history.`;
      const btnGroup = document.createElement("div");
      btnGroup.className = "oc-nb-banner-actions";

      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.className = "oc-nb-btn oc-nb-btn-danger oc-nb-btn-sm";
      confirmBtn.dataset.testid = `pane-delete-confirm-${slot.paneIndex}`;
      confirmBtn.disabled = slot.deleteBusy;
      confirmBtn.textContent = slot.deleteBusy ? "Deleting…" : "Confirm delete";
      confirmBtn.addEventListener("click", () => {
        void submitDeleteForSlot(slot);
      });

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "oc-nb-btn oc-nb-btn-sm";
      cancelBtn.dataset.testid = `pane-delete-cancel-${slot.paneIndex}`;
      cancelBtn.disabled = slot.deleteBusy;
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => {
        slot.confirmingDelete = false;
        slot.deleteError = null;
        renderPaneHeaderAndConfirm(slot);
      });

      btnGroup.append(confirmBtn, cancelBtn);
      slot.confirmEl.append(msg, btnGroup);
      if (slot.deleteError) {
        const err = document.createElement("div");
        err.className = "oc-nb-inline-error";
        err.dataset.testid = `pane-delete-error-${slot.paneIndex}`;
        err.setAttribute("role", "alert");
        err.textContent = slot.deleteError;
        slot.confirmEl.append(err);
      }
    }
  }

  function updatePaneUi(tab: NotebookTab, pageId: string): void {
    if (tab !== activeTab) {
      return;
    }
    if (tab === "team") {
      syncTeamInksFromProviderState(teamProviders.get(pageId)?.getState() ?? null);
    }
    for (const slot of mountedPanes) {
      if (slot.tab === tab && slot.pageId === pageId) {
        updatePaneSaveIndicator(slot);
        updatePanePresence(slot);
        renderPaneBanners(slot);
      }
    }
    renderHeaderStatusAndPresence();
    syncPageChipDirty(tab, pageId);
    if (tab === "team") {
      maybeAcknowledgeVisibleTeamPage(pageId);
    }
    if (historyOpen && historyScope === tab && historyPageId === pageId) {
      const nextHistSig = computeHistoryProviderSignature(tab, pageId);
      if (nextHistSig !== lastHistoryProviderSignature) {
        renderHistoryDrawer();
      }
    }
  }

  function setFocusedPane(paneIndex: number): void {
    const st = scopeState[activeTab];
    const clamped = Math.max(0, Math.min(st.paneCount - 1, paneIndex));
    if (st.focusedPaneIndex === clamped) {
      return;
    }
    st.focusedPaneIndex = clamped;
    for (const slot of mountedPanes) {
      slot.rootEl.dataset.focused = slot.paneIndex === clamped ? "true" : "false";
      renderPaneBanners(slot);
    }
    renderHeaderStatusAndPresence();
    renderPagesBar();
    persistScopeLayoutPrefs(activeTab);
  }

  function renderHistoryDrawer(): void {
    historyDrawer.hidden = !historyOpen;
    if (!historyOpen) {
      return;
    }
    lastHistoryProviderSignature = computeHistoryProviderSignature(historyScope, historyPageId);
    historyDrawer.replaceChildren();

    const targetPageTitle = pageTitleFor(historyScope, historyPageId);

    const drawerHeader = document.createElement("div");
    drawerHeader.className = "oc-nb-drawer-header";
    const title = document.createElement("h3");
    title.className = "oc-nb-drawer-title";
    title.textContent =
      historyScope === "team"
        ? `Team History · ${targetPageTitle}`
        : `History · ${targetPageTitle}`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "oc-nb-btn oc-nb-btn-sm";
    closeBtn.textContent = "Close";
    closeBtn.addEventListener("click", () => {
      historyOpen = false;
      renderHistoryDrawer();
    });
    drawerHeader.append(title, closeBtn);

    const note = document.createElement("div");
    note.className = "oc-nb-drawer-note";
    note.textContent =
      historyScope === "team"
        ? "Bounded recovery view (sampled at most once/minute, up to 50 earlier entries within 30 days). Recover appends an attributed block and never rewinds shared edits."
        : "Bounded recovery view (sampled at most once/minute, up to 50 earlier entries within 30 days). Restore uses compare-and-swap on the current revision.";

    historyDrawer.append(drawerHeader, note);

    const activePrivProvider =
      historyScope === "private" ? (privateProviders.get(historyPageId) ?? null) : null;
    const activeTeamProvider =
      historyScope === "team" ? (teamProviders.get(historyPageId) ?? null) : null;

    // F4: Render pending recovery / restore reconciliation banners INDEPENDENTLY of list loading/error
    const pendingTeamRecovery =
      historyScope === "team" ? (activeTeamProvider?.getState().pendingRecoveryOp ?? null) : null;
    if (pendingTeamRecovery) {
      const pendingBox = document.createElement("div");
      pendingBox.className = "oc-nb-drawer-note";
      pendingBox.dataset.testid = "pending-team-recovery-banner";
      pendingBox.setAttribute("role", "region");
      pendingBox.setAttribute("aria-label", "Pending Team recovery reconciliation");
      const pendingText = document.createElement("div");
      pendingText.textContent =
        "A previous recovery attempt has an uncertain outcome. Reconcile it before starting another recovery.";
      const retryPendingBtn = document.createElement("button");
      retryPendingBtn.type = "button";
      retryPendingBtn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
      retryPendingBtn.dataset.testid = "btn-retry-pending-recovery";
      retryPendingBtn.disabled = historyBusy;
      retryPendingBtn.textContent = "Retry / reconcile pending recovery";
      retryPendingBtn.addEventListener("click", () => {
        void executeRetryPendingTeamRecovery();
      });
      pendingBox.append(pendingText, retryPendingBtn);
      if (historyActionError && !selectedHistoryPreview) {
        const errLine = document.createElement("div");
        errLine.setAttribute("role", "alert");
        errLine.style.color = "var(--oc-nb-danger)";
        errLine.style.fontSize = "12px";
        errLine.textContent = historyActionError;
        pendingBox.append(errLine);
      }
      historyDrawer.append(pendingBox);
    }

    const pendingPrivateRestore =
      historyScope === "private" ? (activePrivProvider?.getState().pendingRestoreOp ?? null) : null;
    if (pendingPrivateRestore) {
      const pendingBox = document.createElement("div");
      pendingBox.className = "oc-nb-drawer-note";
      pendingBox.dataset.testid = "pending-private-restore-banner";
      pendingBox.setAttribute("role", "region");
      pendingBox.setAttribute("aria-label", "Pending Private restore reconciliation");
      const pendingText = document.createElement("div");
      pendingText.textContent =
        "A previous restore attempt has an uncertain outcome. Reconcile it before starting another restore.";
      const retryPendingBtn = document.createElement("button");
      retryPendingBtn.type = "button";
      retryPendingBtn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
      retryPendingBtn.dataset.testid = "btn-retry-pending-restore";
      retryPendingBtn.disabled = historyBusy;
      retryPendingBtn.textContent = "Retry / reconcile pending restore";
      retryPendingBtn.addEventListener("click", () => {
        void executeRetryPendingPrivateRestore();
      });
      pendingBox.append(pendingText, retryPendingBtn);
      if (historyActionError && !selectedHistoryPreview) {
        const errLine = document.createElement("div");
        errLine.setAttribute("role", "alert");
        errLine.style.color = "var(--oc-nb-danger)";
        errLine.style.fontSize = "12px";
        errLine.textContent = historyActionError;
        pendingBox.append(errLine);
      }
      historyDrawer.append(pendingBox);
    }

    if (historyLoading) {
      const loading = document.createElement("div");
      loading.className = "oc-nb-drawer-note";
      loading.dataset.testid = "history-loading";
      loading.setAttribute("role", "status");
      loading.setAttribute("aria-live", "polite");
      loading.textContent = "Loading history…";
      historyDrawer.append(loading);
      return;
    }

    if (historyError) {
      const err = document.createElement("div");
      err.className = "oc-nb-drawer-note";
      err.dataset.testid = "history-error";
      err.setAttribute("role", "alert");
      err.textContent = historyError;
      historyDrawer.append(err);
      return;
    }

    const list = document.createElement("div");
    list.className = "oc-nb-drawer-list";

    if (historyEntries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "oc-nb-drawer-note";
      empty.textContent = "No history snapshots saved yet.";
      list.append(empty);
    } else {
      for (const entry of historyEntries) {
        const itemBtn = document.createElement("button");
        itemBtn.type = "button";
        itemBtn.className = "oc-nb-history-item";
        itemBtn.dataset.historyId = entry.historyId;
        itemBtn.setAttribute(
          "aria-current",
          selectedHistoryId === entry.historyId ? "true" : "false",
        );

        const submitters =
          "submitterDisplayNames" in entry
            ? entry.submitterDisplayNames.join(", ")
            : entry.submitterProfileIds.length > 0
              ? "You"
              : "Initial";

        const line1 = document.createElement("div");
        line1.textContent = `${formatServerTime(entry.createdAtMs)} · ${entry.reason}`;
        const line2 = document.createElement("div");
        line2.style.color = "var(--oc-nb-muted)";
        line2.textContent = `Rev ${entry.revision} · ${entry.textBytes} B · ${submitters}`;

        itemBtn.append(line1, line2);
        itemBtn.addEventListener("click", () => {
          void loadHistoryPreview(entry.historyId, submitters);
        });
        list.append(itemBtn);
      }
    }
    historyDrawer.append(list);

    if (selectedHistoryPreview) {
      const previewPane = document.createElement("div");
      previewPane.className = "oc-nb-history-preview";

      const metaLine = document.createElement("div");
      metaLine.style.fontSize = "12px";
      metaLine.style.color = "var(--oc-nb-muted)";
      metaLine.textContent = `Snapshot from ${formatServerTime(selectedHistoryPreview.createdAtMs)} (${selectedHistoryPreview.submittersLabel})`;

      const pre = document.createElement("pre");
      pre.className = "oc-nb-history-text";
      pre.dataset.testid = "history-preview-text";
      pre.textContent = selectedHistoryPreview.text;

      const footer = document.createElement("div");
      footer.className = "oc-nb-banner-actions";

      const privatePendingBlock =
        historyScope === "private" &&
        ((activePrivProvider?.getState().saveStatus.pendingCount ?? 0) > 0 ||
          activePrivProvider?.getState().conflict !== null);

      if (privatePendingBlock) {
        const warnLine = document.createElement("div");
        warnLine.dataset.testid = "history-pending-draft-warning";
        warnLine.style.color = "var(--oc-nb-warn)";
        warnLine.style.fontSize = "12px";
        warnLine.textContent =
          "Restore is paused while your current draft has unsaved changes. Wait for autosave to complete or export your draft before restoring.";
        previewPane.append(metaLine, pre, warnLine);
      } else if (historyActionError) {
        const errLine = document.createElement("div");
        errLine.style.color = "var(--oc-nb-danger)";
        errLine.style.fontSize = "12px";
        errLine.textContent = historyActionError;
        previewPane.append(metaLine, pre, errLine);
      } else {
        previewPane.append(metaLine, pre);
      }

      if (!historyConfirming) {
        const startBtn = document.createElement("button");
        startBtn.type = "button";
        startBtn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
        startBtn.dataset.testid = "btn-history-action";
        startBtn.disabled = historyBusy || privatePendingBlock;
        startBtn.textContent =
          historyScope === "team" ? "Recover (append block)…" : "Restore this version…";
        startBtn.addEventListener("click", () => {
          historyConfirming = true;
          historyActionError = null;
          renderHistoryDrawer();
        });
        footer.append(startBtn);
      } else {
        const confirmBtn = document.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
        confirmBtn.dataset.testid = "btn-history-confirm";
        confirmBtn.disabled = historyBusy || privatePendingBlock;
        confirmBtn.textContent =
          historyScope === "team" ? "Confirm append recovery" : "Confirm restore";
        confirmBtn.addEventListener("click", () => {
          void executeConfirmedHistoryAction();
        });

        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "oc-nb-btn oc-nb-btn-sm";
        cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", () => {
          historyConfirming = false;
          renderHistoryDrawer();
        });
        footer.append(confirmBtn, cancelBtn);
      }

      const expPreviewBtn = document.createElement("button");
      expPreviewBtn.type = "button";
      expPreviewBtn.className = "oc-nb-btn oc-nb-btn-sm";
      expPreviewBtn.textContent = "Export snapshot";
      expPreviewBtn.addEventListener("click", () => {
        if (selectedHistoryPreview) {
          triggerUtf8TextDownload(
            `${historyScope}-${historyPageId}-history-${selectedHistoryPreview.historyId}.txt`,
            selectedHistoryPreview.text,
            options.onExportDownload,
          );
        }
      });
      footer.append(expPreviewBtn);

      previewPane.append(footer);
      historyDrawer.append(previewPane);
    }
  }

  async function openHistoryDrawerForPage(tab: NotebookTab, pageId: string): Promise<void> {
    historyOpen = true;
    historyScope = tab;
    historyPageId = pageId;
    historyLoading = true;
    historyError = null;
    historyActionError = null;
    historyConfirming = false;
    selectedHistoryId = null;
    selectedHistoryPreview = null;
    renderHistoryDrawer();

    try {
      if (tab === "team") {
        const p = teamProviders.get(pageId);
        historyEntries = p ? (await p.listHistory()).entries : [];
      } else {
        const p = privateProviders.get(pageId);
        historyEntries = p ? (await p.listHistory()).entries : [];
      }
    } catch (error) {
      historyError = parseRpcError(error).message;
    } finally {
      historyLoading = false;
      renderHistoryDrawer();
    }
  }

  async function loadHistoryPreview(historyId: string, submittersLabel: string): Promise<void> {
    selectedHistoryId = historyId;
    historyConfirming = false;
    historyActionError = null;
    renderHistoryDrawer();

    try {
      if (historyScope === "team") {
        const p = teamProviders.get(historyPageId);
        if (p) {
          const detail = await p.getHistory(historyId);
          selectedHistoryPreview = {
            historyId,
            text: detail.text,
            contentHash: detail.contentHash,
            createdAtMs: detail.entry.createdAtMs,
            submittersLabel,
          };
        }
      } else {
        const p = privateProviders.get(historyPageId);
        if (p) {
          const detail = await p.getHistory(historyId);
          selectedHistoryPreview = {
            historyId,
            text: detail.text,
            contentHash: detail.contentHash,
            createdAtMs: detail.entry.createdAtMs,
            submittersLabel,
          };
        }
      }
    } catch (error) {
      historyActionError = parseRpcError(error).message;
    }
    renderHistoryDrawer();
  }

  async function executeConfirmedHistoryAction(): Promise<void> {
    if (!selectedHistoryPreview || historyBusy) {
      return;
    }
    historyBusy = true;
    historyActionError = null;
    renderHistoryDrawer();

    try {
      if (historyScope === "team") {
        const p = teamProviders.get(historyPageId);
        if (p) {
          await p.recoverHistory(
            selectedHistoryPreview.historyId,
            selectedHistoryPreview.contentHash,
          );
          historyOpen = false;
        }
      } else {
        const p = privateProviders.get(historyPageId);
        if (p) {
          const res = await p.restoreHistory(
            selectedHistoryPreview.historyId,
            selectedHistoryPreview.contentHash,
          );
          if (res.status === "conflict") {
            historyActionError =
              "The notebook changed on another device before restore completed. Re-preview before trying again; your current draft is untouched.";
            historyConfirming = false;
          } else {
            historyOpen = false;
          }
        }
      }
    } catch (error) {
      historyActionError = parseRpcError(error).message;
      historyConfirming = false;
    } finally {
      historyBusy = false;
      renderHistoryDrawer();
    }
  }

  async function executeRetryPendingTeamRecovery(): Promise<void> {
    const p = teamProviders.get(historyPageId);
    if (!p || historyBusy) {
      return;
    }
    historyBusy = true;
    historyActionError = null;
    renderHistoryDrawer();
    try {
      await p.retryPendingRecovery();
      historyOpen = false;
    } catch (error) {
      historyActionError = parseRpcError(error).message;
    } finally {
      historyBusy = false;
      renderHistoryDrawer();
    }
  }

  async function executeRetryPendingPrivateRestore(): Promise<void> {
    const p = privateProviders.get(historyPageId);
    if (!p || historyBusy) {
      return;
    }
    historyBusy = true;
    historyActionError = null;
    renderHistoryDrawer();
    try {
      const res = await p.retryPendingRestore();
      if (res.status === "conflict") {
        historyActionError =
          "The notebook changed on another device before restore completed. Re-preview before trying again; your current draft is untouched.";
      } else {
        historyOpen = false;
      }
    } catch (error) {
      historyActionError = parseRpcError(error).message;
    } finally {
      historyBusy = false;
      renderHistoryDrawer();
    }
  }

  async function handleExportForPage(tab: NotebookTab, pageId: string): Promise<void> {
    try {
      if (tab === "team") {
        const p = teamProviders.get(pageId);
        if (!p) return;
        const st = p.getState();
        if (
          !st.online ||
          st.saveStatus.pendingCount > 0 ||
          st.chainStopped ||
          st.quarantinedText !== null
        ) {
          const local = p.exportLocalPendingText();
          triggerUtf8TextDownload(local.filename, local.text, options.onExportDownload);
          return;
        }
        const exported = await p.exportServerText();
        triggerUtf8TextDownload(exported.filename, exported.text, options.onExportDownload);
        return;
      }
      const p = privateProviders.get(pageId);
      if (!p) return;
      const st = p.getState();
      if (
        !st.online ||
        st.saveStatus.pendingCount > 0 ||
        st.conflict !== null ||
        st.quarantinedText !== null
      ) {
        const local = p.exportLocalPendingText();
        triggerUtf8TextDownload(local.filename, local.text, options.onExportDownload);
        return;
      }
      const exported = await p.exportServerText();
      triggerUtf8TextDownload(exported.filename, exported.text, options.onExportDownload);
    } catch {
      const p = tab === "team" ? teamProviders.get(pageId) : privateProviders.get(pageId);
      if (p) {
        const local = p.exportLocalPendingText();
        triggerUtf8TextDownload(local.filename, local.text, options.onExportDownload);
      }
    }
  }

  function unmountAllPanes(): void {
    for (const slot of mountedPanes) {
      clearSlotSaveTimer(slot);
      slot.editor?.destroy();
      slot.editor = null;
      slot.privateEditor = null;
      slot.teamEditor = null;
      slot.activeAuthorEl = null;
      slot.activeAuthor = null;
    }
    mountedPanes = [];
    panesGrid.replaceChildren();
  }

  function renderAuthBlocked(message: string): void {
    unmountAllPanes();
    resetTeamInkUiState();
    authBlockedMessage = message;
    renderTabsAndLayoutControls();
    renderPagesBar();
    renderHeaderStatusAndPresence();
    renderGlobalBanners();

    const box = document.createElement("div");
    box.className = "oc-nb-empty-state";
    box.dataset.testid = "auth-blocked";
    const h2 = document.createElement("h2");
    h2.textContent = "Personal OpenClaw sign-in required";
    const p = document.createElement("p");
    p.textContent = `${message} OpenClaw Notebook requires an individually authenticated personal profile (shared-owner fallback is disabled).`;
    box.append(h2, p);
    panesGrid.append(box);
  }

  function reconcileOpenPanesWithCatalog(tab: NotebookTab): void {
    const st = scopeState[tab];
    const validIds = new Set(st.pages.map((p) => p.pageId));
    const nextOpen: Array<string | null> = [];
    const used = new Set<string>();

    for (let i = 0; i < st.paneCount; i += 1) {
      const existing = st.openPageIds[i] ?? null;
      if (existing && validIds.has(existing) && !used.has(existing)) {
        nextOpen.push(existing);
        used.add(existing);
      } else {
        nextOpen.push(null);
      }
    }

    // Fill any null slots with remaining distinct pages.
    for (let i = 0; i < st.paneCount; i += 1) {
      if (nextOpen[i] !== null) {
        continue;
      }
      const candidate = st.pages.find((p) => !used.has(p.pageId));
      if (candidate) {
        nextOpen[i] = candidate.pageId;
        used.add(candidate.pageId);
      }
    }

    st.openPageIds = nextOpen;
    if (st.focusedPaneIndex >= st.paneCount) {
      st.focusedPaneIndex = Math.max(0, st.paneCount - 1);
    }
  }

  async function reconcileMissingPagesInLocalStore(tab: NotebookTab): Promise<void> {
    if (disposed || !session) {
      return;
    }
    const profileId = session.personProfileId;
    const activePageIds = scopeState[tab].pages.map((p) => p.pageId);
    const activeSet = new Set(activePageIds);

    // Flush and safely quarantine any in-memory providers whose pages were deleted on the server.
    if (tab === "private") {
      for (const [pid, provider] of [...privateProviders.entries()]) {
        if (activeSet.has(pid)) {
          continue;
        }
        const isMounted = mountedPanes.some((slot) => slot.tab === "private" && slot.pageId === pid);
        if (isMounted) {
          await provider.markPageDeleted("This page was deleted on another device.");
          continue;
        }
        const st = provider.getState();
        const unsavedText =
          st.quarantinedText ?? (st.saveStatus.pendingCount > 0 && st.text.length > 0 ? st.text : null);
        if (unsavedText && unsavedText.length > 0) {
          await localStore
            .quarantinePrivateDraft(
              {
                gatewayScope,
                personProfileId: profileId,
                notebookKey: notebookKeyForPage(rootKeyForTab("private"), pid),
                editorId,
              },
              "PAGE_DELETED",
              unsavedText,
            )
            .catch(() => {});
        }
        await disposeSingleProvider("private", pid);
      }
    } else {
      for (const [pid, provider] of [...teamProviders.entries()]) {
        if (activeSet.has(pid)) {
          continue;
        }
        const isMounted = mountedPanes.some((slot) => slot.tab === "team" && slot.pageId === pid);
        if (isMounted) {
          await provider.markPageDeleted("This Team page was deleted on another device.");
          continue;
        }
        await provider.flushLocalEdits().catch(() => {});
        const afterFlush = provider.getState();
        if (afterFlush.quarantinedText && afterFlush.quarantinedText.length > 0) {
          await localStore
            .quarantineTeamOutbox(
              {
                gatewayScope,
                personProfileId: profileId,
                notebookKey: notebookKeyForPage(rootKeyForTab("team"), pid),
                editorId,
              },
              "PAGE_DELETED",
              afterFlush.quarantinedText,
              { clearEditorState: true },
            )
            .catch(() => {});
        }
        // Dispose provider without wiping outbox yet if unquarantined so quarantineMissingPagesForScope can reconstruct it.
        providerStartPromises.delete(`team:${pid}`);
        await provider.dispose().catch(() => {});
        teamProviders.delete(pid);
      }
    }

    await localStore
      .quarantineMissingPagesForScope({
        gatewayScope,
        personProfileId: profileId,
        scope: tab,
        rootNotebookKey: rootKeyForTab(tab),
        activePageIds,
      })
      .catch(() => {});

    await refreshOwnerRecoveryExports();
  }

  async function loadPageCatalog(tab: NotebookTab, forceRefresh = false): Promise<void> {
    if (disposed || !session) {
      return;
    }
    const st = scopeState[tab];
    if (st.loaded && !forceRefresh) {
      return;
    }
    let fromServer = false;
    try {
      const method =
        tab === "team" ? NOTEBOOK_RPC_METHODS.teamPagesList : NOTEBOOK_RPC_METHODS.privatePagesList;
      const res = await host.request<PagesListResult>(method, {});
      if (disposed) {
        return;
      }
      st.pages = [...res.pages];
      st.loaded = true;
      fromServer = true;
      const summaries: CachedPageSummary[] = res.pages.map((p) => ({
        pageId: p.pageId,
        title: p.title,
        isDefault: Boolean(p.isDefault),
      }));
      queueUiPrefsSave(
        tab === "team" ? { teamCachedPages: summaries } : { privateCachedPages: summaries },
      );
    } catch {
      // Offline or transient failure: preserve existing pages or last-known cached catalog so offline drafts stay accessible!
      if (st.pages.length === 0) {
        const cachedList =
          tab === "team" ? cachedPrefs?.teamCachedPages : cachedPrefs?.privateCachedPages;
        if (cachedList && cachedList.length > 0) {
          st.pages = cachedList.map((entry) => ({
            pageId: entry.pageId,
            title: entry.title,
            createdAtMs: 0,
            updatedAtMs: 0,
            createdByProfileId: session!.personProfileId,
            updatedByProfileId: session!.personProfileId,
            isDefault: entry.isDefault,
          }));
        } else {
          st.pages = [
            {
              pageId: DEFAULT_PAGE_ID,
              title: tab === "team" ? "Team Main" : "Main",
              createdAtMs: 0,
              updatedAtMs: 0,
              createdByProfileId: session.personProfileId,
              updatedByProfileId: session.personProfileId,
              isDefault: true,
            },
          ];
        }
      }
    }
    if (fromServer) {
      await reconcileMissingPagesInLocalStore(tab);
      if (disposed) {
        return;
      }
    }
    reconcileOpenPanesWithCatalog(tab);
  }

  async function ensureProviderStarted(tab: NotebookTab, pageId: string): Promise<void> {
    if (disposed || !session) {
      return;
    }
    const key = `${tab}:${pageId}`;
    const existingStart = providerStartPromises.get(key);
    if (existingStart) {
      await existingStart;
      return;
    }

    const pageNotebookKey = notebookKeyForPage(rootKeyForTab(tab), pageId);

    if (tab === "private") {
      let provider = privateProviders.get(pageId);
      if (!provider) {
        provider = createPrivateNotebookProvider({
          rpc: host,
          localStore,
          owner: {
            gatewayScope,
            personProfileId: session.personProfileId,
            notebookKey: pageNotebookKey,
            editorId,
          },
          pageId,
          ...(options.timings?.privateDebounceMs !== undefined
            ? { debounceMs: options.timings.privateDebounceMs }
            : {}),
          ...(options.timings?.privateMaxWaitMs !== undefined
            ? { maxWaitMs: options.timings.privateMaxWaitMs }
            : {}),
          ...(options.timings?.privateCleanRefreshMs !== undefined
            ? { cleanRefreshMs: options.timings.privateCleanRefreshMs }
            : {}),
          initialOnline: isBrowserOnline(),
          initialVisible: isViewVisible() && isPageDisplayedInActiveTab("private", pageId),
          onStateChange: () => {
            updatePaneUi("private", pageId);
          },
          onRemoteTextReplace: (remoteText) => {
            for (const slot of mountedPanes) {
              if (slot.tab === "private" && slot.pageId === pageId && slot.privateEditor) {
                slot.privateEditor.replaceTextFromRemote(remoteText);
              }
            }
          },
          onPageDeleted: (deletedId) => {
            const p = privateProviders.get(deletedId);
            void refreshOwnerRecoveryExports();
            if (!p || p.getState().quarantinedText === null) {
              void refreshPagesAfterDeletion("private", deletedId);
            } else {
              updatePaneUi("private", deletedId);
            }
          },
        });
        privateProviders.set(pageId, provider);
      }
      const run = provider.start().then(() => undefined);
      providerStartPromises.set(key, run);
      await run;
      return;
    }

    let provider = teamProviders.get(pageId);
    if (!provider) {
      provider = createTeamNotebookProvider({
        rpc: host,
        localStore,
        owner: {
          gatewayScope,
          personProfileId: session.personProfileId,
          notebookKey: pageNotebookKey,
          editorId,
        },
        pageId,
        ...(options.timings?.teamPullIntervalMs !== undefined
          ? { pullIntervalMs: options.timings.teamPullIntervalMs }
          : {}),
        ...(options.timings?.teamEditBatchMs !== undefined
          ? { editBatchMs: options.timings.teamEditBatchMs }
          : {}),
        ...(options.timings?.teamCursorMinIntervalMs !== undefined
          ? { cursorMinIntervalMs: options.timings.teamCursorMinIntervalMs }
          : {}),
        ...(options.timings?.teamHeartbeatIntervalMs !== undefined
          ? { heartbeatIntervalMs: options.timings.teamHeartbeatIntervalMs }
          : {}),
        initialOnline: isBrowserOnline(),
        initialVisible: isViewVisible() && isPageDisplayedInActiveTab("team", pageId),
        onStateChange: () => {
          updatePaneUi("team", pageId);
        },
        onDocReplaced: () => {
          for (const slot of mountedPanes) {
            if (slot.tab === "team" && slot.pageId === pageId) {
              mountEditorIntoSlot(slot);
            }
          }
        },
        onPageDeleted: (deletedId) => {
          const p = teamProviders.get(deletedId);
          void refreshOwnerRecoveryExports();
          if (!p || p.getState().quarantinedText === null) {
            void refreshPagesAfterDeletion("team", deletedId);
          } else {
            updatePaneUi("team", deletedId);
          }
        },
      });
      teamProviders.set(pageId, provider);
    }
    const run = provider.start().then(() => undefined);
    providerStartPromises.set(key, run);
    await run;
  }

  function mountEditorIntoSlot(slot: MountedPaneSlot): void {
    if (disposed || !session) {
      return;
    }
    slot.editor?.destroy();
    slot.editor = null;
    slot.privateEditor = null;
    slot.teamEditor = null;
    slot.activeAuthor = null;
    updatePaneActiveAuthor(slot);
    slot.editorHostEl.replaceChildren();

    if (!slot.pageId) {
      const empty = document.createElement("div");
      empty.className = "oc-nb-pane-empty";
      empty.dataset.testid = `pane-empty-${slot.paneIndex}`;
      const p = document.createElement("p");
      p.textContent = `Create another page to edit side-by-side in Pane ${slot.paneIndex + 1}.`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "oc-nb-btn oc-nb-btn-primary oc-nb-btn-sm";
      btn.dataset.testid = `pane-create-page-${slot.paneIndex}`;
      btn.textContent = "+ New page for this pane";
      btn.addEventListener("click", () => {
        createFormOpen = true;
        createFormTargetPane = slot.paneIndex;
        createFormDraft = "";
        createFormError = null;
        renderPagesBar();
      });
      empty.append(p, btn);
      slot.editorHostEl.append(empty);
      return;
    }

    const pageId = slot.pageId;
    const pageNotebookKey = notebookKeyForPage(rootKeyForTab(slot.tab), pageId);
    const savedView = cachedPrefs?.pageViewState?.[pageNotebookKey];
    const pageTitle = pageTitleFor(slot.tab, pageId);

    if (slot.tab === "private") {
      const provider = privateProviders.get(pageId);
      if (!provider) {
        return;
      }
      const state = provider.getState();
      const handle = createPrivateEditor({
        parent: slot.editorHostEl,
        initialText: state.text,
        ariaLabel: `My Notebook editor — ${pageTitle}`,
        placeholderText: `Start writing in ${pageTitle}…`,
        ...(slot.paneIndex === 0 ? { testId: "private-editor" } : {}),
        paneIndex: slot.paneIndex,
        pageId,
        onFocus: () => setFocusedPane(slot.paneIndex),
        onLocalChange: (nextText) => {
          void provider.setLocalText(nextText);
        },
        onSelectionChange: (sel) => {
          const patch: typeof pendingPrefsPatch = {
            pageViewState: { [pageNotebookKey]: { selection: { anchor: sel.anchor, head: sel.head } } },
            ...(pageId === DEFAULT_PAGE_ID
              ? { privateSelection: { anchor: sel.anchor, head: sel.head } }
              : {}),
          };
          queueUiPrefsSave(patch);
        },
        onScrollChange: (scrollTop) => {
          const patch: typeof pendingPrefsPatch = {
            pageViewState: { [pageNotebookKey]: { scrollTop } },
            ...(pageId === DEFAULT_PAGE_ID ? { privateScrollTop: scrollTop } : {}),
          };
          queueUiPrefsSave(patch);
        },
      });
      slot.editor = handle;
      slot.privateEditor = handle;
      slot.teamEditor = null;

      const sel =
        savedView?.selection ?? (pageId === DEFAULT_PAGE_ID ? cachedPrefs?.privateSelection : undefined);
      const scrollTop =
        savedView?.scrollTop ?? (pageId === DEFAULT_PAGE_ID ? cachedPrefs?.privateScrollTop : undefined);
      if (sel) {
        handle.setSelection(sel.anchor, sel.head);
      }
      if (scrollTop !== undefined) {
        handle.setScrollTop(scrollTop);
      }
      return;
    }

    const provider = teamProviders.get(pageId);
    if (!provider) {
      return;
    }
    syncTeamInksFromProviderState(provider.getState());
    const handle = createTeamEditor({
      parent: slot.editorHostEl,
      ytext: provider.ytext,
      awareness: provider.awareness,
      ariaLabel: `Team Notebook editor — ${pageTitle}`,
      placeholderText: `Start collaborating in ${pageTitle}…`,
      ...(slot.paneIndex === 0 ? { testId: "team-editor" } : {}),
      paneIndex: slot.paneIndex,
      pageId,
      initialInkState: buildTeamInkDisplayState(),
      onFocus: () => setFocusedPane(slot.paneIndex),
      onLocalSelectionChange: (sel) => {
        provider.reportLocalSelection(sel);
      },
      onActiveAuthorChange: (author) => {
        slot.activeAuthor = author;
        updatePaneActiveAuthor(slot);
      },
      onCursorOffsetChange: (sel) => {
        const patch: typeof pendingPrefsPatch = {
          pageViewState: { [pageNotebookKey]: { selection: { anchor: sel.anchor, head: sel.head } } },
          ...(pageId === DEFAULT_PAGE_ID
            ? { teamSelection: { anchor: sel.anchor, head: sel.head } }
            : {}),
        };
        queueUiPrefsSave(patch);
      },
      onScrollChange: (scrollTop) => {
        const patch: typeof pendingPrefsPatch = {
          pageViewState: { [pageNotebookKey]: { scrollTop } },
          ...(pageId === DEFAULT_PAGE_ID ? { teamScrollTop: scrollTop } : {}),
        };
        queueUiPrefsSave(patch);
      },
    });
    slot.editor = handle;
    slot.privateEditor = null;
    slot.teamEditor = handle;

    const sel =
      savedView?.selection ?? (pageId === DEFAULT_PAGE_ID ? cachedPrefs?.teamSelection : undefined);
    const scrollTop =
      savedView?.scrollTop ?? (pageId === DEFAULT_PAGE_ID ? cachedPrefs?.teamScrollTop : undefined);
    if (sel) {
      handle.setSelection(sel.anchor, sel.head);
    }
    if (scrollTop !== undefined) {
      handle.setScrollTop(scrollTop);
    }
  }

  async function renderActivePanes(): Promise<void> {
    if (disposed || !session || authBlockedMessage) {
      return;
    }
    const tab = activeTab;
    const renderGen = ++paneRenderGeneration;

    if (tab === "team" && (!session.team.authorized || !session.team.implemented)) {
      activeTab = "private";
      renderTabsAndLayoutControls();
      await renderActivePanes();
      return;
    }

    await loadPageCatalog(tab);
    if (disposed || renderGen !== paneRenderGeneration || tab !== activeTab) {
      return;
    }

    const st = scopeState[tab];
    reconcileOpenPanesWithCatalog(tab);

    // Flush any currently mounted dirty providers that are about to be hidden so zero edits drop.
    for (const oldSlot of mountedPanes) {
      if (oldSlot.pageId && (oldSlot.tab !== tab || !st.openPageIds.includes(oldSlot.pageId))) {
        if (oldSlot.tab === "team") {
          await teamProviders.get(oldSlot.pageId)?.flushLocalEdits().catch(() => {});
        } else {
          void privateProviders.get(oldSlot.pageId)?.flushNow();
        }
      }
    }

    // Start providers for all open panes in parallel!
    const targetPageIds = st.openPageIds.filter((id): id is string => id !== null);
    await Promise.all(targetPageIds.map((pid) => ensureProviderStarted(tab, pid)));
    if (disposed || renderGen !== paneRenderGeneration || tab !== activeTab) {
      return;
    }

    // Reuse existing mounted pane slots where (tab, pageId) matches so editors keep focus & scroll!
    const reusableByKey = new Map<string, MountedPaneSlot>();
    for (const oldSlot of mountedPanes) {
      if (oldSlot.tab === tab && oldSlot.pageId && st.openPageIds.includes(oldSlot.pageId)) {
        reusableByKey.set(oldSlot.pageId, oldSlot);
      } else {
        clearSlotSaveTimer(oldSlot);
        oldSlot.editor?.destroy();
        oldSlot.editor = null;
        oldSlot.privateEditor = null;
        oldSlot.teamEditor = null;
        oldSlot.activeAuthor = null;
      }
    }

    const nextSlots: MountedPaneSlot[] = [];
    panesGrid.replaceChildren();
    panesGrid.dataset.paneCount = String(st.paneCount);

    for (let i = 0; i < st.paneCount; i += 1) {
      const pageId = st.openPageIds[i] ?? null;
      const reused = pageId ? reusableByKey.get(pageId) : undefined;

      if (reused && reused.paneIndex === i) {
        reusableByKey.delete(pageId!);
        reused.rootEl.dataset.testid = `notebook-pane-${i}`;
        reused.rootEl.dataset.paneIndex = String(i);
        panesGrid.append(reused.rootEl);
        renderPaneHeaderAndConfirm(reused);
        renderPaneBanners(reused, true);
        nextSlots.push(reused);
        continue;
      }

      if (reused) {
        // Moved to a different pane index: destroy old editor so data-pane-editor / testId stay accurate.
        reusableByKey.delete(pageId!);
        clearSlotSaveTimer(reused);
        reused.editor?.destroy();
        reused.editor = null;
        reused.privateEditor = null;
        reused.teamEditor = null;
        reused.activeAuthor = null;
      }

      const rootEl = document.createElement("section");
      rootEl.className = "oc-nb-pane";
      rootEl.dataset.testid = `notebook-pane-${i}`;
      rootEl.dataset.paneIndex = String(i);
      rootEl.dataset.pageId = pageId ?? "";
      rootEl.dataset.focused = i === st.focusedPaneIndex ? "true" : "false";
      rootEl.addEventListener("pointerdown", () => {
        setFocusedPane(i);
      });

      const headerEl = document.createElement("div");
      headerEl.className = "oc-nb-pane-header";

      const confirmEl = document.createElement("div");
      confirmEl.className = "oc-nb-pane-confirm";
      confirmEl.dataset.testid = `pane-delete-confirm-bar-${i}`;
      confirmEl.hidden = true;

      const bannersEl = document.createElement("div");
      bannersEl.className = "oc-nb-pane-banners";

      const editorHostEl = document.createElement("div");
      editorHostEl.className = "oc-nb-editor-host";
      editorHostEl.dataset.testid = i === 0 ? "editor-host" : `editor-host-${i}`;

      rootEl.append(headerEl, confirmEl, bannersEl, editorHostEl);
      panesGrid.append(rootEl);

      const slot: MountedPaneSlot = {
        paneIndex: i,
        tab,
        pageId,
        rootEl,
        headerEl,
        presenceEl: null,
        activeAuthorEl: null,
        activeAuthor: null,
        confirmEl,
        bannersEl,
        editorHostEl,
        editor: null,
        privateEditor: null,
        teamEditor: null,
        lastPresenceSignature: "",
        lastBannerSignature: "",
        saveUi: createEmptyPaneSaveUi(),
        renaming: false,
        renameDraft: "",
        renameError: null,
        renameBusy: false,
        renameOperationId: null,
        confirmingDelete: false,
        deleteBusy: false,
        deleteError: null,
        deleteOperationId: null,
      };
      nextSlots.push(slot);
      renderPaneHeaderAndConfirm(slot);
      renderPaneBanners(slot, true);
      mountEditorIntoSlot(slot);
    }

    // Destroy any leftover reusable slots that were not placed
    for (const leftover of reusableByKey.values()) {
      clearSlotSaveTimer(leftover);
      leftover.editor?.destroy();
    }

    mountedPanes = nextSlots;
    syncAllProviderVisibility();
    renderTabsAndLayoutControls();
    renderPagesBar();
    renderHeaderStatusAndPresence();
    renderGlobalBanners();
    acknowledgeAllVisibleTeamPanes();
  }

  async function setPaneLayoutCount(nextCount: PaneLayoutCount): Promise<void> {
    if (disposed || !session || authBlockedMessage) {
      return;
    }
    const st = scopeState[activeTab];
    if (st.paneCount === nextCount) {
      return;
    }
    st.paneCount = nextCount;
    reconcileOpenPanesWithCatalog(activeTab);
    await Promise.all([persistScopeLayoutPrefs(activeTab), renderActivePanes()]);
  }

  async function closePaneAt(paneIndex: number): Promise<void> {
    const st = scopeState[activeTab];
    if (st.paneCount <= 1 || paneIndex < 0 || paneIndex >= st.paneCount) {
      return;
    }
    const closingId = st.openPageIds[paneIndex];
    if (closingId) {
      if (activeTab === "team") {
        await teamProviders.get(closingId)?.flushLocalEdits().catch(() => {});
      } else {
        void privateProviders.get(closingId)?.flushNow();
      }
    }
    st.openPageIds.splice(paneIndex, 1);
    st.paneCount = clampPaneCount(st.paneCount - 1);
    if (st.focusedPaneIndex >= st.paneCount) {
      st.focusedPaneIndex = st.paneCount - 1;
    }
    await Promise.all([persistScopeLayoutPrefs(activeTab), renderActivePanes()]);
  }

  async function assignPageToPane(paneIndex: number, targetPageId: string): Promise<void> {
    const st = scopeState[activeTab];
    if (paneIndex < 0 || paneIndex >= st.paneCount) {
      return;
    }
    const currentId = st.openPageIds[paneIndex] ?? null;
    if (currentId === targetPageId) {
      return;
    }
    const existingOtherIdx = st.openPageIds.indexOf(targetPageId);
    if (existingOtherIdx !== -1 && existingOtherIdx !== paneIndex) {
      // Swap pages cleanly so the exact same page is never mounted in two panes simultaneously!
      st.openPageIds[existingOtherIdx] = currentId;
      st.openPageIds[paneIndex] = targetPageId;
    } else {
      st.openPageIds[paneIndex] = targetPageId;
    }
    st.focusedPaneIndex = paneIndex;
    await Promise.all([persistScopeLayoutPrefs(activeTab), renderActivePanes()]);
  }

  async function openPageInFocusedOrFocusExisting(pageId: string): Promise<void> {
    const st = scopeState[activeTab];
    const existingIdx = st.openPageIds.indexOf(pageId);
    if (existingIdx !== -1) {
      setFocusedPane(existingIdx);
      mountedPanes[existingIdx]?.editor?.focus();
      return;
    }
    await assignPageToPane(st.focusedPaneIndex, pageId);
  }

  async function submitCreatePage(): Promise<void> {
    if (disposed || !session || createFormBusy) {
      return;
    }
    const validation = validateTitleClient(createFormDraft);
    if (!validation.ok) {
      createFormError = validation.error;
      renderPagesBar();
      return;
    }
    createFormBusy = true;
    createFormError = null;
    renderPagesBar();

    const tab = activeTab;
    const method =
      tab === "team" ? NOTEBOOK_RPC_METHODS.teamPagesCreate : NOTEBOOK_RPC_METHODS.privatePagesCreate;
    createFormOperationId ??= generateSafeId("pg-create");
    const operationId = createFormOperationId;
    try {
      const res = await host.request<PagesCreateResult>(method, {
        title: validation.title,
        operationId,
      });
      if (disposed) {
        return;
      }
      const st = scopeState[tab];
      st.pages = [...res.pages];
      st.loaded = true;
      const targetPane =
        createFormTargetPane !== null
          ? createFormTargetPane
          : st.openPageIds.indexOf(null) !== -1
            ? st.openPageIds.indexOf(null)
            : st.focusedPaneIndex;
      createFormOpen = false;
      createFormTargetPane = null;
      createFormDraft = "";
      createFormError = null;
      createFormBusy = false;
      createFormOperationId = null;

      if (tab === activeTab) {
        st.openPageIds[targetPane] = res.page.pageId;
        st.focusedPaneIndex = targetPane;
        await Promise.all([persistScopeLayoutPrefs(tab), renderActivePanes()]);
        mountedPanes[targetPane]?.editor?.focus();
      }
    } catch (error) {
      createFormBusy = false;
      createFormError = parseRpcError(error).message;
      renderPagesBar();
    }
  }

  async function submitRenameForSlot(slot: MountedPaneSlot): Promise<void> {
    if (disposed || !session || !slot.pageId || slot.renameBusy) {
      return;
    }
    const validation = validateTitleClient(slot.renameDraft);
    if (!validation.ok) {
      slot.renameError = validation.error;
      renderPaneHeaderAndConfirm(slot);
      return;
    }
    slot.renameBusy = true;
    slot.renameError = null;
    renderPaneHeaderAndConfirm(slot);

    const method =
      slot.tab === "team"
        ? NOTEBOOK_RPC_METHODS.teamPagesRename
        : NOTEBOOK_RPC_METHODS.privatePagesRename;
    slot.renameOperationId ??= generateSafeId("pg-rename");
    const operationId = slot.renameOperationId;
    try {
      const res = await host.request<PagesRenameResult>(method, {
        pageId: slot.pageId,
        title: validation.title,
        operationId,
      });
      if (disposed) {
        return;
      }
      scopeState[slot.tab].pages = [...res.pages];
      slot.renaming = false;
      slot.renameBusy = false;
      slot.renameError = null;
      slot.renameOperationId = null;
      for (const pane of mountedPanes) {
        renderPaneHeaderAndConfirm(pane);
      }
      renderPagesBar();
      if (historyOpen && historyScope === slot.tab && historyPageId === slot.pageId) {
        renderHistoryDrawer();
      }
    } catch (error) {
      slot.renameBusy = false;
      slot.renameError = parseRpcError(error).message;
      renderPaneHeaderAndConfirm(slot);
    }
  }

  async function disposeSingleProvider(tab: NotebookTab, pageId: string): Promise<void> {
    providerStartPromises.delete(`${tab}:${pageId}`);
    for (const slot of mountedPanes) {
      if (slot.tab === tab && slot.pageId === pageId) {
        clearSlotSaveTimer(slot);
      }
    }
    if (tab === "private") {
      const p = privateProviders.get(pageId);
      if (p) {
        p.dispose();
        privateProviders.delete(pageId);
      }
      if (session) {
        await localStore
          .clearPrivateDraftForce({
            gatewayScope,
            personProfileId: session.personProfileId,
            notebookKey: notebookKeyForPage(rootKeyForTab("private"), pageId),
            editorId,
          })
          .catch(() => {});
      }
      return;
    }
    const p = teamProviders.get(pageId);
    if (p) {
      await p.dispose().catch(() => {});
      teamProviders.delete(pageId);
    }
    if (session) {
      await localStore
        .clearTeamEditorState({
          gatewayScope,
          personProfileId: session.personProfileId,
          notebookKey: notebookKeyForPage(rootKeyForTab("team"), pageId),
          editorId,
        })
        .catch(() => {});
    }
  }

  async function submitDeleteForSlot(slot: MountedPaneSlot): Promise<void> {
    if (disposed || !session || !slot.pageId || slot.deleteBusy) {
      return;
    }
    const targetPageId = slot.pageId;
    const targetTab = slot.tab;
    slot.deleteBusy = true;
    slot.deleteError = null;
    renderPaneHeaderAndConfirm(slot);

    const method =
      targetTab === "team"
        ? NOTEBOOK_RPC_METHODS.teamPagesDelete
        : NOTEBOOK_RPC_METHODS.privatePagesDelete;
    slot.deleteOperationId ??= generateSafeId("pg-delete");
    const operationId = slot.deleteOperationId;
    try {
      const res = await host.request<PagesDeleteResult>(method, {
        pageId: targetPageId,
        confirm: true,
        operationId,
      });
      if (disposed) {
        return;
      }
      slot.deleteOperationId = null;
      await disposeSingleProvider(targetTab, targetPageId);
      const st = scopeState[targetTab];
      st.pages = [...res.pages];
      if (historyOpen && historyScope === targetTab && historyPageId === targetPageId) {
        historyOpen = false;
        renderHistoryDrawer();
      }
      reconcileOpenPanesWithCatalog(targetTab);
      await Promise.all([persistScopeLayoutPrefs(targetTab), renderActivePanes()]);
    } catch (error) {
      slot.deleteBusy = false;
      slot.deleteError = parseRpcError(error).message;
      renderPaneHeaderAndConfirm(slot);
    }
  }

  async function refreshPagesAfterDeletion(
    tab: NotebookTab,
    deletedPageId?: string,
  ): Promise<void> {
    if (disposed || !session) {
      return;
    }
    if (deletedPageId) {
      const profileId = session.personProfileId;
      const pageNotebookKey = notebookKeyForPage(rootKeyForTab(tab), deletedPageId);
      if (tab === "private") {
        const qText = privateProviders.get(deletedPageId)?.getState().quarantinedText ?? null;
        if (qText !== null && qText.length > 0) {
          await localStore
            .quarantinePrivateDraft(
              {
                gatewayScope,
                personProfileId: profileId,
                notebookKey: pageNotebookKey,
                editorId,
              },
              "PAGE_DELETED",
              qText,
            )
            .catch(() => {});
        }
      } else {
        const qText = teamProviders.get(deletedPageId)?.getState().quarantinedText ?? null;
        if (qText !== null && qText.length > 0) {
          await localStore
            .quarantineTeamOutbox(
              {
                gatewayScope,
                personProfileId: profileId,
                notebookKey: pageNotebookKey,
                editorId,
              },
              "PAGE_DELETED",
              qText,
              { clearEditorState: true },
            )
            .catch(() => {});
        }
      }
      await disposeSingleProvider(tab, deletedPageId);
    }
    await loadPageCatalog(tab, true);
    if (disposed) {
      return;
    }
    globalNotice = "A page was deleted on another device. Your view has been updated.";
    if (historyOpen && historyScope === tab && deletedPageId && historyPageId === deletedPageId) {
      historyOpen = false;
      renderHistoryDrawer();
    }
    reconcileOpenPanesWithCatalog(tab);
    if (tab === activeTab) {
      await Promise.all([persistScopeLayoutPrefs(tab), renderActivePanes()]);
    } else {
      await persistScopeLayoutPrefs(tab);
    }
    await refreshOwnerRecoveryExports();
  }

  async function switchTab(nextTab: NotebookTab): Promise<void> {
    if (disposed || !session) {
      return;
    }
    if (nextTab === "team" && (!session.team.authorized || !session.team.implemented)) {
      return;
    }
    if (activeTab === nextTab && mountedPanes.length > 0) {
      return;
    }
    activeTab = nextTab;
    createFormOpen = false;
    createFormTargetPane = null;
    createFormError = null;
    historyOpen = false;
    renderHistoryDrawer();
    renderTabsAndLayoutControls();
    updateTabRoute(nextTab);
    queueUiPrefsSave({ lastTab: nextTab });
    await Promise.all([flushUiPrefsSaveNow(), renderActivePanes()]);
  }

  async function quarantineOtherAccounts(currentProfileId: string): Promise<void> {
    try {
      await localStore.open();
      await localStore.pruneExpiredQuarantineExports(gatewayScope).catch(() => {});
      const accounts = await localStore.listAccountsWithData(gatewayScope);
      for (const otherId of accounts) {
        if (otherId === currentProfileId) {
          continue;
        }
        await localStore.quarantineAndClearAccount(gatewayScope, otherId, "account_switch");
      }
      ownerRecoveryExports = await localStore.listOwnerRecoveryExports(
        gatewayScope,
        currentProfileId,
      );
    } catch {
      ownerRecoveryExports = [];
    }
  }

  async function teardownProviders(): Promise<void> {
    unmountAllPanes();
    resetTeamInkUiState();
    for (const provider of privateProviders.values()) {
      provider.dispose();
    }
    privateProviders.clear();
    await Promise.allSettled([...teamProviders.values()].map((p) => p.dispose()));
    teamProviders.clear();
    providerStartPromises.clear();
    scopeState.private.loaded = false;
    scopeState.team.loaded = false;
  }

  function hydrateLayoutFromPrefs(prefs: NotebookUiPrefsRecord | null): void {
    if (!prefs) {
      return;
    }
    scopeState.private.paneCount = clampPaneCount(prefs.privatePaneCount);
    if (prefs.privateOpenPageIds && prefs.privateOpenPageIds.length > 0) {
      scopeState.private.openPageIds = [...prefs.privateOpenPageIds];
    }
    if (typeof prefs.privateFocusedPane === "number" && prefs.privateFocusedPane >= 0) {
      scopeState.private.focusedPaneIndex = prefs.privateFocusedPane;
    }

    scopeState.team.paneCount = clampPaneCount(prefs.teamPaneCount);
    if (prefs.teamOpenPageIds && prefs.teamOpenPageIds.length > 0) {
      scopeState.team.openPageIds = [...prefs.teamOpenPageIds];
    }
    if (typeof prefs.teamFocusedPane === "number" && prefs.teamFocusedPane >= 0) {
      scopeState.team.focusedPaneIndex = prefs.teamFocusedPane;
    }
  }

  async function bootstrapSession(): Promise<{
    outcome: "ok" | "auth_error" | "transient_error";
    retryAfterMs?: number;
  }> {
    if (disposed) {
      return { outcome: "ok" };
    }
    try {
      const nextSession = await host.request<SessionOpenResult>(
        NOTEBOOK_RPC_METHODS.sessionOpen,
        {},
      );
      if (disposed) {
        return { outcome: "ok" };
      }

      if (session && session.personProfileId !== nextSession.personProfileId) {
        const previousProfileId = session.personProfileId;
        await teardownProviders();
        await localStore
          .quarantineAndClearAccount(gatewayScope, previousProfileId, "account_switch")
          .catch(() => {});
      }

      session = nextSession;
      unreadController?.notifyIdentityChanged(nextSession.personProfileId);
      lastConnected = isBrowserOnline();
      reconnectVerified = true;
      cancelReconnectRetry();
      authBlockedMessage = null;

      await quarantineOtherAccounts(nextSession.personProfileId);
      if (disposed) {
        return { outcome: "ok" };
      }

      cachedPrefs = await localStore
        .getUiPrefs(gatewayScope, nextSession.personProfileId)
        .catch(() => null);
      hydrateLayoutFromPrefs(cachedPrefs);

      const explicitTab = parseTabParam(options.initialProps);
      if (explicitTab === null) {
        if (
          cachedPrefs?.lastTab === "team" &&
          nextSession.team.authorized &&
          nextSession.team.implemented
        ) {
          activeTab = "team";
        } else {
          activeTab = "private";
        }
      } else if (
        explicitTab === "team" &&
        (!nextSession.team.authorized || !nextSession.team.implemented)
      ) {
        activeTab = "private";
      }

      renderTabsAndLayoutControls();
      renderGlobalBanners();
      await renderActivePanes();

      // Also discover any orphaned unsynced drafts/outboxes in the non-active scope (e.g. Team draft edited
      // offline before remote deletion when reloading onto Private tab, or vice-versa).
      const otherTab: NotebookTab = activeTab === "private" ? "team" : "private";
      const otherAllowed =
        otherTab === "private" || (nextSession.team.authorized && nextSession.team.implemented);
      if (!disposed && otherAllowed) {
        const hasOtherPending = await localStore
          .hasPendingForScope(gatewayScope, nextSession.personProfileId, otherTab)
          .catch(() => false);
        if (!disposed && hasOtherPending) {
          await loadPageCatalog(otherTab, true);
        }
      }
      return { outcome: "ok" };
    } catch (error) {
      if (disposed) {
        return { outcome: "ok" };
      }
      const parsed = parseRpcError(error);
      renderAuthBlocked(parsed.message);
      if (parsed.isAuthError) {
        return { outcome: "auth_error" };
      }
      return {
        outcome: "transient_error",
        ...(parsed.retryAfterMs !== undefined ? { retryAfterMs: parsed.retryAfterMs } : {}),
      };
    }
  }

  // Event listeners
  privateTabBtn.addEventListener("click", () => {
    void switchTab("private");
  });
  teamTabBtn.addEventListener("click", () => {
    void switchTab("team");
  });
  tabList.addEventListener("keydown", (event) => {
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const target: NotebookTab = activeTab === "private" ? "team" : "private";
      void switchTab(target);
      (target === "team" ? teamTabBtn : privateTabBtn).focus();
    }
  });
  findBtn.addEventListener("click", () => {
    getFocusedPane()?.editor?.openFind();
  });
  notifySwitchBtn.addEventListener("click", () => {
    if (!unreadController || notifySwitchBtn.disabled) {
      return;
    }
    const current = unreadController.getSnapshot();
    void unreadController.setNotificationsEnabled(!current.enabled);
  });
  const unsubscribeUnread = unreadController?.subscribe(() => {
    if (disposed) {
      return;
    }
    renderNotificationSwitch();
    renderGlobalBanners();
  });
  historyBtn.addEventListener("click", () => {
    const focusedPageId = getFocusedPageId();
    if (historyOpen && historyScope === activeTab && historyPageId === focusedPageId) {
      historyOpen = false;
      renderHistoryDrawer();
    } else if (focusedPageId) {
      void openHistoryDrawerForPage(activeTab, focusedPageId);
    }
  });
  exportBtn.addEventListener("click", () => {
    const focusedPageId = getFocusedPageId();
    if (focusedPageId) {
      void handleExportForPage(activeTab, focusedPageId);
    }
  });

  function cancelReconnectRetry(): void {
    if (reconnectRetryTimer !== null) {
      clearTimeout(reconnectRetryTimer);
      reconnectRetryTimer = null;
    }
    reconnectVerifyAttempt = 0;
  }

  function scheduleReconnectVerifyRetry(retryAfterMs?: number): void {
    if (
      disposed ||
      !isBrowserOnline() ||
      reconnectVerified ||
      reconnectRetryTimer !== null ||
      reconnectVerifyInFlight !== null
    ) {
      return;
    }
    const delay = computeBackoffDelayMs(reconnectVerifyAttempt, {
      baseMs: options.timings?.reconnectBackoffBaseMs ?? 250,
      maxMs: options.timings?.reconnectBackoffMaxMs ?? 10_000,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
    reconnectVerifyAttempt += 1;
    reconnectRetryTimer = setTimeout(() => {
      reconnectRetryTimer = null;
      void verifyPrincipalBeforeReconnectReplay();
    }, delay);
  }

  async function verifyPrincipalBeforeReconnectReplay(): Promise<void> {
    if (disposed || !isBrowserOnline()) {
      cancelReconnectRetry();
      return;
    }
    if (reconnectVerifyInFlight !== null) {
      await reconnectVerifyInFlight;
      return;
    }
    if (reconnectRetryTimer !== null) {
      clearTimeout(reconnectRetryTimer);
      reconnectRetryTimer = null;
    }
    setAllProvidersOnline(false);

    let retryTransient = false;
    let retryAfterMs: number | undefined;

    const run = (async () => {
      if (!session) {
        const boot = await bootstrapSession();
        if (boot.outcome === "transient_error" && !disposed && isBrowserOnline()) {
          retryTransient = true;
          retryAfterMs = boot.retryAfterMs;
        }
        return;
      }
      const previousProfileId = session.personProfileId;
      try {
        const fresh = await host.request<SessionOpenResult>(NOTEBOOK_RPC_METHODS.sessionOpen, {});
        if (disposed || !isBrowserOnline()) {
          return;
        }
        reconnectVerifyAttempt = 0;
        reconnectVerified = true;
        if (fresh.personProfileId !== previousProfileId) {
          unreadController?.notifyIdentityChanged(fresh.personProfileId);
          await teardownProviders();
          await localStore
            .quarantineAndClearAccount(gatewayScope, previousProfileId, "account_switch")
            .catch(() => {});
          session = null;
          await bootstrapSession();
          return;
        }
        session = fresh;
        renderTabsAndLayoutControls();
        if (!fresh.team.authorized && activeTab === "team") {
          resetTeamInkUiState();
          await Promise.allSettled([...teamProviders.values()].map((p) => p.dispose()));
          teamProviders.clear();
          await switchTab("private");
          if (disposed || !isBrowserOnline()) {
            return;
          }
        }
        setAllProvidersOnline(true);
        // Refresh active catalog in case pages were added/renamed/deleted while offline.
        await loadPageCatalog(activeTab, true);
        if (!disposed && isBrowserOnline()) {
          renderPagesBar();
          for (const slot of mountedPanes) {
            renderPaneHeaderAndConfirm(slot);
          }
        }
      } catch (error) {
        if (disposed) {
          return;
        }
        const parsed = parseRpcError(error);
        if (parsed.isAuthError) {
          unreadController?.notifyIdentityChanged(null);
          cancelReconnectRetry();
          reconnectVerified = false;
          await teardownProviders();
          await localStore
            .quarantineAndClearAccount(gatewayScope, previousProfileId, "auth_revoked")
            .catch(() => {});
          session = null;
          ownerRecoveryExports = [];
          renderAuthBlocked(parsed.message);
          return;
        }
        retryTransient = true;
        retryAfterMs = parsed.retryAfterMs;
      }
    })().finally(() => {
      if (reconnectVerifyInFlight === run) {
        reconnectVerifyInFlight = null;
      }
      if (retryTransient && !disposed && isBrowserOnline() && !reconnectVerified) {
        scheduleReconnectVerifyRetry(retryAfterMs);
      }
    });
    reconnectVerifyInFlight = run;
    await run;
  }

  const onOnline = () => {
    const nextOnline = isBrowserOnline();
    if (!nextOnline) {
      lastConnected = false;
      reconnectVerified = false;
      cancelReconnectRetry();
      setAllProvidersOnline(false);
      return;
    }
    const reconnected = !lastConnected;
    lastConnected = true;
    if (reconnected || !reconnectVerified) {
      reconnectVerified = false;
      void verifyPrincipalBeforeReconnectReplay();
    }
  };
  const onOffline = () => {
    lastConnected = false;
    reconnectVerified = false;
    cancelReconnectRetry();
    setAllProvidersOnline(false);
  };
  const onVisibilityChange = () => {
    syncAllProviderVisibility();
  };
  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    let anyPending = false;
    for (const p of privateProviders.values()) {
      if (p.getState().saveStatus.pendingCount > 0) {
        anyPending = true;
      }
    }
    for (const p of teamProviders.values()) {
      void p.flushLocalEdits();
      if (p.getState().saveStatus.pendingCount > 0) {
        anyPending = true;
      }
    }
    if (anyPending) {
      event.preventDefault();
      event.returnValue = "";
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("beforeunload", onBeforeUnload);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  const unsubscribeHost = host.subscribe?.(() => {
    const connected = isBrowserOnline();
    if (!connected) {
      lastConnected = false;
      reconnectVerified = false;
      cancelReconnectRetry();
      setAllProvidersOnline(false);
      return;
    }
    const reconnected = !lastConnected;
    lastConnected = true;
    if (reconnected && !disposed) {
      reconnectVerified = false;
      void verifyPrincipalBeforeReconnectReplay();
    } else if (
      (!session || !reconnectVerified) &&
      !disposed &&
      reconnectVerifyInFlight === null &&
      reconnectRetryTimer === null
    ) {
      reconnectVerified = false;
      void verifyPrincipalBeforeReconnectReplay();
    }
  });

  let disposedOnce: Promise<void> | null = null;
  const dispose = (): Promise<void> => {
    if (disposedOnce) {
      return disposedOnce;
    }
    disposed = true;
    cancelReconnectRetry();
    disposedOnce = (async () => {
      await flushUiPrefsSaveNow();
      unsubscribeUnread?.();
      unsubscribeHost?.();
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
        window.removeEventListener("beforeunload", onBeforeUnload);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      await teardownProviders();
      if (ownsLocalStore) {
        localStore.close();
      }
      root.remove();
    })();
    return disposedOnce;
  };

  if (options.signal) {
    if (options.signal.aborted) {
      void dispose();
    } else {
      options.signal.addEventListener(
        "abort",
        () => {
          void dispose();
        },
        { once: true },
      );
    }
  }

  void bootstrapSession();

  return {
    update(next) {
      if (disposed) {
        return;
      }
      if (next.presented !== undefined && next.presented !== presented) {
        presented = next.presented;
        syncAllProviderVisibility();
      }
      const nextTab = parseTabParam(next.props);
      if (nextTab && nextTab !== activeTab) {
        void switchTab(nextTab);
      }
    },
    focus() {
      getFocusedPane()?.editor?.focus();
    },
    switchTab,
    async refreshSessionForAccountChange() {
      await bootstrapSession();
    },
    async prepareAccountSwitch() {
      if (!session || disposed) {
        return { exportedCount: 0 };
      }
      const currentProfileId = session.personProfileId;
      await teardownProviders();
      const bundle = await localStore
        .quarantineAndClearAccount(gatewayScope, currentProfileId, "explicit_sign_out")
        .catch(() => null);
      if (bundle && bundle.items.length > 0) {
        for (const item of bundle.items) {
          triggerUtf8TextDownload(item.filename, item.text, options.onExportDownload);
        }
        const ownRecs = await localStore
          .listOwnerRecoveryExports(gatewayScope, currentProfileId)
          .catch(() => []);
        if (ownRecs.length > 0) {
          await localStore
            .deleteQuarantineExports(
              gatewayScope,
              currentProfileId,
              ownRecs.map((r) => r.quarantineId),
            )
            .catch(() => {});
        }
        ownerRecoveryExports = [];
        return { exportedCount: bundle.items.length };
      }
      return { exportedCount: 0 };
    },
    dispose,
  };
}
