import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSqliteAdapter } from "../src/storage/local-sqlite.ts";
import { encodeF16LE, l2Normalize } from "../src/storage/f16.ts";
import { CacheDb } from "../src/storage/cache-db.ts";
import { buildFts5Query, normalizeCjkForFts } from "../src/search/fts.ts";

describe("local SQLite storage adapter", () => {
  it("initializes schema, enforces model/dimension fingerprint, supports FTS5 + CJK + Float16 vector search", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ezidx-sqlite-"));
    const dbPath = join(dir, "index.sqlite");
    const db = await LocalSqliteAdapter.open(dbPath, { enableVectorCache: true });

    await db.initSchema({
      schemaVersion: "1",
      embedModel: "gemini-embedding-2",
      embedDims: 4,
      vectorDtype: "f16",
    });

    await assert.rejects(
      () =>
        db.verifyOrInitFingerprint({
          schemaVersion: "1",
          embedModel: "gemini-embedding-2",
          embedDims: 1536,
          vectorDtype: "f16",
        }),
      /dimensions mismatch/,
    );

    await db.execute("INSERT INTO content(text_hash, text_body, created_at) VALUES (?, ?, ?)", [
      "h1",
      "Distributed consensus notes on Raft and Turso 東京タワー",
      "2026-12-25T09:00:00Z",
    ]);
    const docRes = await db.execute(
      `INSERT INTO documents(collection, path, docid, title, aliases, ext, mime, kind, size, modified_at, content_hash, text_hash, metadata_json, active, indexed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [
        "notes",
        "raft.md",
        "abc123",
        "Raft Consensus",
        "Consensus Guide",
        "md",
        "text/markdown",
        "markdown",
        120,
        "2026-12-25T09:00:00Z",
        "abc123raw",
        "h1",
        "{}",
        "2026-12-25T09:00:00Z",
      ],
    );
    await db.execute(
      "INSERT INTO documents_fts(rowid, filepath, title, aliases, body) VALUES (?, ?, ?, ?, ?)",
      [
        docRes.lastInsertRowid,
        "notes/raft.md",
        "Raft Consensus",
        "Consensus Guide",
        normalizeCjkForFts("Distributed consensus notes on Raft and Turso 東京タワー"),
      ],
    );

    const chRes = await db.execute(
      "INSERT INTO chunks(doc_id, seq, embed_key, modality, locator_json, char_start, char_end, text_content) VALUES (?, 0, 'ek1', 'text', '{}', 0, 40, 'Raft consensus')",
      [docRes.lastInsertRowid],
    );
    const vec = l2Normalize([1, 0, 0, 0]);
    await db.execute(
      "INSERT INTO chunk_embeddings(chunk_id, embed_key, embedding) VALUES (?, 'ek1', ?)",
      [chRes.lastInsertRowid, encodeF16LE(vec)],
    );

    const ftsHits = await db.searchLexical(buildFts5Query("Raft 東京")!, { limit: 5 });
    assert.equal(ftsHits.length, 1);
    assert.equal(ftsHits[0]?.docid, "abc123");

    const vecHits = await db.searchVector(vec, {
      limit: 5,
      dtype: "f16",
      dimensions: 4,
    });
    assert.equal(vecHits.length, 1);
    assert.ok(vecHits[0]!.similarity > 0.99);

    await db.close();

    // Verify readonly mode blocks writes
    const ro = await LocalSqliteAdapter.open(dbPath, { readOnly: true });
    await assert.rejects(() => ro.execute("DELETE FROM documents"), /read-only/);
    await ro.close();

    // Verify CacheDb round-trip
    const cache = await CacheDb.open("test-corpus", { cacheDir: dir });
    cache.setRerankCache("gemini-decision-2", "qh1", "ek1", "rh1", {
      score: 0.87,
      confidence: 0.91,
      rawJson: "{}",
    });
    const got = cache.getRerankCache("gemini-decision-2", "qh1", "ek1", "rh1");
    assert.equal(got?.score, 0.87);
    cache.close();
  });
});
