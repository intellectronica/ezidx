import type { CacheDb } from "../storage/cache-db.ts";
import type { StorageAdapter } from "../storage/types.ts";

export interface CleanupReport {
  inactiveDocsRemoved: number;
  orphanedChunksRemoved: number;
  orphanedEmbeddingsRemoved: number;
  orphanedContentRemoved: number;
  rerankCachePruned: number;
  optimizedFts: boolean;
  vacuumed: boolean;
}

export async function runCleanup(
  storage: StorageAdapter,
  opts: { dryRun?: boolean | undefined; cacheDb?: CacheDb | undefined } = {},
): Promise<CleanupReport> {
  const inactiveRow = await storage.query<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM documents WHERE active = 0",
  );
  const orphanChunksRow = await storage.query<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM chunks WHERE doc_id NOT IN (SELECT id FROM documents WHERE active = 1)",
  );
  const orphanEmbRow = await storage.query<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM chunk_embeddings WHERE chunk_id NOT IN (SELECT id FROM chunks)",
  );
  const orphanContentRow = await storage.query<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM content WHERE text_hash NOT IN (SELECT text_hash FROM documents WHERE active = 1)",
  );

  const report: CleanupReport = {
    inactiveDocsRemoved: Number(inactiveRow[0]?.cnt ?? 0),
    orphanedChunksRemoved: Number(orphanChunksRow[0]?.cnt ?? 0),
    orphanedEmbeddingsRemoved: Number(orphanEmbRow[0]?.cnt ?? 0),
    orphanedContentRemoved: Number(orphanContentRow[0]?.cnt ?? 0),
    rerankCachePruned: 0,
    optimizedFts: false,
    vacuumed: false,
  };

  if (opts.dryRun) return report;

  await storage.batch([
    { sql: "DELETE FROM chunk_embeddings WHERE chunk_id NOT IN (SELECT id FROM chunks)" },
    { sql: "DELETE FROM chunks WHERE doc_id NOT IN (SELECT id FROM documents WHERE active = 1)" },
    { sql: "DELETE FROM document_metadata WHERE doc_id NOT IN (SELECT id FROM documents WHERE active = 1)" },
    { sql: "DELETE FROM documents_fts WHERE rowid NOT IN (SELECT id FROM documents WHERE active = 1)" },
    { sql: "DELETE FROM documents WHERE active = 0" },
    { sql: "DELETE FROM content WHERE text_hash NOT IN (SELECT text_hash FROM documents)" },
  ]);

  if (opts.cacheDb) {
    report.rerankCachePruned = opts.cacheDb.pruneRerankCache();
  }

  try {
    await storage.execute("INSERT INTO documents_fts(documents_fts) VALUES ('optimize')");
    report.optimizedFts = true;
  } catch {
    // Non-fatal
  }

  if (storage.driver === "sqlite") {
    try {
      await storage.execute("VACUUM");
      report.vacuumed = true;
    } catch {
      // Non-fatal
    }
  }

  return report;
}
