import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFilterExpression, parseFilterFlags } from "../src/metadata/shorthand.ts";
import { compileFilterToSql } from "../src/metadata/sql-compiler.ts";
import { listMetadataFacets } from "../src/metadata/facet.ts";
import { LocalSqliteAdapter } from "../src/storage/local-sqlite.ts";

describe("metadata shorthand, JSON AST, SQL compiler, and faceting", () => {
  it("compiles CLI shorthand expressions to canonical AST nodes", () => {
    assert.deepEqual(parseFilterExpression("status=published"), {
      field: "status",
      operator: "eq",
      value: "published",
    });
    assert.deepEqual(parseFilterExpression("ext=pdf,md"), {
      field: "ext",
      operator: "in",
      value: ["pdf", "md"],
    });
    assert.deepEqual(parseFilterExpression("!draft"), {
      operator: "not",
      operand: { field: "draft", operator: "eq", value: true },
    });
    assert.deepEqual(parseFilterExpression("tags+=ts,mcp"), {
      field: "tags",
      operator: "all",
      value: ["ts", "mcp"],
    });
    assert.deepEqual(parseFilterExpression("modified>=2026-01-01"), {
      field: "modified",
      operator: "gte",
      value: "2026-01-01",
    });
  });

  it("enforces typed matching, missing-key semantics for ne/nin, and faceting counts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ezidx-meta-"));
    const db = await LocalSqliteAdapter.open(join(dir, "index.sqlite"));
    await db.initSchema({ schemaVersion: "1", embedModel: "gemini-embedding-2", embedDims: 4, vectorDtype: "f16" });

    await db.execute("INSERT INTO content(text_hash, text_body, created_at) VALUES ('h', 'body', '2026-01-01')");
    const d1 = (await db.execute(
      `INSERT INTO documents(collection, path, docid, title, ext, mime, kind, size, modified_at, content_hash, text_hash, active, indexed_at)
       VALUES ('notes', 'a.md', '111111', 'A', 'md', 'text/markdown', 'markdown', 10, '2026-05-01T00:00:00Z', 'c1', 'h', 1, '2026-05-01')`,
    )).lastInsertRowid;
    const d2 = (await db.execute(
      `INSERT INTO documents(collection, path, docid, title, ext, mime, kind, size, modified_at, content_hash, text_hash, active, indexed_at)
       VALUES ('notes', 'b.md', '222222', 'B', 'md', 'text/markdown', 'markdown', 20, '2026-06-01T00:00:00Z', 'c2', 'h', 1, '2026-06-01')`,
    )).lastInsertRowid;

    await db.batch([
      { sql: "INSERT INTO document_metadata VALUES (?, 'priority', 'number', NULL, 5, NULL, 0)", params: [d1] },
      { sql: "INSERT INTO document_metadata VALUES (?, 'status', 'string', 'published', NULL, NULL, 0)", params: [d1] },
      { sql: "INSERT INTO document_metadata VALUES (?, 'tags', 'string', 'ts', NULL, NULL, 1)", params: [d1] },
      { sql: "INSERT INTO document_metadata VALUES (?, 'tags', 'string', 'mcp', NULL, NULL, 1)", params: [d1] },
      { sql: "INSERT INTO document_metadata VALUES (?, 'priority', 'string', '5', NULL, NULL, 0)", params: [d2] },
    ]);

    // Typed equality: number 5 must match only doc A, not string "5" on doc B
    const eqNum = compileFilterToSql(parseFilterExpression("priority=5"), "d.id");
    const numRows = await db.query<{ docid: string }>(
      `SELECT docid FROM documents d WHERE ${eqNum.sql}`,
      eqNum.params,
    );
    assert.deepEqual(numRows.map((r) => r.docid), ["111111"]);

    // Missing keys must NOT match `ne`
    const neStatus = compileFilterToSql(parseFilterExpression("status!=draft"), "d.id");
    const neRows = await db.query<{ docid: string }>(
      `SELECT docid FROM documents d WHERE ${neStatus.sql}`,
      neStatus.params,
    );
    assert.deepEqual(neRows.map((r) => r.docid), ["111111"]);

    // `all` membership
    const allTags = compileFilterToSql(parseFilterFlags(["tags+=ts,mcp"])!, "d.id");
    const tagRows = await db.query<{ docid: string }>(
      `SELECT docid FROM documents d WHERE ${allTags.sql}`,
      allTags.params,
    );
    assert.deepEqual(tagRows.map((r) => r.docid), ["111111"]);

    const facets = await listMetadataFacets(db, { collections: ["notes"] });
    assert.equal(facets.totalDocs, 2);
    const prio = facets.keys.find((k) => k.key === "priority");
    assert.equal(prio?.types.length, 2); // number and string reported separately
    await db.close();
  });
});
