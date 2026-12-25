import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { getCacheDir, getCorpusProfileHash } from "../config/paths.ts";
import { openRawSqlite, type RawSqliteDatabase } from "./local-sqlite.ts";
import { CACHE_SCHEMA_STATEMENTS } from "./schema.ts";

export interface SyncStateRow {
  collection: string;
  relPath: string;
  mtimeMs: number;
  size: number;
  contentHash: string;
  docId: number | null;
}

export interface RerankCacheEntry {
  score: number;
  confidence: number | null;
  rawJson: string | null;
}

export interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  estimatedUsd: number;
  calls: number;
}

export interface UsageRollup {
  last24h: UsageSummary;
  last30d: UsageSummary;
  allTime: UsageSummary;
  rerankCacheRows: number;
  expansionCacheRows: number;
}

export class CacheDb {
  private readonly db: RawSqliteDatabase | null;
  readonly dbPath: string;
  readonly profileHash: string;

  private constructor(db: RawSqliteDatabase | null, dbPath: string, profileHash: string) {
    this.db = db;
    this.dbPath = dbPath;
    this.profileHash = profileHash;
  }

  static async open(
    corpusId: string,
    options: { readOnly?: boolean | undefined; cacheDir?: string | undefined } = {},
  ): Promise<CacheDb> {
    const profileHash = getCorpusProfileHash(corpusId);
    const dir = options.cacheDir ?? getCacheDir();
    const dbPath = join(dir, `cache-${profileHash}.db`);
    try {
      if (options.readOnly) {
        if (!existsSync(dbPath)) {
          return new CacheDb(null, dbPath, profileHash);
        }
        const db = await openRawSqlite(dbPath, { readonly: true });
        db.exec("PRAGMA busy_timeout = 5000;");
        return new CacheDb(db, dbPath, profileHash);
      }
      mkdirSync(dir, { recursive: true });
      const db = await openRawSqlite(dbPath, { readonly: false });
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("PRAGMA synchronous = NORMAL;");
      for (const stmt of CACHE_SCHEMA_STATEMENTS) {
        db.exec(stmt);
      }
      return new CacheDb(db, dbPath, profileHash);
    } catch {
      return new CacheDb(null, dbPath, profileHash);
    }
  }

  getSyncState(collection: string): Map<string, SyncStateRow> {
    const map = new Map<string, SyncStateRow>();
    if (!this.db) return map;
    const rows = this.db
      .prepare(
        "SELECT collection, rel_path, mtime_ms, size, content_hash, doc_id FROM file_sync_state WHERE collection = ?",
      )
      .all(collection) as Array<{
      collection: string;
      rel_path: string;
      mtime_ms: number;
      size: number;
      content_hash: string;
      doc_id: number | null;
    }>;
    for (const r of rows) {
      map.set(r.rel_path, {
        collection: r.collection,
        relPath: r.rel_path,
        mtimeMs: Number(r.mtime_ms),
        size: Number(r.size),
        contentHash: r.content_hash,
        docId: r.doc_id === null ? null : Number(r.doc_id),
      });
    }
    return map;
  }

  upsertSyncState(row: SyncStateRow): void {
    if (!this.db) return;
    try {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO file_sync_state(collection, rel_path, mtime_ms, size, content_hash, doc_id)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(row.collection, row.relPath, row.mtimeMs, row.size, row.contentHash, row.docId);
    } catch {
      // Read-only cache DB
    }
  }

  deleteSyncState(collection: string, relPath: string): void {
    if (!this.db) return;
    try {
      this.db
        .prepare("DELETE FROM file_sync_state WHERE collection = ? AND rel_path = ?")
        .run(collection, relPath);
    } catch {
      // Read-only cache DB
    }
  }

  clearCollectionSyncState(collection: string): void {
    if (!this.db) return;
    try {
      this.db.prepare("DELETE FROM file_sync_state WHERE collection = ?").run(collection);
    } catch {
      // Read-only cache DB
    }
  }

  getRerankCache(
    model: string,
    queryHash: string,
    embedKey: string,
    rubricHash: string,
  ): RerankCacheEntry | null {
    if (!this.db) return null;
    const row = this.db
      .prepare(
        `SELECT score, confidence, raw_json
         FROM rerank_cache
         WHERE model = ? AND query_hash = ? AND embed_key = ? AND rubric_hash = ?`,
      )
      .get(model, queryHash, embedKey, rubricHash) as
      | { score: number; confidence: number | null; raw_json: string | null }
      | undefined;
    if (!row) return null;
    try {
      this.db
        .prepare(
          `UPDATE rerank_cache SET last_hit_at = ?
           WHERE model = ? AND query_hash = ? AND embed_key = ? AND rubric_hash = ?`,
        )
        .run(Date.now(), model, queryHash, embedKey, rubricHash);
    } catch {
      // Read-only cache DB
    }
    return {
      score: Number(row.score),
      confidence: row.confidence === null ? null : Number(row.confidence),
      rawJson: row.raw_json,
    };
  }

  setRerankCache(
    model: string,
    queryHash: string,
    embedKey: string,
    rubricHash: string,
    entry: RerankCacheEntry,
  ): void {
    if (!this.db) return;
    const now = Date.now();
    try {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO rerank_cache(model, query_hash, embed_key, rubric_hash, score, confidence, raw_json, created_at, last_hit_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          model,
          queryHash,
          embedKey,
          rubricHash,
          entry.score,
          entry.confidence,
          entry.rawJson,
          now,
          now,
        );
    } catch {
      // Read-only cache DB
    }
  }

  pruneRerankCache(maxRows = 50_000, ttlDays = 30): number {
    if (!this.db) return 0;
    try {
      const cutoff = Date.now() - ttlDays * 86_400_000;
      const expired = this.db
        .prepare("DELETE FROM rerank_cache WHERE last_hit_at < ?")
        .run(cutoff);
      const countRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM rerank_cache").get() as {
        cnt: number;
      };
      let totalRemoved = Number(expired.changes);
      const excess = Number(countRow.cnt) - maxRows;
      if (excess > 0) {
        const lru = this.db
          .prepare(
            `DELETE FROM rerank_cache WHERE rowid IN (
               SELECT rowid FROM rerank_cache ORDER BY last_hit_at ASC LIMIT ?
             )`,
          )
          .run(excess);
        totalRemoved += Number(lru.changes);
      }
      return totalRemoved;
    } catch {
      return 0;
    }
  }

  getExpansionCache(model: string, queryHash: string): string | null {
    if (!this.db) return null;
    const row = this.db
      .prepare("SELECT result_json FROM expansion_cache WHERE model = ? AND query_hash = ?")
      .get(model, queryHash) as { result_json: string } | undefined;
    return row?.result_json ?? null;
  }

  setExpansionCache(model: string, queryHash: string, resultJson: string): void {
    if (!this.db) return;
    try {
      this.db
        .prepare(
          "INSERT OR REPLACE INTO expansion_cache(model, query_hash, result_json, created_at) VALUES (?, ?, ?, ?)",
        )
        .run(model, queryHash, resultJson, Date.now());
    } catch {
      // Read-only cache DB
    }
  }

  getEnrichmentCache(
    model: string,
    contentHash: string,
    pageRange: string,
    kind: string,
  ): string | null {
    if (!this.db) return null;
    const row = this.db
      .prepare(
        "SELECT extracted_text FROM enrichment_cache WHERE model = ? AND content_hash = ? AND page_range = ? AND kind = ?",
      )
      .get(model, contentHash, pageRange, kind) as { extracted_text: string } | undefined;
    return row?.extracted_text ?? null;
  }

  setEnrichmentCache(
    model: string,
    contentHash: string,
    pageRange: string,
    kind: string,
    extractedText: string,
  ): void {
    if (!this.db) return;
    try {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO enrichment_cache(model, content_hash, page_range, kind, extracted_text, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(model, contentHash, pageRange, kind, extractedText, Date.now());
    } catch {
      // Read-only cache DB
    }
  }

  logApiUsage(entry: {
    command: string;
    model: string;
    operation: string;
    inputTokens: number;
    outputTokens: number;
    estimatedUsd: number;
    latencyMs: number;
  }): void {
    if (!this.db) return;
    try {
      this.db
        .prepare(
          `INSERT INTO api_usage_log(ts, command, model, operation, input_tokens, output_tokens, estimated_usd, latency_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          Date.now(),
          entry.command,
          entry.model,
          entry.operation,
          entry.inputTokens,
          entry.outputTokens,
          entry.estimatedUsd,
          entry.latencyMs,
        );
    } catch {
      // Read-only cache DB
    }
  }

  getUsageRollup(): UsageRollup {
    const empty: UsageSummary = { inputTokens: 0, outputTokens: 0, estimatedUsd: 0, calls: 0 };
    if (!this.db) {
      return {
        last24h: empty,
        last30d: empty,
        allTime: empty,
        rerankCacheRows: 0,
        expansionCacheRows: 0,
      };
    }
    const now = Date.now();
    const sumSince = (since: number): UsageSummary => {
      const row = this.db!.prepare(
        `SELECT COALESCE(SUM(input_tokens), 0) AS inp,
                COALESCE(SUM(output_tokens), 0) AS outp,
                COALESCE(SUM(estimated_usd), 0) AS usd,
                COUNT(*) AS calls
         FROM api_usage_log
         WHERE ts >= ?`,
      ).get(since) as { inp: number; outp: number; usd: number; calls: number };
      return {
        inputTokens: Number(row.inp),
        outputTokens: Number(row.outp),
        estimatedUsd: Number(row.usd),
        calls: Number(row.calls),
      };
    };
    const rerankCnt = this.db.prepare("SELECT COUNT(*) AS cnt FROM rerank_cache").get() as {
      cnt: number;
    };
    const expCnt = this.db.prepare("SELECT COUNT(*) AS cnt FROM expansion_cache").get() as {
      cnt: number;
    };
    return {
      last24h: sumSince(now - 86_400_000),
      last30d: sumSince(now - 30 * 86_400_000),
      allTime: sumSince(0),
      rerankCacheRows: Number(rerankCnt.cnt),
      expansionCacheRows: Number(expCnt.cnt),
    };
  }

  close(): void {
    this.db?.close();
  }
}

export interface LockHandle {
  lockPath: string;
  release(): void;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function acquireIndexingLock(corpusId: string, cacheDir?: string): LockHandle {
  const dir = cacheDir ?? getCacheDir();
  mkdirSync(dir, { recursive: true });
  const lockPath = join(dir, `${getCorpusProfileHash(corpusId)}.lock`);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), {
        encoding: "utf8",
        flag: "wx",
      });
      return {
        lockPath,
        release(): void {
          try {
            unlinkSync(lockPath);
          } catch {
            // Already removed
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const raw = readFileSync(lockPath, "utf8");
        const parsed = JSON.parse(raw) as { pid?: number };
        if (typeof parsed.pid === "number" && isProcessAlive(parsed.pid)) {
          throw new Error(
            `Another ezidx indexing process (PID ${parsed.pid}) holds lock ${lockPath}.`,
          );
        }
        // Stale lock from exited process — replace atomically.
        unlinkSync(lockPath);
      } catch (inner) {
        if (inner instanceof Error && inner.message.startsWith("Another ezidx indexing process")) {
          throw inner;
        }
        try {
          unlinkSync(lockPath);
        } catch {
          // Ignore race
        }
      }
    }
  }
  throw new Error(`Failed to acquire indexing lock at ${lockPath}.`);
}
