import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { resolveTeamWorkerEntryUrl } from "../src/server/team-worker.js";
import {
  INITIAL_NOTEBOOK_EPOCH,
  NOTEBOOK_PLUGIN_ID,
  NOTEBOOK_RPC_METHODS,
  TEAM_TEXT_ROOT_NAME,
  sha256BytesHex,
} from "../src/shared/protocol.js";
import { TEST_ALEX_PROFILE_ID, TEST_MORGAN_PROFILE_ID } from "./helpers/team-fixtures.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CANONICAL_ALEX_UUID = TEST_ALEX_PROFILE_ID;
const CANONICAL_MORGAN_UUID = TEST_MORGAN_PROFILE_ID;

function resolveOpenClawHostRoot(): string | undefined {
  const candidates = [
    process.env.OPENCLAW_SDK_ROOT,
    path.join(REPO_ROOT, "node_modules", "openclaw"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);

  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "dist", "plugin-sdk", "plugin-entry.js"))) {
      return fs.realpathSync(candidate);
    }
  }
  return undefined;
}

type PackReceipt = {
  path: string;
  sha256: string;
  pluginId: string;
  bytes: number;
  files: string[];
  activation: {
    action: string;
    path: string;
    sha256: string;
  };
};

type SubprocessRuntimeReport = {
  pluginId: string;
  registeredMethods: Array<{
    method: string;
    scope: string | undefined;
    profileAccess: string | undefined;
    hasShareKey: boolean;
    hasShareMaxAgeMs: boolean;
  }>;
  disallowedSurfaceCalls: string[];
  unauthErrorCode: string;
  nonMemberTeamErrorCode: string;
  gatewayOwnerTeamErrorCode: string;
  alexSessionAuthorized: boolean;
  alexSessionDisplayName: string | undefined;
  privateSavedRevision: number;
  privateFetchedText: string;
  storeAdmissionChecks: number;
  storeNamespaces: string[];
  teamPushStatus: string;
  teamPushRevision: number;
  morganExportText: string;
  workerPathExistsInsideArtifact: boolean;
};

describe("native artifact packaging, worker resource resolution, and auth surface", () => {
  let tempRoot: string;
  let archivePath: string;
  let extractedRoot: string;
  let receipt: PackReceipt;

  beforeAll(async () => {
    // Ensure prebuilt Control UI assets exist even if `npm test` runs before `npm run build`.
    if (!fs.existsSync(path.join(REPO_ROOT, "dist", "openclaw.plugin.json"))) {
      execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "build-control-ui.mjs")], {
        cwd: REPO_ROOT,
        stdio: "pipe",
      });
    }

    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "notebook-native-artifact-test-"));
    archivePath = path.join(tempRoot, "openclaw-notebook-test.tgz");
    extractedRoot = path.join(tempRoot, "extracted");
    await fsp.mkdir(extractedRoot, { recursive: true });

    const stdout = execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "scripts", "pack-artifact.mjs"),
        "--root",
        REPO_ROOT,
        "--out",
        archivePath,
        "--json",
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    receipt = JSON.parse(stdout) as PackReceipt;

    execFileSync("tar", ["-xzf", archivePath, "-C", extractedRoot], { stdio: "pipe" });
  });

  afterAll(async () => {
    if (tempRoot) {
      await fsp.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("resolves the module-relative Team CRDT worker entry in source/workspace mode", () => {
    const resolved = resolveTeamWorkerEntryUrl();
    const resolvedPath = fileURLToPath(resolved);
    expect(fs.existsSync(resolvedPath)).toBe(true);
    expect(resolvedPath).toMatch(/team-worker-entry\.(?:js|ts)$/);
  });

  it("refuses to overwrite an existing artifact output path", () => {
    expect(() =>
      execFileSync(
        process.execPath,
        [
          path.join(REPO_ROOT, "scripts", "pack-artifact.mjs"),
          "--root",
          REPO_ROOT,
          "--out",
          archivePath,
          "--json",
        ],
        { cwd: REPO_ROOT, stdio: "pipe" },
      ),
    ).toThrow();
  });

  it("produces a deterministic self-contained tarball satisfying plugin_activate_artifact checks", () => {
    const rawArchive = fs.readFileSync(archivePath);
    const actualSha256 = createHash("sha256").update(rawArchive).digest("hex");

    expect(receipt.path).toBe(archivePath);
    expect(receipt.pluginId).toBe(NOTEBOOK_PLUGIN_ID);
    expect(receipt.sha256).toBe(actualSha256);
    expect(receipt.bytes).toBe(rawArchive.byteLength);
    expect(receipt.bytes).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(receipt.activation).toEqual({
      action: "plugin_activate_artifact",
      path: archivePath,
      sha256: actualSha256,
    });

    const tarEntries = execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter((entry) => !entry.endsWith("/"));

    expect(tarEntries.length).toBe(9);
    expect(tarEntries).toContain("package/package.json");
    expect(tarEntries).toContain("package/openclaw.plugin.json");
    expect(tarEntries).toContain("package/README.md");
    expect(tarEntries).toContain("package/LICENSE");
    expect(tarEntries).toContain("package/THIRD_PARTY_NOTICES.md");
    expect(tarEntries).toContain("package/dist/index.js");
    expect(tarEntries).toContain("package/dist/server/team-worker-entry.js");
    expect(tarEntries.some((entry) => /^package\/dist\/control-ui\/[0-9a-f]{64}\/index\.js$/.test(entry))).toBe(true);
    expect(tarEntries.some((entry) => /^package\/dist\/control-ui\/[0-9a-f]{64}\/index\.css$/.test(entry))).toBe(true);
    expect(tarEntries.some((entry) => entry.includes("node_modules"))).toBe(false);
    expect(tarEntries.some((entry) => entry.startsWith("package/src/"))).toBe(false);
    expect(tarEntries.some((entry) => entry.startsWith("package/tests/"))).toBe(false);
    expect(tarEntries.some((entry) => entry.startsWith("package/docs/"))).toBe(false);

    const pkgDir = path.join(extractedRoot, "package");
    const artifactPkg = JSON.parse(
      fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(artifactPkg.dependencies).toBeUndefined();
    expect(artifactPkg.optionalDependencies).toBeUndefined();
    expect(artifactPkg.devDependencies).toBeUndefined();
    expect(artifactPkg.scripts).toBeUndefined();
    expect(artifactPkg.license).toBe("MIT");
    expect(artifactPkg.repository).toEqual({
      type: "git",
      url: "https://github.com/service-cyber/openclaw-notebook.git",
    });
    expect(artifactPkg.peerDependencies).toEqual({ openclaw: ">=2026.12.3" });
    expect(fs.existsSync(path.join(pkgDir, "node_modules"))).toBe(false);

    const openclawMeta = artifactPkg.openclaw as Record<string, unknown>;
    expect(openclawMeta.extensions).toEqual(["./dist/index.js"]);
    expect(openclawMeta.compat).toEqual({
      pluginApi: ">=2026.12.3",
      minGatewayVersion: "2026.12.3",
    });
    expect(openclawMeta.controlUi).toBeUndefined();
    expect(openclawMeta.runtimeExtensions).toBeUndefined();

    const artifactManifest = JSON.parse(
      fs.readFileSync(path.join(pkgDir, "openclaw.plugin.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(artifactManifest.id).toBe(NOTEBOOK_PLUGIN_ID);
    expect(artifactManifest.uiCapabilities).toEqual(["page", "navigation"]);
    expect(artifactManifest.activation).toEqual({ onStartup: true });

    const configSchema = artifactManifest.configSchema as {
      properties?: { teamMembers?: unknown };
    };
    expect(configSchema.properties?.teamMembers).toBeDefined();

    const controlUi = artifactManifest.controlUi as { entry: string; styles?: string[] };
    expect(controlUi.entry).toMatch(/^dist\/control-ui\/[0-9a-f]{64}\/index\.js$/);
    expect(fs.existsSync(path.join(pkgDir, controlUi.entry))).toBe(true);
    expect(controlUi.styles?.[0]).toMatch(/^dist\/control-ui\/[0-9a-f]{64}\/index\.css$/);
    expect(fs.existsSync(path.join(pkgDir, controlUi.styles![0]!))).toBe(true);

    // Confirm bundled files stay under OpenClaw's 1 MiB code-scanner single-file limit.
    expect(fs.statSync(path.join(pkgDir, "dist", "index.js")).size).toBeLessThan(1024 * 1024);
    expect(
      fs.statSync(path.join(pkgDir, "dist", "server", "team-worker-entry.js")).size,
    ).toBeLessThan(1024 * 1024);
  });

  it("passes OpenClaw plugins lint on the extracted standalone artifact", () => {
    const hostRoot = resolveOpenClawHostRoot();
    if (!hostRoot) {
      return;
    }
    const cliEntry = path.join(hostRoot, "openclaw.mjs");
    if (!fs.existsSync(cliEntry)) {
      return;
    }

    const pkgDir = path.join(extractedRoot, "package");
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv.VITEST;
    delete cleanEnv.VITEST_WORKER_ID;
    delete cleanEnv.VITEST_POOL_ID;
    const lintStdout = execFileSync(
      process.execPath,
      [cliEntry, "plugins", "lint", "--root", pkgDir, "--json"],
      { encoding: "utf8", env: cleanEnv },
    );
    const parsed = JSON.parse(lintStdout) as {
      complete: boolean;
      warnings: unknown[];
    };
    expect(parsed.complete).toBe(true);
    expect(parsed.warnings).toEqual([]);
  });

  it("executes unpacked dist/index.js and module-relative dist/server/team-worker-entry.js with zero bundled third-party node_modules", async () => {
    const hostRoot = resolveOpenClawHostRoot();
    expect(hostRoot).toBeDefined();

    // Prepare a fresh isolated directory outside the repo containing ONLY the extracted artifact
    // and a host-style `node_modules/openclaw` peer link (no yjs/lib0/codemirror in node_modules).
    const runtimeRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "notebook-isolated-runtime-"));
    try {
      execFileSync("tar", ["-xzf", archivePath, "-C", runtimeRoot], { stdio: "pipe" });
      const pkgDir = path.join(runtimeRoot, "package");
      await fsp.mkdir(path.join(pkgDir, "node_modules"), { recursive: true });
      await fsp.symlink(hostRoot!, path.join(pkgDir, "node_modules", "openclaw"), "dir");

      // Generate a real Yjs update in the parent test so the isolated runtime has zero yjs in node_modules.
      const doc = new Y.Doc({ gc: true });
      let updateBytes: Uint8Array | undefined;
      doc.once("update", (update: Uint8Array) => {
        updateBytes = new Uint8Array(update);
      });
      doc.transact(() => {
        doc.getText(TEAM_TEXT_ROOT_NAME).insert(0, "Packaged worker roundtrip OK");
      });
      const clientId = doc.clientID;
      doc.destroy();
      const rawUpdate = updateBytes!;
      const updateBase64 = Buffer.from(rawUpdate).toString("base64");
      const updateSha256 = sha256BytesHex(rawUpdate);

      const runnerScript = path.join(runtimeRoot, "verify-unpacked.mjs");
      await fsp.writeFile(
        runnerScript,
        `
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const input = JSON.parse(process.argv[2]);
const pkgDir = input.pkgDir;
const mod = await import(pathToFileURL(path.join(pkgDir, "dist", "index.js")).href);
const entry = mod.default;

const disallowedSurfaceCalls = [];
const registered = new Map();
const registeredMethods = [];
const namespaces = new Map();
const storeNamespaces = new Set();
let storeAdmissionChecks = 0;
let clock = 1700000000000;

function getNsMap(namespace) {
  let map = namespaces.get(namespace);
  if (!map) {
    map = new Map();
    namespaces.set(namespace, map);
  }
  return map;
}

function makeCmp(namespace, key, row) {
  const hash = createHash("sha256")
    .update(namespace)
    .update("\\0")
    .update(key)
    .update("\\0")
    .update(row ? row.createdAt + ":" + row.rawJson : "<absent>")
    .digest("hex");
  return "cmp:" + namespace + ":" + key + ":" + hash;
}

function makeStore(namespace, authority, isRetained) {
  storeNamespaces.add(namespace);
  const storageNs = isRetained ? "@retained." + namespace : namespace;
  const assertLive = (extra) => {
    if (authority?.assertCurrent) {
      storeAdmissionChecks += 1;
      authority.assertCurrent();
    }
    if (extra) {
      extra();
    }
  };
  const observeNow = (key) => {
    const row = getNsMap(namespace).get(key);
    return {
      value: row ? JSON.parse(row.rawJson) : undefined,
      comparison: makeCmp(storageNs, key, row),
    };
  };
  return {
    async observe(key) {
      assertLive();
      const obs = observeNow(key);
      assertLive();
      return obs;
    },
    async compareAndApply(key, comparison, intent, opts) {
      assertLive();
      const map = getNsMap(namespace);
      const currentRow = map.get(key);
      if (makeCmp(storageNs, key, currentRow) !== comparison) {
        return { status: "conflict", current: observeNow(key) };
      }
      if (opts?.conditions) {
        for (const cond of opts.conditions) {
          if (!cond.comparison.startsWith("cmp:" + cond.namespace + ":" + cond.key + ":")) {
            const err = new Error("Plugin state condition belongs to another database, namespace or key.");
            err.code = "PLUGIN_STATE_INVALID_INPUT";
            throw err;
          }
          const condRow = getNsMap(cond.namespace).get(cond.key);
          if (makeCmp(cond.namespace, cond.key, condRow) !== cond.comparison) {
            return { status: "conflict", current: observeNow(key) };
          }
        }
      }
      if (intent.action === "keep") return { status: "unchanged" };
      if (intent.operation === "delete" && intent.action === "delete") {
        if (!currentRow) return { status: "unchanged" };
        map.delete(key);
        return { status: "applied" };
      }
      clock += 1;
      map.set(key, { rawJson: JSON.stringify(intent.value), createdAt: clock });
      return { status: "applied" };
    },
    async register(key, value, opts) {
      assertLive(opts?.assertCurrent);
      clock += 1;
      getNsMap(namespace).set(key, { rawJson: JSON.stringify(value), createdAt: clock });
    },
    async registerIfAbsent(key, value) {
      assertLive();
      const map = getNsMap(namespace);
      if (map.has(key)) return false;
      clock += 1;
      map.set(key, { rawJson: JSON.stringify(value), createdAt: clock });
      return true;
    },
    async lookup(key) {
      assertLive();
      const row = getNsMap(namespace).get(key);
      assertLive();
      return row ? JSON.parse(row.rawJson) : undefined;
    },
    async lookupMany(keys) {
      assertLive();
      const map = getNsMap(namespace);
      const out = keys.map((k) => {
        const row = map.get(k);
        return { ok: true, value: row ? JSON.parse(row.rawJson) : undefined };
      });
      assertLive();
      return out;
    },
    async delete(key, opts) {
      assertLive(opts?.assertCurrent);
      return getNsMap(namespace).delete(key);
    },
    async entriesInKeyRange(range) {
      assertLive();
      const map = getNsMap(namespace);
      const keys = [...map.keys()]
        .filter((k) => k >= range.keyStartInclusive && k < range.keyEndExclusive)
        .sort();
      if (range.order === "desc") keys.reverse();
      const out = keys.slice(0, range.limit).map((k) => {
        const row = map.get(k);
        return { key: k, value: JSON.parse(row.rawJson), createdAt: row.createdAt };
      });
      assertLive();
      return out;
    },
  };
}

const api = {
  id: "openclaw-notebook",
  name: "OpenClaw Notebook",
  pluginConfig: {
    teamMembers: [
      { profileId: input.alexId, displayName: "Alex", color: "#2563EB" },
      { profileId: input.morganId, displayName: "Morgan", color: "#059669" },
    ],
  },
  runtime: {
    state: {
      openKeyedStoreV2(opts, authority) {
        if (opts.retention === "retained") {
          return makeStore(opts.namespace, authority, true);
        }
        if (
          (opts.retention === undefined || opts.retention === "bounded") &&
          opts.overflowPolicy === "reject-new" &&
          Number.isInteger(opts.maxEntries) &&
          opts.maxEntries >= 1 &&
          opts.defaultTtlMs === undefined
        ) {
          return makeStore(opts.namespace, authority, false);
        }
        throw new Error("Expected retained or bounded reject-new store");
      },
    },
  },
  registerGatewayMethod(method, handler, options) {
    registered.set(method, handler);
    registeredMethods.push({
      method,
      scope: options?.scope,
      profileAccess: options?.profileAccess,
      hasShareKey: Boolean(options && "shareKey" in options),
      hasShareMaxAgeMs: Boolean(options && "shareMaxAgeMs" in options),
    });
  },
  registerTool() { disallowedSurfaceCalls.push("registerTool"); },
  registerHook() { disallowedSurfaceCalls.push("registerHook"); },
  registerService() { disallowedSurfaceCalls.push("registerService"); },
  registerHttpRoute() { disallowedSurfaceCalls.push("registerHttpRoute"); },
  registerCommand() { disallowedSurfaceCalls.push("registerCommand"); },
  session: {
    controls: {
      registerSessionAction() { disallowedSurfaceCalls.push("registerSessionAction"); },
    },
  },
};

let currentAuthority = undefined;
mod.registerNotebookPlugin(api, {
  getAuthority: () => currentAuthority,
});

// Also check default entry.register works without introducing disallowed surfaces.
const defaultRegistered = [];
entry.register({
  ...api,
  registerGatewayMethod(method) { defaultRegistered.push(method); },
});
if (defaultRegistered.length !== input.expectedMethodCount) {
  throw new Error("Default entry.register did not register all " + input.expectedMethodCount + " RPC methods (got " + defaultRegistered.length + ")");
}

async function callRpc(profileId, scopes, method, params = {}) {
  const handler = registered.get(method);
  if (!handler) throw new Error("Missing handler: " + method);
  currentAuthority = profileId === null ? undefined : {
    personProfileId: profileId,
    scopes,
    assertCurrent() {},
    async revalidate() {},
  };
  let response;
  try {
    await handler({
      req: { type: "req", id: "r1", method, params },
      params,
      client: null,
      isWebchatConnect: () => false,
      respond(ok, payload, error) {
        response = { ok, payload, error };
      },
      context: {},
    });
  } finally {
    currentAuthority = undefined;
  }
  return response;
}

const unauth = await callRpc(null, [], "notebook.session.open", {});
const nonMemberTeam = await callRpc("00000000-0000-4000-8000-000000000099", ["operator.read"], "notebook.team.open", {});
const gatewayOwnerTeam = await callRpc("gateway-owner", ["operator.read"], "notebook.team.open", {});
const alexSession = await callRpc(input.alexId, ["operator.read"], "notebook.session.open", {});

const privateText = "Private note check";
const privateSave = await callRpc(input.alexId, ["operator.write"], "notebook.private.save", {
  epoch: input.epoch,
  baseRevision: 0,
  textEncoding: "utf8-base64",
  textBase64: Buffer.from(privateText, "utf8").toString("base64"),
  contentHash: createHash("sha256").update(privateText, "utf8").digest("hex"),
  operationId: "priv-op-1",
  editorId: "alex-priv-ed-1",
  editorSeq: 1,
});
if (!privateSave.ok) {
  throw new Error("Private save failed: " + JSON.stringify(privateSave.error));
}
const privateGet = await callRpc(input.alexId, ["operator.read"], "notebook.private.get", {});
if (!privateGet.ok) {
  throw new Error("Private get failed: " + JSON.stringify(privateGet.error));
}

await callRpc(input.alexId, ["operator.read"], "notebook.team.open", {});
const teamPush = await callRpc(input.alexId, ["operator.write"], "notebook.team.push", {
  epoch: input.epoch,
  operationId: "team-op-1",
  editorId: "alex-ed-1",
  editorSeq: 1,
  clientId: input.clientId,
  updateBase64: input.updateBase64,
  updateSha256: input.updateSha256,
});
if (!teamPush.ok) {
  throw new Error("Team push failed: " + JSON.stringify(teamPush.error));
}

const morganExport = await callRpc(input.morganId, ["operator.read"], "notebook.team.export", {});
if (!morganExport.ok) {
  throw new Error("Morgan export failed: " + JSON.stringify(morganExport.error));
}

const report = {
  pluginId: entry.id,
  registeredMethods,
  disallowedSurfaceCalls,
  unauthErrorCode: unauth.error?.code ?? "NONE",
  nonMemberTeamErrorCode: nonMemberTeam.error?.code ?? "NONE",
  gatewayOwnerTeamErrorCode: gatewayOwnerTeam.error?.code ?? "NONE",
  alexSessionAuthorized: Boolean(alexSession.ok && alexSession.payload?.team?.authorized),
  alexSessionDisplayName: alexSession.payload?.team?.displayName,
  privateSavedRevision: privateSave.payload?.receipt?.revision ?? -1,
  privateFetchedText: Buffer.from(privateGet.payload?.textBase64 ?? "", "base64").toString("utf8"),
  storeAdmissionChecks,
  storeNamespaces: [...storeNamespaces],
  teamPushStatus: teamPush.payload?.status ?? "FAILED",
  teamPushRevision: teamPush.payload?.receipt?.revision ?? -1,
  morganExportText: Buffer.from(morganExport.payload?.textBase64 ?? "", "base64").toString("utf8"),
  workerPathExistsInsideArtifact: fs.existsSync(path.join(pkgDir, "dist", "server", "team-worker-entry.js")),
};

process.stdout.write(JSON.stringify(report));
process.exit(0);
`,
        "utf8",
      );

      const runnerOutput = execFileSync(
        process.execPath,
        [
          runnerScript,
          JSON.stringify({
            pkgDir,
            expectedMethodCount: Object.values(NOTEBOOK_RPC_METHODS).length,
            alexId: CANONICAL_ALEX_UUID,
            morganId: CANONICAL_MORGAN_UUID,
            epoch: INITIAL_NOTEBOOK_EPOCH,
            clientId,
            updateBase64,
            updateSha256,
          }),
        ],
        { cwd: runtimeRoot, encoding: "utf8", timeout: 20_000 },
      );

      const report = JSON.parse(runnerOutput) as SubprocessRuntimeReport;

      expect(report.pluginId).toBe(NOTEBOOK_PLUGIN_ID);
      expect(report.disallowedSurfaceCalls).toEqual([]);
      expect(report.registeredMethods.length).toBe(Object.values(NOTEBOOK_RPC_METHODS).length);
      expect(report.registeredMethods.map((m) => m.method).sort()).toEqual(
        Object.values(NOTEBOOK_RPC_METHODS).sort(),
      );
      for (const method of report.registeredMethods) {
        expect(method.profileAccess).toBe("required");
        expect(method.scope === "operator.read" || method.scope === "operator.write").toBe(true);
        expect(method.hasShareKey).toBe(false);
        expect(method.hasShareMaxAgeMs).toBe(false);
      }

      expect(report.unauthErrorCode).toBe("UNAUTHORIZED");
      expect(report.nonMemberTeamErrorCode).toBe("FORBIDDEN");
      expect(report.gatewayOwnerTeamErrorCode).toBe("FORBIDDEN");
      expect(report.alexSessionAuthorized).toBe(true);
      expect(report.alexSessionDisplayName).toBe("Alex");
      expect(report.privateSavedRevision).toBe(1);
      expect(report.privateFetchedText).toBe("Private note check");
      expect(report.storeNamespaces.sort()).toEqual([
        "notebook-chunks",
        "notebook-manifests",
        "notebook-page-indexes",
      ]);
      expect(report.storeAdmissionChecks).toBeGreaterThan(0);
      expect(report.workerPathExistsInsideArtifact).toBe(true);
      expect(report.teamPushStatus).toBe("committed");
      expect(report.teamPushRevision).toBe(1);
      expect(report.morganExportText).toBe("Packaged worker roundtrip OK");
    } finally {
      await fsp.rm(runtimeRoot, { recursive: true, force: true });
    }
  });
});
