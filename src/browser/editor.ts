import * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import {
  Annotation,
  EditorSelection,
  EditorState,
  RangeSetBuilder,
  StateEffect,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  keymap,
  placeholder as cmPlaceholder,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import {
  type YRange,
  YSyncConfig,
  yRemoteSelections,
  yRemoteSelectionsTheme,
  ySyncAnnotation,
  ySyncFacet,
} from "y-codemirror.next";
import type { Ink, TeamPresenceSelection } from "../shared/protocol.js";
import {
  TEAM_INK_ATTR_KEY,
  bytesToBase64,
  isValidInk,
  isValidTeamAuthorKey,
} from "./protocol-helpers.js";

const PRIVATE_REMOTE_ANNOTATION = Annotation.define<boolean>();

export type EditorSelectionRange = Readonly<{
  anchor: number;
  head: number;
}>;

export interface NotebookEditorHandle {
  readonly view: EditorView;
  getText(): string;
  getSelection(): EditorSelectionRange;
  setSelection(anchor: number, head: number): void;
  getScrollTop(): number;
  setScrollTop(top: number): void;
  openFind(): void;
  focus(): void;
  undo(): boolean;
  redo(): boolean;
  destroy(): void;
}

export interface PrivateEditorHandle extends NotebookEditorHandle {
  replaceTextFromRemote(nextText: string): void;
}

export type TeamInkDisplayState = Readonly<{
  myAuthorKey: string | null;
  inks: Readonly<Record<string, Ink>>;
  authorNames: Readonly<Record<string, string>>;
}>;

export type TeamActiveAuthorInfo = Readonly<{
  authorKey: string;
  displayName: string;
  ink: Ink;
}>;

export interface TeamEditorHandle extends NotebookEditorHandle {
  updateInkState(next: TeamInkDisplayState): void;
}

export type PrivateEditorOptions = {
  parent: HTMLElement;
  initialText: string;
  ariaLabel: string;
  placeholderText?: string;
  testId?: string;
  paneIndex?: number;
  pageId?: string;
  onLocalChange: (text: string) => void;
  onSelectionChange?: (selection: EditorSelectionRange) => void;
  onScrollChange?: (scrollTop: number) => void;
  onFocus?: () => void;
};

export type TeamEditorOptions = {
  parent: HTMLElement;
  ytext: Y.Text;
  awareness: Awareness;
  ariaLabel: string;
  placeholderText?: string;
  testId?: string;
  paneIndex?: number;
  pageId?: string;
  initialInkState?: TeamInkDisplayState;
  onLocalSelectionChange: (selection: TeamPresenceSelection | null) => void;
  onCursorOffsetChange?: (selection: EditorSelectionRange) => void;
  onActiveAuthorChange?: (author: TeamActiveAuthorInfo | null) => void;
  onScrollChange?: (scrollTop: number) => void;
  onFocus?: () => void;
};

function createPlainTextTheme() {
  return EditorView.theme({
    "&": {
      height: "100%",
      fontSize: "15px",
      lineHeight: "1.6",
      fontFamily: "var(--oc-nb-font, var(--font-body, system-ui, sans-serif))",
      colorScheme: "inherit",
      backgroundColor: "var(--oc-nb-surface, var(--card, transparent))",
      color: "var(--oc-nb-text, var(--text, inherit))",
    },
    ".cm-scroller": {
      overflow: "auto",
      fontFamily: "inherit",
      padding: "16px 20px",
    },
    ".cm-content": {
      caretColor: "var(--oc-nb-caret, var(--accent, currentColor))",
      minHeight: "220px",
      paddingBottom: "72px",
    },
    ".cm-content ::selection": {
      backgroundColor: "var(--oc-nb-selection)",
    },
    ".cm-selectionBackground": {
      backgroundColor: "var(--oc-nb-selection-unfocused)",
    },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
      backgroundColor: "var(--oc-nb-selection)",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--oc-nb-caret, var(--accent, currentColor))",
    },
    ".cm-placeholder": {
      color: "var(--oc-nb-placeholder, var(--muted, GrayText))",
    },
    "&.cm-focused": {
      outline: "none",
      boxShadow: "inset 0 0 0 1px var(--oc-nb-accent-focus, var(--ring, var(--accent, currentColor)))",
    },
    ".cm-line": {
      padding: "0 2px",
    },
    ".cm-searchMatch": {
      backgroundColor: "var(--oc-nb-search-match)",
      outline: "1px solid var(--oc-nb-warn-border)",
      borderRadius: "2px",
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "var(--oc-nb-search-match-selected)",
      outline: "1px solid var(--oc-nb-accent-focus)",
    },
    ".cm-selectionMatch": {
      backgroundColor: "var(--oc-nb-selection-match)",
    },
    ".cm-panels": {
      backgroundColor: "var(--oc-nb-panel)",
      color: "var(--oc-nb-ink)",
      borderBottom: "1px solid var(--oc-nb-border)",
    },
    ".cm-panels.cm-panels-top": {
      borderBottom: "1px solid var(--oc-nb-border)",
    },
    ".cm-panels.cm-panels-bottom": {
      borderTop: "1px solid var(--oc-nb-border)",
    },
    ".cm-panel.cm-search": {
      padding: "8px 32px 8px 12px",
      backgroundColor: "var(--oc-nb-panel)",
      color: "var(--oc-nb-ink)",
      fontFamily: "var(--oc-nb-font, var(--font-body, system-ui, sans-serif))",
      fontSize: "13px",
    },
    ".cm-panel.cm-search .cm-textfield": {
      backgroundColor: "var(--oc-nb-input-bg)",
      color: "var(--oc-nb-ink)",
      border: "1px solid var(--oc-nb-border-strong)",
      borderRadius: "var(--oc-nb-radius-sm, 6px)",
      padding: "4px 8px",
      fontSize: "13px",
      fontFamily: "inherit",
      caretColor: "var(--oc-nb-caret)",
    },
    ".cm-panel.cm-search .cm-textfield::placeholder": {
      color: "var(--oc-nb-placeholder)",
    },
    ".cm-panel.cm-search .cm-textfield:focus-visible": {
      outline: "2px solid var(--oc-nb-accent-focus)",
      outlineOffset: "1px",
      borderColor: "var(--oc-nb-accent-focus)",
    },
    ".cm-panel.cm-search .cm-button": {
      backgroundImage: "none",
      backgroundColor: "var(--oc-nb-surface)",
      color: "var(--oc-nb-ink)",
      border: "1px solid var(--oc-nb-border-strong)",
      borderRadius: "var(--oc-nb-radius-sm, 6px)",
      padding: "4px 10px",
      fontSize: "12px",
      fontWeight: "600",
      fontFamily: "inherit",
      cursor: "pointer",
    },
    ".cm-panel.cm-search .cm-button:hover": {
      backgroundColor: "var(--oc-nb-panel-hover)",
      borderColor: "var(--oc-nb-muted)",
    },
    ".cm-panel.cm-search .cm-button:active": {
      backgroundImage: "none",
      backgroundColor: "var(--oc-nb-bg)",
    },
    ".cm-panel.cm-search .cm-button:focus-visible": {
      outline: "2px solid var(--oc-nb-accent-focus)",
      outlineOffset: "2px",
    },
    ".cm-panel.cm-search label": {
      color: "var(--oc-nb-muted)",
      fontSize: "12px",
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
    },
    ".cm-panel.cm-search input[type=checkbox]": {
      accentColor: "var(--oc-nb-accent)",
    },
    ".cm-panel.cm-search input[type=checkbox]:focus-visible": {
      outline: "2px solid var(--oc-nb-accent-focus)",
      outlineOffset: "2px",
    },
    ".cm-panel.cm-search [name=close]": {
      top: "6px",
      right: "8px",
      width: "24px",
      height: "24px",
      borderRadius: "var(--oc-nb-radius-sm, 6px)",
      backgroundColor: "transparent",
      color: "var(--oc-nb-muted)",
      cursor: "pointer",
      fontSize: "16px",
      lineHeight: "1",
    },
    ".cm-panel.cm-search [name=close]:hover": {
      backgroundColor: "var(--oc-nb-panel-hover)",
      color: "var(--oc-nb-ink)",
    },
    ".cm-panel.cm-search [name=close]:focus-visible": {
      outline: "2px solid var(--oc-nb-accent-focus)",
      outlineOffset: "2px",
    },
  });
}

function clampOffset(offset: number, docLength: number): number {
  return Math.max(0, Math.min(docLength, Math.floor(offset)));
}

export function createPrivateEditor(options: PrivateEditorOptions): PrivateEditorHandle {
  const scrollListener = () => {
    options.onScrollChange?.(view.scrollDOM.scrollTop);
  };

  const state = EditorState.create({
    doc: options.initialText,
    extensions: [
      history(),
      search({ top: true }),
      highlightSelectionMatches(),
      EditorView.lineWrapping,
      createPlainTextTheme(),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
      ...(options.placeholderText ? [cmPlaceholder(options.placeholderText)] : []),
      EditorView.contentAttributes.of({
        "aria-label": options.ariaLabel,
        spellcheck: "true",
        ...(options.testId ? { "data-testid": options.testId } : {}),
        ...(options.paneIndex !== undefined ? { "data-pane-editor": String(options.paneIndex) } : {}),
        ...(options.pageId !== undefined ? { "data-page-id": options.pageId } : {}),
      }),
      EditorView.domEventHandlers({
        focus: () => {
          options.onFocus?.();
          return false;
        },
      }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const isRemote = update.transactions.some((tr) => tr.annotation(PRIVATE_REMOTE_ANNOTATION));
          if (!isRemote) {
            options.onLocalChange(update.state.doc.toString());
          }
        }
        if (update.selectionSet) {
          const main = update.state.selection.main;
          options.onSelectionChange?.({ anchor: main.anchor, head: main.head });
        }
      }),
    ],
  });

  const view = new EditorView({
    state,
    parent: options.parent,
  });
  view.scrollDOM.addEventListener("scroll", scrollListener, { passive: true });

  return {
    view,
    getText(): string {
      return view.state.doc.toString();
    },
    getSelection(): EditorSelectionRange {
      const main = view.state.selection.main;
      return { anchor: main.anchor, head: main.head };
    },
    setSelection(anchor: number, head: number): void {
      const len = view.state.doc.length;
      view.dispatch({
        selection: EditorSelection.single(clampOffset(anchor, len), clampOffset(head, len)),
      });
    },
    getScrollTop(): number {
      return view.scrollDOM.scrollTop;
    },
    setScrollTop(top: number): void {
      view.scrollDOM.scrollTop = Math.max(0, top);
    },
    openFind(): void {
      openSearchPanel(view);
    },
    focus(): void {
      view.focus();
    },
    undo(): boolean {
      const cmd = historyKeymap.find((b) => b.key === "Mod-z")?.run;
      return cmd ? cmd(view) : false;
    },
    redo(): boolean {
      const cmd = historyKeymap.find((b) => b.key === "Mod-y")?.run;
      return cmd ? cmd(view) : false;
    },
    replaceTextFromRemote(nextText: string): void {
      const current = view.state.doc.toString();
      if (current === nextText) {
        return;
      }
      const prevScrollTop = view.scrollDOM.scrollTop;
      const prevSel = view.state.selection.main;
      const clampedAnchor = clampOffset(prevSel.anchor, nextText.length);
      const clampedHead = clampOffset(prevSel.head, nextText.length);
      view.dispatch({
        changes: { from: 0, to: current.length, insert: nextText },
        selection: EditorSelection.single(clampedAnchor, clampedHead),
        annotations: PRIVATE_REMOTE_ANNOTATION.of(true),
      });
      view.scrollDOM.scrollTop = prevScrollTop;
    },
    destroy(): void {
      view.scrollDOM.removeEventListener("scroll", scrollListener);
      view.destroy();
    },
  };
}

type AuthorSpanMatch = Readonly<{
  authorKey: string;
  displayName: string;
  ink: Ink;
  from: number;
  to: number;
}>;

const refreshInkDecorationsEffect = StateEffect.define<null>();

function buildInkDecorations(
  ytext: Y.Text,
  docLength: number,
  inkState: TeamInkDisplayState,
): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const delta = ytext.toDelta() as Array<{
    insert?: unknown;
    attributes?: Record<string, unknown>;
  }>;
  let pos = 0;
  for (const op of delta) {
    if (typeof op.insert !== "string") {
      continue;
    }
    const len = op.insert.length;
    const from = pos;
    const to = Math.min(docLength, pos + len);
    pos += len;
    if (from >= docLength || to <= from) {
      continue;
    }
    const rawAuthor = op.attributes?.[TEAM_INK_ATTR_KEY];
    if (!isValidTeamAuthorKey(rawAuthor)) {
      // Unmarked, legacy, or agent text stays completely neutral.
      continue;
    }
    const hasInk = Object.hasOwn(inkState.inks, rawAuthor);
    const hasName = Object.hasOwn(inkState.authorNames, rawAuthor);
    if (!hasInk && !hasName) {
      // Unknown or revoked author key stays neutral.
      continue;
    }
    const rawInk = hasInk ? inkState.inks[rawAuthor] : undefined;
    const ink: Ink = isValidInk(rawInk) ? rawInk : "default";
    const authorName = hasName ? inkState.authorNames[rawAuthor]! : null;
    const attributes: Record<string, string> = {
      "data-ink": ink,
      ...(authorName !== null
        ? {
            "data-ink-author-name": authorName,
            title: `Written by ${authorName}`,
          }
        : {}),
    };
    builder.add(
      from,
      to,
      Decoration.mark({
        class: `oc-nb-ink-run oc-nb-ink-${ink}`,
        attributes,
      }),
    );
  }
  return builder.finish();
}

function findAuthorAtOffset(
  ytext: Y.Text,
  offset: number,
  inkState: TeamInkDisplayState,
  includeTrailingBoundary: boolean,
): AuthorSpanMatch | null {
  const delta = ytext.toDelta() as Array<{
    insert?: unknown;
    attributes?: Record<string, unknown>;
  }>;
  let pos = 0;
  let trailingMatch: AuthorSpanMatch | null = null;
  for (const op of delta) {
    if (typeof op.insert !== "string") {
      continue;
    }
    const len = op.insert.length;
    const from = pos;
    const to = pos + len;
    pos = to;

    const rawAuthor = op.attributes?.[TEAM_INK_ATTR_KEY];
    const isKnownAuthor =
      isValidTeamAuthorKey(rawAuthor) && Object.hasOwn(inkState.authorNames, rawAuthor);
    let match: AuthorSpanMatch | null = null;
    if (isKnownAuthor) {
      const rawInk = Object.hasOwn(inkState.inks, rawAuthor) ? inkState.inks[rawAuthor] : undefined;
      match = {
        authorKey: rawAuthor,
        displayName: inkState.authorNames[rawAuthor]!,
        ink: isValidInk(rawInk) ? rawInk : "default",
        from,
        to,
      };
    }

    if (includeTrailingBoundary && offset > 0 && offset === to && !op.insert.endsWith("\n")) {
      trailingMatch = match;
    }
    if (offset >= from && offset < to) {
      if (match !== null) {
        return match;
      }
      if (includeTrailingBoundary && op.insert === "\n" && trailingMatch !== null) {
        return trailingMatch;
      }
      return null;
    }
  }
  return includeTrailingBoundary ? trailingMatch : null;
}

export function createTeamEditor(options: TeamEditorOptions): TeamEditorHandle {
  // Own-only UndoManager: start with empty trackedOrigins so `null` and remote origins are NEVER
  // undone. Our teamUndoPlugin adds this editor's YSyncConfig as the sole tracked origin.
  const undoManager = new Y.UndoManager(options.ytext, {
    trackedOrigins: new Set(),
  });
  const ySyncConfig = new YSyncConfig(options.ytext, options.awareness);

  let currentInkState: TeamInkDisplayState = options.initialInkState ?? {
    myAuthorKey: null,
    inks: {},
    authorNames: {},
  };
  let lastEmittedKey: string | null = null;
  let lastActiveAuthorSignature = "";

  function emitActiveAuthor(view: EditorView): void {
    if (!options.onActiveAuthorChange) {
      return;
    }
    if (!view.hasFocus) {
      if (lastActiveAuthorSignature !== "") {
        lastActiveAuthorSignature = "";
        options.onActiveAuthorChange(null);
      }
      return;
    }
    const head = clampOffset(view.state.selection.main.head, options.ytext.length);
    const match = findAuthorAtOffset(options.ytext, head, currentInkState, true);
    const nextSig = match ? `${match.authorKey}|${match.displayName}|${match.ink}` : "";
    if (nextSig !== lastActiveAuthorSignature) {
      lastActiveAuthorSignature = nextSig;
      options.onActiveAuthorChange(
        match
          ? {
              authorKey: match.authorKey,
              displayName: match.displayName,
              ink: match.ink,
            }
          : null,
      );
    }
  }

  function computeAndEmitSelection(view: EditorView, force = false): void {
    if (!view.hasFocus) {
      if (lastEmittedKey !== null || force) {
        lastEmittedKey = null;
        options.onLocalSelectionChange(null);
      }
      return;
    }
    const main = view.state.selection.main;
    const docLen = options.ytext.length;
    const anchorIdx = clampOffset(main.anchor, docLen);
    const headIdx = clampOffset(main.head, docLen);
    const anchorRel = Y.createRelativePositionFromTypeIndex(options.ytext, anchorIdx);
    const headRel = Y.createRelativePositionFromTypeIndex(options.ytext, headIdx);
    const anchorBase64 = bytesToBase64(Y.encodeRelativePosition(anchorRel));
    const headBase64 = bytesToBase64(Y.encodeRelativePosition(headRel));
    const key = `${anchorBase64}|${headBase64}`;
    if (key !== lastEmittedKey || force) {
      lastEmittedKey = key;
      options.onLocalSelectionChange({ anchorBase64, headBase64 });
    }
  }

  // Own-only Undo plugin: MUST precede teamAttributedYSyncPlugin so selection is captured before edits.
  const teamUndoPlugin = ViewPlugin.fromClass(
    class {
      private readonly view: EditorView;
      private readonly syncConf: YSyncConfig;
      private beforeChangeSelection: YRange | null = null;

      constructor(view: EditorView) {
        this.view = view;
        this.syncConf = view.state.facet(ySyncFacet);
        this.storeSelection();
        undoManager.on("stack-item-added", this.onStackItemAdded);
        undoManager.on("stack-item-popped", this.onStackItemPopped);
        undoManager.addTrackedOrigin(this.syncConf);
      }

      private readonly storeSelection = (): void => {
        const docLen = (this.syncConf.ytext as Y.Text).length;
        const main = this.view.state.selection.main;
        const clamped = EditorSelection.range(
          clampOffset(main.anchor, docLen),
          clampOffset(main.head, docLen),
        );
        this.beforeChangeSelection = this.syncConf.toYRange(clamped);
      };

      private readonly onStackItemAdded = ({
        stackItem,
        changedParentTypes,
      }: {
        stackItem: { meta: { has(key: unknown): boolean; set(key: unknown, value: unknown): unknown } };
        changedParentTypes: { keys(): Iterable<unknown> };
      }): void => {
        if (this.beforeChangeSelection === null || stackItem.meta.has(this)) {
          return;
        }
        for (const changedType of changedParentTypes.keys()) {
          if (changedType === this.syncConf.ytext) {
            stackItem.meta.set(this, this.beforeChangeSelection);
            break;
          }
        }
      };

      private readonly onStackItemPopped = ({
        stackItem,
      }: {
        stackItem: { meta: { get(key: unknown): unknown } };
      }): void => {
        const sel = stackItem.meta.get(this) as YRange | undefined;
        if (sel) {
          try {
            const selection = this.syncConf.fromYRange(sel);
            this.view.dispatch(
              this.view.state.update({
                selection,
                effects: [EditorView.scrollIntoView(selection)],
              }),
            );
            this.storeSelection();
          } catch {
            // Ignore if stored relative selection is no longer resolvable.
          }
        }
      };

      update(update: ViewUpdate): void {
        if (
          update.selectionSet &&
          (update.transactions.length === 0 ||
            update.transactions[0]!.annotation(ySyncAnnotation) !== this.syncConf)
        ) {
          this.storeSelection();
        }
      }

      destroy(): void {
        undoManager.off("stack-item-added", this.onStackItemAdded);
        undoManager.off("stack-item-popped", this.onStackItemPopped);
        undoManager.removeTrackedOrigin(this.syncConf);
      }
    },
  );

  // Attributed Y.Text sync plugin replacing stock ySync so every local insert carries an explicit
  // fresh attribute map (never inheriting adjacent author ink on mid-span or boundary inserts).
  const teamAttributedYSyncPlugin = ViewPlugin.fromClass(
    class {
      private readonly view: EditorView;
      private readonly conf: YSyncConfig;
      private readonly ytext: Y.Text;

      constructor(view: EditorView) {
        this.view = view;
        this.conf = view.state.facet(ySyncFacet);
        this.ytext = this.conf.ytext as Y.Text;
        this.ytext.observe(this.observer);
      }

      private readonly observer = (event: Y.YTextEvent, tr: Y.Transaction): void => {
        if (tr.origin !== this.conf) {
          const delta = event.delta;
          const changes: Array<{ from: number; to: number; insert: string }> = [];
          let pos = 0;
          for (let i = 0; i < delta.length; i += 1) {
            const d = delta[i]!;
            if (typeof d.insert === "string") {
              changes.push({ from: pos, to: pos, insert: d.insert });
            } else if (typeof d.delete === "number") {
              changes.push({ from: pos, to: pos + d.delete, insert: "" });
              pos += d.delete;
            } else if (typeof d.retain === "number") {
              pos += d.retain;
            }
          }
          if (changes.length > 0) {
            this.view.dispatch({
              changes,
              annotations: [ySyncAnnotation.of(this.conf)],
              effects: [refreshInkDecorationsEffect.of(null)],
            });
          } else {
            this.view.dispatch({
              effects: [refreshInkDecorationsEffect.of(null)],
            });
          }
        }
      };

      update(update: ViewUpdate): void {
        if (
          !update.docChanged ||
          (update.transactions.length > 0 &&
            update.transactions[0]!.annotation(ySyncAnnotation) === this.conf)
        ) {
          return;
        }
        const ytext = this.ytext;
        const authorKey = currentInkState.myAuthorKey;
        ytext.doc!.transact(() => {
          let adj = 0;
          update.changes.iterChanges((fromA, toA, _fromB, _toB, insert) => {
            const insertText = insert.sliceString(0, insert.length, "\n");
            if (fromA !== toA) {
              ytext.delete(fromA + adj, toA - fromA);
            }
            if (insertText.length > 0) {
              // Fresh object per insert: Y.Text mutates the passed attrs object in place.
              const attrs: Record<string, string> =
                authorKey !== null && isValidTeamAuthorKey(authorKey)
                  ? { [TEAM_INK_ATTR_KEY]: authorKey }
                  : {};
              ytext.insert(fromA + adj, insertText, attrs);
            }
            adj += insertText.length - (toA - fromA);
          });
        }, this.conf);
      }

      destroy(): void {
        this.ytext.unobserve(this.observer);
      }
    },
  );

  // Decorations plugin: placed AFTER teamAttributedYSyncPlugin so local edits render immediately.
  const teamInkDecorationsPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildInkDecorations(
          options.ytext,
          view.state.doc.length,
          currentInkState,
        );
      }

      update(update: ViewUpdate): void {
        const shouldRefresh =
          update.docChanged ||
          update.transactions.some((tr) =>
            tr.effects.some((effect) => effect.is(refreshInkDecorationsEffect)),
          );
        if (shouldRefresh) {
          this.decorations = buildInkDecorations(
            options.ytext,
            update.state.doc.length,
            currentInkState,
          );
        }
      }
    },
    {
      decorations: (value) => value.decorations,
    },
  );

  const teamInkHoverTooltip = hoverTooltip((_view, pos) => {
    const match = findAuthorAtOffset(options.ytext, pos, currentInkState, false);
    if (!match) {
      return null;
    }
    return {
      pos: match.from,
      end: match.to,
      above: true,
      create() {
        const dom = document.createElement("div");
        dom.className = "oc-nb-ink-tooltip";
        dom.dataset.testid = "ink-author-tooltip";
        const dot = document.createElement("span");
        dot.className = "oc-nb-ink-dot";
        dot.dataset.ink = match.ink;
        dot.setAttribute("aria-hidden", "true");
        const label = document.createElement("span");
        label.textContent = match.displayName;
        dom.append(dot, label);
        return { dom };
      },
    };
  });

  const TEAM_INK_REDO_ORIGIN = Symbol("openclaw-notebook-team-redo-ink");

  function performOwnRedo(): boolean {
    const authorKey = currentInkState.myAuthorKey;
    if (authorKey === null || !isValidTeamAuthorKey(authorKey)) {
      return undoManager.redo() !== null;
    }
    const insertedRanges: Array<{ from: number; len: number }> = [];
    const captureObserver = (event: Y.YTextEvent, tr: Y.Transaction): void => {
      if (tr.origin !== undoManager) {
        return;
      }
      let pos = 0;
      for (const d of event.delta) {
        if (typeof d.insert === "string") {
          insertedRanges.push({ from: pos, len: d.insert.length });
          pos += d.insert.length;
        } else if (typeof d.retain === "number") {
          pos += d.retain;
        }
      }
    };
    options.ytext.observe(captureObserver);
    let redone: unknown;
    try {
      redone = undoManager.redo();
    } finally {
      options.ytext.unobserve(captureObserver);
    }
    if (redone === null) {
      return false;
    }
    if (insertedRanges.length > 0 && options.ytext.doc !== null) {
      // Two separate non-tracked transactions avoid Y.GC creation while guaranteeing explicit
      // self-contained inkAuthor format markers on both local and remote peers after redo.
      options.ytext.doc.transact(() => {
        for (const range of insertedRanges) {
          if (range.len > 0) {
            options.ytext.format(range.from, range.len, { [TEAM_INK_ATTR_KEY]: null });
          }
        }
      }, TEAM_INK_REDO_ORIGIN);
      options.ytext.doc.transact(() => {
        for (const range of insertedRanges) {
          if (range.len > 0) {
            options.ytext.format(range.from, range.len, { [TEAM_INK_ATTR_KEY]: authorKey });
          }
        }
      }, TEAM_INK_REDO_ORIGIN);
    }
    return true;
  }

  const teamUndoKeymap = [
    {
      key: "Mod-z",
      run: () => {
        undoManager.undo();
        return true;
      },
      preventDefault: true,
    },
    {
      key: "Mod-y",
      mac: "Mod-Shift-z",
      run: () => {
        performOwnRedo();
        return true;
      },
      preventDefault: true,
    },
    {
      key: "Mod-Shift-z",
      run: () => {
        performOwnRedo();
        return true;
      },
      preventDefault: true,
    },
  ];

  const scrollListener = () => {
    options.onScrollChange?.(view.scrollDOM.scrollTop);
  };

  const state = EditorState.create({
    doc: options.ytext.toString(),
    extensions: [
      search({ top: true }),
      highlightSelectionMatches(),
      EditorView.lineWrapping,
      createPlainTextTheme(),
      ySyncFacet.of(ySyncConfig),
      teamAttributedYSyncPlugin,
      teamUndoPlugin,
      teamInkDecorationsPlugin,
      teamInkHoverTooltip,
      yRemoteSelectionsTheme,
      yRemoteSelections,
      keymap.of([...teamUndoKeymap, ...searchKeymap, ...defaultKeymap]),
      ...(options.placeholderText ? [cmPlaceholder(options.placeholderText)] : []),
      EditorView.contentAttributes.of({
        "aria-label": options.ariaLabel,
        spellcheck: "true",
        ...(options.testId ? { "data-testid": options.testId } : {}),
        ...(options.paneIndex !== undefined ? { "data-pane-editor": String(options.paneIndex) } : {}),
        ...(options.pageId !== undefined ? { "data-page-id": options.pageId } : {}),
      }),
      EditorView.domEventHandlers({
        focus: (_event, currentView) => {
          options.onFocus?.();
          computeAndEmitSelection(currentView, true);
          emitActiveAuthor(currentView);
          return false;
        },
        blur: () => {
          if (lastEmittedKey !== null) {
            lastEmittedKey = null;
            options.onLocalSelectionChange(null);
          }
          if (lastActiveAuthorSignature !== "") {
            lastActiveAuthorSignature = "";
            options.onActiveAuthorChange?.(null);
          }
          return false;
        },
        beforeinput: (event) => {
          if (event.inputType === "historyUndo") {
            undoManager.undo();
            return true;
          }
          if (event.inputType === "historyRedo") {
            performOwnRedo();
            return true;
          }
          return false;
        },
      }),
      EditorView.updateListener.of((update) => {
        if (update.selectionSet || update.focusChanged || update.docChanged) {
          if (update.selectionSet) {
            const main = update.state.selection.main;
            options.onCursorOffsetChange?.({ anchor: main.anchor, head: main.head });
          }
          if (update.view.hasFocus) {
            computeAndEmitSelection(update.view);
            emitActiveAuthor(update.view);
          } else if (lastActiveAuthorSignature !== "") {
            lastActiveAuthorSignature = "";
            options.onActiveAuthorChange?.(null);
          }
        }
      }),
    ],
  });

  const view = new EditorView({
    state,
    parent: options.parent,
  });
  view.scrollDOM.addEventListener("scroll", scrollListener, { passive: true });

  return {
    view,
    getText(): string {
      return view.state.doc.toString();
    },
    getSelection(): EditorSelectionRange {
      const main = view.state.selection.main;
      return { anchor: main.anchor, head: main.head };
    },
    setSelection(anchor: number, head: number): void {
      const len = view.state.doc.length;
      view.dispatch({
        selection: EditorSelection.single(clampOffset(anchor, len), clampOffset(head, len)),
      });
    },
    getScrollTop(): number {
      return view.scrollDOM.scrollTop;
    },
    setScrollTop(top: number): void {
      view.scrollDOM.scrollTop = Math.max(0, top);
    },
    openFind(): void {
      openSearchPanel(view);
    },
    focus(): void {
      view.focus();
      computeAndEmitSelection(view, true);
      emitActiveAuthor(view);
    },
    undo(): boolean {
      return undoManager.undo() !== null;
    },
    redo(): boolean {
      return performOwnRedo();
    },
    updateInkState(next: TeamInkDisplayState): void {
      currentInkState = next;
      view.dispatch({ effects: [refreshInkDecorationsEffect.of(null)] });
      emitActiveAuthor(view);
    },
    destroy(): void {
      view.scrollDOM.removeEventListener("scroll", scrollListener);
      undoManager.destroy();
      view.destroy();
    },
  };
}
