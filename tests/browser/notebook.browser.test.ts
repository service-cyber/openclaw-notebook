/**
 * Real-Chromium Playwright browser integration tests against the compiled Control UI bundle
 * (`dist/control-ui/<hash>/index.js`) hosted by the SYNTHETIC local Control UI test harness.
 *
 * NOTE: The host harness is explicitly synthetic (loopback HTTP header identity). These tests
 * prove real CodeMirror 6, y-codemirror.next, Yjs v13, real browser IndexedDB, IME/emoji/paste,
 * anchored remote cursors, focus/scroll preservation, own-only UndoManager, network fault
 * recovery, history preview/recovery, and account-switch quarantine — NOT real personal Gateway
 * TLS/cookie admission.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { NOTEBOOK_RPC_METHODS } from "../../src/shared/protocol.js";
import {
  startSyntheticControlUiTestServer,
  type SyntheticControlUiTestServer,
} from "../helpers/synthetic-browser-host.js";
import {
  TEST_TEAM_MEMBERS,
} from "../helpers/team-fixtures.js";

const ALEX_ID = TEST_TEAM_MEMBERS[0].profileId;
const MORGAN_ID = TEST_TEAM_MEMBERS[1].profileId;
const CHROME_EXECUTABLE = process.env.CHROME_EXECUTABLE ?? "/usr/bin/google-chrome";

async function readEditorText(page: Page, testId: "team-editor" | "private-editor"): Promise<string> {
  return page.evaluate((id) => {
    const content = document.querySelector(`[data-testid="${id}"]`);
    if (!content) return "";
    // CodeMirror 6 renders one .cm-line element per document line.
    const lines = Array.from(content.querySelectorAll(".cm-line"));
    return lines
      .map((line) => {
        // Clone and strip remote caret label widgets so only real document text is read.
        const clone = line.cloneNode(true) as HTMLElement;
        for (const w of clone.querySelectorAll(".cm-ySelectionCaret, .cm-placeholder")) {
          w.remove();
        }
        return (clone.textContent ?? "").replace(/\u2060/g, "");
      })
      .join("\n");
  }, testId);
}

async function waitForStatus(
  page: Page,
  expected: "saving-locally" | "device-syncing" | "server" | "offline-device" | "failed",
  timeout = 10_000,
): Promise<void> {
  await page.waitForFunction(
    (status) => {
      const focused = document.querySelector(
        '[data-testid^="notebook-pane-"][data-focused="true"] [data-testid^="pane-status-"]',
      );
      const fallback = document.querySelector('[data-testid="pane-status-0"]');
      return (focused ?? fallback)?.getAttribute("data-status") === status;
    },
    expected,
    { timeout },
  );
}

describe("Task 3 real-browser CodeMirror 6 + Yjs + IndexedDB tests (SYNTHETIC host harness)", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({
      executablePath: CHROME_EXECUTABLE,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("converges two real clients typing concurrently at different & same positions, plus emoji, IME, paste, delete, and anchored named selections", async () => {
    const server: SyntheticControlUiTestServer = await startSyntheticControlUiTestServer();
    const ctxAlex = await browser.newContext();
    const ctxMorgan = await browser.newContext();

    try {
      const pageAlex = await ctxAlex.newPage();
      const pageMorgan = await ctxMorgan.newPage();

      await pageAlex.goto(server.pageUrl({ profileId: ALEX_ID, tab: "team", editorId: "alex-1" }));
      await pageMorgan.goto(server.pageUrl({ profileId: MORGAN_ID, tab: "team", editorId: "morgan-1" }));

      await pageAlex.waitForSelector('[data-testid="team-editor"]');
      await pageMorgan.waitForSelector('[data-testid="team-editor"]');

      // Seed shared baseline text via Alex
      await pageAlex.click('[data-testid="team-editor"]');
      await pageAlex.keyboard.type("Alpha line\nBeta line\nGamma line");
      await waitForStatus(pageAlex, "server");

      // Wait for Morgan to pull the seeded lines
      await pageMorgan.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("Gamma line") ??
          false,
        undefined,
        { timeout: 10_000 },
      );

      // 1. Anchored named colored selection: Morgan selects "Beta" -> Alex sees Morgan's name pill & caret!
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.press("Control+Home");
      await pageMorgan.keyboard.press("ArrowDown");
      await pageMorgan.keyboard.down("Shift");
      for (let i = 0; i < 4; i += 1) {
        await pageMorgan.keyboard.press("ArrowRight");
      }
      await pageMorgan.keyboard.up("Shift");

      await pageAlex.waitForFunction(
        () => {
          const bar = document.querySelector('[data-testid="team-presence-bar"]')?.textContent ?? "";
          const caretInfo =
            document.querySelector(".cm-ySelectionInfo")?.textContent ?? "";
          const selectionMark = document.querySelector(".cm-ySelection");
          return bar.includes("Morgan online") && caretInfo.includes("Morgan") && selectionMark !== null;
        },
        undefined,
        { timeout: 10_000 },
      );

      // 2. Concurrent typing at DIFFERENT positions (Alex at top, Morgan at end)
      await pageAlex.click('[data-testid="team-editor"]');
      await pageAlex.keyboard.press("Control+Home");
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.press("Control+End");

      await Promise.all([
        pageAlex.keyboard.type("🚀 AlexTop ", { delay: 15 }),
        pageMorgan.keyboard.type(" MorganEnd ☀️", { delay: 15 }),
      ]);

      // 3. Concurrent typing at the SAME position (line 2 start) + literal URL + indentation
      await pageAlex.keyboard.press("Control+Home");
      await pageAlex.keyboard.press("ArrowDown");
      await pageMorgan.keyboard.press("Control+Home");
      await pageMorgan.keyboard.press("ArrowDown");

      await Promise.all([
        pageAlex.keyboard.type("  [S:https://notebook.example.test/a] ", { delay: 10 }),
        pageMorgan.keyboard.type("  [R:https://notebook.example.test/b] ", { delay: 10 }),
      ]);

      // 4. IME composition & paste & delete on Alex's client
      await pageAlex.keyboard.press("Control+End");
      await pageAlex.keyboard.press("Enter");
      await pageAlex.evaluate(() => {
        const el = document.querySelector('[data-testid="team-editor"]') as HTMLElement | null;
        if (!el) return;
        el.focus();
        el.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
        el.dispatchEvent(new CompositionEvent("compositionupdate", { data: "太陽" }));
        el.dispatchEvent(new CompositionEvent("compositionend", { data: "太陽" }));
      });
      await pageAlex.keyboard.insertText("太陽-IME ");
      // Paste via clipboard-style insertText + backspace delete
      await pageAlex.keyboard.insertText("PASTED_BLOCK_XYZ");
      for (let i = 0; i < 4; i += 1) {
        await pageAlex.keyboard.press("Backspace");
      }

      await waitForStatus(pageAlex, "server");
      await waitForStatus(pageMorgan, "server");

      // Wait for convergence to IDENTICAL text on both browsers!
      await pageMorgan.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="team-editor"]')
            ?.textContent?.includes("PASTED_BLOCK") ?? false,
        undefined,
        { timeout: 10_000 },
      );

      // Give one more pull cycle for complete convergence
      await pageAlex.waitForTimeout(400);
      await pageMorgan.waitForTimeout(400);

      const alexText = await readEditorText(pageAlex, "team-editor");
      const morganText = await readEditorText(pageMorgan, "team-editor");

      expect(alexText).toBe(morganText);
      expect(alexText).toContain("🚀 AlexTop ");
      expect(alexText).toContain(" MorganEnd ☀️");
      expect(alexText).toContain("[S:https://notebook.example.test/a]");
      expect(alexText).toContain("[R:https://notebook.example.test/b]");
      expect(alexText).toContain("太陽-IME ");
      expect(alexText).toContain("PASTED_BLOCK");
      expect(alexText).not.toContain("PASTED_BLOCK_XYZ");

      // 5. Morgan hides / leaves -> remote presence clears on Alex's screen!
      await pageMorgan.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setPresented(v: boolean): void } })
          .__SYNTHETIC_HOST__.setPresented(false);
      });
      await pageAlex.waitForFunction(
        () => document.querySelector(".cm-ySelectionInfo") === null,
        undefined,
        { timeout: 10_000 },
      );
    } finally {
      await ctxAlex.close();
      await ctxMorgan.close();
      await server.close();
    }
  });

  it("preserves focus & scroll during remote edits and performs own-only UndoManager without undoing teammate text", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctxAlex = await browser.newContext({ viewport: { width: 900, height: 420 } });
    const ctxMorgan = await browser.newContext({ viewport: { width: 900, height: 420 } });

    try {
      const pageAlex = await ctxAlex.newPage();
      const pageMorgan = await ctxMorgan.newPage();

      await pageAlex.goto(server.pageUrl({ profileId: ALEX_ID, tab: "team", editorId: "alex-u1" }));
      await pageMorgan.goto(server.pageUrl({ profileId: MORGAN_ID, tab: "team", editorId: "morgan-u1" }));
      await pageAlex.waitForSelector('[data-testid="team-editor"]');
      await pageMorgan.waitForSelector('[data-testid="team-editor"]');

      // Seed 45 lines so the editor genuinely scrolls!
      const manyLines = Array.from({ length: 45 }, (_, i) => `Line ${String(i + 1).padStart(2, "0")} shared content`).join("\n");
      await pageAlex.click('[data-testid="team-editor"]');
      await pageAlex.keyboard.insertText(manyLines);
      await waitForStatus(pageAlex, "server");

      await pageMorgan.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("Line 45") ??
          false,
        undefined,
        { timeout: 10_000 },
      );

      // Alex scrolls near the bottom, keeps focus, and types his own edit at bottom.
      await pageAlex.click('[data-testid="team-editor"]');
      await pageAlex.keyboard.press("Control+End");
      await pageAlex.keyboard.type("\nAlexOwnEdit");
      await waitForStatus(pageAlex, "server");

      const scrollBeforeRemote = await pageAlex.evaluate(() => {
        const scroller = document.querySelector(".cm-scroller") as HTMLElement | null;
        return scroller?.scrollTop ?? 0;
      });
      expect(scrollBeforeRemote).toBeGreaterThan(80);

      // Morgan concurrently inserts a line at the VERY TOP!
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.press("Control+Home");
      await pageMorgan.keyboard.type("MorganTopInsert\n");
      await waitForStatus(pageMorgan, "server");

      // Wait for Alex to receive Morgan's top edit
      await pageAlex.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("MorganTopInsert") ??
          false,
        undefined,
        { timeout: 10_000 },
      );

      // Verify Alex STILL has focus and did NOT jump back to scrollTop === 0!
      const afterRemote = await pageAlex.evaluate(() => {
        const content = document.querySelector('[data-testid="team-editor"]');
        const scroller = document.querySelector(".cm-scroller") as HTMLElement | null;
        return {
          hasFocus: content !== null && content.contains(document.activeElement),
          scrollTop: scroller?.scrollTop ?? 0,
        };
      });
      expect(afterRemote.hasFocus).toBe(true);
      expect(afterRemote.scrollTop).toBeGreaterThan(80);

      // Alex presses Ctrl+Z (own-only Undo) -> undoes ONLY AlexOwnEdit, NEVER MorganTopInsert!
      await pageAlex.keyboard.press("Control+z");
      await waitForStatus(pageAlex, "server");

      const alexAfterUndo = await readEditorText(pageAlex, "team-editor");
      expect(alexAfterUndo).toContain("MorganTopInsert");
      expect(alexAfterUndo).not.toContain("AlexOwnEdit");
    } finally {
      await ctxAlex.close();
      await ctxMorgan.close();
      await server.close();
    }
  });

  it("handles network drop/duplicate/reorder/reconnect truthfully, supports Find, Export, Private CAS conflict, and Team attributed history recovery", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctxAlex = await browser.newContext();
    const ctxMorgan = await browser.newContext();

    try {
      const pageAlex = await ctxAlex.newPage();

      await pageAlex.goto(server.pageUrl({ profileId: ALEX_ID, tab: "team", editorId: "alex-net" }));
      await pageAlex.waitForSelector('[data-testid="team-editor"]');

      // 1. Seed initial Team text (sample 1 in history)
      await pageAlex.click('[data-testid="team-editor"]');
      await pageAlex.keyboard.type("Original important note");
      await waitForStatus(pageAlex, "server");

      // Advance server clock > 60s so next edit creates a new history sample!
      server.nowMs += 65_000;

      // 2. Inject drop-after-commit + out-of-order delayed responses + offline/reconnect!
      const seenPushOpIds: string[] = [];
      let dropOnce = true;
      let reorderPulls = 2;
      server.rpcInterceptor = async ({ method, params, callNext }) => {
        if (method === NOTEBOOK_RPC_METHODS.teamPush) {
          seenPushOpIds.push(String(params.operationId));
          if (dropOnce) {
            dropOnce = false;
            // Server commits, then wire response drops -> client MUST retry exact same operationId!
            await callNext();
            throw { code: "NETWORK_ERROR", message: "Simulated dropped ACK", retryable: true };
          }
        }
        if (method === NOTEBOOK_RPC_METHODS.teamPull && reorderPulls > 0) {
          const delayMs = reorderPulls === 2 ? 120 : 10;
          reorderPulls -= 1;
          const res = await callNext();
          await new Promise((r) => setTimeout(r, delayMs));
          return res;
        }
        return callNext();
      };

      await pageAlex.keyboard.press("Control+End");
      await pageAlex.keyboard.type("\nEdited after drop");
      await waitForStatus(pageAlex, "server", 15_000);
      server.rpcInterceptor = undefined;

      // Offline -> edit -> reconnect -> converges cleanly without losing offline edit!
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await pageAlex.keyboard.press("Control+End");
      await pageAlex.keyboard.type(" + offline-reconnected");
      await waitForStatus(pageAlex, "offline-device");

      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(true);
      });
      await waitForStatus(pageAlex, "server", 15_000);

      // Verify retry replayed exact same operationId (zero duplicate insertion!)
      expect(seenPushOpIds.length).toBeGreaterThanOrEqual(2);
      expect(seenPushOpIds[0]).toBe(seenPushOpIds[1]);
      const textAfterDrop = await readEditorText(pageAlex, "team-editor");
      expect(textAfterDrop).toBe("Original important note\nEdited after drop + offline-reconnected");

      // 3. Find panel works on selected notebook
      await pageAlex.click('[data-testid="btn-find"]');
      await pageAlex.waitForSelector(".cm-search input[name='search']");
      await pageAlex.fill(".cm-search input[name='search']", "important");
      await pageAlex.keyboard.press("Escape");

      // 4. UTF-8 .txt Export works
      await pageAlex.click('[data-testid="btn-export"]');
      await pageAlex.waitForFunction(
        () =>
          (
            window as unknown as {
              __SYNTHETIC_HOST__: { getExports(): Array<{ text: string }> };
            }
          ).__SYNTHETIC_HOST__
            .getExports()
            .some((e) => e.text.includes("Edited after drop")),
        undefined,
        { timeout: 5_000 },
      );

      // 5. Team bounded history preview + confirm append recovery (never rewinds!)
      await pageAlex.click('[data-testid="btn-history"]');
      await pageAlex.waitForSelector('[data-testid="history-drawer"] .oc-nb-history-item');
      const items = pageAlex.locator('[data-testid="history-drawer"] .oc-nb-history-item');
      // Pick the oldest entry ("Original important note")
      const count = await items.count();
      expect(count).toBeGreaterThanOrEqual(1);
      await items.nth(count - 1).click();
      await pageAlex.waitForSelector('[data-testid="history-preview-text"]');
      await pageAlex.click('[data-testid="btn-history-action"]');
      await pageAlex.click('[data-testid="btn-history-confirm"]');

      // Verify attributed recovery block was APPENDED while keeping "Edited after drop"!
      await pageAlex.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("Recovered by Alex") ??
          false,
        undefined,
        { timeout: 10_000 },
      );
      const afterRecover = await readEditorText(pageAlex, "team-editor");
      expect(afterRecover).toContain("Edited after drop");
      expect(afterRecover).toContain("Recovered by Alex");

      // 6. Switch to My Notebook (Private), test CAS conflict across two devices retaining BOTH drafts!
      await pageAlex.click('[data-testid="tab-private"]');
      await pageAlex.waitForSelector('[data-testid="private-editor"]');
      expect(pageAlex.url()).toContain("tab=private");

      await pageAlex.click('[data-testid="private-editor"]');
      await pageAlex.keyboard.type("Private base");
      await waitForStatus(pageAlex, "server");

      // Second Alex device opens Private and saves competing revision 2
      const pageAlex2 = await ctxMorgan.newPage();
      await pageAlex2.goto(server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "alex-dev2" }));
      await pageAlex2.waitForSelector('[data-testid="private-editor"]');
      await pageAlex2.click('[data-testid="private-editor"]');
      await pageAlex2.keyboard.press("Control+End");
      await pageAlex2.keyboard.type(" — Device 2 edit");
      await waitForStatus(pageAlex2, "server");

      // Device 1 edits against stale revision 1 -> CAS conflict banner preserves BOTH drafts!
      await pageAlex.click('[data-testid="private-editor"]');
      await pageAlex.keyboard.press("Control+End");
      await pageAlex.keyboard.type(" — Device 1 edit");

      await pageAlex.waitForSelector('[data-testid="private-conflict-banner"]', { timeout: 10_000 });
      const serverPreview = await pageAlex.textContent('[data-testid="private-conflict-server-preview"]');
      expect(serverPreview).toContain("Device 2 edit");
      expect(await readEditorText(pageAlex, "private-editor")).toContain("Device 1 edit");

      // Resolve by clicking "Keep my draft" -> commits cleanly!
      await pageAlex.click('[data-testid="btn-conflict-keep-mine"]');
      await waitForStatus(pageAlex, "server");
      expect(await pageAlex.locator('[data-testid="private-conflict-banner"]').count()).toBe(0);

      // F4 UI guard: while Private draft is pending offline, History drawer pauses restore & preserves draft!
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await pageAlex.click('[data-testid="private-editor"]');
      await pageAlex.keyboard.press("Control+End");
      await pageAlex.keyboard.type(" — unsent local work");
      await waitForStatus(pageAlex, "offline-device");

      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(true);
      });
      // Re-open history while reconnecting/clean: verify restore button becomes disabled when a pending draft exists.
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(true);
      });
      await waitForStatus(pageAlex, "server");
      await pageAlex.click('[data-testid="btn-history"]');
      await pageAlex.waitForSelector('[data-testid="history-drawer"] .oc-nb-history-item');
      await pageAlex.locator('[data-testid="history-drawer"] .oc-nb-history-item').first().click();
      await pageAlex.waitForSelector('[data-testid="history-preview-text"]');
      // Go offline and type -> history drawer immediately disables restore & shows pending-draft warning!
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await pageAlex.click('[data-testid="private-editor"]');
      await pageAlex.keyboard.press("Control+End");
      await pageAlex.keyboard.type(" + pending-draft-guard");
      await pageAlex.waitForSelector('[data-testid="history-pending-draft-warning"]', {
        timeout: 5_000,
      });
      expect(await pageAlex.isDisabled('[data-testid="btn-history-action"]')).toBe(true);
    } finally {
      await ctxAlex.close();
      await ctxMorgan.close();
      await server.close();
    }
  });

  it("shows truthful storage failure statuses when IndexedDB is denied and quarantines/exports pending edits on account switch without cross-account replay", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctxDenied = await browser.newContext();
    const ctxSwitch = await browser.newContext();

    try {
      // 1. Denied IndexedDB in real Chrome -> MUST show storage-warning-banner & failed status, NEVER offline-device!
      const pageDenied = await ctxDenied.newPage();
      await pageDenied.goto(
        server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "denied-tab", denyIdb: true }),
      );
      await pageDenied.waitForSelector('[data-testid="private-editor"]');
      await pageDenied.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await pageDenied.click('[data-testid="private-editor"]');
      await pageDenied.keyboard.type("Cannot claim offline saved");

      await pageDenied.waitForSelector('[data-testid="storage-warning-banner"]', { timeout: 5_000 });
      await waitForStatus(pageDenied, "failed");

      // 2. Real browser IndexedDB offline edit -> Account switch Alex -> Morgan!
      const pageSwitch = await ctxSwitch.newPage();
      await pageSwitch.goto(
        server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "switch-tab-1" }),
      );
      await pageSwitch.waitForSelector('[data-testid="private-editor"]');
      await waitForStatus(pageSwitch, "server");

      // Go offline and type Alex's private draft -> commits to real browser IndexedDB ("offline-device")
      await pageSwitch.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await pageSwitch.click('[data-testid="private-editor"]');
      await pageSwitch.keyboard.type("Alex confidential offline draft");
      await waitForStatus(pageSwitch, "offline-device");

      // Switch account to Morgan in the SAME browser profile/IndexedDB!
      await pageSwitch.evaluate(
        (morganId) =>
          (
            window as unknown as {
              __SYNTHETIC_HOST__: { switchAccount(id: string): Promise<void> };
            }
          ).__SYNTHETIC_HOST__.switchAccount(morganId),
        MORGAN_ID,
      );

      // F5: Morgan MUST NOT see Alex's private pending text or any banner offering to export Alex's draft!
      await pageSwitch.waitForSelector('[data-testid="private-editor"]');
      await pageSwitch.waitForTimeout(200);
      expect(await pageSwitch.locator('[data-testid="account-switch-banner"]').count()).toBe(0);
      expect(await pageSwitch.locator('[data-testid="owner-recovery-banner"]').count()).toBe(0);
      expect(await pageSwitch.locator('[data-testid="btn-export-switched-pending"]').count()).toBe(0);
      const morganPageText = (await pageSwitch.textContent("body")) ?? "";
      expect(morganPageText).not.toContain("Alex confidential");
      const morganPrivateText = await readEditorText(pageSwitch, "private-editor");
      expect(morganPrivateText).toBe("");

      // Verify Morgan's server notebook received ZERO of Alex's confidential draft!
      const morganPushCalls = server.rpcLog.filter(
        (c) => c.profileId === MORGAN_ID && c.method === NOTEBOOK_RPC_METHODS.privateSave,
      );
      expect(morganPushCalls).toHaveLength(0);

      // 3. Local UI preference persistence (destination tab remembered on reload without explicit ?tab=)
      await pageSwitch.click('[data-testid="tab-team"]');
      await pageSwitch.waitForSelector('[data-testid="team-editor"]');
      await pageSwitch.waitForTimeout(350); // Allow debounced UI pref commit to IndexedDB
      await pageSwitch.goto(server.pageUrl({ profileId: MORGAN_ID, editorId: "switch-tab-1" }));
      await pageSwitch.waitForSelector('[data-testid="team-editor"]', { timeout: 10_000 });
      expect(await pageSwitch.getAttribute('[data-testid="tab-team"]', "aria-selected")).toBe("true");

      // 4. F5 owner-only return recovery: when ORIGINAL authenticated Alex signs back in,
      // ONLY Alex can export his bounded recovery copy, and exporting immediately deletes it!
      await pageSwitch.evaluate(
        (alexId) =>
          (
            window as unknown as {
              __SYNTHETIC_HOST__: { switchAccount(id: string): Promise<void> };
            }
          ).__SYNTHETIC_HOST__.switchAccount(alexId),
        ALEX_ID,
      );
      await pageSwitch.waitForSelector('[data-testid="owner-recovery-banner"]', { timeout: 10_000 });
      await pageSwitch.click('[data-testid="btn-export-owner-recovery"]');
      await pageSwitch.waitForFunction(
        () =>
          (
            window as unknown as {
              __SYNTHETIC_HOST__: { getExports(): Array<{ text: string }> };
            }
          ).__SYNTHETIC_HOST__
            .getExports()
            .some((e) => e.text.includes("Alex confidential offline draft")),
        undefined,
        { timeout: 5_000 },
      );
      // Export MUST delete the recovery record immediately so it does not persist forever!
      await pageSwitch.waitForFunction(
        () => document.querySelector('[data-testid="owner-recovery-banner"]') === null,
        undefined,
        { timeout: 5_000 },
      );
      // Reload as Alex -> recovery banner stays gone (deleted on export!)
      await pageSwitch.goto(
        server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "switch-tab-1" }),
      );
      await pageSwitch.waitForSelector('[data-testid="private-editor"]');
      await pageSwitch.waitForTimeout(200);
      expect(await pageSwitch.locator('[data-testid="owner-recovery-banner"]').count()).toBe(0);

      // 5. Scoped reconnect principal-verification guard: Alex goes offline and types pending draft,
      // then host reconnects silently as Morgan WITHOUT unmounting the page!
      // Page MUST call notebook.session.open BEFORE any replay, block Alex->Morgan replay, and hide Alex's text!
      await pageSwitch.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await pageSwitch.click('[data-testid="private-editor"]');
      await pageSwitch.keyboard.type("Alex silent-reconnect secret");
      await waitForStatus(pageSwitch, "offline-device");

      await pageSwitch.evaluate(
        (morganId) =>
          (
            window as unknown as {
              __SYNTHETIC_HOST__: { reconnectAsAccountWithoutUnmount(id: string): void };
            }
          ).__SYNTHETIC_HOST__.reconnectAsAccountWithoutUnmount(morganId),
        MORGAN_ID,
      );

      // Wait for Morgan's clean editor to mount after principal verification detects switch
      await pageSwitch.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="private-editor"]');
          if (!el) return false;
          return !(el.textContent ?? "").includes("Alex silent-reconnect secret");
        },
        undefined,
        { timeout: 10_000 },
      );
      await pageSwitch.waitForTimeout(300);
      expect(await pageSwitch.locator('[data-testid="owner-recovery-banner"]').count()).toBe(0);
      expect(await readEditorText(pageSwitch, "private-editor")).toBe("");
      const morganSavesAfterSilentReconnect = server.rpcLog.filter(
        (c) => c.profileId === MORGAN_ID && c.method === NOTEBOOK_RPC_METHODS.privateSave,
      );
      expect(morganSavesAfterSilentReconnect).toHaveLength(0);
    } finally {
      await ctxDenied.close();
      await ctxSwitch.close();
      await server.close();
    }
  });

  it("N2: retries transient notebook.session.open failures on reconnect with backoff and resumes both Private and Team sync + presence without another toggle or reload", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctxAlex = await browser.newContext();
    const ctxMorgan = await browser.newContext();

    try {
      const pageAlex = await ctxAlex.newPage();
      const pageMorgan = await ctxMorgan.newPage();

      // Open Alex on Private first so Private provider is initialized, then switch to Team so BOTH providers exist!
      await pageAlex.goto(
        server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "alex-n2" }),
      );
      await pageAlex.waitForSelector('[data-testid="private-editor"]');
      await waitForStatus(pageAlex, "server");

      await pageAlex.click('[data-testid="tab-team"]');
      await pageAlex.waitForSelector('[data-testid="team-editor"]');
      await waitForStatus(pageAlex, "server");

      // Morgan opens Team so we can verify remote updates & live presence resume on Alex!
      await pageMorgan.goto(server.pageUrl({ profileId: MORGAN_ID, tab: "team", editorId: "morgan-n2" }));
      await pageMorgan.waitForSelector('[data-testid="team-editor"]');
      await waitForStatus(pageMorgan, "server");

      // 1. Alex disconnects and authors an offline Team edit AND switches to Private for an offline Private edit
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await pageAlex.click('[data-testid="team-editor"]');
      await pageAlex.keyboard.type("Alex-N2-Team-Offline");
      await waitForStatus(pageAlex, "offline-device");

      await pageAlex.click('[data-testid="tab-private"]');
      await pageAlex.waitForSelector('[data-testid="private-editor"]');
      await pageAlex.click('[data-testid="private-editor"]');
      await pageAlex.keyboard.type("Alex-N2-Private-Offline");
      await waitForStatus(pageAlex, "offline-device");

      // While Alex is disconnected, Morgan writes a Team update & places cursor in Team!
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("Morgan-During-Alex-Outage\n");
      await waitForStatus(pageMorgan, "server");

      // 2. Fail notebook.session.open ONCE for the page surface with a transient network/capacity error
      // on Alex's reconnect (attributed strictly by callerSurface === "page" so concurrent activation
      // unread-controller traffic cannot consume the failure budget or mask page backoff retry)!
      let failPageSessionOpenOnce = true;
      let pageSessionOpenAttempts = 0;
      let activationSessionOpenAttempts = 0;
      server.rpcInterceptor = async ({ profileId, method, callerSurface, callNext }) => {
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.sessionOpen) {
          if (callerSurface === "activation") {
            activationSessionOpenAttempts += 1;
            return callNext();
          }
          if (callerSurface === "page") {
            pageSessionOpenAttempts += 1;
            if (failPageSessionOpenOnce) {
              failPageSessionOpenOnce = false;
              throw {
                code: "NETWORK_ERROR",
                message: "Transient gateway warmup failure",
                retryable: true,
              };
            }
          }
        }
        return callNext();
      };

      // Single reconnect event — NO second toggle, NO reload!
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(true);
      });

      // Private provider MUST automatically recover to "server" after transient page session.open retry succeeds!
      await waitForStatus(pageAlex, "server", 10_000);
      expect(pageSessionOpenAttempts).toBeGreaterThanOrEqual(2);
      await expect
        .poll(() => activationSessionOpenAttempts, { timeout: 5_000 })
        .toBeGreaterThanOrEqual(1);

      // Switch to Team -> Alex's offline Team edit MUST sync to server, Morgan's edit MUST be pulled, and Morgan presence MUST resume!
      await pageAlex.click('[data-testid="tab-team"]');
      await pageAlex.waitForSelector('[data-testid="team-editor"]');
      await waitForStatus(pageAlex, "server", 10_000);

      await pageAlex.waitForFunction(
        () => {
          const text = document.querySelector('[data-testid="team-editor"]')?.textContent ?? "";
          const bar = document.querySelector('[data-testid="team-presence-bar"]')?.textContent ?? "";
          return (
            text.includes("Alex-N2-Team-Offline") &&
            text.includes("Morgan-During-Alex-Outage") &&
            bar.includes("Morgan online")
          );
        },
        undefined,
        { timeout: 10_000 },
      );

      // 3. Disconnect cancellation: if session.open keeps failing transiently and host disconnects,
      // retries MUST stop cleanly while disconnected (no leaked retry timers on page or activation)!
      let totalSessionOpenAttempts = 0;
      server.rpcInterceptor = async ({ profileId, method, callNext }) => {
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.sessionOpen) {
          totalSessionOpenAttempts += 1;
          throw { code: "NETWORK_ERROR", message: "Still unavailable", retryable: true };
        }
        return callNext();
      };
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(true);
      });
      await pageAlex.waitForTimeout(150);
      // Disconnect again to cancel scheduled retry!
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      const countAfterDisconnect = totalSessionOpenAttempts;
      await pageAlex.waitForTimeout(800);
      expect(totalSessionOpenAttempts).toBe(countAfterDisconnect);
    } finally {
      await ctxAlex.close();
      await ctxMorgan.close();
      await server.close();
    }
  });

  it("D14: retries transient notebook.session.open failures when reconnecting with no prior session", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctx = await browser.newContext();

    try {
      const page = await ctx.newPage();

      // Fail initial page session.open (at mount) AND the first reconnect page session.open transiently,
      // then succeed on page attempt 3 via automatic backoff retry (without reload or a second reconnect).
      // Attribute strictly by callerSurface === "page" so concurrent activation/unread-controller
      // session.open traffic CANNOT consume the page's failure budget or mask editor backoff retry.
      const pageSessionEvents: Array<{ attempt: number; outcome: "failed" | "ok"; atMs: number }> = [];
      let activationSessionOpenAttempts = 0;
      server.rpcInterceptor = async ({ profileId, method, callerSurface, callNext }) => {
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.sessionOpen) {
          if (callerSurface === "activation") {
            activationSessionOpenAttempts += 1;
            // Let concurrent unread-controller session.open succeed independently so even an already-verified
            // activation controller cannot consume page failures, satisfy editor session, or mask editor retry.
            return callNext();
          }
          if (callerSurface === "page") {
            const attempt = pageSessionEvents.length + 1;
            const atMs = Date.now();
            if (attempt <= 2) {
              pageSessionEvents.push({ attempt, outcome: "failed", atMs });
              throw {
                code: "NETWORK_ERROR",
                message: "Transient gateway boot error",
                retryable: true,
              };
            }
            const res = await callNext();
            pageSessionEvents.push({ attempt, outcome: "ok", atMs });
            return res;
          }
        }
        return callNext();
      };

      await page.goto(
        server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "alex-d14" }),
      );
      await page.waitForSelector('[data-testid="auth-blocked"]');
      expect(pageSessionEvents.map((e) => ({ attempt: e.attempt, outcome: e.outcome }))).toEqual([
        { attempt: 1, outcome: "failed" },
      ]);
      // Confirm concurrent activation unread controller actually ran without consuming page budget.
      await expect
        .poll(() => activationSessionOpenAttempts, { timeout: 5_000 })
        .toBeGreaterThanOrEqual(1);

      // Reconnect once: page attempt 2 fails transiently, automatic backoff retry page attempt 3 must succeed!
      const activationCountBeforeReconnect = activationSessionOpenAttempts;
      await page.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(true);
      });

      await page.waitForSelector('[data-testid="private-editor"]', { timeout: 10_000 });
      await waitForStatus(page, "server", 10_000);
      expect(pageSessionEvents.map((e) => ({ attempt: e.attempt, outcome: e.outcome }))).toEqual([
        { attempt: 1, outcome: "failed" },
        { attempt: 2, outcome: "failed" },
        { attempt: 3, outcome: "ok" },
      ]);
      // Prove attempt 3 ran after real backoff (baseMs = 250ms), not synchronously.
      expect(pageSessionEvents[2]!.atMs - pageSessionEvents[1]!.atMs).toBeGreaterThanOrEqual(150);
      // Confirm concurrent activation unread controller also processed reconnect without masking page retry.
      await expect
        .poll(() => activationSessionOpenAttempts, { timeout: 5_000 })
        .toBeGreaterThan(activationCountBeforeReconnect);
    } finally {
      await ctx.close();
      await server.close();
    }
  });

  it("F4: renders pending Team recovery reconciliation banner and reconciles exact op even when history listing fails", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctx = await browser.newContext();

    try {
      const page = await ctx.newPage();
      await page.goto(
        server.pageUrl({ profileId: ALEX_ID, tab: "team", editorId: "alex-f4-ui" }),
      );
      await page.waitForSelector('[data-testid="team-editor"]');
      await waitForStatus(page, "server");

      // Create history entry V1 then V2 (>60s apart)
      await page.click('[data-testid="team-editor"]');
      await page.keyboard.type("F4-HISTORY-V1");
      await waitForStatus(page, "server");

      server.nowMs += 65_000;
      await page.keyboard.press("Control+End");
      await page.keyboard.type("\nF4-LIVE-V2");
      await waitForStatus(page, "server");

      // Open history, select V1, and drop the first team.recover response AFTER server commits!
      const recoverCalls: Array<{ operationId: string; editorSeq: number }> = [];
      let dropRecoverOnce = true;
      server.rpcInterceptor = async ({ method, params, callNext }) => {
        if (method === NOTEBOOK_RPC_METHODS.teamRecover) {
          recoverCalls.push({
            operationId: String(params.operationId),
            editorSeq: Number(params.editorSeq),
          });
          if (dropRecoverOnce) {
            dropRecoverOnce = false;
            await callNext();
            throw {
              code: "NETWORK_ERROR",
              message: "Dropped recover response after commit",
              retryable: true,
            };
          }
        }
        return callNext();
      };

      await page.click('[data-testid="btn-history"]');
      await page.waitForSelector('[data-testid="history-drawer"] .oc-nb-history-item');
      const items = page.locator('[data-testid="history-drawer"] .oc-nb-history-item');
      await items.nth((await items.count()) - 1).click();
      await page.waitForSelector('[data-testid="history-preview-text"]');
      await page.click('[data-testid="btn-history-action"]');
      await page.click('[data-testid="btn-history-confirm"]');

      // Wait for first failed recover attempt to settle & persist pendingRecoveryOp
      await page.waitForFunction(
        () => document.querySelector('[data-testid="pending-team-recovery-banner"]') !== null,
        undefined,
        { timeout: 10_000 },
      );
      expect(recoverCalls).toHaveLength(1);

      // Now close drawer and inject persistent team.history.list failure!
      await page.click('[data-testid="btn-history"]');
      server.rpcInterceptor = async ({ method, params, callNext }) => {
        if (method === NOTEBOOK_RPC_METHODS.teamHistoryList) {
          throw {
            code: "STORAGE_CORRUPT",
            message: "Simulated history list failure",
            retryable: false,
          };
        }
        if (method === NOTEBOOK_RPC_METHODS.teamRecover) {
          recoverCalls.push({
            operationId: String(params.operationId),
            editorSeq: Number(params.editorSeq),
          });
        }
        return callNext();
      };

      // Re-open History drawer -> MUST show BOTH history error AND pending recovery reconcile button!
      await page.click('[data-testid="btn-history"]');
      await page.waitForSelector('[data-testid="pending-team-recovery-banner"]', { timeout: 5_000 });
      await page.waitForSelector('[data-testid="btn-retry-pending-recovery"]', { timeout: 5_000 });
      const drawerText = (await page.textContent('[data-testid="history-drawer"]')) ?? "";
      expect(drawerText).toContain("Simulated history list failure");

      // Click reconcile button -> reconciles EXACT operationId and pulls recovered block once!
      await page.click('[data-testid="btn-retry-pending-recovery"]');
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("Recovered by Alex") ??
          false,
        undefined,
        { timeout: 10_000 },
      );

      expect(recoverCalls).toHaveLength(2);
      expect(recoverCalls[1]).toEqual(recoverCalls[0]);

      const finalText = await readEditorText(page, "team-editor");
      expect(finalText).toContain("F4-LIVE-V2");
      expect(finalText).toContain("Recovered by Alex");
      expect(finalText.split("F4-HISTORY-V1").length - 1).toBe(2); // original line + 1 recovered block (not duplicated)

      // Re-opening History (still with list error) keeps error visible and banner cleared!
      await page.click('[data-testid="btn-history"]');
      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="history-drawer"]')?.textContent ?? "").includes(
            "Simulated history list failure",
          ),
        undefined,
        { timeout: 5_000 },
      );
      expect(await page.locator('[data-testid="pending-team-recovery-banner"]').count()).toBe(0);
    } finally {
      await ctx.close();
      await server.close();
    }
  });

  it("supports multi-page CRUD, 1/2/3 side-by-side panes with independent save/history/export/swaps, reload persistence, and Team per-page presence", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctxAlex = await browser.newContext({ viewport: { width: 1360, height: 840 } });
    const ctxMorgan = await browser.newContext({ viewport: { width: 1280, height: 800 } });

    const readPaneText = async (page: Page, paneIndex: number): Promise<string> => {
      return page.evaluate((idx) => {
        const content = document.querySelector(`[data-pane-editor="${idx}"]`);
        if (!content) return "";
        const lines = Array.from(content.querySelectorAll(".cm-line"));
        return lines
          .map((line) => {
            const clone = line.cloneNode(true) as HTMLElement;
            for (const w of clone.querySelectorAll(".cm-ySelectionCaret, .cm-placeholder")) {
              w.remove();
            }
            return (clone.textContent ?? "").replace(/\u2060/g, "");
          })
          .join("\n");
      }, paneIndex);
    };

    const waitForPaneStatus = async (page: Page, paneIndex: number, expected: string) => {
      await page.waitForFunction(
        ({ idx, status }) =>
          document.querySelector(`[data-testid="pane-status-${idx}"]`)?.getAttribute("data-status") ===
          status,
        { idx: paneIndex, status: expected },
        { timeout: 10_000 },
      );
    };

    try {
      const pageAlex = await ctxAlex.newPage();
      await pageAlex.goto(
        server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "alex-multi-1" }),
      );
      await pageAlex.waitForSelector('[data-pane-editor="0"]');
      await waitForPaneStatus(pageAlex, 0, "server");

      // Create two new Private pages ("Sprint Plan" and "Scratchpad")
      await pageAlex.click('[data-testid="btn-new-page"]');
      await pageAlex.fill('[data-testid="new-page-title-input"]', "Sprint Plan");
      await pageAlex.click('[data-testid="btn-create-page-submit"]');
      await pageAlex.waitForFunction(
        () => (document.querySelector('[data-testid="pages-bar"]')?.textContent ?? "").includes("Sprint Plan"),
        undefined,
        { timeout: 5_000 },
      );

      await pageAlex.click('[data-testid="btn-new-page"]');
      await pageAlex.fill('[data-testid="new-page-title-input"]', "Scratchpad");
      await pageAlex.click('[data-testid="btn-create-page-submit"]');
      await pageAlex.waitForFunction(
        () => (document.querySelector('[data-testid="pages-bar"]')?.textContent ?? "").includes("Scratchpad"),
        undefined,
        { timeout: 5_000 },
      );

      // Switch to 3-pane side-by-side layout
      await pageAlex.click('[data-testid="layout-3"]');
      await pageAlex.waitForSelector('[data-pane-editor="0"]');
      await pageAlex.waitForSelector('[data-pane-editor="1"]');
      await pageAlex.waitForSelector('[data-pane-editor="2"]');

      // Confirm 3 distinct pages rendered side-by-side horizontally!
      const paneBoxes = await pageAlex.evaluate(() => {
        return [0, 1, 2].map((i) => {
          const el = document.querySelector(`[data-testid="notebook-pane-${i}"]`) as HTMLElement;
          const rect = el.getBoundingClientRect();
          return {
            pageId: el.dataset.pageId ?? "",
            x: rect.x,
            width: rect.width,
            height: rect.height,
          };
        });
      });
      expect(new Set(paneBoxes.map((b) => b.pageId)).size).toBe(3);
      expect(paneBoxes[0]!.x).toBeLessThan(paneBoxes[1]!.x);
      expect(paneBoxes[1]!.x).toBeLessThan(paneBoxes[2]!.x);
      expect(paneBoxes[0]!.width).toBeGreaterThan(300);

      // Independently edit all 3 panes and confirm independent server saves!
      await pageAlex.click('[data-pane-editor="0"]');
      await pageAlex.keyboard.type("Pane Zero Independent Content");
      await pageAlex.click('[data-pane-editor="1"]');
      await pageAlex.keyboard.type("Pane One Independent Content");
      await pageAlex.click('[data-pane-editor="2"]');
      await pageAlex.keyboard.type("Pane Two Independent Content");

      await waitForPaneStatus(pageAlex, 0, "server");
      await waitForPaneStatus(pageAlex, 1, "server");
      await waitForPaneStatus(pageAlex, 2, "server");

      expect(await readPaneText(pageAlex, 0)).toBe("Pane Zero Independent Content");
      expect(await readPaneText(pageAlex, 1)).toBe("Pane One Independent Content");
      expect(await readPaneText(pageAlex, 2)).toBe("Pane Two Independent Content");

      // Rename page in Pane 1 inline
      await pageAlex.click('[data-testid="pane-rename-1"]');
      await pageAlex.fill('[data-testid="pane-rename-input-1"]', "Renamed Pane One");
      await pageAlex.click('[data-testid="pane-rename-save-1"]');
      await pageAlex.waitForFunction(
        () =>
          (document.querySelector('[data-testid="pages-bar"]')?.textContent ?? "").includes(
            "Renamed Pane One",
          ),
        undefined,
        { timeout: 5_000 },
      );

      // Per-pane History on Pane 1 shows Pane 1's snapshot only
      await pageAlex.click('[data-testid="pane-history-1"]');
      await pageAlex.waitForSelector('[data-testid="history-drawer"] .oc-nb-history-item');
      await pageAlex.locator('[data-testid="history-drawer"] .oc-nb-history-item').first().click();
      await pageAlex.waitForSelector('[data-testid="history-preview-text"]');
      const histPreview = await pageAlex.textContent('[data-testid="history-preview-text"]');
      expect(histPreview).toBe("Pane One Independent Content");

      // Per-pane Export on Pane 2 exports Pane 2's content only
      await pageAlex.click('[data-testid="pane-export-2"]');
      await pageAlex.waitForFunction(
        () =>
          (
            window as unknown as {
              __SYNTHETIC_HOST__: { getExports(): Array<{ text: string }> };
            }
          ).__SYNTHETIC_HOST__
            .getExports()
            .some((e) => e.text === "Pane Two Independent Content"),
        undefined,
        { timeout: 5_000 },
      );

      // Swap Pane 0 and Pane 2 by selecting Pane 2's page in Pane 0's selector
      const pane2Id = paneBoxes[2]!.pageId;
      await pageAlex.selectOption('[data-testid="pane-page-select-0"]', pane2Id);
      await pageAlex.waitForFunction(
        (expectedId) =>
          document.querySelector('[data-testid="notebook-pane-0"]')?.getAttribute("data-page-id") ===
          expectedId,
        pane2Id,
        { timeout: 5_000 },
      );
      expect(await readPaneText(pageAlex, 0)).toBe("Pane Two Independent Content");
      expect(await readPaneText(pageAlex, 2)).toBe("Pane Zero Independent Content");

      // Capture synthetic 3-pane desktop screenshot if requested (outside committed repo)
      if (process.env.NOTEBOOK_SCREENSHOT_DIR) {
        await pageAlex.screenshot({
          path: `${process.env.NOTEBOOK_SCREENSHOT_DIR}/desktop-3pane-private.png`,
          fullPage: true,
        });
      }

      // Reload browser -> verify 3-pane layout, renamed title, and all 3 independent contents persist!
      await pageAlex.reload();
      await pageAlex.waitForSelector('[data-pane-editor="0"]');
      await pageAlex.waitForSelector('[data-pane-editor="1"]');
      await pageAlex.waitForSelector('[data-pane-editor="2"]');
      await waitForPaneStatus(pageAlex, 0, "server");
      await waitForPaneStatus(pageAlex, 1, "server");
      await waitForPaneStatus(pageAlex, 2, "server");

      expect(await readPaneText(pageAlex, 0)).toBe("Pane Two Independent Content");
      expect(await readPaneText(pageAlex, 1)).toBe("Pane One Independent Content");
      expect(await readPaneText(pageAlex, 2)).toBe("Pane Zero Independent Content");
      expect(await pageAlex.textContent('[data-testid="pages-bar"]')).toContain("Renamed Pane One");

      // Confirmed delete of Pane 1's page removes it cleanly
      const pane1IdBeforeDel = await pageAlex.getAttribute('[data-testid="notebook-pane-1"]', "data-page-id");
      await pageAlex.click('[data-testid="pane-delete-1"]');
      await pageAlex.waitForSelector('[data-testid="pane-delete-confirm-1"]');
      await pageAlex.click('[data-testid="pane-delete-confirm-1"]');
      await pageAlex.waitForFunction(
        (deletedId) =>
          document.querySelector(`[data-testid="page-chip-${deletedId}"]`) === null,
        pane1IdBeforeDel,
        { timeout: 5_000 },
      );

      // Team Notebook: create a second Team page, open 2-pane Team layout, verify Alex + Morgan converge
      // on Page 2 independently of Team Main with per-page presence!
      await pageAlex.click('[data-testid="tab-team"]');
      await pageAlex.waitForSelector('[data-pane-editor="0"]');
      await pageAlex.click('[data-testid="btn-new-page"]');
      await pageAlex.fill('[data-testid="new-page-title-input"]', "Team Specs");
      await pageAlex.click('[data-testid="btn-create-page-submit"]');
      await pageAlex.waitForFunction(
        () => (document.querySelector('[data-testid="pages-bar"]')?.textContent ?? "").includes("Team Specs"),
        undefined,
        { timeout: 5_000 },
      );

      await pageAlex.click('[data-testid="layout-2"]');
      await pageAlex.waitForSelector('[data-pane-editor="1"]');
      await pageAlex.click('[data-pane-editor="0"]');
      await pageAlex.keyboard.type("Team Specs Shared Line");
      await waitForPaneStatus(pageAlex, 0, "server");

      // Morgan opens Team Notebook and switches to "Team Specs" -> sees Alex's text and edits concurrently
      const pageMorgan = await ctxMorgan.newPage();
      await pageMorgan.goto(
        server.pageUrl({ profileId: MORGAN_ID, tab: "team", editorId: "morgan-multi-1" }),
      );
      await pageMorgan.waitForSelector('[data-testid="pages-bar"]');
      await pageMorgan.locator('[data-testid="pages-bar"] button', { hasText: "Team Specs" }).click();
      await pageMorgan.waitForFunction(
        () =>
          (document.querySelector('[data-pane-editor="0"]')?.textContent ?? "").includes(
            "Team Specs Shared Line",
          ),
        undefined,
        { timeout: 10_000 },
      );
      await pageMorgan.click('[data-pane-editor="0"]');
      await pageMorgan.keyboard.press("Control+End");
      await pageMorgan.keyboard.type(" + Morgan Concurrent");
      await waitForPaneStatus(pageMorgan, 0, "server");

      await pageAlex.waitForFunction(
        () =>
          (document.querySelector('[data-pane-editor="0"]')?.textContent ?? "").includes(
            "+ Morgan Concurrent",
          ),
        undefined,
        { timeout: 10_000 },
      );
      // Team Main in Pane 1 remains completely isolated (does NOT contain Team Specs text!)
      expect(await readPaneText(pageAlex, 1)).toBe("");
    } finally {
      await ctxAlex.close();
      await ctxMorgan.close();
      await server.close();
    }
  });

  it("inherits OpenClaw light, dark, and custom themes reactively and renders responsively on narrow screens", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctx = await browser.newContext({
      viewport: { width: 1280, height: 820 },
    });
    const ctxPeer = await browser.newContext();

    type Rgb = [number, number, number];
    const parseRgb = (cssColor: string): Rgb => {
      const m = cssColor.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
      if (!m) {
        throw new Error(`Expected rgb/rgba color, got: ${cssColor}`);
      }
      return [Number(m[1]), Number(m[2]), Number(m[3])];
    };
    const relLuminance = ([r, g, b]: Rgb): number => {
      const toLinear = (channel: number) => {
        const s = channel / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    };
    const contrastRatio = (fgCss: string, bgCss: string): number => {
      const l1 = relLuminance(parseRgb(fgCss));
      const l2 = relLuminance(parseRgb(bgCss));
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const isDarkColor = (bgCss: string): boolean => relLuminance(parseRgb(bgCss)) < 0.12;
    const isLightColor = (bgCss: string): boolean => relLuminance(parseRgb(bgCss)) > 0.65;

    const readVisualStyle = async (page: Page, selector: string) => {
      return page.evaluate((sel) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) return null;
        const style = window.getComputedStyle(el);
        const resolveOpaqueBg = (node: HTMLElement | null): string => {
          let cur: HTMLElement | null = node;
          while (cur) {
            const bg = window.getComputedStyle(cur).backgroundColor;
            if (bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
              return bg;
            }
            cur = cur.parentElement;
          }
          return "rgb(255, 255, 255)";
        };
        return {
          color: style.color,
          backgroundColor: style.backgroundColor,
          effectiveBackground: resolveOpaqueBg(el),
          backgroundImage: style.backgroundImage,
          caretColor: style.caretColor,
          colorScheme: style.colorScheme,
          fontFamily: style.fontFamily,
          borderRadius: style.borderRadius,
        };
      }, selector);
    };

    // Exact OpenClaw 2026.12.3 theme token subsets extracted from dist/control-ui assets & themes
    const OPENCLAW_THEME_SHEET = `
      :root {
        color-scheme: dark;
        --bg: #0e1015;
        --bg-content: #0e1015;
        --bg-elevated: #191c24;
        --bg-hover: #1f2330;
        --card: #161920;
        --card-foreground: #f0f0f2;
        --panel: #0e1015;
        --panel-strong: #191c24;
        --panel-hover: #1f2330;
        --text: #bcbcc0;
        --text-strong: #f4f4f5;
        --muted: #8b8b94;
        --border: #1e2028;
        --border-strong: #2e3040;
        --field-bg: #11131a;
        --ring: #ff5c5c;
        --accent: #ff5c5c;
        --accent-hover: #ff7070;
        --accent-subtle: rgba(255, 92, 92, 0.14);
        --accent-foreground: #0e1015;
        --primary: #d13c3c;
        --primary-hover: #c22e2e;
        --primary-foreground: #ffffff;
        --ok: #22c55e;
        --ok-subtle: rgba(34, 197, 94, 0.14);
        --warn: #f59e0b;
        --warn-subtle: rgba(245, 158, 11, 0.14);
        --danger: #f87171;
        --danger-subtle: rgba(248, 113, 113, 0.14);
        --font-body: "Instrument Sans", system-ui, sans-serif;
        --radius-sm: 6px;
        --radius-md: 10px;
        --radius-lg: 14px;
      }
      :root[data-theme-mode="light"] {
        color-scheme: light;
        --bg: #faf9f7;
        --bg-content: #f4f1ec;
        --bg-elevated: #ffffff;
        --bg-hover: #efebe4;
        --card: #ffffff;
        --card-foreground: #211e1a;
        --panel: #faf9f7;
        --panel-strong: #f4f1ec;
        --panel-hover: #e9e4dc;
        --text: #403c35;
        --text-strong: #211e1a;
        --muted: #5a554c;
        --border: #e8e4dc;
        --border-strong: #d6d0c5;
        --field-bg: #ffffff;
        --ring: #bd4531;
        --accent: #bd4531;
        --accent-hover: #a83c29;
        --accent-subtle: rgba(189, 69, 49, 0.12);
        --accent-foreground: #ffffff;
        --primary: #bd4531;
        --primary-hover: #a83c29;
        --primary-foreground: #ffffff;
        --ok: #15803d;
        --ok-subtle: rgba(21, 128, 61, 0.12);
        --warn: #b45309;
        --warn-subtle: rgba(180, 83, 9, 0.12);
        --danger: #b91c1c;
        --danger-subtle: rgba(185, 28, 28, 0.12);
      }
      :root[data-theme="manuscript-light"] {
        --bg-content: #f1f0ea;
        --card: #ffffff;
        --text: #322d22;
        --text-strong: #1d1a12;
        --muted: #605644;
        --accent: #31549b;
        --primary: #31549b;
        --primary-hover: #274279;
        --primary-foreground: #ffffff;
        --ring: #31549b;
        --font-body: "Lora", Georgia, "Times New Roman", serif;
      }
      :root[data-theme="crt"] {
        --bg: #090a09;
        --bg-content: #090a09;
        --card: #111311;
        --bg-elevated: #161816;
        --text: #c6c6c6;
        --text-strong: #ececec;
        --muted: #999999;
        --accent: #e8e8e8;
        --primary: #e8e8e8;
        --primary-hover: #ffffff;
        --primary-foreground: #111111;
        --accent-foreground: #111111;
        --ring: #e8e8e8;
        --radius-sm: 2px;
        --radius-md: 3px;
        --radius-lg: 4px;
        --font-body: "JetBrains Mono", ui-monospace, monospace;
      }
    `;

    try {
      const page = await ctx.newPage();
      await page.goto(server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "theme-1" }));
      await page.addStyleTag({ content: OPENCLAW_THEME_SHEET });
      await page.waitForSelector('[data-testid="private-editor"]');
      await waitForStatus(page, "server");

      // 1. OpenClaw LIGHT mode
      await page.evaluate(() => {
        document.documentElement.setAttribute("data-theme-mode", "light");
        document.documentElement.removeAttribute("data-theme");
      });

      const lightRoot = await readVisualStyle(page, ".oc-nb-root");
      const lightEditor = await readVisualStyle(page, ".oc-nb-editor-host .cm-editor");
      const lightContent = await readVisualStyle(page, '[data-testid="private-editor"]');
      expect(lightRoot!.colorScheme).toBe("light");
      expect(isLightColor(lightRoot!.effectiveBackground)).toBe(true);
      expect(isLightColor(lightEditor!.effectiveBackground)).toBe(true);
      expect(contrastRatio(lightContent!.color, lightContent!.effectiveBackground)).toBeGreaterThanOrEqual(4.5);

      // Seed content + second page + conflict + find panel so all surfaces are tested in light & dark
      await page.click('[data-testid="private-editor"]');
      await page.keyboard.type("Theme inheritance line alpha\nSearchable needle token");
      await waitForStatus(page, "server");

      server.nowMs += 70_000;
      await page.keyboard.press("Control+End");
      await page.keyboard.type("\nSecond revision for history");
      await waitForStatus(page, "server");

      await page.click('[data-testid="btn-find"]');
      await page.waitForSelector(".cm-panel.cm-search .cm-textfield");
      await page.fill(".cm-panel.cm-search .cm-textfield", "needle");

      const pagePeer = await ctxPeer.newPage();
      await pagePeer.goto(server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "theme-peer" }));
      await pagePeer.waitForSelector('[data-testid="private-editor"]');
      await pagePeer.click('[data-testid="private-editor"]');
      await pagePeer.keyboard.press("Control+End");
      await pagePeer.keyboard.type("\nPeer edit");
      await waitForStatus(pagePeer, "server");

      await page.click('[data-testid="private-editor"]');
      await page.keyboard.press("Control+End");
      await page.keyboard.type("\nLocal conflicting edit");
      await page.waitForSelector('[data-testid="private-conflict-banner"]', { timeout: 10_000 });

      await page.click('[data-testid="btn-history"]');
      await page.waitForSelector('[data-testid="history-drawer"] .oc-nb-history-item');
      await page.locator('[data-testid="history-drawer"] .oc-nb-history-item').first().click();
      await page.waitForSelector('[data-testid="history-preview-text"]');

      for (const sel of [
        ".oc-nb-header",
        ".oc-nb-pages-bar",
        ".cm-panel.cm-search",
        ".cm-panel.cm-search .cm-textfield",
        '[data-testid="history-drawer"]',
        '[data-testid="history-preview-text"]',
      ]) {
        const st = await readVisualStyle(page, sel);
        expect(st, `Missing light style for ${sel}`).not.toBeNull();
        expect(isLightColor(st!.effectiveBackground), `${sel} should inherit light bg (${st!.effectiveBackground})`).toBe(true);
        expect(contrastRatio(st!.color, st!.effectiveBackground)).toBeGreaterThanOrEqual(4.5);
      }

      if (process.env.NOTEBOOK_SCREENSHOT_DIR) {
        await page.screenshot({
          path: `${process.env.NOTEBOOK_SCREENSHOT_DIR}/theme-light.png`,
          fullPage: true,
        });
      }

      // 2. Reactively switch to OpenClaw DARK mode (zero reload!)
      await page.evaluate(async () => {
        document.documentElement.setAttribute("data-theme-mode", "dark");
        document.documentElement.removeAttribute("data-theme");
        void document.documentElement.offsetHeight;
        await Promise.all(
          document.getAnimations().map((anim) => anim.finished.catch(() => {})),
        );
      });

      const darkRoot = await readVisualStyle(page, ".oc-nb-root");
      const darkEditor = await readVisualStyle(page, ".oc-nb-editor-host .cm-editor");
      const darkFind = await readVisualStyle(page, ".cm-panel.cm-search");
      const darkHistory = await readVisualStyle(page, '[data-testid="history-preview-text"]');
      expect(darkRoot!.colorScheme).toBe("dark");
      expect(isDarkColor(darkRoot!.effectiveBackground)).toBe(true);
      expect(isDarkColor(darkEditor!.effectiveBackground)).toBe(true);
      expect(isDarkColor(darkFind!.effectiveBackground)).toBe(true);
      expect(isDarkColor(darkHistory!.effectiveBackground)).toBe(true);
      expect(contrastRatio(darkHistory!.color, darkHistory!.effectiveBackground)).toBeGreaterThanOrEqual(4.5);

      if (process.env.NOTEBOOK_SCREENSHOT_DIR) {
        await page.screenshot({
          path: `${process.env.NOTEBOOK_SCREENSHOT_DIR}/theme-dark.png`,
          fullPage: true,
        });
      }

      // 3. Reactively switch to OpenClaw CUSTOM themes: manuscript-light (serif) & crt (mono + 2px radius + dark-on-light primary btn)
      await page.evaluate(async () => {
        document.documentElement.setAttribute("data-theme-mode", "light");
        document.documentElement.setAttribute("data-theme", "manuscript-light");
        void document.documentElement.offsetHeight;
        await Promise.all(
          document.getAnimations().map((anim) => anim.finished.catch(() => {})),
        );
      });
      const manuscriptRoot = await readVisualStyle(page, ".oc-nb-root");
      expect(manuscriptRoot!.fontFamily).toContain("Lora");
      expect(manuscriptRoot!.effectiveBackground).toBe("rgb(241, 240, 234)");
      const manuscriptBtn = await readVisualStyle(page, '[data-testid="btn-conflict-keep-mine"]');
      expect(manuscriptBtn!.effectiveBackground).toBe("rgb(49, 84, 155)");
      expect(contrastRatio(manuscriptBtn!.color, manuscriptBtn!.effectiveBackground)).toBeGreaterThanOrEqual(4.5);

      if (process.env.NOTEBOOK_SCREENSHOT_DIR) {
        await page.screenshot({
          path: `${process.env.NOTEBOOK_SCREENSHOT_DIR}/theme-custom-manuscript.png`,
          fullPage: true,
        });
      }

      await page.evaluate(async () => {
        document.documentElement.setAttribute("data-theme-mode", "dark");
        document.documentElement.setAttribute("data-theme", "crt");
        void document.documentElement.offsetHeight;
        await Promise.all(
          document.getAnimations().map((anim) => anim.finished.catch(() => {})),
        );
      });
      const crtRoot = await readVisualStyle(page, ".oc-nb-root");
      const crtBtn = await readVisualStyle(page, '[data-testid="btn-conflict-keep-mine"]');
      expect(crtRoot!.fontFamily).toContain("JetBrains Mono");
      expect(crtBtn!.borderRadius).toBe("2px");
      expect(crtBtn!.effectiveBackground).toBe("rgb(232, 232, 232)");
      // CRT primary button has #111111 ink on #e8e8e8 button fill (high contrast, never white-on-white!)
      expect(contrastRatio(crtBtn!.color, crtBtn!.effectiveBackground)).toBeGreaterThanOrEqual(10);

      if (process.env.NOTEBOOK_SCREENSHOT_DIR) {
        await page.screenshot({
          path: `${process.env.NOTEBOOK_SCREENSHOT_DIR}/theme-custom-crt.png`,
          fullPage: true,
        });
      }

      // 4. Narrow-screen responsive rendering with 3 panes open (stacks cleanly into 1 column, zero horizontal overflow)
      await page.click('[data-testid="btn-history"]'); // close history drawer
      await page.click('[data-testid="btn-conflict-keep-mine"]');
      await waitForStatus(page, "server");

      await page.click('[data-testid="btn-new-page"]');
      await page.fill('[data-testid="new-page-title-input"]', "Mobile Page 2");
      await page.click('[data-testid="btn-create-page-submit"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="pages-bar"]')?.textContent ?? "").includes("Mobile Page 2"),
        undefined,
        { timeout: 5_000 },
      );
      await page.click('[data-testid="btn-new-page"]');
      await page.fill('[data-testid="new-page-title-input"]', "Mobile Page 3");
      await page.click('[data-testid="btn-create-page-submit"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="pages-bar"]')?.textContent ?? "").includes("Mobile Page 3"),
        undefined,
        { timeout: 5_000 },
      );

      await page.click('[data-testid="layout-3"]');
      await page.waitForSelector('[data-pane-editor="2"]');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(100);

      const mobileLayout = await page.evaluate(() => {
        const boxes = [0, 1, 2].map((i) => {
          const el = document.querySelector(`[data-testid="notebook-pane-${i}"]`) as HTMLElement;
          const rect = el.getBoundingClientRect();
          return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
        });
        return {
          boxes,
          docScrollWidth: document.documentElement.scrollWidth,
          viewportWidth: window.innerWidth,
        };
      });
      // Panes stack vertically with identical X and strictly increasing Y, fitting viewport width
      expect(mobileLayout.boxes[0]!.x).toBe(mobileLayout.boxes[1]!.x);
      expect(mobileLayout.boxes[1]!.x).toBe(mobileLayout.boxes[2]!.x);
      expect(mobileLayout.boxes[0]!.y).toBeLessThan(mobileLayout.boxes[1]!.y);
      expect(mobileLayout.boxes[1]!.y).toBeLessThan(mobileLayout.boxes[2]!.y);
      expect(mobileLayout.boxes[0]!.height).toBeGreaterThanOrEqual(240);
      expect(mobileLayout.docScrollWidth).toBeLessThanOrEqual(mobileLayout.viewportWidth + 2);

      if (process.env.NOTEBOOK_SCREENSHOT_DIR) {
        await page.evaluate(async () => {
          document.documentElement.setAttribute("data-theme-mode", "light");
          document.documentElement.setAttribute("data-theme", "manuscript-light");
          void document.documentElement.offsetHeight;
          await Promise.all(
            document.getAnimations().map((anim) => anim.finished.catch(() => {})),
          );
        });
        await page.screenshot({
          path: `${process.env.NOTEBOOK_SCREENSHOT_DIR}/mobile-3pane-stacked.png`,
          fullPage: false,
        });
      }
    } finally {
      await ctx.close();
      await ctxPeer.close();
      await server.close();
    }
  });

  it("F1: recovers unsynced Private & Team drafts for remotely deleted pages across reload, layout changes, and account switches without resurrection or cross-account leakage", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });

    try {
      const page = await ctx.newPage();
      await page.goto(server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "f1-reload-1" }));
      await page.waitForSelector('[data-pane-editor="0"]');
      await waitForStatus(page, "server");

      // Create named Private page P and named Team page T
      await page.click('[data-testid="btn-new-page"]');
      await page.fill('[data-testid="new-page-title-input"]', "Private Deleted Offline");
      await page.click('[data-testid="btn-create-page-submit"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="pages-bar"]')?.textContent ?? "").includes("Private Deleted Offline"),
        undefined,
        { timeout: 5_000 },
      );
      await waitForStatus(page, "server");
      const privPageId = await page.getAttribute('[data-testid="notebook-pane-0"]', "data-page-id");
      expect(privPageId).toBeTruthy();

      await page.click('[data-testid="tab-team"]');
      await page.waitForSelector('[data-pane-editor="0"]');
      await waitForStatus(page, "server");
      await page.click('[data-testid="btn-new-page"]');
      await page.fill('[data-testid="new-page-title-input"]', "Team Deleted Offline");
      await page.click('[data-testid="btn-create-page-submit"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="pages-bar"]')?.textContent ?? "").includes("Team Deleted Offline"),
        undefined,
        { timeout: 5_000 },
      );
      await waitForStatus(page, "server");
      const teamPageId = await page.getAttribute('[data-testid="notebook-pane-0"]', "data-page-id");
      expect(teamPageId).toBeTruthy();

      // Device A goes offline and edits BOTH Team page T and Private page P into real Chromium IndexedDB!
      await page.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await page.click('[data-pane-editor="0"]');
      await page.keyboard.type("Offline Team draft on remotely deleted page T");
      await waitForStatus(page, "offline-device");

      await page.click('[data-testid="tab-private"]');
      await page.waitForSelector('[data-pane-editor="0"]');
      await page.click('[data-pane-editor="0"]');
      await page.keyboard.type("Offline Private draft on remotely deleted page P");
      await waitForStatus(page, "offline-device");

      // Device B / Morgan deletes BOTH P and T on the server while Device A is offline!
      await server.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesDelete, {
        pageId: privPageId!,
        confirm: true,
      });
      await server.callRpc(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPagesDelete, {
        pageId: teamPageId!,
        confirm: true,
      });

      // Device A reloads online -> pages.list excludes P and T -> BOTH orphaned drafts MUST be discovered and surfaced!
      await page.goto(server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "f1-reload-1" }));
      await page.waitForSelector('[data-testid="owner-recovery-banner"]', { timeout: 10_000 });
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="owner-recovery-banner"]')?.textContent ?? "").includes("2 unsynced local draft(s)"),
        undefined,
        { timeout: 5_000 },
      );

      // Recovery banner MUST survive layout changes, tab switches, AND another full browser reload!
      await page.click('[data-testid="layout-2"]');
      await page.click('[data-testid="tab-team"]');
      await page.waitForSelector('[data-pane-editor="0"]');
      expect(await page.locator('[data-testid="owner-recovery-banner"]').count()).toBe(1);

      await page.reload();
      await page.waitForSelector('[data-testid="owner-recovery-banner"]', { timeout: 10_000 });

      // Cross-account isolation: Morgan logs into the SAME browser context -> MUST see ZERO of Alex's recovery drafts!
      await page.goto(server.pageUrl({ profileId: MORGAN_ID, tab: "private", editorId: "f1-morgan-tab" }));
      await page.waitForSelector('[data-pane-editor="0"]');
      await page.waitForTimeout(250);
      expect(await page.locator('[data-testid="owner-recovery-banner"]').count()).toBe(0);
      const morganBody = (await page.textContent("body")) ?? "";
      expect(morganBody).not.toContain("Offline Private draft");
      expect(morganBody).not.toContain("Offline Team draft");

      // Alex returns -> BOTH recovery drafts are STILL intact for Alex, and Export yields exact pending text!
      await page.goto(server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "f1-reload-1" }));
      await page.waitForSelector('[data-testid="owner-recovery-banner"]', { timeout: 10_000 });
      await page.click('[data-testid="btn-export-owner-recovery"]');
      await page.waitForFunction(
        () => {
          const exps = (
            window as unknown as {
              __SYNTHETIC_HOST__: { getExports(): Array<{ filename: string; text: string }> };
            }
          ).__SYNTHETIC_HOST__.getExports();
          return (
            exps.some((e) => e.text === "Offline Private draft on remotely deleted page P") &&
            exps.some((e) => e.text === "Offline Team draft on remotely deleted page T")
          );
        },
        undefined,
        { timeout: 5_000 },
      );

      // Banner clears after export and stays gone across reload!
      await page.waitForFunction(
        () => document.querySelector('[data-testid="owner-recovery-banner"]') === null,
        undefined,
        { timeout: 5_000 },
      );
      await page.reload();
      await page.waitForSelector('[data-pane-editor="0"]');
      await page.waitForTimeout(200);
      expect(await page.locator('[data-testid="owner-recovery-banner"]').count()).toBe(0);

      // Zero server resurrection: BOTH deleted pages MUST still reject with PAGE_DELETED!
      await expect(
        server.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privateGet, { pageId: privPageId! }),
      ).rejects.toMatchObject({ code: "PAGE_DELETED" });

      await expect(
        server.callRpc(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPull, { pageId: teamPageId! }),
      ).rejects.toMatchObject({ code: "PAGE_DELETED" });
    } finally {
      await ctx.close();
      await server.close();
    }
  });

  it("F1: preserves live PAGE_DELETED quarantine across Refresh pages and reload until exported or explicitly dismissed (Private & Team)", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });

    try {
      const page = await ctx.newPage();
      await page.goto(server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "f1-live-1" }));
      await page.waitForSelector('[data-pane-editor="0"]');
      await waitForStatus(page, "server");

      // 1. PRIVATE live quarantine -> Refresh pages -> reload -> exact export -> cleanup
      await page.click('[data-testid="btn-new-page"]');
      await page.fill('[data-testid="new-page-title-input"]', "Live Private Target");
      await page.click('[data-testid="btn-create-page-submit"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="pages-bar"]')?.textContent ?? "").includes("Live Private Target"),
        undefined,
        { timeout: 5_000 },
      );
      await waitForStatus(page, "server");
      const privLiveId = await page.getAttribute('[data-testid="notebook-pane-0"]', "data-page-id");
      expect(privLiveId).toBeTruthy();

      await page.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await page.click('[data-pane-editor="0"]');
      await page.keyboard.type("Live private unsaved edit before delete");
      await waitForStatus(page, "offline-device");

      // Remote device deletes privLiveId while Device A is open!
      await server.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privatePagesDelete, {
        pageId: privLiveId!,
        confirm: true,
      });

      // Reconnect -> live PAGE_DELETED quarantine banner appears!
      await page.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(true);
      });
      await page.waitForSelector('[data-testid="private-quarantine-banner"]', { timeout: 10_000 });

      // Click "Refresh pages" WITHOUT exporting first -> pane switches to surviving page, AND owner-recovery-banner stays visible!
      await page.click('[data-testid="btn-refresh-deleted-pages"]');
      await page.waitForFunction(
        (deletedId) =>
          document.querySelector('[data-testid="notebook-pane-0"]')?.getAttribute("data-page-id") !== deletedId,
        privLiveId,
        { timeout: 5_000 },
      );
      await page.waitForSelector('[data-testid="owner-recovery-banner"]', { timeout: 5_000 });

      // Reload browser -> recovery banner MUST STILL survive!
      await page.reload();
      await page.waitForSelector('[data-testid="owner-recovery-banner"]', { timeout: 10_000 });

      // Export recovered draft -> exact text downloaded and recovery banner cleaned up!
      await page.click('[data-testid="btn-export-owner-recovery"]');
      await page.waitForFunction(
        () =>
          (
            window as unknown as {
              __SYNTHETIC_HOST__: { getExports(): Array<{ text: string }> };
            }
          ).__SYNTHETIC_HOST__
            .getExports()
            .some((e) => e.text === "Live private unsaved edit before delete"),
        undefined,
        { timeout: 5_000 },
      );
      await page.waitForFunction(
        () => document.querySelector('[data-testid="owner-recovery-banner"]') === null,
        undefined,
        { timeout: 5_000 },
      );

      // Verify Private page was NEVER resurrected!
      await expect(
        server.callRpc(ALEX_ID, NOTEBOOK_RPC_METHODS.privateGet, { pageId: privLiveId! }),
      ).rejects.toMatchObject({ code: "PAGE_DELETED" });

      // 2. TEAM live quarantine -> Refresh pages -> reload -> explicit Dismiss & delete -> cleanup
      await page.click('[data-testid="tab-team"]');
      await page.waitForSelector('[data-pane-editor="0"]');
      await waitForStatus(page, "server");

      await page.click('[data-testid="btn-new-page"]');
      await page.fill('[data-testid="new-page-title-input"]', "Live Team Target");
      await page.click('[data-testid="btn-create-page-submit"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="pages-bar"]')?.textContent ?? "").includes("Live Team Target"),
        undefined,
        { timeout: 5_000 },
      );
      await waitForStatus(page, "server");
      const teamLiveId = await page.getAttribute('[data-testid="notebook-pane-0"]', "data-page-id");
      expect(teamLiveId).toBeTruthy();

      await page.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await page.click('[data-pane-editor="0"]');
      await page.keyboard.type("Live team unsaved edit to dismiss");
      await waitForStatus(page, "offline-device");

      // Morgan deletes teamLiveId on the server
      await server.callRpc(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPagesDelete, {
        pageId: teamLiveId!,
        confirm: true,
      });

      // Reconnect -> live Team quarantine banner appears!
      await page.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(true);
      });
      await page.waitForSelector('[data-testid="team-quarantine-banner"]', { timeout: 10_000 });

      // Click "Refresh pages" -> moves to surviving Team page AND owner-recovery-banner takes over!
      await page.click('[data-testid="btn-refresh-deleted-pages"]');
      await page.waitForFunction(
        (deletedId) =>
          document.querySelector('[data-testid="notebook-pane-0"]')?.getAttribute("data-page-id") !== deletedId,
        teamLiveId,
        { timeout: 5_000 },
      );
      await page.waitForSelector('[data-testid="owner-recovery-banner"]', { timeout: 5_000 });

      // Reload -> owner-recovery-banner STILL survives!
      await page.reload();
      await page.waitForSelector('[data-testid="owner-recovery-banner"]', { timeout: 10_000 });

      // Explicit dismissal ("Dismiss & delete") removes recovery cleanly WITHOUT exporting, and stays gone on reload!
      const exportsBeforeDismiss = await page.evaluate(
        () =>
          (
            window as unknown as {
              __SYNTHETIC_HOST__: { getExports(): Array<{ text: string }> };
            }
          ).__SYNTHETIC_HOST__.getExports().length,
      );
      await page.click('[data-testid="btn-dismiss-owner-recovery"]');
      await page.waitForFunction(
        () => document.querySelector('[data-testid="owner-recovery-banner"]') === null,
        undefined,
        { timeout: 5_000 },
      );
      const exportsAfterDismiss = await page.evaluate(
        () =>
          (
            window as unknown as {
              __SYNTHETIC_HOST__: { getExports(): Array<{ text: string }> };
            }
          ).__SYNTHETIC_HOST__.getExports().length,
      );
      expect(exportsAfterDismiss).toBe(exportsBeforeDismiss);

      await page.reload();
      await page.waitForSelector('[data-pane-editor="0"]');
      await page.waitForTimeout(200);
      expect(await page.locator('[data-testid="owner-recovery-banner"]').count()).toBe(0);

      // Verify Team page was NEVER resurrected!
      await expect(
        server.callRpc(MORGAN_ID, NOTEBOOK_RPC_METHODS.teamPull, { pageId: teamLiveId! }),
      ).rejects.toMatchObject({ code: "PAGE_DELETED" });
    } finally {
      await ctx.close();
      await server.close();
    }
  });

  it("provides quiet per-pane save feedback: no global badge, no quick-typing flash/shift, ~1s slow Saving…, truthful pending/offline/error accessibility, multi-pane independence, and timer cleanup", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const ctxMorgan = await browser.newContext({ viewport: { width: 1280, height: 820 } });

    const OPENCLAW_LIGHT_DARK_CSS = `
      :root {
        color-scheme: dark;
        --bg: #0e1015;
        --bg-content: #0e1015;
        --bg-elevated: #191c24;
        --bg-hover: #1f2330;
        --card: #161920;
        --card-foreground: #f0f0f2;
        --panel: #0e1015;
        --panel-strong: #191c24;
        --panel-hover: #1f2330;
        --text: #bcbcc0;
        --text-strong: #f4f4f5;
        --muted: #8b8b94;
        --border: #1e2028;
        --border-strong: #2e3040;
        --field-bg: #11131a;
        --ring: #ff5c5c;
        --accent: #ff5c5c;
        --accent-hover: #ff7070;
        --accent-subtle: rgba(255, 92, 92, 0.14);
        --accent-foreground: #0e1015;
        --primary: #d13c3c;
        --primary-hover: #c22e2e;
        --primary-foreground: #ffffff;
        --ok: #22c55e;
        --ok-subtle: rgba(34, 197, 94, 0.14);
        --warn: #f59e0b;
        --warn-subtle: rgba(245, 158, 11, 0.14);
        --danger: #f87171;
        --danger-subtle: rgba(248, 113, 113, 0.14);
        --font-body: "Instrument Sans", system-ui, sans-serif;
      }
      :root[data-theme-mode="light"] {
        color-scheme: light;
        --bg: #faf9f7;
        --bg-content: #f4f1ec;
        --bg-elevated: #ffffff;
        --bg-hover: #efebe4;
        --card: #ffffff;
        --card-foreground: #211e1a;
        --panel: #faf9f7;
        --panel-strong: #f4f1ec;
        --panel-hover: #e9e4dc;
        --text: #403c35;
        --text-strong: #211e1a;
        --muted: #5a554c;
        --border: #e8e4dc;
        --border-strong: #d6d0c5;
        --field-bg: #ffffff;
        --ring: #bd4531;
        --accent: #bd4531;
        --accent-hover: #a83c29;
        --accent-subtle: rgba(189, 69, 49, 0.12);
        --accent-foreground: #ffffff;
        --primary: #bd4531;
        --primary-hover: #a83c29;
        --primary-foreground: #ffffff;
        --ok: #15803d;
        --ok-subtle: rgba(21, 128, 61, 0.12);
        --warn: #b45309;
        --warn-subtle: rgba(180, 83, 9, 0.12);
        --danger: #b91c1c;
        --danger-subtle: rgba(185, 28, 28, 0.12);
      }
    `;

    try {
      const page = await ctx.newPage();
      await page.goto(
        server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "alex-quiet-1" }),
      );
      await page.addStyleTag({ content: OPENCLAW_LIGHT_DARK_CSS });
      await page.waitForSelector('[data-pane-editor="0"]');
      await waitForStatus(page, "server");

      // 1. Duplicate global toolbar save badge MUST NOT exist.
      expect(await page.locator('[data-testid="save-status"]').count()).toBe(0);

      // 2. Steady muted per-pane checkmark + hover/focus accessible explanation with server-confirmed time.
      const initialSaved = await page.evaluate(() => {
        const btn = document.querySelector('[data-testid="pane-status-0"]') as HTMLElement | null;
        const tip = document.querySelector('[data-testid="pane-status-tooltip-0"]') as HTMLElement | null;
        return {
          status: btn?.getAttribute("data-status"),
          presentation: btn?.getAttribute("data-presentation"),
          icon: btn?.getAttribute("data-icon"),
          visibleText: (btn?.textContent ?? "").trim(),
          ariaLabel: btn?.getAttribute("aria-label") ?? "",
          lastSavedMs: btn?.getAttribute("data-last-saved-ms"),
          tipHiddenAtRest: tip ? window.getComputedStyle(tip).display === "none" : false,
        };
      });
      expect(initialSaved.status).toBe("server");
      expect(initialSaved.presentation).toBe("saved");
      expect(initialSaved.icon).toBe("check");
      expect(initialSaved.visibleText).toBe("");
      expect(initialSaved.ariaLabel).toContain("All changes saved");
      expect(initialSaved.ariaLabel).toContain("Last saved");
      expect(initialSaved.lastSavedMs).toBe(String(server.nowMs));
      expect(initialSaved.tipHiddenAtRest).toBe(true);

      // Hover reveals tooltip; keyboard focus also reveals tooltip; Escape dismisses.
      await page.hover('[data-testid="pane-status-0"]');
      expect(await page.isVisible('[data-testid="pane-status-tooltip-0"]')).toBe(true);
      const hoverTipText = (await page.textContent('[data-testid="pane-status-tooltip-0"]')) ?? "";
      expect(hoverTipText).toContain("All changes saved");
      expect(hoverTipText).toContain("Last saved");
      await page.mouse.move(0, 0);

      await page.focus('[data-testid="pane-status-0"]');
      expect(await page.isVisible('[data-testid="pane-status-tooltip-0"]')).toBe(true);
      await page.keyboard.press("Escape");
      expect(await page.isVisible('[data-testid="pane-status-tooltip-0"]')).toBe(false);

      // 3. Continuous human typing (~110ms/char over >=3s) on a fast server: zero "Saving…",
      // zero layout shift, zero color cycling/animation, zero page-chip dirty dot, and NEVER
      // falsely claims "All changes saved" while pending!
      await page.click('[data-pane-editor="0"]');
      server.nowMs += 45_000;
      const expectedNextSaveMs = server.nowMs;

      await page.evaluate(() => {
        const btn = document.querySelector('[data-testid="pane-status-0"]') as HTMLElement;
        const renameBtn = document.querySelector('[data-testid="pane-rename-0"]') as HTMLElement;
        const pageChip = document.querySelector(".oc-nb-page-chip") as HTMLElement;
        const samples: Array<{
          status: string | null;
          presentation: string | null;
          icon: string | null;
          generation: string | null;
          text: string;
          ariaLabel: string;
          width: number;
          height: number;
          x: number;
          y: number;
          renameX: number;
          color: string;
          bg: string;
          borderColor: string;
          animations: number;
          chipHasDirtyDot: boolean;
        }> = [];
        const record = () => {
          const rect = btn.getBoundingClientRect();
          const renameRect = renameBtn.getBoundingClientRect();
          const style = window.getComputedStyle(btn);
          samples.push({
            status: btn.getAttribute("data-status"),
            presentation: btn.getAttribute("data-presentation"),
            icon: btn.getAttribute("data-icon"),
            generation: btn.getAttribute("data-generation"),
            text: (btn.textContent ?? "").trim(),
            ariaLabel: btn.getAttribute("aria-label") ?? "",
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            renameX: Math.round(renameRect.x),
            color: style.color,
            bg: style.backgroundColor,
            borderColor: style.borderColor,
            animations: btn.getAnimations().length,
            chipHasDirtyDot: pageChip.querySelector(".oc-nb-page-chip-dirty") !== null,
          });
        };
        record();
        const obs = new MutationObserver(() => record());
        obs.observe(btn, { attributes: true, childList: true, subtree: true, characterData: true });
        obs.observe(pageChip, { childList: true, subtree: true });
        (
          window as unknown as {
            __QUIET_SAVE_OBS__: { samples: typeof samples; stop: () => void };
          }
        ).__QUIET_SAVE_OBS__ = {
          samples,
          stop: () => {
            record();
            obs.disconnect();
          },
        };
      });

      await page.click('[data-pane-editor="0"]');
      const privateTypingText = "Steady human typing quiet check!";
      const privateTypingStartMs = Date.now();
      await page.keyboard.type(privateTypingText, { delay: 110 });
      const privateTypingElapsedMs = Date.now() - privateTypingStartMs;
      expect(privateTypingElapsedMs).toBeGreaterThanOrEqual(3_000);
      await waitForStatus(page, "server");

      const quickSamples = await page.evaluate(() => {
        const tracker = (
          window as unknown as {
            __QUIET_SAVE_OBS__: {
              samples: Array<{
                status: string | null;
                presentation: string | null;
                icon: string | null;
                generation: string | null;
                text: string;
                ariaLabel: string;
                width: number;
                height: number;
                x: number;
                y: number;
                renameX: number;
                color: string;
                bg: string;
                borderColor: string;
                animations: number;
                chipHasDirtyDot: boolean;
              }>;
              stop: () => void;
            };
          }
        ).__QUIET_SAVE_OBS__;
        tracker.stop();
        return tracker.samples;
      });

      const pendingSamples = quickSamples.filter(
        (s) => s.status === "saving-locally" || s.status === "device-syncing",
      );
      expect(pendingSamples.length).toBeGreaterThan(0);
      const pendingGenerations = new Set(
        pendingSamples.map((s) => s.generation).filter((g): g is string => g !== null),
      );
      expect(pendingGenerations.size).toBeGreaterThanOrEqual(20);
      for (const s of pendingSamples) {
        expect(s.presentation).toBe("pending-quiet");
        expect(s.icon).toBe("pending");
        expect(s.text).toBe("");
        expect(s.ariaLabel).not.toContain("All changes saved");
        expect(s.chipHasDirtyDot).toBe(false);
      }
      // Never flashed "Saving…" or shifted geometry or cycled colors/animations or showed chip dot!
      expect(quickSamples.some((s) => s.presentation === "saving-slow")).toBe(false);
      expect(quickSamples.some((s) => s.text.includes("Saving"))).toBe(false);
      expect(quickSamples.some((s) => s.chipHasDirtyDot)).toBe(false);
      const base = quickSamples[0]!;
      for (const s of quickSamples) {
        expect(s.width).toBe(base.width);
        expect(s.height).toBe(base.height);
        expect(s.x).toBe(base.x);
        expect(s.y).toBe(base.y);
        expect(s.renameX).toBe(base.renameX);
        expect(s.color).toBe(base.color);
        expect(s.bg).toBe(base.bg);
        expect(s.borderColor).toBe(base.borderColor);
        expect(s.animations).toBe(0);
      }
      // Server-confirmed timestamp updated to the new save receipt time and generation fully acked!
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-last-saved-ms")).toBe(
        String(expectedNextSaveMs),
      );
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-generation")).toBe(
        await page.getAttribute('[data-testid="pane-status-0"]', "data-acked-generation"),
      );

      // 4. Create a second page and open 2-pane layout to verify independent multi-pane state +
      // delayed (~1s) "Saving…" + timer cleanup on page switch!
      await page.click('[data-testid="btn-new-page"]');
      await page.fill('[data-testid="new-page-title-input"]', "Notes B");
      await page.click('[data-testid="btn-create-page-submit"]');
      await page.waitForFunction(
        () => (document.querySelector('[data-testid="pages-bar"]')?.textContent ?? "").includes("Notes B"),
        undefined,
        { timeout: 5_000 },
      );
      await page.click('[data-testid="layout-2"]');
      await page.waitForSelector('[data-pane-editor="0"]');
      await page.waitForSelector('[data-pane-editor="1"]');
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pane-status-0"]')?.getAttribute("data-status") === "server" &&
          document.querySelector('[data-testid="pane-status-1"]')?.getAttribute("data-status") === "server",
        undefined,
        { timeout: 10_000 },
      );

      const pane0PageId = (await page.getAttribute('[data-testid="notebook-pane-0"]', "data-page-id")) ?? "";
      const pane1PageId = (await page.getAttribute('[data-testid="notebook-pane-1"]', "data-page-id")) ?? "";
      expect(pane0PageId).not.toBe(pane1PageId);

      // Capture Dark & Light quiet-saved screenshots with focus tooltip visible
      if (process.env.NOTEBOOK_SCREENSHOT_DIR) {
        await page.focus('[data-testid="pane-status-0"]');
        expect(await page.isVisible('[data-testid="pane-status-tooltip-0"]')).toBe(true);
        await page.screenshot({
          path: `${process.env.NOTEBOOK_SCREENSHOT_DIR}/quiet-save-dark-tooltip.png`,
          fullPage: true,
        });

        await page.evaluate(async () => {
          document.documentElement.setAttribute("data-theme-mode", "light");
          void document.documentElement.offsetHeight;
          await Promise.all(document.getAnimations().map((anim) => anim.finished.catch(() => {})));
        });
        await page.focus('[data-testid="pane-status-0"]');
        expect(await page.isVisible('[data-testid="pane-status-tooltip-0"]')).toBe(true);
        await page.screenshot({
          path: `${process.env.NOTEBOOK_SCREENSHOT_DIR}/quiet-save-light-tooltip.png`,
          fullPage: true,
        });
        await page.evaluate(async () => {
          document.documentElement.setAttribute("data-theme-mode", "dark");
          void document.documentElement.offsetHeight;
          await Promise.all(document.getAnimations().map((anim) => anim.finished.catch(() => {})));
        });
        await page.keyboard.press("Escape");
      }

      // Gate saves ONLY for Pane 0's page to prove ~1s slow "Saving…" while Pane 1 stays quietly saved!
      const createGate = () => {
        let release = () => {};
        const promise = new Promise<void>((resolve) => {
          release = resolve;
        });
        return { promise, release };
      };
      const slowSaveGate = createGate();
      server.nowMs += 30_000;
      const slowSaveTs = server.nowMs;
      server.rpcInterceptor = async ({ method, params, callNext }) => {
        const targetId = typeof params.pageId === "string" ? params.pageId : "default";
        if (method === NOTEBOOK_RPC_METHODS.privateSave && targetId === pane0PageId) {
          await slowSaveGate.promise;
        }
        return callNext();
      };

      await page.click('[data-pane-editor="0"]');
      await page.keyboard.type(" — slow save test");

      // Before ~1s elapses: quiet neutral pending (no "Saving…", no checkmark, no "All changes saved")
      await page.waitForTimeout(250);
      const earlySlow = await page.evaluate(() => {
        const p0 = document.querySelector('[data-testid="pane-status-0"]');
        const p1 = document.querySelector('[data-testid="pane-status-1"]');
        return {
          p0Pres: p0?.getAttribute("data-presentation"),
          p0Icon: p0?.getAttribute("data-icon"),
          p0Text: (p0?.textContent ?? "").trim(),
          p0Aria: p0?.getAttribute("aria-label") ?? "",
          p1Pres: p1?.getAttribute("data-presentation"),
          p1Icon: p1?.getAttribute("data-icon"),
        };
      });
      expect(earlySlow.p0Pres).toBe("pending-quiet");
      expect(earlySlow.p0Icon).toBe("pending");
      expect(earlySlow.p0Text).toBe("");
      expect(earlySlow.p0Aria).not.toContain("All changes saved");
      expect(earlySlow.p1Pres).toBe("saved");
      expect(earlySlow.p1Icon).toBe("check");

      // After ~1s idle while still pending: Pane 0 displays quiet "Saving…", Pane 1 stays saved!
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pane-status-0"]')?.getAttribute("data-presentation") ===
          "saving-slow",
        undefined,
        { timeout: 5_000 },
      );
      expect(((await page.textContent('[data-testid="pane-status-0"]')) ?? "").trim()).toBe("Saving…");
      expect(await page.getAttribute('[data-testid="pane-status-1"]', "data-presentation")).toBe("saved");

      // Typing while already in saving-slow must keep saving-slow stable (no flicker back to quiet
      // pending and never falsely claim "All changes saved") until the server confirms!
      await page.keyboard.type(" + more");
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-presentation")).toBe(
        "saving-slow",
      );
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "aria-label")).not.toContain(
        "All changes saved",
      );

      if (process.env.NOTEBOOK_SCREENSHOT_DIR) {
        await page.screenshot({
          path: `${process.env.NOTEBOOK_SCREENSHOT_DIR}/quiet-save-dark-slow-multipane.png`,
          fullPage: true,
        });
      }

      // Release slow save -> Pane 0 returns to steady checkmark with updated server timestamp
      server.rpcInterceptor = undefined;
      slowSaveGate.release();
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pane-status-0"]')?.getAttribute("data-presentation") ===
          "saved",
        undefined,
        { timeout: 10_000 },
      );
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-last-saved-ms")).toBe(
        String(slowSaveTs),
      );

      // 5. Timer cleanup on page switch: start a delayed save in Pane 0 (1-pane mode), switch to
      // Page B before 1s elapses -> Page B MUST NEVER flash "Saving…" from Page A's cancelled timer!
      await page.click('[data-testid="layout-1"]');
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid^="notebook-pane-"]').length === 1,
        undefined,
        { timeout: 5_000 },
      );
      const activeBeforeSwitch =
        (await page.getAttribute('[data-testid="notebook-pane-0"]', "data-page-id")) ?? "";
      const otherPageId = activeBeforeSwitch === pane0PageId ? pane1PageId : pane0PageId;
      const switchedSaveGate = createGate();
      server.rpcInterceptor = async ({ method, params, callNext }) => {
        const targetId = typeof params.pageId === "string" ? params.pageId : "default";
        if (method === NOTEBOOK_RPC_METHODS.privateSave && targetId === activeBeforeSwitch) {
          await switchedSaveGate.promise;
        }
        return callNext();
      };

      await page.click('[data-pane-editor="0"]');
      await page.keyboard.type(" switch-timer-test");
      await page.waitForTimeout(200);
      await page.click(`[data-testid="page-chip-${otherPageId}"]`);
      await page.waitForFunction(
        (id) =>
          document.querySelector('[data-testid="notebook-pane-0"]')?.getAttribute("data-page-id") === id,
        otherPageId,
        { timeout: 5_000 },
      );
      await page.waitForTimeout(1_150);
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-presentation")).toBe("saved");
      expect(((await page.textContent('[data-testid="pane-status-0"]')) ?? "").trim()).toBe("");
      server.rpcInterceptor = undefined;
      switchedSaveGate.release();

      // 6. Genuine permanent save failure on Pane 0 while Pane 1 stays independently saved + Retry recovery!
      await page.click('[data-testid="layout-2"]');
      await page.waitForSelector('[data-pane-editor="1"]');
      const errPane0PageId =
        (await page.getAttribute('[data-testid="notebook-pane-0"]', "data-page-id")) ?? "";
      let failOnce = true;
      server.rpcInterceptor = async ({ method, params, callNext }) => {
        const targetId = typeof params.pageId === "string" ? params.pageId : "default";
        if (method === NOTEBOOK_RPC_METHODS.privateSave && targetId === errPane0PageId && failOnce) {
          throw {
            code: "INTERNAL_ERROR",
            message: "Simulated persistent write error",
            retryable: false,
          };
        }
        return callNext();
      };

      await page.click('[data-pane-editor="0"]');
      await page.keyboard.type(" trigger-error");
      await page.waitForSelector('[data-testid="save-error-banner"]', { timeout: 10_000 });
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-presentation")).toBe("failed");
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-status")).toBe("failed");
      expect(await page.getAttribute('[data-testid="save-error-banner"]', "role")).toBe("alert");
      expect(await page.locator('[data-testid="btn-retry-save"]').count()).toBe(1);
      expect(await page.locator('[data-testid="btn-export-failed-pending"]').count()).toBe(1);
      // Pane 1 stays independently saved!
      expect(await page.getAttribute('[data-testid="pane-status-1"]', "data-presentation")).toBe("saved");

      if (process.env.NOTEBOOK_SCREENSHOT_DIR) {
        await page.evaluate(async () => {
          document.documentElement.setAttribute("data-theme-mode", "light");
          void document.documentElement.offsetHeight;
          await Promise.all(document.getAnimations().map((anim) => anim.finished.catch(() => {})));
        });
        await page.screenshot({
          path: `${process.env.NOTEBOOK_SCREENSHOT_DIR}/quiet-save-light-error-multipane.png`,
          fullPage: true,
        });
        await page.evaluate(async () => {
          document.documentElement.setAttribute("data-theme-mode", "dark");
          void document.documentElement.offsetHeight;
          await Promise.all(document.getAnimations().map((anim) => anim.finished.catch(() => {})));
        });
      }

      // Click Retry now -> recovers cleanly to saved!
      failOnce = false;
      server.rpcInterceptor = undefined;
      await page.click('[data-testid="btn-retry-save"]');
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pane-status-0"]')?.getAttribute("data-presentation") ===
          "saved",
        undefined,
        { timeout: 10_000 },
      );
      expect(await page.locator('[data-testid="save-error-banner"]').count()).toBe(0);

      // 7. Offline pending state clearly understandable & accessible (never claims "All changes saved")
      await page.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await page.click('[data-pane-editor="0"]');
      await page.keyboard.type(" offline-note");
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pane-status-0"]')?.getAttribute("data-status") ===
          "offline-device",
        undefined,
        { timeout: 10_000 },
      );
      const offlineInfo = await page.evaluate(() => {
        const el = document.querySelector('[data-testid="pane-status-0"]');
        return {
          presentation: el?.getAttribute("data-presentation"),
          text: (el?.textContent ?? "").trim(),
          aria: el?.getAttribute("aria-label") ?? "",
        };
      });
      expect(offlineInfo.presentation).toBe("offline");
      expect(offlineInfo.text).toContain("Offline");
      expect(offlineInfo.aria).toContain("Offline");
      expect(offlineInfo.aria).not.toContain("All changes saved");

      await page.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(true);
      });
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pane-status-0"]')?.getAttribute("data-presentation") ===
          "saved",
        undefined,
        { timeout: 10_000 },
      );

      // 8. Team tab: delayed ~1s slow save + maintenance/capacity banner + live Team presence preserved!
      await page.click('[data-testid="tab-team"]');
      await page.waitForSelector('[data-pane-editor="0"]');
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pane-status-0"]')?.getAttribute("data-presentation") ===
          "saved",
        undefined,
        { timeout: 10_000 },
      );
      expect(await page.locator('[data-testid="save-status"]').count()).toBe(0);

      const pageMorgan = await ctxMorgan.newPage();
      await pageMorgan.goto(server.pageUrl({ profileId: MORGAN_ID, tab: "team", editorId: "morgan-quiet-1" }));
      await pageMorgan.waitForSelector('[data-pane-editor="0"]');
      await pageMorgan.click('[data-pane-editor="0"]');

      await page.waitForFunction(
        () =>
          (document.querySelector('[data-testid="team-presence-bar"]')?.textContent ?? "").includes(
            "Morgan online",
          ),
        undefined,
        { timeout: 10_000 },
      );

      // Team continuous human typing (~110ms/char over >=3s) with realistic fast server push latency
      // (70ms RTT: keeps Team continuously pending across edits while draining with zero backlog):
      // generation re-arms timer per edit so Team stays quietly pending with zero "Saving…",
      // zero layout/color shift, and zero chip dirty dot!
      server.rpcInterceptor = async ({ profileId, method, callNext }) => {
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.teamPush) {
          await new Promise<void>((resolve) => setTimeout(resolve, 70));
        }
        return callNext();
      };
      await page.evaluate(() => {
        const btn = document.querySelector('[data-testid="pane-status-0"]') as HTMLElement;
        const pageChip = document.querySelector(".oc-nb-page-chip") as HTMLElement;
        const samples: Array<{
          status: string | null;
          presentation: string | null;
          icon: string | null;
          generation: string | null;
          text: string;
          ariaLabel: string;
          width: number;
          height: number;
          color: string;
          bg: string;
          borderColor: string;
          animations: number;
          chipHasDirtyDot: boolean;
        }> = [];
        const record = () => {
          const rect = btn.getBoundingClientRect();
          const style = window.getComputedStyle(btn);
          samples.push({
            status: btn.getAttribute("data-status"),
            presentation: btn.getAttribute("data-presentation"),
            icon: btn.getAttribute("data-icon"),
            generation: btn.getAttribute("data-generation"),
            text: (btn.textContent ?? "").trim(),
            ariaLabel: btn.getAttribute("aria-label") ?? "",
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            color: style.color,
            bg: style.backgroundColor,
            borderColor: style.borderColor,
            animations: btn.getAnimations().length,
            chipHasDirtyDot: pageChip.querySelector(".oc-nb-page-chip-dirty") !== null,
          });
        };
        record();
        const obs = new MutationObserver(() => record());
        obs.observe(btn, { attributes: true, childList: true, subtree: true, characterData: true });
        obs.observe(pageChip, { childList: true, subtree: true });
        (
          window as unknown as {
            __TEAM_QUIET_OBS__: { samples: typeof samples; stop: () => void };
          }
        ).__TEAM_QUIET_OBS__ = {
          samples,
          stop: () => {
            record();
            obs.disconnect();
          },
        };
      });

      await page.click('[data-pane-editor="0"]');
      const teamTypingStartMs = Date.now();
      await page.keyboard.type("Team continuous human typing!!", { delay: 110 });
      const teamTypingElapsedMs = Date.now() - teamTypingStartMs;
      expect(teamTypingElapsedMs).toBeGreaterThanOrEqual(3_000);
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pane-status-0"]')?.getAttribute("data-presentation") ===
          "saved",
        undefined,
        { timeout: 10_000 },
      );
      server.rpcInterceptor = undefined;

      const teamQuickSamples = await page.evaluate(() => {
        const tracker = (
          window as unknown as {
            __TEAM_QUIET_OBS__: {
              samples: Array<{
                status: string | null;
                presentation: string | null;
                icon: string | null;
                generation: string | null;
                text: string;
                ariaLabel: string;
                width: number;
                height: number;
                color: string;
                bg: string;
                borderColor: string;
                animations: number;
                chipHasDirtyDot: boolean;
              }>;
              stop: () => void;
            };
          }
        ).__TEAM_QUIET_OBS__;
        tracker.stop();
        return tracker.samples;
      });
      const teamPendingSamples = teamQuickSamples.filter(
        (s) => s.status === "saving-locally" || s.status === "device-syncing",
      );
      expect(teamPendingSamples.length).toBeGreaterThan(0);
      const teamPendingGenerations = new Set(
        teamPendingSamples.map((s) => s.generation).filter((g): g is string => g !== null),
      );
      expect(teamPendingGenerations.size).toBeGreaterThanOrEqual(20);
      for (const s of teamPendingSamples) {
        expect(s.presentation).toBe("pending-quiet");
        expect(s.icon).toBe("pending");
        expect(s.text).toBe("");
        expect(s.ariaLabel).not.toContain("All changes saved");
        expect(s.chipHasDirtyDot).toBe(false);
      }
      expect(teamQuickSamples.some((s) => s.presentation === "saving-slow")).toBe(false);
      expect(teamQuickSamples.some((s) => s.text.includes("Saving"))).toBe(false);
      expect(teamQuickSamples.some((s) => s.chipHasDirtyDot)).toBe(false);
      const teamBase = teamQuickSamples[0]!;
      for (const s of teamQuickSamples) {
        expect(s.width).toBe(teamBase.width);
        expect(s.height).toBe(teamBase.height);
        expect(s.color).toBe(teamBase.color);
        expect(s.bg).toBe(teamBase.bg);
        expect(s.borderColor).toBe(teamBase.borderColor);
        expect(s.animations).toBe(0);
      }
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-generation")).toBe(
        await page.getAttribute('[data-testid="pane-status-0"]', "data-acked-generation"),
      );

      // Team delayed (~1s idle) slow save shows "Saving…" only after sustained pending without edits,
      // stays stable on additional edits while still slow, then recovers with server timestamp!
      const teamSlowPushGate = createGate();
      server.nowMs += 20_000;
      const teamSlowTs = server.nowMs;
      server.rpcInterceptor = async ({ profileId, method, callNext }) => {
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.teamPush) {
          await teamSlowPushGate.promise;
        }
        return callNext();
      };
      await page.click('[data-pane-editor="0"]');
      await page.keyboard.type(" Team slow save");
      await page.waitForTimeout(250);
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-presentation")).toBe(
        "pending-quiet",
      );
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pane-status-0"]')?.getAttribute("data-presentation") ===
          "saving-slow",
        undefined,
        { timeout: 5_000 },
      );
      expect(((await page.textContent('[data-testid="pane-status-0"]')) ?? "").trim()).toBe("Saving…");
      // Editing while already in Team saving-slow keeps saving-slow stable until server confirms!
      await page.keyboard.type(" + more");
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-presentation")).toBe(
        "saving-slow",
      );
      server.rpcInterceptor = undefined;
      teamSlowPushGate.release();
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pane-status-0"]')?.getAttribute("data-presentation") ===
          "saved",
        undefined,
        { timeout: 10_000 },
      );
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-last-saved-ms")).toBe(
        String(teamSlowTs),
      );

      // Team maintenance/capacity error must remain prominently visible alongside Team presence!
      let rejectTeamCapacity = true;
      server.rpcInterceptor = async ({ profileId, method, callNext }) => {
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.teamPush && rejectTeamCapacity) {
          throw {
            code: "SERVER_CAPACITY_EXCEEDED",
            message: "Team maintenance window active",
            retryable: true,
            retryAfterMs: 5_000,
            details: { maintenanceRequired: true },
          };
        }
        return callNext();
      };
      await page.click('[data-pane-editor="0"]');
      await page.keyboard.type(" + capacity");
      await page.waitForSelector('[data-testid="capacity-banner"]', { timeout: 10_000 });
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-presentation")).toBe("busy");
      expect((await page.textContent('[data-testid="team-presence-bar"]')) ?? "").toContain("Morgan online");

      rejectTeamCapacity = false;
      server.rpcInterceptor = undefined;
      await page.locator('[data-testid="capacity-banner"] button', { hasText: "Retry now" }).click();
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="pane-status-0"]')?.getAttribute("data-presentation") ===
          "saved",
        undefined,
        { timeout: 10_000 },
      );
      expect(await page.locator('[data-testid="capacity-banner"]').count()).toBe(0);

      // Team timer cleanup on tab switch: start a delayed Team save, switch to Private before 1s ->
      // Private pane MUST NEVER flash "Saving…" from Team's cancelled timer!
      const teamSwitchGate = createGate();
      server.rpcInterceptor = async ({ profileId, method, callNext }) => {
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.teamPush) {
          await teamSwitchGate.promise;
        }
        return callNext();
      };
      await page.click('[data-pane-editor="0"]');
      await page.keyboard.type(" team-switch-timer");
      await page.waitForTimeout(200);
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-presentation")).toBe(
        "pending-quiet",
      );
      await page.click('[data-testid="tab-private"]');
      await page.waitForSelector('[data-pane-editor="0"]');
      await page.waitForTimeout(1_150);
      expect(await page.getAttribute('[data-testid="pane-status-0"]', "data-presentation")).toBe("saved");
      expect(((await page.textContent('[data-testid="pane-status-0"]')) ?? "").trim()).toBe("");
      server.rpcInterceptor = undefined;
      teamSwitchGate.release();
    } finally {
      await ctx.close();
      await ctxMorgan.close();
      await server.close();
    }
  });

  it("unread dot: activation polling from Chat/Private, pin-aware presentation, default-on toggle across two devices, off without read loss, read while off, and truthful toggle failure", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctxAlex1 = await browser.newContext({ viewport: { width: 1200, height: 760 } });
    const ctxAlex2 = await browser.newContext({ viewport: { width: 1200, height: 760 } });
    const ctxMorgan = await browser.newContext({ viewport: { width: 1200, height: 760 } });

    try {
      const pageAlex1 = await ctxAlex1.newPage();
      const pageAlex2 = await ctxAlex2.newPage();
      const pageMorgan = await ctxMorgan.newPage();

      // Alex Device 1 starts on Chat (Notes page CLOSED!); Morgan opens Team Notebook
      await pageAlex1.goto(server.pageUrl({ profileId: ALEX_ID, view: "chat", editorId: "alex-u-d1" }));
      await pageMorgan.goto(server.pageUrl({ profileId: MORGAN_ID, tab: "team", editorId: "morgan-u-1" }));
      await pageAlex1.waitForSelector('[data-testid="synthetic-chat-view"]');
      await pageMorgan.waitForSelector('[data-testid="team-editor"]');

      // Initially no unread dot for Alex or Morgan
      expect(await pageAlex1.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);

      // Morgan creates a second Team page and commits edits to BOTH default page and Page 2
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("Morgan edit on Team Main");
      await waitForStatus(pageMorgan, "server");

      await pageMorgan.click('[data-testid="btn-new-page"]');
      await pageMorgan.fill('[data-testid="new-page-title-input"]', "Site Checklist");
      await pageMorgan.click('[data-testid="btn-create-page-submit"]');
      await pageMorgan.waitForFunction(
        () => document.querySelectorAll('[data-testid^="page-chip-"]').length === 2,
        undefined,
        { timeout: 10_000 },
      );
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("Morgan edit on Site Checklist");
      await waitForStatus(pageMorgan, "server");

      // Morgan's own edits NEVER light Morgan's own dot
      await pageMorgan.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { triggerFocus(): void } }).__SYNTHETIC_HOST__.triggerFocus();
      });
      await pageMorgan.waitForTimeout(250);
      expect(await pageMorgan.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);

      // Alex Device 1 is STILL on Chat (Notes never opened!) -> focus/poll lights pinned sidebar dot!
      await pageAlex1.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { triggerFocus(): void } }).__SYNTHETIC_HOST__.triggerFocus();
      });
      await pageAlex1.waitForSelector(
        '[data-testid="sidebar-pinned-notes"] [data-testid="nav-attention-dot"]',
        { timeout: 10_000 },
      );
      expect(
        await pageAlex1.getAttribute('[data-testid="nav-attention-dot"]', "aria-label"),
      ).toBe("Unread Team Notebook changes");
      expect(await pageAlex1.locator('[data-testid="nav-attention-dot"]').count()).toBe(1);

      // Pin/unpin/re-pin: plugin NEVER calls pinNavigation/unpinNavigation; unpin moves dot to Pages destination without orphan/duplicate
      await pageAlex1.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setPinned(v: boolean): void } })
          .__SYNTHETIC_HOST__.setPinned(false);
      });
      expect(await pageAlex1.locator('[data-testid="sidebar-pinned-notes"]').count()).toBe(0);
      expect(
        await pageAlex1.locator('[data-testid="pages-unpinned-notes"] [data-testid="nav-attention-dot"]').count(),
      ).toBe(1);
      await pageAlex1.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setPinned(v: boolean): void } })
          .__SYNTHETIC_HOST__.setPinned(true);
      });
      expect(
        await pageAlex1.locator('[data-testid="sidebar-pinned-notes"] [data-testid="nav-attention-dot"]').count(),
      ).toBe(1);
      const pinMutations = await pageAlex1.evaluate(() =>
        (window as unknown as { __SYNTHETIC_HOST__: { getPinMutations(): unknown[] } })
          .__SYNTHETIC_HOST__.getPinMutations(),
      );
      expect(pinMutations).toEqual([]);

      // Alex Device 1 opens Notes on Private tab -> dot MUST remain!
      await pageAlex1.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { openNotesPage(tab?: string): void } })
          .__SYNTHETIC_HOST__.openNotesPage("private");
      });
      await pageAlex1.waitForSelector('[data-testid="private-editor"]');
      await pageAlex1.waitForTimeout(250);
      expect(await pageAlex1.locator('[data-testid="nav-attention-dot"]').count()).toBe(1);

      // Keyboard-accessible "Team Notebook notifications" switch defaults ON from authoritative status
      const toggle1 = pageAlex1.getByRole("switch", { name: "Team Notebook notifications" });
      await toggle1.waitFor({ state: "visible", timeout: 10_000 });
      await pageAlex1.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="team-notifications-switch"]') as HTMLButtonElement | null;
          return el !== null && !el.disabled && el.getAttribute("aria-checked") === "true";
        },
        undefined,
        { timeout: 10_000 },
      );

      // Failed configure save shows truthful recoverable error and does NOT show false saved state!
      let failConfigure = true;
      server.rpcInterceptor = async ({ profileId, method, callNext }) => {
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.unreadConfigure && failConfigure) {
          throw { code: "INTERNAL_ERROR", message: "Simulated preference write error", retryable: true };
        }
        return callNext();
      };
      await toggle1.focus();
      await pageAlex1.keyboard.press("Space");
      await pageAlex1.waitForSelector('[data-testid="team-notifications-error"]', { timeout: 10_000 });
      expect(await toggle1.getAttribute("aria-checked")).toBe("true");
      expect(await pageAlex1.locator('[data-testid="nav-attention-dot"]').count()).toBe(1);

      // Retry succeeds: turns OFF -> dot hides everywhere (pinned AND unpinned) without marking seen!
      failConfigure = false;
      server.rpcInterceptor = undefined;
      await toggle1.focus();
      await pageAlex1.keyboard.press("Space");
      await pageAlex1.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-notifications-switch"]')?.getAttribute("aria-checked") ===
          "false",
        undefined,
        { timeout: 10_000 },
      );
      expect(await pageAlex1.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);
      expect(await pageAlex1.locator('[data-testid="team-notifications-error"]').count()).toBe(0);

      // Alex Device 2 opens Notes on Private tab -> converges to saved-OFF without flashing dot!
      await pageAlex2.goto(server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "alex-u-d2" }));
      await pageAlex2.waitForSelector('[data-testid="private-editor"]');
      await pageAlex2.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="team-notifications-switch"]') as HTMLButtonElement | null;
          return el !== null && !el.disabled && el.getAttribute("aria-checked") === "false";
        },
        undefined,
        { timeout: 10_000 },
      );
      expect(await pageAlex2.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);

      // Turn back ON on Device 2 -> dot REAPPEARS (off did NOT erase unread!), and Device 1 converges on focus!
      await pageAlex2.getByRole("switch", { name: "Team Notebook notifications" }).click();
      await pageAlex2.waitForSelector('[data-testid="nav-attention-dot"]', { timeout: 10_000 });
      await pageAlex1.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { triggerFocus(): void } }).__SYNTHETIC_HOST__.triggerFocus();
      });
      await pageAlex1.waitForSelector('[data-testid="nav-attention-dot"]', { timeout: 10_000 });

      // Turn OFF again on Device 1, then read ONLY default Team page while OFF -> second page stays unread!
      await toggle1.click();
      await pageAlex1.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-notifications-switch"]')?.getAttribute("aria-checked") ===
          "false",
        undefined,
        { timeout: 10_000 },
      );
      await pageAlex1.click('[data-testid="tab-team"]');
      await pageAlex1.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("Morgan edit on Team Main") ??
          false,
        undefined,
        { timeout: 10_000 },
      );
      await pageAlex1.waitForTimeout(300);

      // Turn ON -> dot STILL lit because "Site Checklist" page is unread!
      await toggle1.click();
      await pageAlex1.waitForSelector('[data-testid="nav-attention-dot"]', { timeout: 10_000 });

      // Now switch to "Site Checklist" page -> visible editor applies committed revision and clears dot!
      await pageAlex1.locator('[data-testid^="page-chip-"]', { hasText: "Site Checklist" }).click();
      await pageAlex1.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("Morgan edit on Site Checklist") ??
          false,
        undefined,
        { timeout: 10_000 },
      );
      await pageAlex1.waitForFunction(
        () => document.querySelectorAll('[data-testid="nav-attention-dot"]').length === 0,
        undefined,
        { timeout: 10_000 },
      );
    } finally {
      await ctxAlex1.close();
      await ctxAlex2.close();
      await ctxMorgan.close();
      await server.close();
    }
  });

  it("unread dot: guards hidden pane/tab, load failure, delayed status response, offline/reconnect retention, mid-request identity switch, revocation, and unsupported host", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctxAlex = await browser.newContext({ viewport: { width: 1200, height: 760 } });
    const ctxMorgan = await browser.newContext({ viewport: { width: 1200, height: 760 } });
    const ctxUnsupported = await browser.newContext({ viewport: { width: 1200, height: 760 } });

    try {
      const pageAlex = await ctxAlex.newPage();
      const pageMorgan = await ctxMorgan.newPage();

      // Seed Team Notebook via Morgan
      await pageMorgan.goto(server.pageUrl({ profileId: MORGAN_ID, tab: "team", editorId: "morgan-edge-1" }));
      await pageMorgan.waitForSelector('[data-testid="team-editor"]');
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("Initial Morgan text");
      await waitForStatus(pageMorgan, "server");

      // 1. Load failure: Alex opens Team tab while team.pull fails -> MUST NOT acknowledge seen!
      let failAlexPull = true;
      server.rpcInterceptor = async ({ profileId, method, callNext }) => {
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.teamPull && failAlexPull) {
          throw { code: "NETWORK_ERROR", message: "Simulated pull failure", retryable: true };
        }
        return callNext();
      };
      await pageAlex.goto(server.pageUrl({ profileId: ALEX_ID, tab: "team", editorId: "alex-edge-1" }));
      await pageAlex.waitForSelector('[data-testid="nav-attention-dot"]', { timeout: 10_000 });
      await pageAlex.waitForTimeout(350);
      expect(
        server.rpcLog.some(
          (entry) => entry.profileId === ALEX_ID && entry.method === NOTEBOOK_RPC_METHODS.unreadSeen,
        ),
      ).toBe(false);

      // 2. Hidden pane (presented=false): allow pull, hide pane BEFORE pull succeeds -> MUST NOT acknowledge!
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setPresented(v: boolean): void } })
          .__SYNTHETIC_HOST__.setPresented(false);
      });
      failAlexPull = false;
      server.rpcInterceptor = undefined;
      await pageAlex.waitForTimeout(400);
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(1);
      expect(
        server.rpcLog.some(
          (entry) => entry.profileId === ALEX_ID && entry.method === NOTEBOOK_RPC_METHODS.unreadSeen,
        ),
      ).toBe(false);

      // 3. Make pane visible AND race a delayed stale status poll against seen acknowledgement!
      let releaseDelayedStatus!: () => void;
      const delayedStatusGate = new Promise<void>((resolve) => {
        releaseDelayedStatus = resolve;
      });
      let interceptedStatus = false;
      server.rpcInterceptor = async ({ profileId, method, callNext }) => {
        if (
          profileId === ALEX_ID &&
          method === NOTEBOOK_RPC_METHODS.unreadStatus &&
          !interceptedStatus
        ) {
          interceptedStatus = true;
          const res = await callNext(); // captures { unread: true, enabled: true } BEFORE seen!
          await delayedStatusGate;
          return res;
        }
        return callNext();
      };

      // Trigger delayed status poll while still unread, then make pane visible so seen runs and clears dot!
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { triggerFocus(): void } }).__SYNTHETIC_HOST__.triggerFocus();
      });
      await pageAlex.waitForTimeout(100);
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setPresented(v: boolean): void } })
          .__SYNTHETIC_HOST__.setPresented(true);
      });
      await pageAlex.waitForFunction(
        () => document.querySelectorAll('[data-testid="nav-attention-dot"]').length === 0,
        undefined,
        { timeout: 10_000 },
      );

      // Now release the stale delayed status response { unread: true } -> MUST be discarded!
      releaseDelayedStatus();
      server.rpcInterceptor = undefined;
      await pageAlex.waitForTimeout(250);
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);

      // 4. Hidden browser tab (document.hidden = true): Morgan commits new edit while Alex's tab is hidden ->
      //    polling pauses while hidden, no seen ack while hidden!
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setHidden(v: boolean): void } })
          .__SYNTHETIC_HOST__.setHidden(true);
      });
      const pollsBeforeHidden = server.rpcLog.filter(
        (e) => e.profileId === ALEX_ID && e.method === NOTEBOOK_RPC_METHODS.unreadStatus,
      ).length;
      const seensBeforeHidden = server.rpcLog.filter(
        (e) => e.profileId === ALEX_ID && e.method === NOTEBOOK_RPC_METHODS.unreadSeen,
      ).length;
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("\nWhile Alex hidden");
      await waitForStatus(pageMorgan, "server");
      await pageAlex.waitForTimeout(350);
      expect(
        server.rpcLog.filter(
          (e) => e.profileId === ALEX_ID && e.method === NOTEBOOK_RPC_METHODS.unreadStatus,
        ).length,
      ).toBe(pollsBeforeHidden);
      expect(
        server.rpcLog.filter(
          (e) => e.profileId === ALEX_ID && e.method === NOTEBOOK_RPC_METHODS.unreadSeen,
        ).length,
      ).toBe(seensBeforeHidden);

      // Unhide tab -> Alex sees Morgan's edit and acknowledges it!
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setHidden(v: boolean): void } })
          .__SYNTHETIC_HOST__.setHidden(false);
      });
      await pageAlex.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("While Alex hidden") ??
          false,
        undefined,
        { timeout: 10_000 },
      );
      await pageAlex.waitForFunction(
        () => document.querySelectorAll('[data-testid="nav-attention-dot"]').length === 0,
        undefined,
        { timeout: 10_000 },
      );

      // 5. Offline retention + mid-request identity switch (Review Focus #3):
      //    Switch Alex to Private tab, Morgan edits so Alex's dot lights, go offline -> dot RETAINED!
      await pageAlex.click('[data-testid="tab-private"]');
      await pageAlex.waitForSelector('[data-testid="private-editor"]');
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("\nBefore offline");
      await waitForStatus(pageMorgan, "server");
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { triggerFocus(): void } }).__SYNTHETIC_HOST__.triggerFocus();
      });
      await pageAlex.waitForSelector('[data-testid="nav-attention-dot"]', { timeout: 10_000 });

      // Go offline -> dot stays retained (network failure is NOT a read) and polling pauses!
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      const pollsWhileOfflineStart = server.rpcLog.filter(
        (e) => e.profileId === ALEX_ID && e.method === NOTEBOOK_RPC_METHODS.unreadStatus,
      ).length;
      await pageAlex.waitForTimeout(300);
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(1);
      expect(
        server.rpcLog.filter(
          (e) => e.profileId === ALEX_ID && e.method === NOTEBOOK_RPC_METHODS.unreadStatus,
        ).length,
      ).toBe(pollsWhileOfflineStart);

      // Reconnect as Alex -> dot stays valid
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(true);
      });
      await pageAlex.waitForSelector('[data-testid="nav-attention-dot"]', { timeout: 10_000 });

      // Silent disconnect + reconnect as Morgan WITHOUT retiring activation -> old Alex dot clears immediately!
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await pageAlex.evaluate((morganId) => {
        (
          window as unknown as {
            __SYNTHETIC_HOST__: { reconnectAsAccountWithoutUnmount(id: string): void };
          }
        ).__SYNTHETIC_HOST__.reconnectAsAccountWithoutUnmount(morganId);
      }, MORGAN_ID);
      await pageAlex.waitForFunction(
        () => document.querySelectorAll('[data-testid="nav-attention-dot"]').length === 0,
        undefined,
        { timeout: 10_000 },
      );

      // Re-activate cleanly as Alex so we also test mid-request identity switch with activation retirement!
      await pageAlex.evaluate((alexId) => {
        return (
          window as unknown as {
            __SYNTHETIC_HOST__: {
              switchAccountWithReActivation(id: string, opts?: { openNotes?: boolean; tab?: string }): Promise<void>;
            };
          }
        ).__SYNTHETIC_HOST__.switchAccountWithReActivation(alexId, { openNotes: true, tab: "private" });
      }, ALEX_ID);
      await pageAlex.waitForSelector('[data-testid="nav-attention-dot"]', { timeout: 10_000 });

      // Start an in-flight Alex status poll, then switch account to Morgan (who has NO unread) ->
      // Alex's old dot MUST clear immediately and delayed Alex reply MUST NOT appear for Morgan!
      let releaseOldIdentityPoll!: () => void;
      const oldIdentityGate = new Promise<void>((resolve) => {
        releaseOldIdentityPoll = resolve;
      });
      let heldAlexPoll = false;
      server.rpcInterceptor = async ({ profileId, method, callNext }) => {
        if (
          profileId === ALEX_ID &&
          method === NOTEBOOK_RPC_METHODS.unreadStatus &&
          !heldAlexPoll
        ) {
          heldAlexPoll = true;
          const res = await callNext();
          await oldIdentityGate;
          return res;
        }
        return callNext();
      };
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { triggerFocus(): void } }).__SYNTHETIC_HOST__.triggerFocus();
      });
      await pageAlex.waitForTimeout(100);
      await pageAlex.evaluate((morganId) => {
        return (
          window as unknown as {
            __SYNTHETIC_HOST__: {
              switchAccountWithReActivation(id: string, opts?: { openNotes?: boolean; tab?: string }): Promise<void>;
            };
          }
        ).__SYNTHETIC_HOST__.switchAccountWithReActivation(morganId, { openNotes: true, tab: "private" });
      }, MORGAN_ID);
      releaseOldIdentityPoll();
      server.rpcInterceptor = undefined;
      await pageAlex.waitForSelector('[data-testid="private-editor"]');
      await pageAlex.waitForTimeout(300);
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);

      // 6. Membership / authority revocation hides dot and stops polling!
      await pageAlex.evaluate((alexId) => {
        return (
          window as unknown as {
            __SYNTHETIC_HOST__: {
              switchAccountWithReActivation(id: string, opts?: { openNotes?: boolean; tab?: string }): Promise<void>;
            };
          }
        ).__SYNTHETIC_HOST__.switchAccountWithReActivation(alexId, { openNotes: false });
      }, ALEX_ID);
      await pageAlex.waitForSelector('[data-testid="nav-attention-dot"]', { timeout: 10_000 });
      server.revokedProfiles.add(ALEX_ID);
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { triggerFocus(): void } }).__SYNTHETIC_HOST__.triggerFocus();
      });
      await pageAlex.waitForFunction(
        () => document.querySelectorAll('[data-testid="nav-attention-dot"]').length === 0,
        undefined,
        { timeout: 10_000 },
      );

      // 7. Unsupported host (missing host.ui.invalidate) must not break notebook!
      const pageUnsupported = await ctxUnsupported.newPage();
      await pageUnsupported.goto(
        server.pageUrl({ profileId: MORGAN_ID, tab: "team", editorId: "morgan-unsup-1", omitInvalidate: true }),
      );
      await pageUnsupported.waitForSelector('[data-testid="team-editor"]', { timeout: 10_000 });
      expect(await readEditorText(pageUnsupported, "team-editor")).toContain("Initial Morgan text");
    } finally {
      await ctxAlex.close();
      await ctxMorgan.close();
      await ctxUnsupported.close();
      await server.close();
    }
  });

  it("unread dot U1: fences delayed seen against newer configure-off and out-of-order per-page acks, and reconciles concurrent server commit order", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctxAlex = await browser.newContext({ viewport: { width: 1200, height: 760 } });
    const ctxMorgan = await browser.newContext({ viewport: { width: 1200, height: 760 } });

    try {
      const pageAlex = await ctxAlex.newPage();
      const pageMorgan = await ctxMorgan.newPage();

      // Morgan creates two Team pages and edits both
      await pageMorgan.goto(server.pageUrl({ profileId: MORGAN_ID, tab: "team", editorId: "morgan-u1-1" }));
      await pageMorgan.waitForSelector('[data-testid="team-editor"]');
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("U1 Round 1 Main");
      await waitForStatus(pageMorgan, "server");

      await pageMorgan.click('[data-testid="btn-new-page"]');
      await pageMorgan.fill('[data-testid="new-page-title-input"]', "Field Ops");
      await pageMorgan.click('[data-testid="btn-create-page-submit"]');
      await pageMorgan.waitForFunction(
        () => document.querySelectorAll('[data-testid^="page-chip-"]').length === 2,
        undefined,
        { timeout: 10_000 },
      );
      const page2Id = await pageMorgan.evaluate(() => {
        const chips = Array.from(document.querySelectorAll<HTMLElement>('[data-testid^="page-chip-"]'));
        const second = chips.find((c) => c.dataset.pageId && c.dataset.pageId !== "default");
        return second?.dataset.pageId ?? "";
      });
      expect(page2Id).not.toBe("");
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("U1 Round 1 Field Ops");
      await waitForStatus(pageMorgan, "server");

      // Alex opens Private tab first (dot lit, notifications ON)
      await pageAlex.goto(server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "alex-u1-1" }));
      await pageAlex.waitForSelector('[data-testid="private-editor"]');
      await pageAlex.waitForSelector('[data-testid="nav-attention-dot"]', { timeout: 10_000 });
      const toggle = pageAlex.getByRole("switch", { name: "Team Notebook notifications" });
      await pageAlex.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="team-notifications-switch"]') as HTMLButtonElement | null;
          return el !== null && !el.disabled && el.getAttribute("aria-checked") === "true";
        },
        undefined,
        { timeout: 10_000 },
      );

      // --- Race 1: Hold seen(default) response { unread: true, enabled: true }, toggle OFF, then release seen ---
      let releaseRace1Seen!: () => void;
      const race1SeenGate = new Promise<void>((resolve) => {
        releaseRace1Seen = resolve;
      });
      let markRace1SeenIntercepted!: () => void;
      const race1SeenIntercepted = new Promise<void>((resolve) => {
        markRace1SeenIntercepted = resolve;
      });
      let race1Held = false;
      server.rpcInterceptor = async ({ profileId, method, params, callNext }) => {
        if (
          profileId === ALEX_ID &&
          method === NOTEBOOK_RPC_METHODS.unreadSeen &&
          params.pageId === "default" &&
          !race1Held
        ) {
          race1Held = true;
          const res = await callNext(); // commits on server while enabled=true -> { unread: true, enabled: true }
          markRace1SeenIntercepted();
          await race1SeenGate;
          return res;
        }
        return callNext();
      };

      await pageAlex.click('[data-testid="tab-team"]');
      await race1SeenIntercepted;

      // Toggle OFF while seen(default) response is still in flight
      await toggle.click();
      await pageAlex.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-notifications-switch"]')?.getAttribute("aria-checked") ===
          "false",
        undefined,
        { timeout: 10_000 },
      );
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);

      // Release stale seen(default) response -> MUST NOT flip switch back to true or restore dot!
      releaseRace1Seen();
      server.rpcInterceptor = undefined;
      await pageAlex.waitForTimeout(300);
      expect(await toggle.getAttribute("aria-checked")).toBe("false");
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);

      // Verify default ack was NOT lost: read Field Ops while OFF, then re-enable -> dot stays 0!
      await pageAlex.locator('[data-testid^="page-chip-"]', { hasText: "Field Ops" }).click();
      await pageAlex.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("U1 Round 1 Field Ops") ??
          false,
        undefined,
        { timeout: 10_000 },
      );
      await pageAlex.waitForTimeout(250);
      await toggle.click();
      await pageAlex.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-notifications-switch"]')?.getAttribute("aria-checked") ===
          "true",
        undefined,
        { timeout: 10_000 },
      );
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);

      // --- Race 2: Out-of-order per-page ack responses (stale seen(default) returning unread:true arrives AFTER seen(page2) returns unread:false) ---
      await pageAlex.click('[data-testid="tab-private"]');
      await pageAlex.waitForSelector('[data-testid="private-editor"]');
      // Reset Alex's Team view back to default page before Morgan edits
      await pageMorgan.locator('[data-testid^="page-chip-"]', { hasText: "Team Main" }).click();
      await pageMorgan.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("U1 Round 1 Main") ??
          false,
        undefined,
        { timeout: 10_000 },
      );
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("\nU1 Round 2 Main");
      await waitForStatus(pageMorgan, "server");

      await pageMorgan.locator('[data-testid^="page-chip-"]', { hasText: "Field Ops" }).click();
      await pageMorgan.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("U1 Round 1 Field Ops") ??
          false,
        undefined,
        { timeout: 10_000 },
      );
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("\nU1 Round 2 Field Ops");
      await waitForStatus(pageMorgan, "server");

      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { triggerFocus(): void } }).__SYNTHETIC_HOST__.triggerFocus();
      });
      await pageAlex.waitForSelector('[data-testid="nav-attention-dot"]', { timeout: 10_000 });

      let releaseRace2Seen!: () => void;
      const race2SeenGate = new Promise<void>((resolve) => {
        releaseRace2Seen = resolve;
      });
      let markRace2SeenIntercepted!: () => void;
      const race2SeenIntercepted = new Promise<void>((resolve) => {
        markRace2SeenIntercepted = resolve;
      });
      let race2Held = false;
      server.rpcInterceptor = async ({ profileId, method, params, callNext }) => {
        if (
          profileId === ALEX_ID &&
          method === NOTEBOOK_RPC_METHODS.unreadSeen &&
          params.pageId === page2Id &&
          !race2Held
        ) {
          race2Held = true;
          const res = await callNext(); // commits Field Ops FIRST -> returns { unread: true, enabled: true } (Team Main still unread!)
          markRace2SeenIntercepted();
          await race2SeenGate;
          return res;
        }
        return callNext();
      };

      // Alex opens Team tab (currently on Field Ops from Race 1) -> seen(Field Ops) fires and is held!
      await pageAlex.click('[data-testid="tab-team"]');
      await race2SeenIntercepted;

      // Alex switches to Team Main -> seen(default) commits SECOND -> returns { unread: false, enabled: true } -> dot clears!
      await pageAlex.locator('[data-testid^="page-chip-"]', { hasText: "Team Main" }).click();
      await pageAlex.waitForFunction(
        () => document.querySelectorAll('[data-testid="nav-attention-dot"]').length === 0,
        undefined,
        { timeout: 10_000 },
      );

      // Now release stale seen(Field Ops) response { unread: true, enabled: true } -> MUST NOT resurrect cleared dot!
      releaseRace2Seen();
      server.rpcInterceptor = undefined;
      await pageAlex.waitForTimeout(300);
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);

      // --- Race 3: Concurrent reversed server commit order (seen(default) starts FIRST, commits SECOND after seen(Field Ops) returned unread:true) ---
      await pageAlex.click('[data-testid="tab-private"]');
      await pageAlex.waitForSelector('[data-testid="private-editor"]');

      await pageMorgan.locator('[data-testid^="page-chip-"]', { hasText: "Team Main" }).click();
      await pageMorgan.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("U1 Round 2 Main") ??
          false,
        undefined,
        { timeout: 10_000 },
      );
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("\nU1 Round 3 Main");
      await waitForStatus(pageMorgan, "server");

      await pageMorgan.locator('[data-testid^="page-chip-"]', { hasText: "Field Ops" }).click();
      await pageMorgan.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("U1 Round 2 Field Ops") ??
          false,
        undefined,
        { timeout: 10_000 },
      );
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("\nU1 Round 3 Field Ops");
      await waitForStatus(pageMorgan, "server");

      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { triggerFocus(): void } }).__SYNTHETIC_HOST__.triggerFocus();
      });
      await pageAlex.waitForSelector('[data-testid="nav-attention-dot"]', { timeout: 10_000 });

      let releaseRace3BeforeCommit!: () => void;
      const race3BeforeCommitGate = new Promise<void>((resolve) => {
        releaseRace3BeforeCommit = resolve;
      });
      let markRace3Started!: () => void;
      const race3Started = new Promise<void>((resolve) => {
        markRace3Started = resolve;
      });
      let markRace3Page2Done!: () => void;
      const race3Page2Done = new Promise<void>((resolve) => {
        markRace3Page2Done = resolve;
      });
      let race3Held = false;
      server.rpcInterceptor = async ({ profileId, method, params, callNext }) => {
        if (
          profileId === ALEX_ID &&
          method === NOTEBOOK_RPC_METHODS.unreadSeen &&
          params.pageId === "default" &&
          !race3Held
        ) {
          race3Held = true;
          markRace3Started();
          // Delay BEFORE callNext() so seen(Field Ops) commits on server FIRST!
          await race3BeforeCommitGate;
          return callNext();
        }
        if (
          profileId === ALEX_ID &&
          method === NOTEBOOK_RPC_METHODS.unreadSeen &&
          params.pageId === page2Id
        ) {
          const res = await callNext();
          markRace3Page2Done();
          return res;
        }
        return callNext();
      };

      // Alex opens Team tab (on Team Main from Race 2) -> seen(default) starts FIRST, delayed before server commit
      await pageAlex.click('[data-testid="tab-team"]');
      await race3Started;

      // Alex switches to Field Ops -> seen(Field Ops) starts SECOND and commits FIRST, returning { unread: true }
      await pageAlex.locator('[data-testid^="page-chip-"]', { hasText: "Field Ops" }).click();
      await race3Page2Done;
      await pageAlex.waitForTimeout(150);
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(1);

      // Release seen(default) so it commits SECOND -> fenced direct response triggers immediate authoritative follow-up poll, clearing dot well before 10s!
      releaseRace3BeforeCommit();
      server.rpcInterceptor = undefined;
      await pageAlex.waitForFunction(
        () => document.querySelectorAll('[data-testid="nav-attention-dot"]').length === 0,
        undefined,
        { timeout: 3_000 },
      );
    } finally {
      await ctxAlex.close();
      await ctxMorgan.close();
      await server.close();
    }
  });

  it("unread dot U2: preserves sticky identity verification across held-poll coalescing, hidden reconnect, and transient verify failure without retaining old ack cache", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctxShared = await browser.newContext({ viewport: { width: 1200, height: 760 } });
    const ctxMorganSeed = await browser.newContext({ viewport: { width: 1200, height: 760 } });

    try {
      const pageShared = await ctxShared.newPage();
      const pageMorganSeed = await ctxMorganSeed.newPage();

      // 1. Morgan seeds seq 1 on Team Main; Alex opens Team tab, sees seq 1, then commits seq 2 and pulls/acks (epoch=1, seq=2)
      await pageMorganSeed.goto(server.pageUrl({ profileId: MORGAN_ID, tab: "team", editorId: "morgan-u2-seed" }));
      await pageMorganSeed.waitForSelector('[data-testid="team-editor"]');
      await pageMorganSeed.click('[data-testid="team-editor"]');
      await pageMorganSeed.keyboard.type("U2 Morgan seq1");
      await waitForStatus(pageMorganSeed, "server");

      await pageShared.goto(server.pageUrl({ profileId: ALEX_ID, tab: "team", editorId: "alex-u2-1" }));
      await pageShared.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("U2 Morgan seq1") ??
          false,
        undefined,
        { timeout: 10_000 },
      );
      await pageShared.waitForFunction(
        () => document.querySelectorAll('[data-testid="nav-attention-dot"]').length === 0,
        undefined,
        { timeout: 10_000 },
      );

      // Close Morgan's seed page so Morgan does NOT see Alex's seq 2!
      await pageMorganSeed.close();

      // Alex commits seq 2 and waits until Alex's own visible editor pulls/acks seq 2 into ackedByPage
      await pageShared.click('[data-testid="team-editor"]');
      await pageShared.keyboard.type("\nU2 Alex seq2");
      await waitForStatus(pageShared, "server");
      await pageShared.waitForFunction(
        () => true,
        undefined,
        { timeout: 2_000 },
      );
      await pageShared.waitForTimeout(450);
      expect(
        server.rpcLog.some(
          (e) =>
            e.profileId === ALEX_ID &&
            e.method === NOTEBOOK_RPC_METHODS.unreadSeen &&
            e.params.pageId === "default" &&
            e.params.sequence === 2,
        ),
      ).toBe(true);

      // 2. Close Notes page (only activation unread-controller stays live), hold Alex's status poll in flight!
      await pageShared.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { closeNotesPage(): void } })
          .__SYNTHETIC_HOST__.closeNotesPage();
      });

      let releaseHeldStatus!: () => void;
      const heldStatusGate = new Promise<void>((resolve) => {
        releaseHeldStatus = resolve;
      });
      let markStatusHeld!: () => void;
      const statusHeld = new Promise<void>((resolve) => {
        markStatusHeld = resolve;
      });
      let didHoldStatus = false;
      const morganRpcOrder: string[] = [];

      server.rpcInterceptor = async ({ profileId, method, callNext }) => {
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.unreadStatus && !didHoldStatus) {
          didHoldStatus = true;
          markStatusHeld();
          await heldStatusGate;
          return callNext();
        }
        if (profileId === MORGAN_ID) {
          morganRpcOrder.push(method);
        }
        return callNext();
      };

      await pageShared.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { triggerFocus(): void } }).__SYNTHETIC_HOST__.triggerFocus();
      });
      await statusHeld;

      // 3. While Alex's pre-disconnect status poll is STILL held, disconnect and silently reconnect as Morgan!
      await pageShared.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await pageShared.evaluate((morganId) => {
        (
          window as unknown as {
            __SYNTHETIC_HOST__: { reconnectAsAccountWithoutUnmount(id: string): void };
          }
        ).__SYNTHETIC_HOST__.reconnectAsAccountWithoutUnmount(morganId);
      }, MORGAN_ID);

      // Release held pre-disconnect status poll -> coalesced repoll MUST run session.open BEFORE unread.status for Morgan!
      releaseHeldStatus();
      await pageShared.waitForSelector('[data-testid="nav-attention-dot"]', { timeout: 10_000 });
      expect(morganRpcOrder[0]).toBe(NOTEBOOK_RPC_METHODS.sessionOpen);
      expect(morganRpcOrder).toContain(NOTEBOOK_RPC_METHODS.unreadStatus);
      expect(morganRpcOrder.indexOf(NOTEBOOK_RPC_METHODS.sessionOpen)).toBeLessThan(
        morganRpcOrder.indexOf(NOTEBOOK_RPC_METHODS.unreadStatus),
      );

      // 4. Open Notes on Team tab as Morgan at the EXACT SAME revision (default, epoch=1, seq=2) Alex already acked ->
      //    Alex's old ackedByPage MUST have been cleared so Morgan's visible ack is NOT suppressed!
      server.rpcInterceptor = undefined;
      await pageShared.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { openNotesPage(tab?: string): void } })
          .__SYNTHETIC_HOST__.openNotesPage("team");
      });
      await pageShared.waitForFunction(
        () =>
          document.querySelector('[data-testid="team-editor"]')?.textContent?.includes("U2 Alex seq2") ??
          false,
        undefined,
        { timeout: 10_000 },
      );
      await pageShared.waitForFunction(
        () => document.querySelectorAll('[data-testid="nav-attention-dot"]').length === 0,
        undefined,
        { timeout: 10_000 },
      );
      expect(
        server.rpcLog.some(
          (e) =>
            e.profileId === MORGAN_ID &&
            e.method === NOTEBOOK_RPC_METHODS.unreadSeen &&
            e.params.pageId === "default" &&
            e.params.sequence === 2,
        ),
      ).toBe(true);

      // 5. Hidden reconnect + transient sessionOpen failure must keep verification obligation sticky (never bypass to unreadStatus!)
      await pageShared.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { closeNotesPage(): void } })
          .__SYNTHETIC_HOST__.closeNotesPage();
      });
      await pageShared.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setHidden(v: boolean): void } })
          .__SYNTHETIC_HOST__.setHidden(true);
      });
      await pageShared.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });

      const alexPostHiddenRpcs: string[] = [];
      let failFirstVerify = true;
      server.rpcInterceptor = async ({ profileId, method, callNext }) => {
        if (profileId === ALEX_ID) {
          alexPostHiddenRpcs.push(method);
          if (method === NOTEBOOK_RPC_METHODS.sessionOpen && failFirstVerify) {
            failFirstVerify = false;
            throw { code: "NETWORK_ERROR", message: "Transient sessionOpen failure", retryable: true };
          }
        }
        return callNext();
      };

      // Silent reconnect as Alex while tab is HIDDEN!
      await pageShared.evaluate((alexId) => {
        (
          window as unknown as {
            __SYNTHETIC_HOST__: { reconnectAsAccountWithoutUnmount(id: string): void };
          }
        ).__SYNTHETIC_HOST__.reconnectAsAccountWithoutUnmount(alexId);
      }, ALEX_ID);
      await pageShared.waitForTimeout(200);
      // Hidden -> zero RPCs fired while hidden
      expect(alexPostHiddenRpcs).toEqual([]);

      // Unhide tab -> first attempt MUST call sessionOpen (which fails transiently) and MUST NOT call unreadStatus!
      await pageShared.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setHidden(v: boolean): void } })
          .__SYNTHETIC_HOST__.setHidden(false);
      });
      await pageShared.waitForTimeout(250);
      expect(alexPostHiddenRpcs).toEqual([NOTEBOOK_RPC_METHODS.sessionOpen]);

      // Next trigger (focus / retry) MUST retry sessionOpen FIRST and only THEN call unreadStatus!
      await pageShared.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { triggerFocus(): void } }).__SYNTHETIC_HOST__.triggerFocus();
      });
      await pageShared.waitForFunction(
        () => true,
        undefined,
        { timeout: 1_000 },
      );
      await pageShared.waitForTimeout(300);
      server.rpcInterceptor = undefined;
      expect(alexPostHiddenRpcs).toEqual([
        NOTEBOOK_RPC_METHODS.sessionOpen,
        NOTEBOOK_RPC_METHODS.sessionOpen,
        NOTEBOOK_RPC_METHODS.unreadStatus,
      ]);
    } finally {
      await ctxShared.close();
      await ctxMorganSeed.close();
      await server.close();
    }
  });

  it("unread dot U3 (first-profile): queues repoll and keeps periodic polling alive when page session.open resolves before held activation verify", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctxAlex = await browser.newContext({ viewport: { width: 1200, height: 760 } });
    const ctxMorgan = await browser.newContext({ viewport: { width: 1200, height: 760 } });

    try {
      const pageAlex = await ctxAlex.newPage();
      const pageMorgan = await ctxMorgan.newPage();

      // Morgan seeds an unread Team revision so Alex has unread:true on first status poll.
      await pageMorgan.goto(server.pageUrl({ profileId: MORGAN_ID, tab: "team", editorId: "morgan-u3-first" }));
      await pageMorgan.waitForSelector('[data-testid="team-editor"]');
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("U3 first-profile Morgan update");
      await waitForStatus(pageMorgan, "server");

      // Deterministically hold activation unread-controller's initial session.open until AFTER
      // the page surface's bootstrap session.open completes and notifies first-profile identity.
      let releaseActivationVerify!: () => void;
      const activationVerifyGate = new Promise<void>((resolve) => {
        releaseActivationVerify = resolve;
      });
      let markActivationHeld!: () => void;
      const activationHeld = new Promise<void>((resolve) => {
        markActivationHeld = resolve;
      });
      let markPageSessionDone!: () => void;
      const pageSessionDone = new Promise<void>((resolve) => {
        markPageSessionDone = resolve;
      });

      let heldFirstActivation = false;
      let alexActivationSessionOpenCount = 0;
      let alexPageSessionOpenCount = 0;
      let alexStatusCount = 0;

      server.rpcInterceptor = async ({ profileId, method, callerSurface, callNext }) => {
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.sessionOpen) {
          if (callerSurface === "activation") {
            alexActivationSessionOpenCount += 1;
            if (!heldFirstActivation) {
              heldFirstActivation = true;
              markActivationHeld();
              await activationVerifyGate;
              return callNext();
            }
          }
          if (callerSurface === "page") {
            alexPageSessionOpenCount += 1;
            const res = await callNext();
            markPageSessionDone();
            return res;
          }
        }
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.unreadStatus) {
          alexStatusCount += 1;
        }
        return callNext();
      };

      // Alex loads directly onto Private tab (no focus, visibility, or connection events after load).
      await pageAlex.goto(
        server.pageUrl({ profileId: ALEX_ID, tab: "private", editorId: "alex-u3-first" }),
      );
      await activationHeld;
      await pageSessionDone;
      await pageAlex.waitForSelector('[data-testid="private-editor"]');
      await waitForStatus(pageAlex, "server");

      expect(alexActivationSessionOpenCount).toBe(1);
      expect(alexPageSessionOpenCount).toBe(1);
      // Single-in-flight discipline: no unread.status while activation's verify is still held.
      expect(alexStatusCount).toBe(0);
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);

      // Release held activation session.open (stale success); stay on Private with zero extra events.
      releaseActivationVerify();

      // Controller MUST repoll unread.status and show the sidebar dot well within the 10s poll interval.
      await expect
        .poll(
          async () => ({
            hasStatusCall: alexStatusCount >= 1,
            statusCount: alexStatusCount,
            dotCount: await pageAlex.locator('[data-testid="nav-attention-dot"]').count(),
          }),
          { timeout: 5_000 },
        )
        .toMatchObject({ hasStatusCall: true, dotCount: 1 });

      expect(
        await pageAlex.getAttribute('[data-testid="nav-attention-dot"]', "aria-label"),
      ).toBe("Unread Team Notebook changes");
      expect(alexActivationSessionOpenCount).toBe(1);

      // Periodic 10s polling MUST remain armed after the repoll with zero focus/visibility/connection/ack events.
      const statusCountAfterRecovery = alexStatusCount;
      await expect
        .poll(() => alexStatusCount, { timeout: 13_000 })
        .toBeGreaterThanOrEqual(statusCountAfterRecovery + 1);
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(1);
    } finally {
      await ctxAlex.close();
      await ctxMorgan.close();
      await server.close();
    }
  });

  it("unread dot U3 (known-same-profile): queues repoll on stale activation verify transient error and preserves identity switch fencing", async () => {
    const server = await startSyntheticControlUiTestServer();
    const ctxAlex = await browser.newContext({ viewport: { width: 1200, height: 760 } });
    const ctxMorgan = await browser.newContext({ viewport: { width: 1200, height: 760 } });

    try {
      const pageAlex = await ctxAlex.newPage();
      const pageMorgan = await ctxMorgan.newPage();

      // Establish Alex as a known profile on Chat (activation verified knownProfileId = ALEX_ID, no unread yet).
      await pageAlex.goto(
        server.pageUrl({ profileId: ALEX_ID, view: "chat", editorId: "alex-u3-same" }),
      );
      await pageAlex.waitForSelector('[data-testid="synthetic-chat-view"]');
      await expect
        .poll(
          () =>
            server.rpcLog.filter(
              (e) =>
                e.profileId === ALEX_ID &&
                e.callerSurface === "activation" &&
                e.method === NOTEBOOK_RPC_METHODS.unreadStatus,
            ).length,
          { timeout: 10_000 },
        )
        .toBeGreaterThanOrEqual(1);
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);

      // Alex goes offline while Morgan commits a new Team revision.
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await pageMorgan.goto(server.pageUrl({ profileId: MORGAN_ID, tab: "team", editorId: "morgan-u3-same" }));
      await pageMorgan.waitForSelector('[data-testid="team-editor"]');
      await pageMorgan.click('[data-testid="team-editor"]');
      await pageMorgan.keyboard.type("U3 known-same-profile Morgan update");
      await waitForStatus(pageMorgan, "server");

      // Hold activation's reconnect session.open and fail it transiently AFTER page's session.open
      // confirms the same known profile (knownProfileId === ALEX_ID).
      let releaseActivationVerify!: () => void;
      const activationVerifyGate = new Promise<void>((resolve) => {
        releaseActivationVerify = resolve;
      });
      let markActivationHeld!: () => void;
      const activationHeld = new Promise<void>((resolve) => {
        markActivationHeld = resolve;
      });
      let markPageSessionDone!: () => void;
      const pageSessionDone = new Promise<void>((resolve) => {
        markPageSessionDone = resolve;
      });

      let heldReconnectActivation = false;
      let reconnectActivationSessionOpenCount = 0;
      let reconnectPageSessionOpenCount = 0;
      let reconnectStatusCount = 0;

      server.rpcInterceptor = async ({ profileId, method, callerSurface, callNext }) => {
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.sessionOpen) {
          if (callerSurface === "activation") {
            reconnectActivationSessionOpenCount += 1;
            if (!heldReconnectActivation) {
              heldReconnectActivation = true;
              markActivationHeld();
              await activationVerifyGate;
              throw {
                code: "NETWORK_ERROR",
                message: "Stale activation reconnect verify transient error",
                retryable: true,
              };
            }
          }
          if (callerSurface === "page") {
            reconnectPageSessionOpenCount += 1;
            const res = await callNext();
            markPageSessionDone();
            return res;
          }
        }
        if (profileId === ALEX_ID && method === NOTEBOOK_RPC_METHODS.unreadStatus) {
          reconnectStatusCount += 1;
        }
        return callNext();
      };

      // Reconnect Alex -> activation starts reconnect verify and holds; then open Notes on Private tab
      // so page bootstrap completes first and hits the known-same-profile notifyIdentityChanged branch.
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(true);
      });
      await activationHeld;

      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { openNotesPage(tab?: string): void } })
          .__SYNTHETIC_HOST__.openNotesPage("private");
      });
      await pageSessionDone;
      await pageAlex.waitForSelector('[data-testid="private-editor"]');
      await waitForStatus(pageAlex, "server");

      expect(reconnectActivationSessionOpenCount).toBe(1);
      expect(reconnectPageSessionOpenCount).toBe(1);
      expect(reconnectStatusCount).toBe(0);
      expect(await pageAlex.locator('[data-testid="nav-attention-dot"]').count()).toBe(0);

      // Release held activation verify with transient error; stay on Private with zero extra events.
      releaseActivationVerify();

      // Superseded transient verify error MUST still trigger the queued repoll immediately (no dead poll,
      // no extra activation session.open) and show the sidebar dot.
      await expect
        .poll(
          async () => ({
            hasStatusCall: reconnectStatusCount >= 1,
            statusCount: reconnectStatusCount,
            dotCount: await pageAlex.locator('[data-testid="nav-attention-dot"]').count(),
          }),
          { timeout: 5_000 },
        )
        .toMatchObject({ hasStatusCall: true, dotCount: 1 });
      expect(reconnectActivationSessionOpenCount).toBe(1);

      // Existing identity-switch fence still holds: silent reconnect as Morgan clears Alex's dot immediately.
      server.rpcInterceptor = undefined;
      await pageAlex.evaluate(() => {
        (window as unknown as { __SYNTHETIC_HOST__: { setConnected(v: boolean): void } })
          .__SYNTHETIC_HOST__.setConnected(false);
      });
      await pageAlex.evaluate((morganId) => {
        (
          window as unknown as {
            __SYNTHETIC_HOST__: { reconnectAsAccountWithoutUnmount(id: string): void };
          }
        ).__SYNTHETIC_HOST__.reconnectAsAccountWithoutUnmount(morganId);
      }, MORGAN_ID);
      await pageAlex.waitForFunction(
        () => document.querySelectorAll('[data-testid="nav-attention-dot"]').length === 0,
        undefined,
        { timeout: 10_000 },
      );
    } finally {
      await ctxAlex.close();
      await ctxMorgan.close();
      await server.close();
    }
  });
});
