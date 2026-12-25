import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  resolveCollectionFormats,
  resolveCollectionMetadataConfig,
} from "../config/loader.ts";
import type { EzidxConfig } from "../config/schema.ts";
import { prepareDocumentChunks } from "../chunk/chunker.ts";
import { extractFile } from "../extract/index.ts";
import type { GeminiClients } from "../gemini/client.ts";
import { createSdkHeliumCaller, extractVisualTextWithHelium, type HeliumCaller } from "../gemini/helium.ts";
import { extractNormalizedMetadataEntries } from "../metadata/normalize.ts";
import { normalizeCjkForFts } from "../search/fts.ts";
import type { CacheDb } from "../storage/cache-db.ts";
import type { SqlStatement, StorageAdapter } from "../storage/types.ts";
import { scanCollectionFiles } from "./scanner.ts";

const RACY_SYNC_WINDOW_MS = 2000;

export interface UpdateCollectionStats {
  collection: string;
  scanned: number;
  skippedUnchanged: number;
  skippedUnsupported: number;
  added: number;
  updated: number;
  deactivated: number;
  chunksCreated: number;
  warnings: string[];
}

export interface UpdateOptions {
  collections?: readonly string[] | undefined;
  dryRun?: boolean | undefined;
  cacheDb?: CacheDb | undefined;
  getGeminiClients?: (() => GeminiClients) | undefined;
  heliumCaller?: HeliumCaller | undefined;
  onProgress?: ((message: string) => void) | undefined;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function toIsoOrNull(ms: number): string | null {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export async function updateCollections(
  config: EzidxConfig,
  storage: StorageAdapter,
  opts: UpdateOptions = {},
): Promise<UpdateCollectionStats[]> {
  const targetNames =
    opts.collections && opts.collections.length > 0
      ? [...opts.collections]
      : Object.keys(config.collections);

  const allStats: UpdateCollectionStats[] = [];

  for (const colName of targetNames) {
    const colConfig = config.collections[colName];
    if (!colConfig) {
      throw new Error(`Unknown collection "${colName}".`);
    }
    const { files, warnings } = scanCollectionFiles(colName, colConfig, config);
    const stats: UpdateCollectionStats = {
      collection: colName,
      scanned: files.length,
      skippedUnchanged: 0,
      skippedUnsupported: 0,
      added: 0,
      updated: 0,
      deactivated: 0,
      chunksCreated: 0,
      warnings: [...warnings],
    };

    const syncMap = opts.cacheDb?.getSyncState(colName) ?? new Map();
    let existingRows: Array<{
      id: number;
      path: string;
      content_hash: string;
      active: number;
    }> = [];
    try {
      existingRows = await storage.query<{
        id: number;
        path: string;
        content_hash: string;
        active: number;
      }>("SELECT id, path, content_hash, active FROM documents WHERE collection = ?", [colName]);
    } catch (err) {
      if (!opts.dryRun || !(err instanceof Error && /no such table/i.test(err.message))) {
        throw err;
      }
    }
    const existingByPath = new Map(existingRows.map((r) => [r.path, r]));
    const seenPaths = new Set<string>();
    const scanStartMs = Date.now();
    let hasAnyEmbeddings = false;
    if (!opts.dryRun) {
      try {
        const embCheck = await storage.query<{ ok: number }>(
          "SELECT 1 AS ok FROM chunk_embeddings LIMIT 1",
        );
        hasAnyEmbeddings = embCheck.length > 0;
      } catch {
        hasAnyEmbeddings = false;
      }
    }

    const effectiveFormats = resolveCollectionFormats(config.indexing.formats, colConfig.formats);
    const effectiveMeta = resolveCollectionMetadataConfig(config.indexing.metadata, colConfig.metadata);
    const effectivePdfMode = colConfig.pdf_mode ?? config.indexing.pdf_mode;
    const effectiveVision = colConfig.vision_extract ?? config.gemini.llm.vision_extract;

    for (const file of files) {
      seenPaths.add(file.relPath);
      const sync = syncMap.get(file.relPath);
      const existing = existingByPath.get(file.relPath);

      // Stage 1: fast stat check (with git's 2s racily-clean guard).
      if (
        sync &&
        existing &&
        existing.active === 1 &&
        sync.size === file.size &&
        sync.mtimeMs > 0 &&
        Math.abs(sync.mtimeMs - file.mtimeMs) < 1
      ) {
        stats.skippedUnchanged += 1;
        continue;
      }

      const rawBytes = new Uint8Array(readFileSync(file.absPath));
      const contentHash = sha256Hex(rawBytes);
      const recordedMtime =
        Math.abs(scanStartMs - file.mtimeMs) <= RACY_SYNC_WINDOW_MS ? -1 : file.mtimeMs;

      // Stage 2: SHA-256 byte check so vault-git-sync mtime churn costs zero re-extraction/re-embedding.
      if (existing && existing.active === 1 && existing.content_hash === contentHash) {
        stats.skippedUnchanged += 1;
        if (!opts.dryRun) {
          opts.cacheDb?.upsertSyncState({
            collection: colName,
            relPath: file.relPath,
            mtimeMs: recordedMtime,
            size: file.size,
            contentHash,
            docId: Number(existing.id),
          });
        }
        continue;
      }

      const makeHeliumCaller = (): HeliumCaller | undefined => {
        if (effectiveVision === "never") return undefined;
        if (opts.heliumCaller) return opts.heliumCaller;
        if (opts.getGeminiClients) return createSdkHeliumCaller(opts.getGeminiClients());
        return undefined;
      };
      const hCaller = effectiveVision !== "never" ? makeHeliumCaller() : undefined;

      const extracted = await extractFile(file.relPath, rawBytes, {
        formats: effectiveFormats,
        metadata: effectiveMeta,
        pdfMode: effectivePdfMode,
        maxChunkChars: config.indexing.chunk_tokens * 4,
        overlapChars: config.indexing.chunk_overlap_tokens * 4,
        onVisualPageOcr:
          hCaller && (effectiveVision === "scanned_only" || effectiveVision === "always")
            ? async (pageNum, pdfBytes): Promise<string> => {
                const res = await extractVisualTextWithHelium(hCaller, {
                  model: config.gemini.llm.model,
                  thinkingLevel: config.gemini.llm.thinking_level,
                  bytes: pdfBytes,
                  mimeType: "application/pdf",
                  contentHash,
                  pageRange: String(pageNum),
                  kind: "pdf_ocr",
                  cacheDb: opts.cacheDb,
                  maxRetries: config.gemini.max_retries,
                });
                return res.text;
              }
            : undefined,
        onCaptionImage:
          hCaller && effectiveVision === "always"
            ? async (imgBytes, imgMime): Promise<string> => {
                const res = await extractVisualTextWithHelium(hCaller, {
                  model: config.gemini.llm.model,
                  thinkingLevel: config.gemini.llm.thinking_level,
                  bytes: imgBytes,
                  mimeType: imgMime,
                  contentHash,
                  pageRange: "0",
                  kind: "image_caption",
                  cacheDb: opts.cacheDb,
                  maxRetries: config.gemini.max_retries,
                });
                return res.text;
              }
            : undefined,
      });

      if (!extracted) {
        stats.skippedUnsupported += 1;
        continue;
      }
      for (const w of extracted.warnings) stats.warnings.push(`${file.relPath}: ${w}`);

      if (opts.dryRun) {
        if (existing) stats.updated += 1;
        else stats.added += 1;
        const previewChunks = prepareDocumentChunks(extracted, {
          embedModel: config.gemini.embedding.model,
          dimensions: config.gemini.embedding.dimensions,
          chunkTokens: config.indexing.chunk_tokens,
          overlapTokens: config.indexing.chunk_overlap_tokens,
        });
        stats.chunksCreated += previewChunks.length;
        continue;
      }

      const nowIso = new Date().toISOString();
      const createdAt = toIsoOrNull(file.birthtimeMs);
      const modifiedAt = toIsoOrNull(file.mtimeMs) ?? nowIso;
      const docid = contentHash.slice(0, 6);
      const textHash = sha256Hex(extracted.bodyText);
      const aliasesStr = extracted.aliases.join(" | ");
      const metaJson = JSON.stringify(extracted.rawMetadata);

      const preparedChunks = prepareDocumentChunks(extracted, {
        embedModel: config.gemini.embedding.model,
        dimensions: config.gemini.embedding.dimensions,
        chunkTokens: config.indexing.chunk_tokens,
        overlapTokens: config.indexing.chunk_overlap_tokens,
      });
      const metaEntries = extractNormalizedMetadataEntries(extracted, {
        collection: colName,
        relPath: file.relPath,
        ext: extracted.ext,
        mime: extracted.mime,
        kind: extracted.kind,
        size: file.size,
        createdAt,
        modifiedAt,
        pageCount: extracted.pageCount,
        wordCount: extracted.wordCount,
      });

      // Preserve any existing chunk_embeddings by embed_key.
      const uniqueKeys = [...new Set(preparedChunks.map((c) => c.embedKey))];
      const existingEmbeds = new Map<string, Uint8Array>();
      if (hasAnyEmbeddings && uniqueKeys.length > 0) {
        const embRows = await storage.query<{ embed_key: string; embedding: Uint8Array }>(
          `SELECT embed_key, embedding FROM chunk_embeddings WHERE embed_key IN (${uniqueKeys.map(() => "?").join(", ")})`,
          uniqueKeys,
        );
        for (const r of embRows) {
          if (!existingEmbeds.has(r.embed_key)) {
            existingEmbeds.set(r.embed_key, r.embedding);
          }
        }
      }

      const ftsFilepath = `${colName}/${file.relPath}`;
      const ftsTitle = normalizeCjkForFts(extracted.title);
      const ftsAliases = normalizeCjkForFts(aliasesStr);
      const ftsBody = normalizeCjkForFts(extracted.ftsBodyText ?? extracted.bodyText);

      const batchStmts: SqlStatement[] = [];
      let docId: number;
      if (existing) {
        docId = Number(existing.id);
        batchStmts.push(
          {
            sql: "INSERT OR IGNORE INTO content(text_hash, text_body, created_at) VALUES (?, ?, ?)",
            params: [textHash, extracted.bodyText, nowIso],
          },
          {
            sql: `UPDATE documents
                  SET docid = ?, title = ?, aliases = ?, ext = ?, mime = ?, kind = ?,
                      size = ?, page_count = ?, word_count = ?, created_at = ?, modified_at = ?,
                      content_hash = ?, text_hash = ?, metadata_json = ?, active = 1, indexed_at = ?
                  WHERE id = ?`,
            params: [
              docid,
              extracted.title,
              aliasesStr,
              extracted.ext,
              extracted.mime,
              extracted.kind,
              file.size,
              extracted.pageCount,
              extracted.wordCount,
              createdAt,
              modifiedAt,
              contentHash,
              textHash,
              metaJson,
              nowIso,
              docId,
            ],
          },
        );
        stats.updated += 1;
      } else {
        const docResults = await storage.batch([
          {
            sql: "INSERT OR IGNORE INTO content(text_hash, text_body, created_at) VALUES (?, ?, ?)",
            params: [textHash, extracted.bodyText, nowIso],
          },
          {
            sql: `INSERT INTO documents(
                    collection, path, docid, title, aliases, ext, mime, kind,
                    size, page_count, word_count, created_at, modified_at,
                    content_hash, text_hash, metadata_json, active, indexed_at
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
            params: [
              colName,
              file.relPath,
              docid,
              extracted.title,
              aliasesStr,
              extracted.ext,
              extracted.mime,
              extracted.kind,
              file.size,
              extracted.pageCount,
              extracted.wordCount,
              createdAt,
              modifiedAt,
              contentHash,
              textHash,
              metaJson,
              nowIso,
            ],
          },
        ]);
        docId = docResults[1]?.lastInsertRowid ?? 0;
        if (!docId || docId <= 0) {
          throw new Error(`Failed to obtain document rowid for ${colName}/${file.relPath}.`);
        }
        stats.added += 1;
      }

      batchStmts.push(
        { sql: "DELETE FROM documents_fts WHERE rowid = ?", params: [docId] },
        {
          sql: "INSERT INTO documents_fts(rowid, filepath, title, aliases, body) VALUES (?, ?, ?, ?, ?)",
          params: [docId, ftsFilepath, ftsTitle, ftsAliases, ftsBody],
        },
        { sql: "DELETE FROM document_metadata WHERE doc_id = ?", params: [docId] },
        { sql: "DELETE FROM chunks WHERE doc_id = ?", params: [docId] },
      );

      for (const m of metaEntries) {
        batchStmts.push({
          sql: `INSERT INTO document_metadata(doc_id, key, value_type, val_text, val_num, val_bool, is_array)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          params: [docId, m.key, m.valueType, m.valText, m.valNum, m.valBool, m.isArray],
        });
      }

      const chunkStartIdx = batchStmts.length;
      for (const ch of preparedChunks) {
        batchStmts.push({
          sql: `INSERT INTO chunks(doc_id, seq, embed_key, modality, locator_json, char_start, char_end, text_content)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            docId,
            ch.seq,
            ch.embedKey,
            ch.modality,
            JSON.stringify(ch.locator),
            ch.charStart,
            ch.charEnd,
            ch.textContent,
          ],
        });
      }

      const batchResults = await storage.batch(batchStmts);
      const reuseStmts: SqlStatement[] = [];
      for (let i = 0; i < preparedChunks.length; i++) {
        const ch = preparedChunks[i]!;
        const reused = existingEmbeds.get(ch.embedKey);
        if (!reused) continue;
        const chunkRowId = batchResults[chunkStartIdx + i]?.lastInsertRowid ?? 0;
        if (chunkRowId > 0) {
          reuseStmts.push({
            sql: "INSERT OR REPLACE INTO chunk_embeddings(chunk_id, embed_key, embedding) VALUES (?, ?, ?)",
            params: [chunkRowId, ch.embedKey, reused],
          });
        }
      }
      if (reuseStmts.length > 0) {
        await storage.batch(reuseStmts);
      }

      stats.chunksCreated += preparedChunks.length;
      opts.cacheDb?.upsertSyncState({
        collection: colName,
        relPath: file.relPath,
        mtimeMs: recordedMtime,
        size: file.size,
        contentHash,
        docId,
      });
      opts.onProgress?.(`Indexed ${colName}/${file.relPath} (${preparedChunks.length} chunk(s))`);
    }

    // Soft-delete files that disappeared from disk.
    for (const [relPath, row] of existingByPath.entries()) {
      if (!seenPaths.has(relPath) && row.active === 1) {
        stats.deactivated += 1;
        if (!opts.dryRun) {
          await storage.batch([
            { sql: "UPDATE documents SET active = 0 WHERE id = ?", params: [Number(row.id)] },
            { sql: "DELETE FROM documents_fts WHERE rowid = ?", params: [Number(row.id)] },
          ]);
          opts.cacheDb?.deleteSyncState(colName, relPath);
        }
      }
    }

    allStats.push(stats);
  }

  return allStats;
}
