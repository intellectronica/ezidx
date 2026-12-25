import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  fromHranaValue,
  normalizeTursoEndpoint,
  toHranaArg,
  TursoHttpAdapter,
} from "../src/storage/turso-http.ts";
import { encodeF16LE, l2Normalize } from "../src/storage/f16.ts";

describe("Turso Hrana v2 HTTP adapter", () => {
  it("normalizes libsql:// URLs and round-trips typed args including base64 blobs", () => {
    assert.equal(
      normalizeTursoEndpoint("libsql://my-db.turso.io/"),
      "https://my-db.turso.io/v2/pipeline",
    );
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
});
