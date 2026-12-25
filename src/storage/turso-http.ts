import { join } from "node:path";
import { getCacheDir, getCorpusProfileHash } from "../config/paths.ts";
import { encodeF16LE, encodeF32LE } from "./f16.ts";
import { openRawSqlite, type RawSqliteDatabase } from "./local-sqlite.ts";
import { buildCorpusSchemaStatements } from "./schema.ts";

export type TursoDialect = "libsql" | "tursodb";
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

type HranaValue =
  | { type: "null" }
  | { type: "integer"; value: string }
  | { type: "float"; value: number }
  | { type: "text"; value: string }
  | { type: "blob"; base64: string };

interface HranaExecuteResult {
  cols: Array<{ name: string; decltype?: string | null }>;
  rows: HranaValue[][];
  affected_row_count: number;
  last_insert_rowid: string | null;
}

interface HranaPipelineResponse {
  results: Array<
    | {
        type: "ok";
        response:
          | { type: "execute"; result: HranaExecuteResult }
          | { type: "close" }
          | { type: "batch"; result: unknown };
      }
    | {
        type: "error";
        error: { message: string; code?: string };
      }
  >;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function base64ToBytes(b64: string): Uint8Array {
  const buf = Buffer.from(b64, "base64");
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

export function toHranaArg(value: SqlValue): HranaValue {
  if (value === null) return { type: "null" };
  if (typeof value === "bigint") return { type: "integer", value: value.toString() };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { type: "null" };
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      return { type: "integer", value: String(value) };
    }
    return { type: "float", value };
  }
  if (typeof value === "string") return { type: "text", value };
  if (value instanceof Uint8Array) return { type: "blob", base64: bytesToBase64(value) };
  return { type: "null" };
}

export function fromHranaValue(val: HranaValue): unknown {
  switch (val.type) {
    case "null":
      return null;
    case "integer":
      return Number(val.value);
    case "float":
      return val.value;
    case "text":
      return val.value;
    case "blob":
      return base64ToBytes(val.base64);
  }
}

export function inferTursoDialect(url: string): TursoDialect {
  return url.trim().startsWith("turso://") ? "tursodb" : "libsql";
}

export function normalizeTursoEndpoint(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  const httpUrl = trimmed.replace(/^(turso|libsql):\/\//, "https://");
  return `${httpUrl}/v2/pipeline`;
}

export interface TursoHttpOptions {
  url: string;
  authToken?: string | undefined;
  readOnly?: boolean | undefined;
  timeoutMs?: number | undefined;
  maxRetries?: number | undefined;
  dialect?: TursoDialect | undefined;
  corpusId?: string | undefined;
  ftsCacheDir?: string | null | undefined;
}

const TRANSIENT_LOCK_RE = /SQLITE_BUSY|database is locked|conflict/i;

function parseFtsTermsForFallback(ftsQuery: string): { positives: string[]; negatives: string[] } {
  const positives: string[] = [];
  const negatives: string[] = [];
  const re = /(NOT\s+)?"([^"]+)"\*?|([^\s()]+)/gi;
  let match: RegExpExecArray | null;
  let pendingNeg = false;
  while ((match = re.exec(ftsQuery)) !== null) {
    if (match[1]) {
      const phrase = (match[2] ?? "").trim().toLowerCase();
      if (phrase) negatives.push(phrase);
      pendingNeg = false;
      continue;
    }
    if (match[2] !== undefined) {
      const phrase = match[2].trim().toLowerCase();
      if (phrase) {
        if (pendingNeg) negatives.push(phrase);
        else positives.push(phrase);
      }
      pendingNeg = false;
      continue;
    }
    const raw = (match[3] ?? "").trim();
    if (!raw) continue;
    if (/^NOT$/i.test(raw)) {
      pendingNeg = true;
      continue;
    }
    if (/^(AND|OR|NEAR)$/i.test(raw)) continue;
    const cleaned = raw.replace(/\*+$/, "").toLowerCase();
    if (!cleaned) continue;
    if (pendingNeg) negatives.push(cleaned);
    else positives.push(cleaned);
    pendingNeg = false;
  }
  return { positives, negatives };
}

function escapeLike(val: string): string {
  return val.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1;
    idx += needle.length;
  }
  return count;
}

export class TursoHttpAdapter implements StorageAdapter {
  readonly driver = "turso-http" as const;
  readonly dialect: TursoDialect;
  readonly readOnly: boolean;
  private readonly endpoint: string;
  private readonly authToken: string | undefined;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly corpusId: string;
  private readonly ftsCacheDir: string | null | undefined;
  private ftsMirrorDb: RawSqliteDatabase | null = null;
  private ftsSynced = false;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: TursoHttpOptions) {
    this.endpoint = normalizeTursoEndpoint(options.url);
    this.dialect = options.dialect ?? inferTursoDialect(options.url);
    this.authToken = options.authToken;
    this.readOnly = Boolean(options.readOnly);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.corpusId = options.corpusId ?? `turso:${options.url.trim().replace(/\/+$/, "")}`;
    this.ftsCacheDir = options.ftsCacheDir;
  }

  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.writeChain;
    let release!: () => void;
    this.writeChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(fn).finally(() => release());
  }

  private async sendPipeline(
    requests: Array<{
      type: "execute";
      stmt: { sql: string; args?: HranaValue[] };
    }>,
  ): Promise<HranaExecuteResult[]> {
    const body = JSON.stringify({
      requests: [...requests, { type: "close" }],
    });
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }

    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const res = await fetch(this.endpoint, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          if (res.status >= 500 && attempt < this.maxRetries) {
            await new Promise((r) => setTimeout(r, 150 * 2 ** attempt));
            continue;
          }
          throw new Error(`Turso HTTP ${res.status}: ${text || res.statusText}`);
        }
        const json = (await res.json()) as HranaPipelineResponse;
        const out: HranaExecuteResult[] = [];
        for (let i = 0; i < requests.length; i++) {
          const item = json.results[i];
          if (!item) {
            throw new Error(`Turso pipeline missing result at index ${i}`);
          }
          if (item.type === "error") {
            const errMsg = `Turso SQL error${item.error.code ? ` (${item.error.code})` : ""}: ${item.error.message}`;
            if (attempt < this.maxRetries && TRANSIENT_LOCK_RE.test(errMsg)) {
              throw new Error(`__RETRYABLE_LOCK__:${errMsg}`);
            }
            throw new Error(errMsg);
          }
          if (item.response.type !== "execute") {
            throw new Error(`Unexpected Turso response type: ${item.response.type}`);
          }
          out.push(item.response.result);
        }
        return out;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith("__RETRYABLE_LOCK__:")) {
          const cleanErr = new Error(msg.slice("__RETRYABLE_LOCK__:".length));
          lastErr = cleanErr;
          if (attempt < this.maxRetries) {
            await new Promise((r) => setTimeout(r, 150 * 2 ** attempt));
            continue;
          }
          throw cleanErr;
        }
        lastErr = err;
        if (attempt < this.maxRetries && !msg.startsWith("Turso SQL error") && !msg.startsWith("Turso HTTP 4")) {
          await new Promise((r) => setTimeout(r, 150 * 2 ** attempt));
          continue;
        }
        throw err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private mapRows<T extends Record<string, unknown>>(res: HranaExecuteResult): T[] {
    return res.rows.map((row) => {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < res.cols.length; i++) {
        const col = res.cols[i];
        const cell = row[i];
        if (!col) continue;
        obj[col.name] = cell ? fromHranaValue(cell) : null;
      }
      return obj as T;
    });
  }

  async initSchema(meta: IndexFingerprint): Promise<void> {
    if (this.readOnly) return;
    if (this.dialect === "tursodb" && meta.vectorDtype !== "f32") {
      throw new Error(
        `TursoDB (turso://) requires embedding.dtype "f32" for native vector_distance_cos support, got "${meta.vectorDtype}".`,
      );
    }
    const stmts = buildCorpusSchemaStatements(meta, this.dialect);
    await this.batch(stmts.map((sql) => ({ sql })));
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
        {
          sql: "INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)",
          params: ["storage_dialect", this.dialect],
        },
      ]);
      return;
    }
    const existingModel = map.get("embed_model");
    const existingDims = map.get("embed_dims");
    const existingDtype = map.get("vector_dtype");
    if (existingModel && existingModel !== meta.embedModel) {
      throw new Error(
        `Turso index embedding model mismatch: database uses "${existingModel}", config specifies "${meta.embedModel}".`,
      );
    }
    if (existingDims && existingDims !== String(meta.embedDims)) {
      throw new Error(
        `Turso index embedding dimensions mismatch: database uses ${existingDims}, config specifies ${meta.embedDims}.`,
      );
    }
    if (existingDtype && existingDtype !== meta.vectorDtype) {
      throw new Error(
        `Turso index vector dtype mismatch: database uses "${existingDtype}", config specifies "${meta.vectorDtype}".`,
      );
    }
  }

  async query<T extends Record<string, unknown>>(
    sql: string,
    params: readonly SqlValue[] = [],
  ): Promise<T[]> {
    const [res] = await this.sendPipeline([
      {
        type: "execute",
        stmt: { sql, args: params.map(toHranaArg) },
      },
    ]);
    return res ? this.mapRows<T>(res) : [];
  }

  async pipelineQueries(stmts: readonly SqlStatement[]): Promise<Record<string, unknown>[][]> {
    if (stmts.length === 0) return [];
    const results = await this.sendPipeline(
      stmts.map((s) => ({
        type: "execute" as const,
        stmt: { sql: s.sql, args: (s.params ?? []).map(toHranaArg) },
      })),
    );
    return results.map((res) => this.mapRows<Record<string, unknown>>(res));
  }

  async execute(sql: string, params: readonly SqlValue[] = []): Promise<RunResult> {
    if (this.readOnly) {
      throw new Error("Turso database is configured as read-only.");
    }
    return this.withWriteLock(async () => {
      const [res] = await this.sendPipeline([
        {
          type: "execute",
          stmt: { sql, args: params.map(toHranaArg) },
        },
      ]);
      this.ftsSynced = false;
      return {
        changes: res?.affected_row_count ?? 0,
        lastInsertRowid: res?.last_insert_rowid ? Number(res.last_insert_rowid) : 0,
      };
    });
  }

  async batch(stmts: readonly SqlStatement[]): Promise<RunResult[]> {
    if (this.readOnly) {
      throw new Error("Turso database is configured as read-only.");
    }
    if (stmts.length === 0) return [];
    return this.withWriteLock(async () => {
      const requests = [
        { type: "execute" as const, stmt: { sql: "BEGIN IMMEDIATE" } },
        ...stmts.map((s) => ({
          type: "execute" as const,
          stmt: { sql: s.sql, args: (s.params ?? []).map(toHranaArg) },
        })),
        { type: "execute" as const, stmt: { sql: "COMMIT" } },
      ];
      const results = await this.sendPipeline(requests);
      this.ftsSynced = false;
      return results.slice(1, -1).map((res) => ({
        changes: res.affected_row_count,
        lastInsertRowid: res.last_insert_rowid ? Number(res.last_insert_rowid) : 0,
      }));
    });
  }

  private async openFtsMirror(): Promise<RawSqliteDatabase | null> {
    if (this.ftsCacheDir === null) return null;
    if (this.ftsMirrorDb) return this.ftsMirrorDb;
    try {
      const dir = this.ftsCacheDir ?? getCacheDir();
      const dbPath = join(dir, `fts-${getCorpusProfileHash(this.corpusId)}.db`);
      const db = await openRawSqlite(dbPath, { readonly: false });
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
      db.exec(`
        CREATE TABLE IF NOT EXISTS fts_sync_meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS fts_doc_state (
          doc_id     INTEGER PRIMARY KEY,
          indexed_at TEXT NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
          filepath, title, aliases, body,
          tokenize='porter unicode61'
        );
      `);
      this.ftsMirrorDb = db;
      return db;
    } catch {
      return null;
    }
  }

  private async syncFtsMirror(db: RawSqliteDatabase): Promise<void> {
    if (this.ftsSynced) return;
    const wmRows = await this.query<{
      total_active: number;
      max_indexed_at: string;
      id_sum: number;
    }>(`
      SELECT COUNT(*) AS total_active,
             COALESCE(MAX(indexed_at), '') AS max_indexed_at,
             COALESCE(SUM(id), 0) AS id_sum
      FROM documents
      WHERE active = 1
    `);
    const wm = wmRows[0];
    const remoteWatermark = `${Number(wm?.total_active ?? 0)}:${wm?.max_indexed_at ?? ""}:${Number(wm?.id_sum ?? 0)}`;
    const localWmRow = db
      .prepare("SELECT value FROM fts_sync_meta WHERE key = 'watermark'")
      .get() as { value: string } | undefined;
    if (localWmRow?.value === remoteWatermark) {
      this.ftsSynced = true;
      return;
    }

    const remoteDocs = await this.query<{ id: number; indexed_at: string }>(
      "SELECT id, indexed_at FROM documents WHERE active = 1",
    );
    const remoteMap = new Map<number, string>();
    for (const r of remoteDocs) {
      remoteMap.set(Number(r.id), r.indexed_at);
    }

    const localRows = db
      .prepare("SELECT doc_id, indexed_at FROM fts_doc_state")
      .all() as Array<{ doc_id: number; indexed_at: string }>;
    const localMap = new Map<number, string>();
    for (const r of localRows) {
      localMap.set(Number(r.doc_id), r.indexed_at);
    }

    const toDelete: number[] = [];
    for (const localId of localMap.keys()) {
      if (!remoteMap.has(localId)) toDelete.push(localId);
    }

    const toFetch: number[] = [];
    for (const [remoteId, indexedAt] of remoteMap.entries()) {
      if (localMap.get(remoteId) !== indexedAt) {
        toFetch.push(remoteId);
      }
    }

    const fetchedRows: Array<{
      rowid: number;
      filepath: string;
      title: string;
      aliases: string;
      body: string;
    }> = [];
    for (let i = 0; i < toFetch.length; i += 50) {
      const slice = toFetch.slice(i, i + 50);
      const rows = await this.query<{
        rowid: number;
        filepath: string;
        title: string;
        aliases: string;
        body: string;
      }>(
        `SELECT rowid, filepath, title, aliases, body
         FROM documents_fts
         WHERE rowid IN (${slice.map(() => "?").join(", ")})`,
        slice,
      );
      fetchedRows.push(...rows);
    }

    db.exec("BEGIN");
    try {
      const delFts = db.prepare("DELETE FROM documents_fts WHERE rowid = ?");
      const delState = db.prepare("DELETE FROM fts_doc_state WHERE doc_id = ?");
      const insFts = db.prepare(
        "INSERT INTO documents_fts(rowid, filepath, title, aliases, body) VALUES (?, ?, ?, ?, ?)",
      );
      const upsertState = db.prepare(
        "INSERT OR REPLACE INTO fts_doc_state(doc_id, indexed_at) VALUES (?, ?)",
      );
      for (const id of toDelete) {
        delFts.run(id);
        delState.run(id);
      }
      for (const row of fetchedRows) {
        const id = Number(row.rowid);
        delFts.run(id);
        insFts.run(id, row.filepath, row.title, row.aliases, row.body);
        const indexedAt = remoteMap.get(id);
        if (indexedAt !== undefined) {
          upsertState.run(id, indexedAt);
        }
      }
      db.prepare("INSERT OR REPLACE INTO fts_sync_meta(key, value) VALUES ('watermark', ?)").run(
        remoteWatermark,
      );
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback errors
      }
      throw err;
    }

    this.ftsSynced = true;
  }

  private async searchLexicalTursoDbMirror(
    db: RawSqliteDatabase,
    ftsQuery: string,
    opts: LexicalSearchOptions,
  ): Promise<LexicalHit[]> {
    await this.syncFtsMirror(db);
    const hasScopeOrFilter = Boolean(
      (opts.collections && opts.collections.length > 0) || opts.filterDocIdsSql,
    );
    const candidateLimit = hasScopeOrFilter ? Math.max(opts.limit * 25, 1000) : opts.limit;
    const localHits = db
      .prepare(
        `SELECT rowid AS doc_id,
                bm25(documents_fts, 1.5, 4.0, 4.0, 1.0) AS raw_bm25
         FROM documents_fts
         WHERE documents_fts MATCH ?
         ORDER BY raw_bm25 ASC
         LIMIT ?`,
      )
      .all(ftsQuery, candidateLimit) as Array<{ doc_id: number; raw_bm25: number }>;

    if (localHits.length === 0) return [];
    const bm25ById = new Map<number, number>();
    const candidateIds: number[] = [];
    for (const h of localHits) {
      const id = Number(h.doc_id);
      bm25ById.set(id, Number(h.raw_bm25));
      candidateIds.push(id);
    }

    const out: LexicalHit[] = [];
    for (let i = 0; i < candidateIds.length; i += 400) {
      const slice = candidateIds.slice(i, i + 400);
      const where: string[] = [
        "d.active = 1",
        `d.id IN (${slice.map(() => "?").join(", ")})`,
      ];
      const params: SqlValue[] = [...slice];
      if (opts.collections && opts.collections.length > 0) {
        where.push(`d.collection IN (${opts.collections.map(() => "?").join(", ")})`);
        params.push(...opts.collections);
      }
      if (opts.filterDocIdsSql) {
        where.push(`(${opts.filterDocIdsSql})`);
        if (opts.filterDocIdsParams) params.push(...opts.filterDocIdsParams);
      }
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
      }>(
        `SELECT d.id AS doc_id, d.collection, d.path, d.docid, d.title,
                d.ext, d.mime, d.kind, d.size, d.modified_at
         FROM documents d
         WHERE ${where.join(" AND ")}`,
        params,
      );
      for (const r of rows) {
        const docId = Number(r.doc_id);
        const rawBm25 = bm25ById.get(docId) ?? 0;
        const absBm25 = Math.abs(rawBm25);
        out.push({
          docId,
          collection: r.collection,
          path: r.path,
          docid: r.docid,
          title: r.title,
          ext: r.ext,
          mime: r.mime,
          kind: r.kind,
          size: Number(r.size),
          modifiedAt: r.modified_at,
          rawBm25,
          score: absBm25 / (1 + absBm25),
        });
      }
    }

    out.sort((a, b) => a.rawBm25 - b.rawBm25);
    return out.slice(0, opts.limit);
  }

  private async searchLexicalTursoDbFallback(
    ftsQuery: string,
    opts: LexicalSearchOptions,
  ): Promise<LexicalHit[]> {
    const { positives, negatives } = parseFtsTermsForFallback(ftsQuery);
    if (positives.length === 0) return [];

    const haystackExpr = "lower(f.filepath || ' ' || f.title || ' ' || f.aliases || ' ' || f.body)";
    const where: string[] = ["d.active = 1"];
    const params: SqlValue[] = [];
    for (const term of positives) {
      where.push(`${haystackExpr} LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLike(term)}%`);
    }
    for (const neg of negatives) {
      where.push(`${haystackExpr} NOT LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLike(neg)}%`);
    }
    if (opts.collections && opts.collections.length > 0) {
      where.push(`d.collection IN (${opts.collections.map(() => "?").join(", ")})`);
      params.push(...opts.collections);
    }
    if (opts.filterDocIdsSql) {
      where.push(`(${opts.filterDocIdsSql})`);
      if (opts.filterDocIdsParams) params.push(...opts.filterDocIdsParams);
    }
    params.push(Math.max(opts.limit * 5, 100));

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
      filepath: string;
      aliases: string;
      body: string;
    }>(
      `SELECT d.id AS doc_id, d.collection, d.path, d.docid, d.title,
              d.ext, d.mime, d.kind, d.size, d.modified_at,
              f.filepath, f.aliases, f.body
       FROM documents_fts f
       JOIN documents d ON d.id = f.rowid
       WHERE ${where.join(" AND ")}
       LIMIT ?`,
      params,
    );

    const scored: LexicalHit[] = rows.map((r) => {
      const fp = r.filepath.toLowerCase();
      const ti = r.title.toLowerCase();
      const al = r.aliases.toLowerCase();
      const bd = r.body.toLowerCase();
      let weight = 0;
      for (const term of positives) {
        weight += countOccurrences(fp, term) * 1.5;
        weight += countOccurrences(ti, term) * 4.0;
        weight += countOccurrences(al, term) * 4.0;
        weight += countOccurrences(bd, term) * 1.0;
      }
      const rawBm25 = -weight;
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
        rawBm25,
        score: weight / (1 + weight),
      };
    });

    scored.sort((a, b) => a.rawBm25 - b.rawBm25);
    return scored.slice(0, opts.limit);
  }

  async searchLexical(ftsQuery: string, opts: LexicalSearchOptions): Promise<LexicalHit[]> {
    if (this.dialect === "tursodb") {
      const mirror = await this.openFtsMirror();
      if (mirror) {
        return this.searchLexicalTursoDbMirror(mirror, ftsQuery, opts);
      }
      return this.searchLexicalTursoDbFallback(ftsQuery, opts);
    }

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
      SELECT d.id AS doc_id, d.collection, d.path, d.docid, d.title,
             d.ext, d.mime, d.kind, d.size, d.modified_at, f.raw_bm25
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
    const maxPerDoc = opts.maxChunksPerDoc ?? 2;
    const where: string[] = ["d.active = 1"];
    const filterParams: SqlValue[] = [];
    if (opts.collections && opts.collections.length > 0) {
      where.push(`d.collection IN (${opts.collections.map(() => "?").join(", ")})`);
      filterParams.push(...opts.collections);
    }
    if (opts.filterDocIdsSql) {
      where.push(`(${opts.filterDocIdsSql})`);
      if (opts.filterDocIdsParams) filterParams.push(...opts.filterDocIdsParams);
    }

    if (this.dialect === "tursodb") {
      const qBlob = encodeF32LE(queryVecF32);
      const fetchLimit = Math.max(opts.limit * maxPerDoc * 3, opts.limit + 30);
      const sql = `
        SELECT ce.chunk_id, c.doc_id, c.seq, c.embed_key, c.modality,
               c.locator_json, c.char_start, c.char_end, c.text_content,
               d.collection, d.path, d.docid, d.title, d.ext, d.mime,
               d.kind, d.size, d.modified_at,
               vector_distance_cos(ce.embedding, ?) AS distance
        FROM chunk_embeddings ce
        JOIN chunks c ON c.id = ce.chunk_id
        JOIN documents d ON d.id = c.doc_id
        WHERE ${where.join(" AND ")}
        ORDER BY distance ASC
        LIMIT ?
      `;
      const rows = await this.query<Record<string, unknown>>(sql, [
        qBlob,
        ...filterParams,
        fetchLimit,
      ]);
      return capPerDoc(mapTursoVectorRows(rows), opts.limit, maxPerDoc);
    }

    const qBlob = opts.dtype === "f16" ? encodeF16LE(queryVecF32) : encodeF32LE(queryVecF32);

    const hasFilter = Boolean(
      (opts.collections && opts.collections.length > 0) || opts.filterDocIdsSql,
    );
    const maxOverfetch = 2000;
    let fetchK = Math.min(Math.max(opts.limit * 8, 100), maxOverfetch);
    let hits: VectorHit[] = [];

    while (true) {
      const sql = `
        SELECT ce.chunk_id, c.doc_id, c.seq, c.embed_key, c.modality,
               c.locator_json, c.char_start, c.char_end, c.text_content,
               d.collection, d.path, d.docid, d.title, d.ext, d.mime,
               d.kind, d.size, d.modified_at,
               vector_distance_cos(ce.embedding, ?) AS distance
        FROM vector_top_k('idx_chunk_vec', ?, ?) AS v
        JOIN chunk_embeddings ce ON ce.rowid = v.id
        JOIN chunks c ON c.id = ce.chunk_id
        JOIN documents d ON d.id = c.doc_id
        WHERE ${where.join(" AND ")}
        ORDER BY distance ASC
      `;
      const rows = await this.query<Record<string, unknown>>(sql, [
        qBlob,
        qBlob,
        fetchK,
        ...filterParams,
      ]);
      hits = capPerDoc(mapTursoVectorRows(rows), opts.limit, maxPerDoc);
      if (hits.length >= opts.limit || fetchK >= maxOverfetch || !hasFilter) {
        break;
      }
      fetchK = Math.min(fetchK * 2, maxOverfetch);
    }

    if (hits.length < opts.limit && hasFilter) {
      const exactSql = `
        SELECT ce.chunk_id, c.doc_id, c.seq, c.embed_key, c.modality,
               c.locator_json, c.char_start, c.char_end, c.text_content,
               d.collection, d.path, d.docid, d.title, d.ext, d.mime,
               d.kind, d.size, d.modified_at,
               vector_distance_cos(ce.embedding, ?) AS distance
        FROM chunk_embeddings ce
        JOIN chunks c ON c.id = ce.chunk_id
        JOIN documents d ON d.id = c.doc_id
        WHERE ${where.join(" AND ")}
        ORDER BY distance ASC
        LIMIT ?
      `;
      const exactRows = await this.query<Record<string, unknown>>(exactSql, [
        qBlob,
        ...filterParams,
        opts.limit * maxPerDoc,
      ]);
      hits = capPerDoc(mapTursoVectorRows(exactRows), opts.limit, maxPerDoc);
    }

    return hits;
  }

  async getDataVersion(): Promise<number> {
    return 0;
  }

  async close(): Promise<void> {
    if (this.ftsMirrorDb) {
      try {
        this.ftsMirrorDb.close();
      } finally {
        this.ftsMirrorDb = null;
      }
    }
  }
}

function mapTursoVectorRows(rows: Record<string, unknown>[]): VectorHit[] {
  return rows.map((r) => ({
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
    similarity: 1 - Number(r.distance ?? 1),
  }));
}

function capPerDoc(rows: VectorHit[], limit: number, maxPerDoc: number): VectorHit[] {
  const counts = new Map<number, number>();
  const out: VectorHit[] = [];
  for (const row of rows) {
    const c = counts.get(row.docId) ?? 0;
    if (c >= maxPerDoc) continue;
    counts.set(row.docId, c + 1);
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}
