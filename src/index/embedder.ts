import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  resolveCollectionFormats,
  resolveCollectionMetadataConfig,
} from "../config/loader.ts";
import type { EzidxConfig } from "../config/schema.ts";
import { prepareDocumentChunks, type PreparedChunk } from "../chunk/chunker.ts";
import { extractFile } from "../extract/index.ts";
import type { GeminiClients } from "../gemini/client.ts";
import { embedItems, type EmbeddingInputItem } from "../gemini/embeddings.ts";
import { estimateCostUsd, estimateTokensFromChars } from "../gemini/pricing.ts";
import type { CacheDb } from "../storage/cache-db.ts";
import type { SqlStatement, StorageAdapter } from "../storage/types.ts";

export interface EmbedRunStats {
  pendingChunks: number;
  reusedFromCache: number;
  embeddedChunks: number;
  apiCalls: number;
  estimatedTextTokens: number;
  estimatedImageTokens: number;
  estimatedUsd: number;
  latencyMs: number;
  warnings: string[];
}

export async function embedPendingChunks(
  config: EzidxConfig,
  storage: StorageAdapter,
  opts: {
    collections?: readonly string[] | undefined;
    force?: boolean | undefined;
    dryRun?: boolean | undefined;
    cacheDb?: CacheDb | undefined;
    getGeminiClients?: (() => GeminiClients) | undefined;
    onProgress?: ((message: string) => void) | undefined;
  } = {},
): Promise<EmbedRunStats> {
  const warnings: string[] = [];
  const t0 = performance.now();

  if (opts.force && !opts.dryRun) {
    if (opts.collections && opts.collections.length > 0) {
      await storage.execute(
        `DELETE FROM chunk_embeddings WHERE chunk_id IN (
           SELECT c.id FROM chunks c JOIN documents d ON d.id = c.doc_id
           WHERE d.collection IN (${opts.collections.map(() => "?").join(", ")})
         )`,
        opts.collections,
      );
    } else {
      await storage.execute("DELETE FROM chunk_embeddings");
    }
  }

  const where: string[] = ["d.active = 1", "ce.chunk_id IS NULL"];
  const params: string[] = [];
  if (opts.collections && opts.collections.length > 0) {
    where.push(`d.collection IN (${opts.collections.map(() => "?").join(", ")})`);
    params.push(...opts.collections);
  }

  let pendingRows: Array<{
    chunk_id: number;
    doc_id: number;
    seq: number;
    embed_key: string;
    modality: string;
    text_content: string;
    collection: string;
    path: string;
    title: string;
    aliases: string;
    locator_json: string;
  }> = [];
  try {
    pendingRows = await storage.query<{
      chunk_id: number;
      doc_id: number;
      seq: number;
      embed_key: string;
      modality: string;
      text_content: string;
      collection: string;
      path: string;
      title: string;
      aliases: string;
      locator_json: string;
    }>(
      `SELECT c.id AS chunk_id, c.doc_id, c.seq, c.embed_key, c.modality, c.text_content,
              d.collection, d.path, d.title, d.aliases, c.locator_json
       FROM chunks c
       JOIN documents d ON d.id = c.doc_id
       LEFT JOIN chunk_embeddings ce ON ce.chunk_id = c.id
       WHERE ${where.join(" AND ")}
       ORDER BY c.doc_id ASC, c.seq ASC`,
      params,
    );
  } catch (err) {
    if (!opts.dryRun || !(err instanceof Error && /no such table/i.test(err.message))) {
      throw err;
    }
  }

  if (pendingRows.length === 0) {
    return {
      pendingChunks: 0,
      reusedFromCache: 0,
      embeddedChunks: 0,
      apiCalls: 0,
      estimatedTextTokens: 0,
      estimatedImageTokens: 0,
      estimatedUsd: 0,
      latencyMs: Math.round(performance.now() - t0),
      warnings,
    };
  }

  // First reuse any matching embed_key already stored in chunk_embeddings.
  const keys = [...new Set(pendingRows.map((r) => r.embed_key))];
  const existingByKey = new Map<string, Uint8Array>();
  for (let i = 0; i < keys.length; i += 200) {
    const slice = keys.slice(i, i + 200);
    const rows = await storage.query<{ embed_key: string; embedding: Uint8Array }>(
      `SELECT embed_key, embedding FROM chunk_embeddings WHERE embed_key IN (${slice.map(() => "?").join(", ")})`,
      slice,
    );
    for (const r of rows) {
      if (!existingByKey.has(r.embed_key)) {
        existingByKey.set(r.embed_key, r.embedding);
      }
    }
  }

  const reuseStmts: SqlStatement[] = [];
  const toEmbed: typeof pendingRows = [];
  for (const row of pendingRows) {
    const cachedVec = existingByKey.get(row.embed_key);
    if (cachedVec) {
      reuseStmts.push({
        sql: "INSERT OR REPLACE INTO chunk_embeddings(chunk_id, embed_key, embedding) VALUES (?, ?, ?)",
        params: [Number(row.chunk_id), row.embed_key, cachedVec],
      });
    } else {
      toEmbed.push(row);
    }
  }

  if (reuseStmts.length > 0 && !opts.dryRun) {
    await storage.batch(reuseStmts);
  }

  // Cache re-extracted multimodal payloads per document so PDF/image bytes are never stored in SQLite.
  const docMediaCache = new Map<string, PreparedChunk[]>();
  const uniqueItems: EmbeddingInputItem[] = [];
  const chunksByEmbedKey = new Map<string, number[]>();
  let estTextTokens = 0;
  let estImageTokens = 0;

  for (const row of toEmbed) {
    const chunkId = Number(row.chunk_id);
    const list = chunksByEmbedKey.get(row.embed_key);
    if (list) {
      list.push(chunkId);
      continue;
    }
    chunksByEmbedKey.set(row.embed_key, [chunkId]);

    if (row.modality === "pdf_page" || row.modality === "image") {
      const colConfig = config.collections[row.collection];
      const docKey = `${row.collection}/${row.path}`;
      let prepared = docMediaCache.get(docKey);
      if (!prepared && colConfig) {
        const absPath = join(colConfig.path, row.path);
        if (existsSync(absPath)) {
          const bytes = new Uint8Array(readFileSync(absPath));
          const extracted = await extractFile(row.path, bytes, {
            formats: resolveCollectionFormats(config.indexing.formats, colConfig.formats),
            metadata: resolveCollectionMetadataConfig(config.indexing.metadata, colConfig.metadata),
            pdfMode: colConfig.pdf_mode ?? config.indexing.pdf_mode,
            maxChunkChars: config.indexing.chunk_tokens * 4,
            overlapChars: config.indexing.chunk_overlap_tokens * 4,
          });
          if (extracted) {
            prepared = prepareDocumentChunks(extracted, {
              embedModel: config.gemini.embedding.model,
              dimensions: config.gemini.embedding.dimensions,
              chunkTokens: config.indexing.chunk_tokens,
              overlapTokens: config.indexing.chunk_overlap_tokens,
            });
            docMediaCache.set(docKey, prepared);
          }
        }
      }
      const match = prepared?.[Number(row.seq)];
      if (match?.inlineMedia) {
        uniqueItems.push({
          id: row.embed_key,
          modality: row.modality,
          inlineMedia: match.inlineMedia,
        });
        estImageTokens += 258;
        continue;
      }
      warnings.push(
        `Source file unavailable for multimodal chunk ${docKey}#${row.seq}; falling back to text metadata.`,
      );
    }

    let headingPath: string[] | undefined;
    try {
      const loc = JSON.parse(row.locator_json) as { heading_path?: string[] };
      headingPath = loc.heading_path;
    } catch {
      // Ignore
    }
    const baseTitle = row.title && row.title.trim().length > 0 ? row.title.trim() : "none";
    const withAlias = row.aliases.trim().length > 0 ? `${baseTitle} (aka ${row.aliases.replace(/ \| /g, ", ")})` : baseTitle;
    const text =
      headingPath && headingPath.length > 0
        ? `title: ${withAlias} | path: ${headingPath.join(" > ")} | text: ${row.text_content}`
        : `title: ${withAlias} | text: ${row.text_content}`;

    uniqueItems.push({
      id: row.embed_key,
      modality: "text",
      text,
    });
    estTextTokens += estimateTokensFromChars(text.length);
  }

  if (opts.dryRun) {
    return {
      pendingChunks: pendingRows.length,
      reusedFromCache: reuseStmts.length,
      embeddedChunks: toEmbed.length,
      apiCalls: Math.ceil(uniqueItems.length / config.gemini.embedding.batch_size),
      estimatedTextTokens: estTextTokens,
      estimatedImageTokens: estImageTokens,
      estimatedUsd: estimateCostUsd(config.gemini.embedding.model, estTextTokens, estImageTokens, 0),
      latencyMs: Math.round(performance.now() - t0),
      warnings,
    };
  }

  if (!opts.getGeminiClients) {
    throw new Error("Gemini client factory is required to embed pending chunks.");
  }
  const clients = opts.getGeminiClients();

  const { stats } = await embedItems(clients, uniqueItems, {
    model: config.gemini.embedding.model,
    dimensions: config.gemini.embedding.dimensions,
    dtype: config.gemini.embedding.dtype,
    batchSize: config.gemini.embedding.batch_size,
    concurrency: config.gemini.embedding.concurrency,
    maxRetries: config.gemini.max_retries,
    cacheDb: opts.cacheDb,
    command: "embed",
    onBatchDone: async (batchResults, batchStats) => {
      // Crash-safe incremental commit after every completed batch!
      const stmts: SqlStatement[] = [];
      for (const res of batchResults) {
        const targetIds = chunksByEmbedKey.get(res.id) ?? [];
        for (const chunkId of targetIds) {
          stmts.push({
            sql: "INSERT OR REPLACE INTO chunk_embeddings(chunk_id, embed_key, embedding) VALUES (?, ?, ?)",
            params: [chunkId, res.id, res.blob],
          });
        }
      }
      await storage.batch(stmts);
      opts.onProgress?.(
        `Embedded batch of ${batchStats.itemsEmbedded} unique chunk(s) ($${batchStats.estimatedUsd.toFixed(5)})`,
      );
    },
  });

  return {
    pendingChunks: pendingRows.length,
    reusedFromCache: reuseStmts.length,
    embeddedChunks: toEmbed.length,
    apiCalls: stats.apiCalls,
    estimatedTextTokens: stats.estimatedTextTokens,
    estimatedImageTokens: stats.estimatedImageTokens,
    estimatedUsd: stats.estimatedUsd,
    latencyMs: Math.round(performance.now() - t0),
    warnings,
  };
}
