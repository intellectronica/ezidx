import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { dotProductF16, dotProductF32 } from "./f16.ts";
import { buildCorpusSchemaStatements } from "./schema.ts";
import type {
  IndexFingerprint,
  LexicalHit,
  LexicalSearchOptions,
  RunResult,
  SqlStatement,
  SqlValue,
  StorageAdapter,
  VectorHit,
  VectorSearchOptions,
} from "./types.ts";

interface RawStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

export interface RawSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): RawStatement;
  close(): void;
}

export async function openRawSqlite(
  dbPath: string,
  options: { readonly?: boolean | undefined } = {},
): Promise<RawSqliteDatabase> {
  const readonly = Boolean(options.readonly);
  if (!readonly && dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
  if (isBun) {
    const mod = (await import("bun:sqlite")) as {
      Database: new (
        filename: string,
        opts?: { readonly?: boolean; create?: boolean },
      ) => RawSqliteDatabase;
    };
    return new mod.Database(dbPath, { readonly, create: !readonly });
  }
  const mod = (await import("node:sqlite")) as {
    Database?: new (filename: string, opts?: { readOnly?: boolean }) => RawSqliteDatabase;
    DatabaseSync?: new (filename: string, opts?: { readOnly?: boolean }) => RawSqliteDatabase;
  };
  const Ctor = mod.Database ?? mod.DatabaseSync;
  if (!Ctor) {
    throw new Error("Node SQLite module does not expose Database or DatabaseSync.");
  }
  return new Ctor(dbPath, { readOnly: readonly });
}

interface VectorCacheEntry {
  dataVersion: number;
  dtype: "f16" | "f32";
  dims: number;
  rows: Array<{
    chunkId: number;
    docId: number;
    seq: number;
    embedKey: string;
    modality: string;
    locatorJson: string;
    charStart: number;
    charEnd: number;
    textContent: string;
    collection: string;
    path: string;
    docid: string;
    title: string;
    ext: string;
    mime: string;
    kind: string;
    size: number;
    modifiedAt: string;
    embedding: Uint8Array;
  }>;
}

function normalizeBlob(val: unknown): Uint8Array {
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  throw new Error(`Expected binary BLOB value, got ${typeof val}`);
}

export class LocalSqliteAdapter implements StorageAdapter {
  readonly driver = "sqlite" as const;
  readonly readOnly: boolean;
  private readonly db: RawSqliteDatabase;
  private readonly dbPath: string;
  private vectorCache: VectorCacheEntry | null = null;
  private cacheEnabled: boolean;

  private constructor(
    db: RawSqliteDatabase,
    dbPath: string,
    readOnly: boolean,
    cacheEnabled: boolean,
  ) {
    this.db = db;
    this.dbPath = dbPath;
    this.readOnly = readOnly;
    this.cacheEnabled = cacheEnabled;
  }

  static async open(
    dbPath: string,
    options: { readOnly?: boolean | undefined; enableVectorCache?: boolean | undefined } = {},
  ): Promise<LocalSqliteAdapter> {
    const readOnly = Boolean(options.readOnly);
    const db = await openRawSqlite(dbPath, { readonly: readOnly });
    if (readOnly) {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA query_only = ON;");
    } else {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
      db.exec("PRAGMA foreign_keys = ON;");
    }
    return new LocalSqliteAdapter(db, dbPath, readOnly, Boolean(options.enableVectorCache));
  }

  getPath(): string {
    return this.dbPath;
  }

  async initSchema(meta: IndexFingerprint): Promise<void> {
    if (this.readOnly) return;
    const stmts = buildCorpusSchemaStatements(meta, "sqlite");
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      for (const sql of stmts) {
        this.db.exec(sql);
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
    await this.verifyOrInitFingerprint(meta);
  }

  async verifyOrInitFingerprint(meta: IndexFingerprint): Promise<void> {
    const rows = await this.query<{ key: string; value: string }>(
      "SELECT key, value FROM index_meta",
    );
    const map = new Map(rows.map((r) => [r.key, r.value]));
    if (map.size === 0) {
      if (this.readOnly) return;
      await this.batch([
        {
          sql: "INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)",
          params: ["schema_version", meta.schemaVersion],
        },
        {
          sql: "INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)",
          params: ["embed_model", meta.embedModel],
        },
        {
          sql: "INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)",
          params: ["embed_dims", String(meta.embedDims)],
        },
        {
          sql: "INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)",
          params: ["vector_dtype", meta.vectorDtype],
        },
      ]);
      return;
    }
    const existingModel = map.get("embed_model");
    const existingDims = map.get("embed_dims");
    const existingDtype = map.get("vector_dtype");
    if (existingModel && existingModel !== meta.embedModel) {
      throw new Error(
        `Index embedding model mismatch: database uses "${existingModel}", config specifies "${meta.embedModel}". Use a separate DB or re-embed with a fresh index.`,
      );
    }
    if (existingDims && existingDims !== String(meta.embedDims)) {
      throw new Error(
        `Index embedding dimensions mismatch: database uses ${existingDims}, config specifies ${meta.embedDims}.`,
      );
    }
    if (existingDtype && existingDtype !== meta.vectorDtype) {
      throw new Error(
        `Index vector dtype mismatch: database uses "${existingDtype}", config specifies "${meta.vectorDtype}".`,
      );
    }
  }

  async query<T extends Record<string, unknown>>(
    sql: string,
    params: readonly SqlValue[] = [],
  ): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    return stmt.all(...params) as T[];
  }

  async execute(sql: string, params: readonly SqlValue[] = []): Promise<RunResult> {
    if (this.readOnly) {
      throw new Error("Database is opened in read-only mode.");
    }
    const stmt = this.db.prepare(sql);
    const res = stmt.run(...params);
    return {
      changes: Number(res.changes),
      lastInsertRowid: Number(res.lastInsertRowid),
    };
  }

  async batch(stmts: readonly SqlStatement[]): Promise<RunResult[]> {
    if (this.readOnly) {
      throw new Error("Database is opened in read-only mode.");
    }
    if (stmts.length === 0) return [];
    const results: RunResult[] = [];
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      for (const s of stmts) {
        const stmt = this.db.prepare(s.sql);
        const res = stmt.run(...(s.params ?? []));
        results.push({
          changes: Number(res.changes),
          lastInsertRowid: Number(res.lastInsertRowid),
        });
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
    this.vectorCache = null;
    return results;
  }

  async searchLexical(ftsQuery: string, opts: LexicalSearchOptions): Promise<LexicalHit[]> {
    const where: string[] = ["d.active = 1"];
    const params: SqlValue[] = [ftsQuery];
    if (opts.collections && opts.collections.length > 0) {
      where.push(`d.collection IN (${opts.collections.map(() => "?").join(", ")})`);
      params.push(...opts.collections);
    }
    if (opts.filterDocIdsSql) {
      where.push(`(${opts.filterDocIdsSql})`);
      if (opts.filterDocIdsParams) params.push(...opts.filterDocIdsParams);
    }
    params.push(opts.limit);

    const sql = `
      WITH fts_hits AS MATERIALIZED (
        SELECT rowid AS doc_id,
               bm25(documents_fts, 1.5, 4.0, 4.0, 1.0) AS raw_bm25
        FROM documents_fts
        WHERE documents_fts MATCH ?
      )
      SELECT d.id AS doc_id,
             d.collection,
             d.path,
             d.docid,
             d.title,
             d.ext,
             d.mime,
             d.kind,
             d.size,
             d.modified_at,
             f.raw_bm25
      FROM fts_hits f
      JOIN documents d ON d.id = f.doc_id
      WHERE ${where.join(" AND ")}
      ORDER BY f.raw_bm25 ASC
      LIMIT ?
    `;

    const rows = await this.query<{
      doc_id: number;
      collection: string;
      path: string;
      docid: string;
      title: string;
      ext: string;
      mime: string;
      kind: string;
      size: number;
      modified_at: string;
      raw_bm25: number;
    }>(sql, params);

    return rows.map((r) => {
      const absBm25 = Math.abs(r.raw_bm25);
      return {
        docId: Number(r.doc_id),
        collection: r.collection,
        path: r.path,
        docid: r.docid,
        title: r.title,
        ext: r.ext,
        mime: r.mime,
        kind: r.kind,
        size: Number(r.size),
        modifiedAt: r.modified_at,
        rawBm25: r.raw_bm25,
        score: absBm25 / (1 + absBm25),
      };
    });
  }

  async searchVector(queryVecF32: Float32Array, opts: VectorSearchOptions): Promise<VectorHit[]> {
    const hasFilter = Boolean(
      (opts.collections && opts.collections.length > 0) || opts.filterDocIdsSql,
    );
    const maxPerDoc = opts.maxChunksPerDoc ?? 2;

    if (!hasFilter && this.cacheEnabled) {
      const dv = await this.getDataVersion();
      if (
        !this.vectorCache ||
        this.vectorCache.dataVersion !== dv ||
        this.vectorCache.dtype !== opts.dtype ||
        this.vectorCache.dims !== opts.dimensions
      ) {
        const loaded = await this.loadVectorRows(undefined, undefined, undefined);
        this.vectorCache = {
          dataVersion: dv,
          dtype: opts.dtype,
          dims: opts.dimensions,
          rows: loaded,
        };
      }
      return rankVectorRows(this.vectorCache.rows, queryVecF32, opts.dtype, opts.limit, maxPerDoc);
    }

    const rows = await this.loadVectorRows(
      opts.collections,
      opts.filterDocIdsSql,
      opts.filterDocIdsParams,
    );
    return rankVectorRows(rows, queryVecF32, opts.dtype, opts.limit, maxPerDoc);
  }

  private async loadVectorRows(
    collections: readonly string[] | undefined,
    filterDocIdsSql: string | undefined,
    filterDocIdsParams: readonly SqlValue[] | undefined,
  ): Promise<VectorCacheEntry["rows"]> {
    const where: string[] = ["d.active = 1"];
    const params: SqlValue[] = [];
    if (collections && collections.length > 0) {
      where.push(`d.collection IN (${collections.map(() => "?").join(", ")})`);
      params.push(...collections);
    }
    if (filterDocIdsSql) {
      where.push(`(${filterDocIdsSql})`);
      if (filterDocIdsParams) params.push(...filterDocIdsParams);
    }
    const sql = `
      SELECT ce.chunk_id,
             c.doc_id,
             c.seq,
             c.embed_key,
             c.modality,
             c.locator_json,
             c.char_start,
             c.char_end,
             c.text_content,
             d.collection,
             d.path,
             d.docid,
             d.title,
             d.ext,
             d.mime,
             d.kind,
             d.size,
             d.modified_at,
             ce.embedding
      FROM chunk_embeddings ce
      JOIN chunks c ON c.id = ce.chunk_id
      JOIN documents d ON d.id = c.doc_id
      WHERE ${where.join(" AND ")}
    `;
    const rawRows = await this.query<Record<string, unknown>>(sql, params);
    return rawRows.map((r) => ({
      chunkId: Number(r.chunk_id),
      docId: Number(r.doc_id),
      seq: Number(r.seq),
      embedKey: String(r.embed_key),
      modality: String(r.modality),
      locatorJson: String(r.locator_json),
      charStart: Number(r.char_start),
      charEnd: Number(r.char_end),
      textContent: String(r.text_content),
      collection: String(r.collection),
      path: String(r.path),
      docid: String(r.docid),
      title: String(r.title),
      ext: String(r.ext),
      mime: String(r.mime),
      kind: String(r.kind),
      size: Number(r.size),
      modifiedAt: String(r.modified_at),
      embedding: normalizeBlob(r.embedding),
    }));
  }

  async getDataVersion(): Promise<number> {
    const rows = await this.query<{ data_version: number }>("PRAGMA data_version");
    return Number(rows[0]?.data_version ?? 0);
  }

  async close(): Promise<void> {
    this.vectorCache = null;
    this.db.close();
  }
}

function rankVectorRows(
  rows: VectorCacheEntry["rows"],
  queryVecF32: Float32Array,
  dtype: "f16" | "f32",
  limit: number,
  maxPerDoc: number,
): VectorHit[] {
  const scored: Array<{ row: VectorCacheEntry["rows"][number]; similarity: number }> = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const sim =
      dtype === "f16"
        ? dotProductF16(row.embedding, queryVecF32)
        : dotProductF32(row.embedding, queryVecF32);
    if (Number.isFinite(sim)) {
      scored.push({ row, similarity: sim });
    }
  }
  scored.sort((a, b) => b.similarity - a.similarity);

  const perDocCount = new Map<number, number>();
  const out: VectorHit[] = [];
  for (const entry of scored) {
    const count = perDocCount.get(entry.row.docId) ?? 0;
    if (count >= maxPerDoc) continue;
    perDocCount.set(entry.row.docId, count + 1);
    out.push({
      chunkId: entry.row.chunkId,
      docId: entry.row.docId,
      seq: entry.row.seq,
      embedKey: entry.row.embedKey,
      modality: entry.row.modality,
      locatorJson: entry.row.locatorJson,
      charStart: entry.row.charStart,
      charEnd: entry.row.charEnd,
      textContent: entry.row.textContent,
      collection: entry.row.collection,
      path: entry.row.path,
      docid: entry.row.docid,
      title: entry.row.title,
      ext: entry.row.ext,
      mime: entry.row.mime,
      kind: entry.row.kind,
      size: entry.row.size,
      modifiedAt: entry.row.modifiedAt,
      similarity: entry.similarity,
    });
    if (out.length >= limit) break;
  }
  return out;
}
