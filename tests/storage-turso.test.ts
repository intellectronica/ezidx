import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fromHranaValue,
  inferTursoDialect,
  normalizeTursoEndpoint,
  toHranaArg,
  TursoHttpAdapter,
} from "../src/storage/turso-http.ts";
import { encodeF16LE, l2Normalize } from "../src/storage/f16.ts";

describe("Turso Hrana v2 HTTP adapter", () => {
  it("normalizes libsql:// and turso:// URLs, infers dialect, and round-trips typed args", () => {
    assert.equal(
      normalizeTursoEndpoint("libsql://my-db.turso.io/"),
      "https://my-db.turso.io/v2/pipeline",
    );
    assert.equal(
      normalizeTursoEndpoint("turso://my-db.turso.io/"),
      "https://my-db.turso.io/v2/pipeline",
    );
    assert.equal(inferTursoDialect("libsql://my-db.turso.io"), "libsql");
    assert.equal(inferTursoDialect("turso://my-db.turso.io"), "tursodb");
    const raw = encodeF16LE([1, 0, -0.5]);
    const arg = toHranaArg(raw);
    assert.equal(arg.type, "blob");
    const decoded = fromHranaValue(arg) as Uint8Array;
    assert.deepEqual([...decoded], [...raw]);
    assert.equal(fromHranaValue(toHranaArg(42)), 42);
    assert.equal(fromHranaValue(toHranaArg("hello")), "hello");
    assert.equal(fromHranaValue(toHranaArg(null)), null);
  });

  it("pipelines queries, converts vector_distance_cos to similarity, and enforces read_only", async () => {
    let seenAuth = "";
    let seenRequests = 0;
    const server = createServer(async (req, res) => {
      seenAuth = String(req.headers.authorization ?? "");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        requests: Array<{ type: string; stmt?: { sql: string; args?: unknown[] } }>;
      };
      seenRequests += 1;
      const results = body.requests.map((r) => {
        if (r.type === "close") return { type: "ok", response: { type: "close" } };
        const sql = r.stmt?.sql ?? "";
        if (sql.includes("vector_top_k")) {
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [
                  { name: "chunk_id" },
                  { name: "doc_id" },
                  { name: "seq" },
                  { name: "embed_key" },
                  { name: "modality" },
                  { name: "locator_json" },
                  { name: "char_start" },
                  { name: "char_end" },
                  { name: "text_content" },
                  { name: "collection" },
                  { name: "path" },
                  { name: "docid" },
                  { name: "title" },
                  { name: "ext" },
                  { name: "mime" },
                  { name: "kind" },
                  { name: "size" },
                  { name: "modified_at" },
                  { name: "distance" },
                ],
                rows: [
                  [
                    { type: "integer", value: "1" },
                    { type: "integer", value: "10" },
                    { type: "integer", value: "0" },
                    { type: "text", value: "ek1" },
                    { type: "text", value: "text" },
                    { type: "text", value: "{}" },
                    { type: "integer", value: "0" },
                    { type: "integer", value: "20" },
                    { type: "text", value: "Turso remote hit" },
                    { type: "text", value: "notes" },
                    { type: "text", value: "turso.md" },
                    { type: "text", value: "deadbe" },
                    { type: "text", value: "Turso" },
                    { type: "text", value: "md" },
                    { type: "text", value: "text/markdown" },
                    { type: "text", value: "markdown" },
                    { type: "integer", value: "200" },
                    { type: "text", value: "2026-12-25T09:00:00Z" },
                    { type: "float", value: 0.12 },
                  ],
                ],
                affected_row_count: 0,
                last_insert_rowid: null,
              },
            },
          };
        }
        return {
          type: "ok",
          response: {
            type: "execute",
            result: {
              cols: [{ name: "ok" }],
              rows: [[{ type: "integer", value: "1" }]],
              affected_row_count: 0,
              last_insert_rowid: null,
            },
          },
        };
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const adapter = new TursoHttpAdapter({
        url: `http://127.0.0.1:${port}`,
        authToken: "secret-test-token",
        readOnly: true,
      });
      await assert.rejects(() => adapter.execute("DELETE FROM documents"), /read-only/);

      const pipelined = await adapter.pipelineQueries([
        { sql: "SELECT 1 AS ok" },
        { sql: "SELECT 1 AS ok" },
      ]);
      assert.equal(pipelined.length, 2);
      assert.equal(seenRequests, 1);
      assert.equal(seenAuth, "Bearer secret-test-token");

      const hits = await adapter.searchVector(l2Normalize([1, 0, 0, 0]), {
        limit: 1,
        dtype: "f16",
        dimensions: 4,
      });
      assert.equal(hits.length, 1);
      assert.ok(Math.abs(hits[0]!.similarity - 0.88) < 1e-6);
    } finally {
      server.close();
    }
  });

  it("supports TursoDB dialect schema, f32 vector scan, local FTS5 mirror with watermark, and SQL fallback", async () => {
    const seenSql: string[] = [];
    let seenVecBlobLen = 0;
    let ftsFetchCount = 0;
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        requests: Array<{
          type: string;
          stmt?: { sql: string; args?: Array<{ type: string; value?: string; base64?: string }> };
        }>;
      };
      const results = body.requests.map((r) => {
        if (r.type === "close") return { type: "ok", response: { type: "close" } };
        const sql = r.stmt?.sql ?? "";
        seenSql.push(sql);

        if (sql.includes("SELECT key, value FROM index_meta")) {
          return {
            type: "ok",
            response: {
              type: "execute",
              result: { cols: [{ name: "key" }, { name: "value" }], rows: [], affected_row_count: 0, last_insert_rowid: null },
            },
          };
        }

        if (sql.includes("vector_distance_cos(ce.embedding")) {
          const arg0 = r.stmt?.args?.[0];
          if (arg0?.type === "blob" && arg0.base64) {
            seenVecBlobLen = Buffer.from(arg0.base64, "base64").byteLength;
          }
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [
                  { name: "chunk_id" }, { name: "doc_id" }, { name: "seq" },
                  { name: "embed_key" }, { name: "modality" }, { name: "locator_json" },
                  { name: "char_start" }, { name: "char_end" }, { name: "text_content" },
                  { name: "collection" }, { name: "path" }, { name: "docid" },
                  { name: "title" }, { name: "ext" }, { name: "mime" },
                  { name: "kind" }, { name: "size" }, { name: "modified_at" },
                  { name: "distance" },
                ],
                rows: [[
                  { type: "integer", value: "7" },
                  { type: "integer", value: "1" },
                  { type: "integer", value: "0" },
                  { type: "text", value: "ek7" },
                  { type: "text", value: "text" },
                  { type: "text", value: "{}" },
                  { type: "integer", value: "0" },
                  { type: "integer", value: "12" },
                  { type: "text", value: "TursoDB vector" },
                  { type: "text", value: "notes" },
                  { type: "text", value: "alpha.md" },
                  { type: "text", value: "abc123" },
                  { type: "text", value: "Alpha" },
                  { type: "text", value: "md" },
                  { type: "text", value: "text/markdown" },
                  { type: "text", value: "markdown" },
                  { type: "integer", value: "120" },
                  { type: "text", value: "2026-12-25T10:00:00Z" },
                  { type: "float", value: 0.25 },
                ]],
                affected_row_count: 0,
                last_insert_rowid: null,
              },
            },
          };
        }

        if (sql.includes("AS total_active")) {
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [{ name: "total_active" }, { name: "max_indexed_at" }, { name: "id_sum" }],
                rows: [[
                  { type: "integer", value: "2" },
                  { type: "text", value: "2026-12-25T10:00:00Z" },
                  { type: "integer", value: "3" },
                ]],
                affected_row_count: 0,
                last_insert_rowid: null,
              },
            },
          };
        }

        if (sql.includes("SELECT id, indexed_at FROM documents WHERE active = 1")) {
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [{ name: "id" }, { name: "indexed_at" }],
                rows: [
                  [{ type: "integer", value: "1" }, { type: "text", value: "2026-12-25T10:00:00Z" }],
                  [{ type: "integer", value: "2" }, { type: "text", value: "2026-12-25T10:00:00Z" }],
                ],
                affected_row_count: 0,
                last_insert_rowid: null,
              },
            },
          };
        }

        if (sql.includes("FROM documents_fts") && sql.includes("WHERE rowid IN")) {
          ftsFetchCount += 1;
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [
                  { name: "rowid" }, { name: "filepath" }, { name: "title" },
                  { name: "aliases" }, { name: "body" },
                ],
                rows: [
                  [
                    { type: "integer", value: "1" },
                    { type: "text", value: "notes/alpha.md" },
                    { type: "text", value: "Distributed Locks" },
                    { type: "text", value: "raft" },
                    { type: "text", value: "consensus protocol for distributed systems" },
                  ],
                  [
                    { type: "integer", value: "2" },
                    { type: "text", value: "notes/beta.md" },
                    { type: "text", value: "Cooking Pasta" },
                    { type: "text", value: "" },
                    { type: "text", value: "boil water and salt" },
                  ],
                ],
                affected_row_count: 0,
                last_insert_rowid: null,
              },
            },
          };
        }

        if (sql.includes("FROM documents_fts f") && sql.includes("LIKE ?")) {
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [
                  { name: "doc_id" }, { name: "collection" }, { name: "path" },
                  { name: "docid" }, { name: "title" }, { name: "ext" },
                  { name: "mime" }, { name: "kind" }, { name: "size" },
                  { name: "modified_at" }, { name: "filepath" }, { name: "aliases" },
                  { name: "body" },
                ],
                rows: [[
                  { type: "integer", value: "1" },
                  { type: "text", value: "notes" },
                  { type: "text", value: "alpha.md" },
                  { type: "text", value: "abc123" },
                  { type: "text", value: "Distributed Locks" },
                  { type: "text", value: "md" },
                  { type: "text", value: "text/markdown" },
                  { type: "text", value: "markdown" },
                  { type: "integer", value: "120" },
                  { type: "text", value: "2026-12-25T10:00:00Z" },
                  { type: "text", value: "notes/alpha.md" },
                  { type: "text", value: "raft" },
                  { type: "text", value: "consensus protocol for distributed systems" },
                ]],
                affected_row_count: 0,
                last_insert_rowid: null,
              },
            },
          };
        }

        if (sql.includes("FROM documents d") && sql.includes("d.id IN")) {
          return {
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [
                  { name: "doc_id" }, { name: "collection" }, { name: "path" },
                  { name: "docid" }, { name: "title" }, { name: "ext" },
                  { name: "mime" }, { name: "kind" }, { name: "size" },
                  { name: "modified_at" },
                ],
                rows: [[
                  { type: "integer", value: "1" },
                  { type: "text", value: "notes" },
                  { type: "text", value: "alpha.md" },
                  { type: "text", value: "abc123" },
                  { type: "text", value: "Distributed Locks" },
                  { type: "text", value: "md" },
                  { type: "text", value: "text/markdown" },
                  { type: "text", value: "markdown" },
                  { type: "integer", value: "120" },
                  { type: "text", value: "2026-12-25T10:00:00Z" },
                ]],
                affected_row_count: 0,
                last_insert_rowid: null,
              },
            },
          };
        }

        return {
          type: "ok",
          response: {
            type: "execute",
            result: { cols: [], rows: [], affected_row_count: 0, last_insert_rowid: null },
          },
        };
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const ftsCacheDir = mkdtempSync(join(tmpdir(), "ezidx-tursodb-fts-"));

    try {
      const adapter = new TursoHttpAdapter({
        url: `http://127.0.0.1:${port}`,
        dialect: "tursodb",
        corpusId: "test-tursodb-corpus",
        ftsCacheDir,
      });

      await adapter.initSchema({
        schemaVersion: "1",
        embedModel: "gemini-embedding-2",
        embedDims: 4,
        vectorDtype: "f32",
      });
      assert.ok(seenSql.some((s) => s.includes("CREATE TABLE IF NOT EXISTS documents_fts")));
      assert.ok(!seenSql.some((s) => s.includes("USING fts5")));
      assert.ok(!seenSql.some((s) => s.includes("libsql_vector_idx")));

      const vecHits = await adapter.searchVector(l2Normalize([1, 0, 0, 0]), {
        limit: 1,
        dtype: "f32",
        dimensions: 4,
      });
      assert.equal(vecHits.length, 1);
      assert.equal(seenVecBlobLen, 16);
      assert.ok(!seenSql.some((s) => s.includes("vector_top_k")));
      assert.ok(Math.abs(vecHits[0]!.similarity - 0.75) < 1e-6);

      const lexHits1 = await adapter.searchLexical('"distributed"*', { limit: 5 });
      assert.equal(lexHits1.length, 1);
      assert.equal(lexHits1[0]!.path, "alpha.md");
      assert.equal(ftsFetchCount, 1);
      await adapter.close();

      // New adapter pointing at the same mirror cache skips re-fetching when watermark matches.
      const adapter2 = new TursoHttpAdapter({
        url: `http://127.0.0.1:${port}`,
        dialect: "tursodb",
        corpusId: "test-tursodb-corpus",
        ftsCacheDir,
      });
      const lexHits2 = await adapter2.searchLexical('"distributed"*', { limit: 5 });
      assert.equal(lexHits2.length, 1);
      assert.equal(ftsFetchCount, 1);
      await adapter2.close();

      // Fallback mode without local FTS5 mirror.
      const fallbackAdapter = new TursoHttpAdapter({
        url: `http://127.0.0.1:${port}`,
        dialect: "tursodb",
        ftsCacheDir: null,
      });
      const fbHits = await fallbackAdapter.searchLexical('"distributed"* NOT "pasta"*', { limit: 5 });
      assert.equal(fbHits.length, 1);
      assert.equal(fbHits[0]!.path, "alpha.md");
      assert.ok(seenSql.some((s) => s.includes("NOT LIKE ?")));
      await fallbackAdapter.close();
    } finally {
      server.close();
    }
  });
});
