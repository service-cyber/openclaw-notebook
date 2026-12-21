import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";

function resolveOpenClawSdkDir(): string | undefined {
  const candidates = [
    process.env.OPENCLAW_SDK_ROOT,
    path.resolve(process.cwd(), "node_modules/openclaw"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);

  for (const root of candidates) {
    const sdkDir = path.join(root, "dist", "plugin-sdk");
    if (fs.existsSync(sdkDir)) {
      return sdkDir;
    }
  }
  return undefined;
}

const openClawSdkDir = resolveOpenClawSdkDir();

export default defineConfig({
  resolve: {
    alias: openClawSdkDir
      ? [
          {
            find: /^openclaw\/plugin-sdk\/(.+)$/,
            replacement: path.join(openClawSdkDir, "$1.js"),
          },
        ]
      : [],
  },
  test: {
    environment: "node",
    include: ["tests/browser/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 30_000,
    fileParallelism: false,
    clearMocks: true,
    restoreMocks: true,
  },
});
