import { defineConfig } from "tsdown";

export default defineConfig([
  {
    entry: { cli: "src/cli/index.ts" },
    format: ["esm"],
    target: "node22",
    platform: "node",
    clean: true,
    dts: false,
    fixedExtension: false,
    deps: {
      neverBundle: ["bun:sqlite", "node:sqlite"],
    },
    outExtensions: () => ({ js: ".js" }),
    banner: {
      js: "#!/usr/bin/env node",
    },
  },
  {
    entry: { index: "src/index.ts" },
    format: ["esm"],
    target: "node22",
    platform: "node",
    clean: false,
    dts: true,
    fixedExtension: false,
    deps: {
      neverBundle: ["bun:sqlite", "node:sqlite"],
    },
    outExtensions: () => ({ js: ".js", dts: ".d.ts" }),
  },
]);
