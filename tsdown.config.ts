import { defineConfig } from "tsdown";

export default defineConfig([
  {
    entry: { cli: "src/cli/index.ts" },
    format: ["esm"],
    target: "node22",
    platform: "node",
    clean: true,
    dts: false,
    external: ["bun:sqlite", "node:sqlite"],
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
    external: ["bun:sqlite", "node:sqlite"],
  },
]);
