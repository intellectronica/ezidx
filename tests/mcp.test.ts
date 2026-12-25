import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { updateCollections } from "../src/index/updater.ts";
import { loadConfig } from "../src/config/loader.ts";
import { LocalSqliteAdapter } from "../src/storage/local-sqlite.ts";
import { getIndexFingerprint } from "../src/storage/index.ts";

describe("local MCP stdio server", () => {
  it("handles initialize, tools/list, all read-only tools, and ezidx:// resource read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ezidx-mcp-"));
    const colDir = join(dir, "notes");
    const dbPath = join(dir, "index.sqlite");
    const cfgPath = join(dir, "config.yaml");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(colDir, { recursive: true });
    writeFileSync(
      join(colDir, "hello.md"),
      "---\nType: note\nNow: true\n---\n\n# Hello MCP\n\nThis note verifies stdio MCP retrieval.\n",
      "utf8",
    );
    writeFileSync(
      cfgPath,
      stringifyYaml({
        database: { path: dbPath },
        collections: { notes: { path: colDir } },
      }),
      "utf8",
    );

    const loaded = loadConfig(cfgPath);
    const db = await LocalSqliteAdapter.open(dbPath);
    await db.initSchema(getIndexFingerprint(loaded.config));
    await updateCollections(loaded.config, db);
    await db.close();

    const cliPath = resolve("dist/cli.js");
    const proc = spawn(process.execPath, [cliPath, "mcp", "--config", cfgPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = new Map<number, Record<string, unknown>>();
    let buffer = "";
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: number } & Record<string, unknown>;
        if (typeof msg.id === "number") {
          const w = waiters.get(msg.id);
          if (w) {
            waiters.delete(msg.id);
            w(msg);
          } else {
            responses.set(msg.id, msg);
          }
        }
      }
    });

    const sendRpc = (id: number, method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((res, rej) => {
        const timeout = setTimeout(() => rej(new Error(`Timeout waiting for RPC ${method}`)), 8000);
        waiters.set(id, (msg) => {
          clearTimeout(timeout);
          res(msg);
        });
        proc.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`,
        );
      });

    try {
      const init = await sendRpc(1, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      });
      assert.ok((init.result as { serverInfo?: { name: string } })?.serverInfo?.name === "ezidx");
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

      const listTools = await sendRpc(2, "tools/list");
      const toolNames = ((listTools.result as { tools: Array<{ name: string }> }).tools ?? [])
        .map((t) => t.name)
        .sort();
      assert.deepEqual(toolNames, ["get", "metadata", "multi_get", "query", "search", "status", "vsearch"]);

      const statusRes = await sendRpc(3, "tools/call", { name: "status", arguments: {} });
      assert.ok(!((statusRes.result as { isError?: boolean })?.isError));

      const searchRes = await sendRpc(4, "tools/call", {
        name: "search",
        arguments: { query: "Hello MCP" },
      });
      const hits = ((searchRes.result as { structuredContent: { results: Array<{ uri: string }> } })
        .structuredContent.results);
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.uri, "ezidx://notes/hello.md");

      const metaRes = await sendRpc(5, "tools/call", { name: "metadata", arguments: {} });
      assert.ok(!((metaRes.result as { isError?: boolean })?.isError));

      const getRes = await sendRpc(6, "tools/call", {
        name: "get",
        arguments: { path: "ezidx://notes/hello.md:1:4" },
      });
      assert.ok(JSON.stringify(getRes.result).includes("1: ---"));

      const multiRes = await sendRpc(7, "tools/call", {
        name: "multi_get",
        arguments: { pattern: "*.md" },
      });
      assert.ok(JSON.stringify(multiRes.result).includes("Hello MCP"));

      const resourceRes = await sendRpc(8, "resources/read", {
        uri: "ezidx://notes/hello.md",
      });
      assert.ok(JSON.stringify(resourceRes.result).includes("verifies stdio MCP retrieval"));
    } finally {
      proc.stdin.end();
      await new Promise<void>((res) => {
        const timer = setTimeout(() => {
          proc.kill("SIGTERM");
          res();
        }, 2000);
        proc.once("exit", () => {
          clearTimeout(timer);
          res();
        });
      });
    }
  });
});
