/**
 * SYNTHETIC LOCAL TEST HARNESS ONLY.
 *
 * This loopback HTTP server mounts the compiled native Control UI bundle
 * (`dist/control-ui/<hash>/index.js` + `index.css`) inside headless Chrome and bridges
 * `host.request(method, params)` directly to `registerNotebookPlugin`'s real RPC handlers.
 *
 * IMPORTANT BOUNDARY: This harness is explicitly SYNTHETIC. It does NOT exercise real
 * OpenClaw Gateway TLS/cookie admission, real individual personal sign-ins, or live host
 * SQLite storage. Those remain host-level verification gates.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/core";
import type { GatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import { registerNotebookPlugin } from "../../src/index.js";
import { FakeRetainedKeyedStoreHost } from "./fake-v2-store.js";
import { TEST_TEAM_MEMBERS } from "./team-fixtures.js";

type RegisteredHandler = (opts: GatewayRequestHandlerOptions) => Promise<void> | void;

export type SyntheticRpcCallerSurface = "activation" | "page" | "direct";

export type SyntheticRpcInterceptor = (ctx: {
  profileId: string;
  method: string;
  params: Record<string, unknown>;
  callerSurface: SyntheticRpcCallerSurface;
  callNext: () => Promise<unknown>;
}) => Promise<unknown>;

export interface SyntheticControlUiTestServer {
  readonly baseUrl: string;
  readonly storeHost: FakeRetainedKeyedStoreHost;
  nowMs: number;
  revokedProfiles: Set<string>;
  rpcInterceptor: SyntheticRpcInterceptor | undefined;
  readonly rpcLog: Array<{
    profileId: string;
    method: string;
    params: Record<string, unknown>;
    callerSurface: SyntheticRpcCallerSurface;
  }>;
  callRpc<T = unknown>(
    profileId: string,
    method: string,
    params?: Record<string, unknown>,
    scopes?: readonly string[],
  ): Promise<T>;
  pageUrl(options: {
    profileId: string;
    tab?: "private" | "team";
    editorId?: string;
    denyIdb?: boolean;
    view?: "notes" | "chat";
    pinned?: boolean;
    omitInvalidate?: boolean;
  }): string;
  close(): Promise<void>;
}

function loadBuiltControlUiPaths(): { entryPath: string; cssPath: string } {
  const manifestPath = path.resolve(process.cwd(), "dist", "openclaw.plugin.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(
      `Built Control UI manifest not found at ${manifestPath}. Run "npm run build" before browser tests.`,
    );
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    controlUi?: { entry?: string; styles?: string[] };
  };
  const entryRel = manifest.controlUi?.entry;
  const cssRel = manifest.controlUi?.styles?.[0];
  if (!entryRel || !cssRel) {
    throw new Error("dist/openclaw.plugin.json is missing controlUi.entry or styles");
  }
  return {
    entryPath: path.resolve(process.cwd(), entryRel),
    cssPath: path.resolve(process.cwd(), cssRel),
  };
}

export async function startSyntheticControlUiTestServer(): Promise<SyntheticControlUiTestServer> {
  const { entryPath, cssPath } = loadBuiltControlUiPaths();
  const bundleJs = fs.readFileSync(entryPath);
  const bundleCss = fs.readFileSync(cssPath);

  const storeHost = new FakeRetainedKeyedStoreHost();
  const handlers = new Map<string, RegisteredHandler>();
  const authorityStorage = new AsyncLocalStorage<GatewayRequestAuthorityV1>();
  const revokedProfiles = new Set<string>();
  const rpcLog: Array<{
    profileId: string;
    method: string;
    params: Record<string, unknown>;
    callerSurface: SyntheticRpcCallerSurface;
  }> = [];

  const serverState = {
    nowMs: 1_765_000_000_000,
    rpcInterceptor: undefined as SyntheticRpcInterceptor | undefined,
  };

  const api = {
    id: "openclaw-notebook",
    name: "OpenClaw Notebook",
    pluginConfig: {
      teamMembers: [...TEST_TEAM_MEMBERS],
    },
    runtime: {
      state: {
        openKeyedStoreV2: storeHost.openKeyedStoreV2,
      },
    },
    registerGatewayMethod: (method: string, handler: RegisteredHandler) => {
      handlers.set(method, handler);
    },
  } as unknown as OpenClawPluginApi;

  registerNotebookPlugin(api, {
    getAuthority: () => authorityStorage.getStore(),
    now: () => serverState.nowMs,
  });

  async function dispatchRpc(
    profileId: string,
    scopes: readonly string[],
    method: string,
    params: Record<string, unknown>,
    callerSurface: SyntheticRpcCallerSurface = "direct",
  ): Promise<unknown> {
    rpcLog.push({ profileId, method, params, callerSurface });

    const callNext = async (): Promise<unknown> => {
      const handler = handlers.get(method);
      if (!handler) {
        throw { code: "NOT_FOUND", message: `Unknown method: ${method}`, retryable: false };
      }
      const assertCurrent = () => {
        if (revokedProfiles.has(profileId)) {
          throw new Error("Revoked profile");
        }
      };
      const authority: GatewayRequestAuthorityV1 = {
        personProfileId: profileId,
        scopes: [...scopes],
        assertCurrent,
        revalidate: async () => {
          assertCurrent();
        },
      };

      let settled = false;
      let ok = false;
      let payload: unknown;
      let err: unknown;

      await authorityStorage.run(authority, async () => {
        await handler({
          method,
          params,
          client: { connId: `synthetic-conn-${profileId}` },
          respond: (isOk: boolean, resPayload: unknown, resErr: unknown) => {
            settled = true;
            ok = isOk;
            payload = resPayload;
            err = resErr;
          },
          assertHandlerCurrent: assertCurrent,
        } as unknown as GatewayRequestHandlerOptions);
      });

      if (!settled) {
        throw { code: "INTERNAL_ERROR", message: "Handler did not respond", retryable: false };
      }
      if (!ok) {
        throw err;
      }
      return payload;
    };

    if (serverState.rpcInterceptor) {
      return serverState.rpcInterceptor({ profileId, method, params, callerSurface, callNext });
    }
    return callNext();
  }

  const harnessHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>OpenClaw Notebook — Synthetic Browser Test Harness</title>
  <link rel="stylesheet" href="/assets/index.css" />
  <style>
    html, body { margin: 0; padding: 0; height: 100%; }
    #app { height: 100vh; display: flex; flex-direction: column; }
    .synthetic-banner {
      background: #1e293b; color: #f8fafc; font: 600 11px/1.4 system-ui, sans-serif;
      padding: 4px 12px; letter-spacing: 0.02em;
    }
    .synthetic-shell { flex: 1 1 auto; min-height: 0; display: flex; }
    .synthetic-sidebar {
      width: 180px; border-right: 1px solid #cbd5e1; padding: 10px; background: #f8fafc;
      display: flex; flex-direction: column; gap: 8px; font: 500 13px/1.4 system-ui, sans-serif;
    }
    .synthetic-nav-item {
      display: inline-flex; align-items: center; gap: 6px; padding: 6px 8px;
      border-radius: 6px; border: 1px solid #cbd5e1; background: #fff; cursor: pointer;
    }
    .synthetic-nav-dot {
      display: inline-block; width: 8px; height: 8px; border-radius: 9999px; background: #2563eb;
    }
    .synthetic-main { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
    #mount { flex: 1 1 auto; min-height: 0; }
  </style>
</head>
<body data-synthetic-harness="true">
  <div id="app">
    <div class="synthetic-banner">SYNTHETIC CONTROL UI TEST HARNESS (NOT REAL GATEWAY ADMISSION)</div>
    <div class="synthetic-shell">
      <aside class="synthetic-sidebar" data-testid="synthetic-sidebar">
        <div data-testid="sidebar-pinned-section"></div>
        <div data-testid="pages-unpinned-section"></div>
      </aside>
      <div class="synthetic-main">
        <div id="mount"></div>
      </div>
    </div>
  </div>
  <script type="module">
    const query = new URLSearchParams(window.location.search);
    if (query.get("denyIdb") === "1") {
      Object.defineProperty(window, "indexedDB", {
        configurable: true,
        get() {
          return {
            open() {
              const req = {};
              setTimeout(() => {
                Object.defineProperty(req, "error", {
                  value: new DOMException("Synthetic IndexedDB denied", "SecurityError"),
                });
                if (typeof req.onerror === "function") req.onerror(new Event("error"));
              }, 0);
              return req;
            },
          };
        },
      });
    }

    if (query.get("editorId")) {
      try {
        window.sessionStorage.setItem("openclaw-notebook:editor-id", query.get("editorId"));
      } catch {}
    }

    const exportsCaptured = [];
    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      if (blob instanceof Blob) {
        blob.text().then((text) => {
          exportsCaptured.push({ text, size: blob.size });
        });
      }
      return origCreateObjectURL(blob);
    };

    const listeners = new Set();
    let activeProfileId = query.get("profileId") || "";
    let connected = true;
    let navHistory = [];
    let registeredPage = null;
    let registeredNavItems = new Map();
    let pinnedNav = query.get("pinned") !== "0";
    let omitInvalidate = query.get("omitInvalidate") === "1";
    let invalidateCount = 0;
    let pinMutations = [];
    let mountedView = null;
    let viewAbort = new AbortController();
    let activationAbort = new AbortController();
    let activationDisposer = null;
    let syntheticHidden = false;

    Object.defineProperty(document, "hidden", {
      configurable: true,
      get() {
        return syntheticHidden;
      },
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get() {
        return syntheticHidden ? "hidden" : "visible";
      },
    });

    function renderSyntheticNavigation() {
      const pinnedSection = document.querySelector('[data-testid="sidebar-pinned-section"]');
      const unpinnedSection = document.querySelector('[data-testid="pages-unpinned-section"]');
      if (!pinnedSection || !unpinnedSection) return;
      pinnedSection.replaceChildren();
      unpinnedSection.replaceChildren();
      for (const item of registeredNavItems.values()) {
        const target = pinnedNav ? pinnedSection : unpinnedSection;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "synthetic-nav-item";
        btn.dataset.testid = pinnedNav ? "sidebar-pinned-notes" : "pages-unpinned-notes";
        const label = document.createElement("span");
        label.textContent = item.label;
        btn.append(label);
        if (item.attention && typeof item.attention.label === "string") {
          const dot = document.createElement("span");
          dot.className = "synthetic-nav-dot";
          dot.dataset.testid = "nav-attention-dot";
          dot.setAttribute("role", "img");
          dot.setAttribute("aria-label", item.attention.label);
          dot.title = item.attention.label;
          btn.append(dot);
        }
        target.append(btn);
      }
    }

    function makeSyntheticHost(callerSurface) {
      const ui = {
        registerPage(page) {
          registeredPage = page;
          return () => { registeredPage = null; };
        },
        registerNavigation(item) {
          if (registeredNavItems.has(item.id)) {
            throw new Error("Duplicate plugin UI contribution: " + item.id);
          }
          registeredNavItems.set(item.id, item);
          renderSyntheticNavigation();
          return () => {
            registeredNavItems.delete(item.id);
            renderSyntheticNavigation();
          };
        },
        pinNavigation(id) {
          pinMutations.push({ action: "pin", id });
          pinnedNav = true;
          renderSyntheticNavigation();
        },
        unpinNavigation(id) {
          pinMutations.push({ action: "unpin", id });
          pinnedNav = false;
          renderSyntheticNavigation();
        },
        isNavigationPinned() { return pinnedNav; },
        registerPanel() { return () => {}; },
        openPanel() {},
        registerAction() { return () => {}; },
        registerAccessory() { return () => {}; },
        registerWidget() { return () => {}; },
        registerInlineView() { return () => {}; },
        registerReplacement() { return () => {}; },
        selectReplacement() {},
      };
      if (!omitInvalidate) {
        ui.invalidate = () => {
          invalidateCount += 1;
          renderSyntheticNavigation();
        };
      }
      return {
        apiVersion: 1,
        pluginId: "openclaw-notebook",
        signal: activationAbort.signal,
        basePath: "",
        locale: "en",
        redact: (t) => t,
        get connection() {
          return {
            connected,
            canRead: true,
            canWrite: true,
            canGrant: false,
            canAdmin: false,
            assistantAgentId: null,
          };
        },
        async request(method, params = {}) {
          if (!connected) {
            throw new TypeError("Synthetic host offline");
          }
          const res = await fetch("/synthetic-rpc", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-synthetic-profile-id": activeProfileId,
              "x-synthetic-scopes": "operator.read,operator.write",
              "x-synthetic-caller-surface": callerSurface,
            },
            body: JSON.stringify({ method, params }),
          });
          const body = await res.json();
          if (!body.ok) {
            throw body.error;
          }
          return body.payload;
        },
        onEvent() { return () => {}; },
        subscribe(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        navigation: {
          openPage(target, opts) {
            navHistory.push({ target, opts });
            const url = new URL(window.location.href);
            if (target.params && target.params.tab) {
              url.searchParams.set("tab", target.params.tab);
              window.history.replaceState(null, "", url.toString());
            }
          },
          pageHref(target) {
            const tab = target.params?.tab ?? "private";
            return "/harness?tab=" + encodeURIComponent(tab);
          },
        },
        ui,
      };
    }

    let activationHost = makeSyntheticHost("activation");
    let pageHost = makeSyntheticHost("page");
    const mod = await import("/assets/index.js");
    const plugin = mod.default;

    async function activatePlugin() {
      activationAbort = new AbortController();
      activationHost = makeSyntheticHost("activation");
      pageHost = makeSyntheticHost("page");
      const maybeDispose = await plugin.activate(activationHost);
      activationDisposer = typeof maybeDispose === "function" ? maybeDispose : null;
    }

    function unmountPage() {
      if (mountedView?.dispose) mountedView.dispose();
      mountedView = null;
      viewAbort.abort();
      const mountEl = document.getElementById("mount");
      if (mountEl) mountEl.replaceChildren();
    }

    function mountPage(explicitTab) {
      unmountPage();
      const mountEl = document.getElementById("mount");
      if (!registeredPage || !mountEl) return;
      const currentTab = explicitTab ?? new URLSearchParams(window.location.search).get("tab");
      const props = currentTab ? { tab: currentTab } : {};
      viewAbort = new AbortController();
      mountedView = registeredPage.mount(mountEl, {
        host: pageHost,
        signal: viewAbort.signal,
        props,
        presented: true,
        mountDefault: () => () => {},
      });
    }

    await activatePlugin();
    if (query.get("view") !== "chat") {
      mountPage();
    } else {
      const mountEl = document.getElementById("mount");
      if (mountEl) {
        const chatDiv = document.createElement("div");
        chatDiv.dataset.testid = "synthetic-chat-view";
        chatDiv.textContent = "Chat workspace (Notes page closed)";
        mountEl.append(chatDiv);
      }
    }

    window.__SYNTHETIC_HOST__ = {
      isSynthetic: true,
      setConnected(next) {
        connected = next;
        for (const fn of listeners) fn();
      },
      setPresented(next) {
        mountedView?.update?.({
          host: pageHost,
          signal: viewAbort.signal,
          props: {},
          presented: next,
          mountDefault: () => () => {},
        });
      },
      setHidden(next) {
        syntheticHidden = Boolean(next);
        document.dispatchEvent(new Event("visibilitychange"));
      },
      triggerFocus() {
        window.dispatchEvent(new Event("focus"));
      },
      setPinned(next) {
        pinnedNav = Boolean(next);
        renderSyntheticNavigation();
      },
      openNotesPage(tab) {
        mountPage(tab);
      },
      closeNotesPage() {
        unmountPage();
      },
      retireActivation() {
        unmountPage();
        activationAbort.abort();
        if (activationDisposer) {
          activationDisposer();
          activationDisposer = null;
        }
        renderSyntheticNavigation();
      },
      async switchAccountWithReActivation(nextProfileId, opts = {}) {
        unmountPage();
        activationAbort.abort();
        if (activationDisposer) {
          activationDisposer();
          activationDisposer = null;
        }
        activeProfileId = nextProfileId;
        connected = true;
        await activatePlugin();
        if (opts.openNotes) {
          mountPage(opts.tab);
        }
      },
      getNavigationItem() {
        const item = registeredNavItems.get("notebook");
        return item ? structuredClone({ id: item.id, label: item.label, attention: item.attention ?? null }) : null;
      },
      getInvalidateCount() {
        return invalidateCount;
      },
      getPinMutations() {
        return [...pinMutations];
      },
      async switchAccount(nextProfileId) {
        if (mountedView?.dispose) mountedView.dispose();
        viewAbort.abort();
        activeProfileId = nextProfileId;
        connected = true;
        mountPage();
      },
      /**
       * Simulates a silent principal change across a disconnect/reconnect WITHOUT retiring/unmounting
       * the page view, proving the page verifies notebook.session.open before replaying pending edits.
       */
      reconnectAsAccountWithoutUnmount(nextProfileId) {
        activeProfileId = nextProfileId;
        connected = true;
        for (const fn of listeners) fn();
      },
      getExports() {
        return exportsCaptured;
      },
      getNavHistory() {
        return navHistory;
      },
    };
  </script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && reqUrl.pathname === "/harness") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(harnessHtml);
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/assets/index.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(bundleJs);
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/assets/index.css") {
      res.writeHead(200, { "content-type": "text/css; charset=utf-8" });
      res.end(bundleCss);
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/synthetic-rpc") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        void (async () => {
          try {
            const raw = Buffer.concat(chunks).toString("utf8");
            const parsed = JSON.parse(raw) as {
              method: string;
              params?: Record<string, unknown>;
            };
            const profileId = String(req.headers["x-synthetic-profile-id"] ?? "");
            const scopes = String(req.headers["x-synthetic-scopes"] ?? "")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            const rawSurface = String(req.headers["x-synthetic-caller-surface"] ?? "");
            const callerSurface: SyntheticRpcCallerSurface =
              rawSurface === "activation" || rawSurface === "page" ? rawSurface : "direct";
            const payload = await dispatchRpc(
              profileId,
              scopes,
              parsed.method,
              parsed.params ?? {},
              callerSurface,
            );
            res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: true, payload }));
          } catch (error) {
            const errShape =
              typeof error === "object" && error !== null && "code" in error
                ? error
                : {
                    code: "INTERNAL_ERROR",
                    message: error instanceof Error ? error.message : String(error),
                    retryable: false,
                  };
            res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, error: errShape }));
          }
        })();
      });
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    storeHost,
    get nowMs() {
      return serverState.nowMs;
    },
    set nowMs(value: number) {
      serverState.nowMs = value;
    },
    revokedProfiles,
    get rpcInterceptor() {
      return serverState.rpcInterceptor;
    },
    set rpcInterceptor(fn: SyntheticRpcInterceptor | undefined) {
      serverState.rpcInterceptor = fn;
    },
    rpcLog,
    callRpc<T = unknown>(
      profileId: string,
      method: string,
      params: Record<string, unknown> = {},
      scopes: readonly string[] = ["operator.read", "operator.write"],
    ): Promise<T> {
      return dispatchRpc(profileId, scopes, method, params) as Promise<T>;
    },
    pageUrl({ profileId, tab, editorId, denyIdb, view, pinned, omitInvalidate }) {
      const url = new URL("/harness", baseUrl);
      url.searchParams.set("profileId", profileId);
      if (tab) url.searchParams.set("tab", tab);
      if (editorId) url.searchParams.set("editorId", editorId);
      if (denyIdb) url.searchParams.set("denyIdb", "1");
      if (view) url.searchParams.set("view", view);
      if (pinned === false) url.searchParams.set("pinned", "0");
      if (omitInvalidate) url.searchParams.set("omitInvalidate", "1");
      return url.toString();
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
