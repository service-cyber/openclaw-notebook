import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const ROOT_DIR = process.cwd();
const ENTRY_FILE = path.join(ROOT_DIR, "src", "browser", "control-ui.ts");
const CSS_FILE = path.join(ROOT_DIR, "src", "browser", "notebook.css");
const DIST_DIR = path.join(ROOT_DIR, "dist");
const CONTROL_UI_ROOT = path.join(DIST_DIR, "control-ui");
const MAX_ASSET_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

function resolveOpenClawSdkDir() {
  const candidates = [
    process.env.OPENCLAW_SDK_ROOT,
    path.resolve(ROOT_DIR, "node_modules", "openclaw"),
  ].filter((value) => typeof value === "string" && value.length > 0);

  for (const root of candidates) {
    const sdkDir = path.join(root, "dist", "plugin-sdk");
    if (fs.existsSync(sdkDir)) {
      return sdkDir;
    }
  }
  return undefined;
}

const openClawSdkDir = resolveOpenClawSdkDir();

const openClawSdkPlugin = {
  name: "openclaw-plugin-sdk-resolver",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^openclaw\/plugin-sdk\/(.+)$/ }, (args) => {
      const subpath = args.path.slice("openclaw/plugin-sdk/".length);
      if (openClawSdkDir) {
        const candidate = path.join(openClawSdkDir, `${subpath}.js`);
        if (fs.existsSync(candidate)) {
          return { path: candidate };
        }
      }
      if (subpath === "control-ui") {
        return {
          path: args.path,
          namespace: "openclaw-control-ui-fallback",
        };
      }
      return undefined;
    });

    pluginBuild.onLoad({ filter: /.*/, namespace: "openclaw-control-ui-fallback" }, () => ({
      contents: "export function defineControlUiPlugin(plugin) { return plugin; }\n",
      loader: "js",
    }));
  },
};

const result = await build({
  entryPoints: [ENTRY_FILE],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  splitting: false,
  minify: true,
  sourcemap: false,
  write: false,
  outdir: CONTROL_UI_ROOT,
  entryNames: "index",
  plugins: [openClawSdkPlugin],
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
});

const jsOutput = result.outputFiles.find((file) => file.path.endsWith(".js"));
if (!jsOutput) {
  throw new Error("Control UI build did not emit an entry JavaScript bundle");
}
const cssBytes = fs.existsSync(CSS_FILE) ? fs.readFileSync(CSS_FILE) : Buffer.alloc(0);

if (jsOutput.contents.byteLength > MAX_ASSET_BYTES) {
  throw new Error(
    `Control UI JS bundle (${jsOutput.contents.byteLength} B) exceeds ${MAX_ASSET_BYTES} B limit`,
  );
}
if (cssBytes.byteLength > MAX_ASSET_BYTES) {
  throw new Error(
    `Control UI CSS bundle (${cssBytes.byteLength} B) exceeds ${MAX_ASSET_BYTES} B limit`,
  );
}
if (jsOutput.contents.byteLength + cssBytes.byteLength > MAX_TOTAL_BYTES) {
  throw new Error("Control UI total bundle bytes exceed 8 MiB limit");
}

const hash = createHash("sha256")
  .update(jsOutput.contents)
  .update(cssBytes)
  .digest("hex");

fs.rmSync(CONTROL_UI_ROOT, { recursive: true, force: true });
const outDir = path.join(CONTROL_UI_ROOT, hash);
fs.mkdirSync(outDir, { recursive: true });

fs.writeFileSync(path.join(outDir, "index.js"), jsOutput.contents);
const styles = [];
if (cssBytes.byteLength > 0) {
  fs.writeFileSync(path.join(outDir, "index.css"), cssBytes);
  styles.push(`dist/control-ui/${hash}/index.css`);
}

const generatedManifest = {
  controlUi: {
    entry: `dist/control-ui/${hash}/index.js`,
    ...(styles.length > 0 ? { styles } : {}),
  },
};
fs.writeFileSync(
  path.join(DIST_DIR, "openclaw.plugin.json"),
  `${JSON.stringify(generatedManifest, null, 2)}\n`,
);
