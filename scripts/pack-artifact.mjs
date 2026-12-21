import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;
const MAX_BACKEND_FILE_BYTES = 1024 * 1024;
const MAX_UI_ASSET_BYTES = 4 * 1024 * 1024;
const MAX_UI_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_DOC_FILE_BYTES = 512 * 1024;
const REQUIRED_PUBLIC_FILES = ["README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"];

function isHostExternalImport(specifier) {
  return isBuiltin(specifier) || specifier === "openclaw" || specifier.startsWith("openclaw/");
}

function assertRelativeInsideRoot(rootDir, relativePath, label) {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new Error(`${label} must be a non-empty relative path`);
  }
  const normalized = relativePath.replace(/^\.\//u, "");
  const resolved = path.resolve(rootDir, normalized);
  const rel = path.relative(rootDir, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`${label} escapes package root: ${relativePath}`);
  }
  return { normalized: rel.split(path.sep).join("/"), resolved };
}

function readJsonFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} not found: ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must contain a JSON object: ${filePath}`);
  }
  return parsed;
}

async function bundleNodeEntry({ rootDir, entryFile, allowOpenClawExternals, label }) {
  const result = await build({
    absWorkingDir: rootDir,
    entryPoints: [entryFile],
    bundle: true,
    format: "esm",
    platform: "node",
    target: ["node22"],
    splitting: false,
    sourcemap: false,
    minifySyntax: true,
    write: false,
    metafile: true,
    external: allowOpenClawExternals ? ["openclaw", "openclaw/*"] : [],
    logLevel: "silent",
  });

  if (result.outputFiles.length !== 1 || !result.outputFiles[0]) {
    throw new Error(`${label} bundle must emit exactly one JavaScript file`);
  }

  const outputFile = result.outputFiles[0];
  const outputs = Object.values(result.metafile.outputs);
  for (const output of outputs) {
    for (const imp of output.imports) {
      if (!imp.external) {
        continue;
      }
      const allowed = allowOpenClawExternals ? isHostExternalImport(imp.path) : isBuiltin(imp.path);
      if (!allowed) {
        throw new Error(
          `${label} contains unbundled external import "${imp.path}"; artifact must be self-contained`,
        );
      }
    }
  }

  const contents = Buffer.from(outputFile.contents);
  if (contents.byteLength > MAX_BACKEND_FILE_BYTES) {
    throw new Error(
      `${label} bundle (${contents.byteLength} B) exceeds ${MAX_BACKEND_FILE_BYTES} B limit`,
    );
  }
  return contents;
}

function writeStagedFile(stagePkgDir, relPosixPath, data) {
  const targetPath = path.join(stagePkgDir, ...relPosixPath.split("/"));
  const parentDir = path.dirname(targetPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o755 });
  fs.writeFileSync(targetPath, data, { mode: 0o644 });
  fs.chmodSync(targetPath, 0o644);
}

function normalizeStagePermissions(dirPath) {
  fs.chmodSync(dirPath, 0o755);
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      normalizeStagePermissions(fullPath);
    } else if (entry.isFile()) {
      fs.chmodSync(fullPath, 0o644);
    } else {
      throw new Error(`Refusing to pack non-regular entry: ${fullPath}`);
    }
  }
}

export async function packNotebookArtifact(options = {}) {
  const rootDir = fs.realpathSync(path.resolve(options.root ?? process.cwd()));
  const rootPkg = readJsonFile(path.join(rootDir, "package.json"), "package.json");
  const rootManifest = readJsonFile(
    path.join(rootDir, "openclaw.plugin.json"),
    "openclaw.plugin.json",
  );
  const generatedUiManifest = readJsonFile(
    path.join(rootDir, "dist", "openclaw.plugin.json"),
    "dist/openclaw.plugin.json (run `npm run build` first)",
  );

  const pluginId = typeof rootManifest.id === "string" ? rootManifest.id.trim() : "";
  if (!pluginId) {
    throw new Error("openclaw.plugin.json must declare a non-empty plugin id");
  }

  const controlUi = generatedUiManifest.controlUi;
  if (!controlUi || typeof controlUi !== "object" || typeof controlUi.entry !== "string") {
    throw new Error(
      "dist/openclaw.plugin.json must declare controlUi.entry (run `npm run build` first)",
    );
  }

  const outPath = path.resolve(options.out ?? path.join(rootDir, `${pluginId}.tgz`));
  if (!/\.(?:tgz|tar\.gz)$/u.test(outPath)) {
    throw new Error("Plugin artifact output path must end in .tgz or .tar.gz");
  }
  if (fs.existsSync(outPath)) {
    throw new Error(`Refusing to overwrite existing output file: ${outPath}`);
  }

  // Validate and collect prebuilt Control UI assets.
  const entryAsset = assertRelativeInsideRoot(rootDir, controlUi.entry, "controlUi.entry");
  const styleAssets = Array.isArray(controlUi.styles)
    ? controlUi.styles.map((stylePath, idx) =>
        assertRelativeInsideRoot(rootDir, stylePath, `controlUi.styles[${idx}]`),
      )
    : [];

  const uiFiles = [entryAsset, ...styleAssets].map((asset) => {
    const stat = fs.lstatSync(asset.resolved);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) {
      throw new Error(`Control UI asset must be a plain regular file: ${asset.normalized}`);
    }
    const body = fs.readFileSync(asset.resolved);
    if (body.byteLength > MAX_UI_ASSET_BYTES) {
      throw new Error(
        `Control UI asset ${asset.normalized} (${body.byteLength} B) exceeds ${MAX_UI_ASSET_BYTES} B limit`,
      );
    }
    return { relPath: asset.normalized, body };
  });
  const totalUiBytes = uiFiles.reduce((sum, item) => sum + item.body.byteLength, 0);
  if (totalUiBytes > MAX_UI_TOTAL_BYTES) {
    throw new Error(`Control UI assets (${totalUiBytes} B) exceed ${MAX_UI_TOTAL_BYTES} B limit`);
  }

  // Validate and collect required public documentation, license, and third-party notice files.
  const publicFiles = REQUIRED_PUBLIC_FILES.map((relPath) => {
    const asset = assertRelativeInsideRoot(rootDir, relPath, relPath);
    if (!fs.existsSync(asset.resolved)) {
      throw new Error(`Required artifact file not found: ${asset.normalized}`);
    }
    const stat = fs.lstatSync(asset.resolved);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) {
      throw new Error(`Artifact file must be a plain regular file: ${asset.normalized}`);
    }
    const body = fs.readFileSync(asset.resolved);
    if (body.byteLength === 0 || body.byteLength > MAX_DOC_FILE_BYTES) {
      throw new Error(
        `Artifact file ${asset.normalized} (${body.byteLength} B) must be between 1 and ${MAX_DOC_FILE_BYTES} B`,
      );
    }
    return { relPath: asset.normalized, body };
  });

  // Bundle backend entry and module-relative Team CRDT worker entry self-contained.
  const indexEntryPath = path.join(rootDir, "src", "index.ts");
  const workerEntryPath = path.join(rootDir, "src", "server", "team-worker-entry.ts");
  const [bundledIndex, bundledWorker] = await Promise.all([
    bundleNodeEntry({
      rootDir,
      entryFile: indexEntryPath,
      allowOpenClawExternals: true,
      label: "Backend entry (dist/index.js)",
    }),
    bundleNodeEntry({
      rootDir,
      entryFile: workerEntryPath,
      allowOpenClawExternals: false,
      label: "Team CRDT worker entry (dist/server/team-worker-entry.js)",
    }),
  ]);

  const rawOpenClawMeta =
    rootPkg.openclaw && typeof rootPkg.openclaw === "object" ? rootPkg.openclaw : {};
  const {
    controlUi: _omitControlUi,
    runtimeExtensions: _omitRuntimeExtensions,
    runtimeSetupEntry: _omitRuntimeSetupEntry,
    ...restOpenClawMeta
  } = rawOpenClawMeta;

  const artifactPackageJson = {
    name: rootPkg.name,
    version: rootPkg.version,
    type: "module",
    ...(typeof rootPkg.description === "string" ? { description: rootPkg.description } : {}),
    ...(typeof rootPkg.license === "string" ? { license: rootPkg.license } : {}),
    ...(rootPkg.repository !== undefined ? { repository: rootPkg.repository } : {}),
    ...(typeof rootPkg.homepage === "string" ? { homepage: rootPkg.homepage } : {}),
    ...(rootPkg.bugs !== undefined ? { bugs: rootPkg.bugs } : {}),
    ...(rootPkg.engines !== undefined ? { engines: rootPkg.engines } : {}),
    ...(rootPkg.peerDependencies &&
    typeof rootPkg.peerDependencies === "object" &&
    typeof rootPkg.peerDependencies.openclaw === "string"
      ? { peerDependencies: { openclaw: rootPkg.peerDependencies.openclaw } }
      : {}),
    openclaw: {
      ...restOpenClawMeta,
      extensions: ["./dist/index.js"],
    },
  };

  const artifactPluginManifest = {
    ...rootManifest,
    ...(typeof rootPkg.version === "string" ? { version: rootPkg.version } : {}),
    controlUi: {
      entry: entryAsset.normalized,
      ...(styleAssets.length > 0 ? { styles: styleAssets.map((item) => item.normalized) } : {}),
    },
  };

  const stageRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "openclaw-notebook-artifact-"));
  try {
    const stagePkgDir = path.join(stageRoot, "package");
    fs.mkdirSync(stagePkgDir, { recursive: true, mode: 0o755 });

    writeStagedFile(stagePkgDir, "package.json", `${JSON.stringify(artifactPackageJson, null, 2)}\n`);
    writeStagedFile(
      stagePkgDir,
      "openclaw.plugin.json",
      `${JSON.stringify(artifactPluginManifest, null, 2)}\n`,
    );
    writeStagedFile(stagePkgDir, "dist/index.js", bundledIndex);
    writeStagedFile(stagePkgDir, "dist/server/team-worker-entry.js", bundledWorker);
    for (const uiFile of uiFiles) {
      writeStagedFile(stagePkgDir, uiFile.relPath, uiFile.body);
    }
    for (const publicFile of publicFiles) {
      writeStagedFile(stagePkgDir, publicFile.relPath, publicFile.body);
    }

    normalizeStagePermissions(stagePkgDir);

    const stagedTarPath = path.join(stageRoot, "plugin.tgz");
    execFileSync(
      "tar",
      [
        "--format=ustar",
        "--sort=name",
        "--mtime=@0",
        "--owner=0",
        "--group=0",
        "--numeric-owner",
        "-czf",
        stagedTarPath,
        "-C",
        stageRoot,
        "package",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const archiveBytes = await fsp.readFile(stagedTarPath);
    if (archiveBytes.byteLength > MAX_ARTIFACT_BYTES) {
      throw new Error(
        `Plugin artifact (${archiveBytes.byteLength} B) exceeds ${MAX_ARTIFACT_BYTES} B limit`,
      );
    }

    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    const handle = await fsp.open(outPath, "wx", 0o600);
    try {
      await handle.writeFile(archiveBytes);
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => undefined);
      await fsp.unlink(outPath).catch(() => undefined);
      throw error;
    }

    const sha256 = createHash("sha256").update(archiveBytes).digest("hex");
    return {
      path: outPath,
      sha256,
      pluginId,
      bytes: archiveBytes.byteLength,
      files: [
        "package/package.json",
        "package/openclaw.plugin.json",
        ...publicFiles.map((item) => `package/${item.relPath}`),
        "package/dist/index.js",
        "package/dist/server/team-worker-entry.js",
        ...uiFiles.map((item) => `package/${item.relPath}`),
      ],
      activation: {
        action: "plugin_activate_artifact",
        path: outPath,
        sha256,
      },
    };
  } finally {
    await fsp.rm(stageRoot, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  let root;
  let out;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--root") {
      const value = argv[i + 1];
      if (!value) {
        throw new Error("--root requires a directory path");
      }
      root = value;
      i += 1;
    } else if (arg === "--out") {
      const value = argv[i + 1];
      if (!value) {
        throw new Error("--out requires a file path");
      }
      out = value;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { root, out, json };
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    const receipt = await packNotebookArtifact(parsed);
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Packed ${receipt.pluginId}: ${receipt.path}\nSHA256: ${receipt.sha256}\nBytes: ${receipt.bytes}\nUse plugin_activate_artifact with this path and digest to request activation approval.\n`,
      );
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
