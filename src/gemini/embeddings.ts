import { createHash } from "node:crypto";
import type { Content } from "@google/genai";
import { encodeF16LE, encodeF32LE, l2Normalize } from "../storage/f16.ts";
import type { CacheDb } from "../storage/cache-db.ts";
import type { GeminiClients } from "./client.ts";
import { estimateCostUsd, estimateTokensFromChars } from "./pricing.ts";
import { runWithConcurrency, withRetry } from "./retry.ts";

export const MAX_EMBED_BATCH_ITEMS: number = 100;
export const MAX_EMBED_BATCH_BYTES: number = 10 * 1024 * 1024;

export interface EmbeddingInputItem {
  id: string;
  modality: "text" | "pdf_page" | "image";
  text?: string | undefined;
  inlineMedia?: { bytes: Uint8Array; mimeType: string } | undefined;
}

export interface EmbeddedItemResult {
  id: string;
  vectorF32: Float32Array;
  blob: Uint8Array;
}

export interface EmbedBatchStats {
  itemsEmbedded: number;
  apiCalls: number;
  estimatedTextTokens: number;
  estimatedImageTokens: number;
  estimatedUsd: number;
  latencyMs: number;
}

export function formatQueryEmbeddingText(
  query: string,
  task: "search result" | "code retrieval" | "question answering" = "search result",
): string {
  return `task: ${task} | query: ${query}`;
}

export function formatDocEmbeddingText(opts: {
  title?: string | undefined;
  aliases?: string | undefined;
  headingPath?: readonly string[] | undefined;
  text: string;
}): string {
  const baseTitle = opts.title && opts.title.trim().length > 0 ? opts.title.trim() : "none";
  const withAlias =
    opts.aliases && opts.aliases.trim().length > 0 ? `${baseTitle} (aka ${opts.aliases.trim()})` : baseTitle;
  if (opts.headingPath && opts.headingPath.length > 0) {
    return `title: ${withAlias} | path: ${opts.headingPath.join(" > ")} | text: ${opts.text}`;
  }
  return `title: ${withAlias} | text: ${opts.text}`;
}

export function formatHydeEmbeddingText(hydePassage: string): string {
  return `title: none | text: ${hydePassage}`;
}

export function computeEmbedKey(
  model: string,
  dimensions: number,
  modality: "text" | "pdf_page" | "image",
  payload: string | Uint8Array,
): string {
  const hash = createHash("sha256");
  hash.update(`${model}:${dimensions}:${modality}:`);
  hash.update(payload);
  return hash.digest("hex");
}

function buildContentObject(item: EmbeddingInputItem): { content: Content; approxBytes: number; textTok: number; imgTok: number } {
  const parts: NonNullable<Content["parts"]> = [];
  let approxBytes = 64;
  let textTok = 0;
  let imgTok = 0;

  if (item.text && item.text.length > 0) {
    parts.push({ text: item.text });
    approxBytes += Buffer.byteLength(item.text, "utf8");
    textTok += estimateTokensFromChars(item.text.length);
  }
  if (item.inlineMedia) {
    const b64 = Buffer.from(
      item.inlineMedia.bytes.buffer,
      item.inlineMedia.bytes.byteOffset,
      item.inlineMedia.bytes.byteLength,
    ).toString("base64");
    parts.push({
      inlineData: {
        data: b64,
        mimeType: item.inlineMedia.mimeType,
      },
    });
    approxBytes += b64.length + 128;
    imgTok += 258;
  }
  if (parts.length === 0) {
    parts.push({ text: "" });
  }
  return { content: { parts }, approxBytes, textTok, imgTok };
}

export async function embedItems(
  clients: GeminiClients,
  items: readonly EmbeddingInputItem[],
  opts: {
    model: string;
    dimensions: 768 | 1536 | 3072;
    dtype: "f16" | "f32";
    batchSize?: number | undefined;
    concurrency?: number | undefined;
    maxRetries?: number | undefined;
    cacheDb?: CacheDb | undefined;
    command?: string | undefined;
    signal?: AbortSignal | undefined;
    onBatchDone?: ((results: EmbeddedItemResult[], stats: EmbedBatchStats) => Promise<void>) | undefined;
  },
): Promise<{ results: EmbeddedItemResult[]; stats: EmbedBatchStats }> {
  if (items.length === 0) {
    return {
      results: [],
      stats: {
        itemsEmbedded: 0,
        apiCalls: 0,
        estimatedTextTokens: 0,
        estimatedImageTokens: 0,
        estimatedUsd: 0,
        latencyMs: 0,
      },
    };
  }

  const maxBatchItems = Math.max(1, Math.min(opts.batchSize ?? 64, MAX_EMBED_BATCH_ITEMS));
  const concurrency = Math.max(1, opts.concurrency ?? 4);
  const maxRetries = opts.maxRetries ?? 3;

  // Group into sub-batches respecting BOTH item count AND serialized byte limits.
  const batches: Array<{
    items: EmbeddingInputItem[];
    contents: Content[];
    textTok: number;
    imgTok: number;
  }> = [];

  let currentItems: EmbeddingInputItem[] = [];
  let currentContents: Content[] = [];
  let currentBytes = 0;
  let currentTextTok = 0;
  let currentImgTok = 0;

  for (const item of items) {
    const built = buildContentObject(item);
    if (built.approxBytes > MAX_EMBED_BATCH_BYTES) {
      throw new Error(
        `Embedding item "${item.id}" exceeds the 10 MB serialized batch payload limit (${(built.approxBytes / 1024 / 1024).toFixed(1)} MB).`,
      );
    }
    if (
      currentItems.length > 0 &&
      (currentItems.length >= maxBatchItems || currentBytes + built.approxBytes > MAX_EMBED_BATCH_BYTES)
    ) {
      batches.push({
        items: currentItems,
        contents: currentContents,
        textTok: currentTextTok,
        imgTok: currentImgTok,
      });
      currentItems = [];
      currentContents = [];
      currentBytes = 0;
      currentTextTok = 0;
      currentImgTok = 0;
    }
    currentItems.push(item);
    currentContents.push(built.content);
    currentBytes += built.approxBytes;
    currentTextTok += built.textTok;
    currentImgTok += built.imgTok;
  }
  if (currentItems.length > 0) {
    batches.push({
      items: currentItems,
      contents: currentContents,
      textTok: currentTextTok,
      imgTok: currentImgTok,
    });
  }

  const startAll = performance.now();
  const totalStats: EmbedBatchStats = {
    itemsEmbedded: 0,
    apiCalls: 0,
    estimatedTextTokens: 0,
    estimatedImageTokens: 0,
    estimatedUsd: 0,
    latencyMs: 0,
  };

  const batchOutputs = await runWithConcurrency(batches, concurrency, async (batch) => {
    const t0 = performance.now();
    // Critical: pass Content[] (never a flat array of parts) so :batchEmbedContents returns N vectors.
    const resp = await withRetry(
      () =>
        clients.v1.models.embedContent({
          model: opts.model,
          contents: batch.contents,
          config: {
            outputDimensionality: opts.dimensions,
          },
        }),
      { maxRetries, signal: opts.signal },
    );
    const dt = Math.round(performance.now() - t0);
    const embeddings = resp.embeddings ?? [];
    if (embeddings.length !== batch.items.length) {
      throw new Error(
        `Embedding count mismatch: requested ${batch.items.length} vectors, received ${embeddings.length}.`,
      );
    }

    const batchResults: EmbeddedItemResult[] = [];
    for (let i = 0; i < batch.items.length; i++) {
      const item = batch.items[i] as EmbeddingInputItem;
      const values = embeddings[i]?.values;
      if (!values || values.length !== opts.dimensions) {
        throw new Error(
          `Embedding dimension mismatch for "${item.id}": expected ${opts.dimensions}, got ${values?.length ?? 0}.`,
        );
      }
      const vec = l2Normalize(values);
      const blob = opts.dtype === "f16" ? encodeF16LE(vec) : encodeF32LE(vec);
      batchResults.push({ id: item.id, vectorF32: vec, blob });
    }

    const usd = estimateCostUsd(opts.model, batch.textTok, batch.imgTok, 0);
    const batchStats: EmbedBatchStats = {
      itemsEmbedded: batchResults.length,
      apiCalls: 1,
      estimatedTextTokens: batch.textTok,
      estimatedImageTokens: batch.imgTok,
      estimatedUsd: usd,
      latencyMs: dt,
    };

    opts.cacheDb?.logApiUsage({
      command: opts.command ?? "embed",
      model: opts.model,
      operation: "embed",
      inputTokens: batch.textTok + batch.imgTok,
      outputTokens: 0,
      estimatedUsd: usd,
      latencyMs: dt,
    });

    totalStats.itemsEmbedded += batchStats.itemsEmbedded;
    totalStats.apiCalls += 1;
    totalStats.estimatedTextTokens += batch.textTok;
    totalStats.estimatedImageTokens += batch.imgTok;
    totalStats.estimatedUsd += usd;

    if (opts.onBatchDone) {
      await opts.onBatchDone(batchResults, batchStats);
    }
    return batchResults;
  });

  totalStats.latencyMs = Math.round(performance.now() - startAll);
  return {
    results: batchOutputs.flat(),
    stats: totalStats,
  };
}

export async function embedSingleQuery(
  clients: GeminiClients,
  opts: {
    model: string;
    dimensions: 768 | 1536 | 3072;
    dtype: "f16" | "f32";
    text?: string | undefined;
    media?: { bytes: Uint8Array; mimeType: string } | undefined;
    task?: "search result" | "code retrieval" | "question answering" | undefined;
    maxRetries?: number | undefined;
    cacheDb?: CacheDb | undefined;
    command?: string | undefined;
  },
): Promise<{ vectorF32: Float32Array; tokens: number; estimatedUsd: number; latencyMs: number }> {
  const isMultimodal = Boolean(opts.media);
  // Per official gemini-embedding-2 guidance: omit task prefixes for multimodal aggregated inputs.
  const queryText = opts.text
    ? isMultimodal
      ? opts.text
      : formatQueryEmbeddingText(opts.text, opts.task ?? "search result")
    : undefined;

  const { results, stats } = await embedItems(
    clients,
    [
      {
        id: "query",
        modality: isMultimodal ? "image" : "text",
        text: queryText,
        inlineMedia: opts.media,
      },
    ],
    {
      model: opts.model,
      dimensions: opts.dimensions,
      dtype: opts.dtype,
      batchSize: 1,
      concurrency: 1,
      maxRetries: opts.maxRetries,
      cacheDb: opts.cacheDb,
      command: opts.command ?? "vsearch",
    },
  );
  const first = results[0];
  if (!first) {
    throw new Error("Gemini returned no embedding for query.");
  }
  return {
    vectorF32: first.vectorF32,
    tokens: stats.estimatedTextTokens + stats.estimatedImageTokens,
    estimatedUsd: stats.estimatedUsd,
    latencyMs: stats.latencyMs,
  };
}
