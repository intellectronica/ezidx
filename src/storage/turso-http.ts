import { encodeF16LE, encodeF32LE } from "./f16.ts";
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

export function normalizeTursoEndpoint(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  const httpUrl = trimmed.startsWith("libsql://")
    ? `https://${trimmed.slice("libsql://".length)}`
    : trimmed;
  return `${httpUrl}/v2/pipeline`;
}

export interface TursoHttpOptions {
  url: string;
  authToken?: string | undefined;
  readOnly?: boolean | undefined;
  timeoutMs?: number | undefined;
  maxRetries?: number | undefined;
}

export class TursoHttpAdapter implements StorageAdapter {
  readonly driver = "turso-http" as const;
  readonly readOnly: boolean;
  private readonly endpoint: string;
  private readonly authToken: string | undefined;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;

  constructor(options: TursoHttpOptions) {
    this.endpoint = normalizeTursoEndpoint(options.url);
    this.authToken = options.authToken;
    this.readOnly = Boolean(options.readOnly);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 2;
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
            throw new Error(
              `Turso SQL error${item.error.code ? ` (${item.error.code})` : ""}: ${item.error.message}`,
            );
          }
          if (item.response.type !== "execute") {
            throw new Error(`Unexpected Turso response type: ${item.response.type}`);
          }
          out.push(item.response.result);
        }
        return out;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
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
    const stmts = buildCorpusSchemaStatements(meta, "turso");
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
    const [res] = await this.sendPipeline([
      {
        type: "execute",
        stmt: { sql, args: params.map(toHranaArg) },
      },
    ]);
    return {
      changes: res?.affected_row_count ?? 0,
      lastInsertRowid: res?.last_insert_rowid ? Number(res.last_insert_rowid) : 0,
    };
  }

  async batch(stmts: readonly SqlStatement[]): Promise<RunResult[]> {
    if (this.readOnly) {
      throw new Error("Turso database is configured as read-only.");
    }
    if (stmts.length === 0) return [];
    const requests = [
      { type: "execute" as const, stmt: { sql: "BEGIN IMMEDIATE" } },
      ...stmts.map((s) => ({
        type: "execute" as const,
        stmt: { sql: s.sql, args: (s.params ?? []).map(toHranaArg) },
      })),
      { type: "execute" as const, stmt: { sql: "COMMIT" } },
    ];
    const results = await this.sendPipeline(requests);
    return results.slice(1, -1).map((res) => ({
      changes: res.affected_row_count,
      lastInsertRowid: res.last_insert_rowid ? Number(res.last_insert_rowid) : 0,
    }));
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
    const qBlob = opts.dtype === "f16" ? encodeF16LE(queryVecF32) : encodeF32LE(queryVecF32);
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
    // Stateless HTTP client — no persistent socket to close.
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
