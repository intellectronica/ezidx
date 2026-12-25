import { createHash } from "node:crypto";
import { z } from "zod";
import type { CacheDb } from "../storage/cache-db.ts";
import type { ThinkingLevel } from "../config/schema.ts";
import type { GeminiClients } from "./client.ts";
import { estimateCostUsd, estimateTokensFromChars } from "./pricing.ts";
import { withRetry } from "./retry.ts";

export const QueryExpansionSchema: z.ZodType<QueryExpansion> = z.object({
  lex: z.array(z.string().min(1)).max(3),
  vec: z.array(z.string().min(1)).max(3),
  hyde: z.string(),
});

export interface QueryExpansion {
  lex: string[];
  vec: string[];
  hyde: string;
}

const EXPANSION_JSON_SCHEMA = {
  type: "object",
  properties: {
    lex: {
      type: "array",
      items: { type: "string" },
      description: "1 to 2 concise keyword search strings for BM25 matching.",
    },
    vec: {
      type: "array",
      items: { type: "string" },
      description: "1 to 2 natural-language semantic paraphrases of the query.",
    },
    hyde: {
      type: "string",
      description: "One short hypothetical passage (30-60 words) answering the query.",
    },
  },
  required: ["lex", "vec", "hyde"],
  additionalProperties: false,
};

export interface HeliumCaller {
  generateJson(req: {
    model: string;
    thinkingLevel: ThinkingLevel;
    maxOutputTokens: number;
    input: string | Array<Record<string, unknown>>;
    schema: Record<string, unknown>;
  }): Promise<{ text: string; inputTokens: number; outputTokens: number }>;
  generateText(req: {
    model: string;
    thinkingLevel: ThinkingLevel;
    maxOutputTokens: number;
    input: Array<Record<string, unknown>>;
  }): Promise<{ text: string; inputTokens: number; outputTokens: number }>;
}

export function createSdkHeliumCaller(clients: GeminiClients): HeliumCaller {
  return {
    async generateJson(req) {
      const interaction = (await clients.v1.interactions.create({
        model: req.model,
        input: req.input as Parameters<typeof clients.v1.interactions.create>[0]["input"],
        store: false,
        generation_config: {
          thinking_level: req.thinkingLevel,
          max_output_tokens: req.maxOutputTokens,
        },
        response_format: {
          type: "text",
          mime_type: "application/json",
          schema: req.schema,
        },
      } as Parameters<typeof clients.v1.interactions.create>[0])) as {
        output_text?: string | null;
        usage?: { total_input_tokens?: number; total_output_tokens?: number };
      };
      return {
        text: interaction.output_text ?? "{}",
        inputTokens: interaction.usage?.total_input_tokens ?? 0,
        outputTokens: interaction.usage?.total_output_tokens ?? 0,
      };
    },
    async generateText(req) {
      const interaction = (await clients.v1.interactions.create({
        model: req.model,
        input: req.input as Parameters<typeof clients.v1.interactions.create>[0]["input"],
        store: false,
        generation_config: {
          thinking_level: req.thinkingLevel,
          max_output_tokens: req.maxOutputTokens,
        },
      } as Parameters<typeof clients.v1.interactions.create>[0])) as {
        output_text?: string | null;
        usage?: { total_input_tokens?: number; total_output_tokens?: number };
      };
      return {
        text: interaction.output_text ?? "",
        inputTokens: interaction.usage?.total_input_tokens ?? 0,
        outputTokens: interaction.usage?.total_output_tokens ?? 0,
      };
    },
  };
}

export async function expandBareQuery(
  caller: HeliumCaller,
  query: string,
  opts: {
    model: string;
    thinkingLevel?: ThinkingLevel | undefined;
    cacheDb?: CacheDb | undefined;
    maxRetries?: number | undefined;
    collectionNames?: readonly string[] | undefined;
  },
): Promise<{
  expansion: QueryExpansion;
  cached: boolean;
  inputTokens: number;
  outputTokens: number;
  estimatedUsd: number;
  latencyMs: number;
}> {
  const queryHash = createHash("sha256")
    .update(`${opts.model}\0${query.trim().toLowerCase()}`)
    .digest("hex")
    .slice(0, 32);

  const cachedJson = opts.cacheDb?.getExpansionCache(opts.model, queryHash);
  if (cachedJson) {
    try {
      const parsed = QueryExpansionSchema.parse(JSON.parse(cachedJson));
      return {
        expansion: parsed,
        cached: true,
        inputTokens: 0,
        outputTokens: 0,
        estimatedUsd: 0,
        latencyMs: 0,
      };
    } catch {
      // Corrupt cache entry — regenerate
    }
  }

  const prompt = [
    "Expand this search query for hybrid BM25 + semantic search over personal notes and documents.",
    opts.collectionNames && opts.collectionNames.length > 0
      ? `Indexed collections: ${opts.collectionNames.join(", ")}`
      : null,
    `Query: ${query}`,
    "Return 1-2 short BM25 keyword queries (lex), 1-2 semantic paraphrases (vec), and one brief hypothetical answer passage (hyde).",
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  const t0 = performance.now();
  const res = await withRetry(
    () =>
      caller.generateJson({
        model: opts.model,
        thinkingLevel: opts.thinkingLevel ?? "minimal",
        maxOutputTokens: 256,
        input: prompt,
        schema: EXPANSION_JSON_SCHEMA,
      }),
    { maxRetries: opts.maxRetries ?? 2 },
  );
  const dt = Math.round(performance.now() - t0);

  const inputTokens = res.inputTokens || estimateTokensFromChars(prompt.length);
  const outputTokens = res.outputTokens || estimateTokensFromChars(res.text.length);
  const estimatedUsd = estimateCostUsd(opts.model, inputTokens, 0, outputTokens);

  let parsed: QueryExpansion;
  try {
    parsed = QueryExpansionSchema.parse(JSON.parse(res.text));
  } catch {
    parsed = { lex: [], vec: [], hyde: "" };
  }

  opts.cacheDb?.setExpansionCache(opts.model, queryHash, JSON.stringify(parsed));
  opts.cacheDb?.logApiUsage({
    command: "query",
    model: opts.model,
    operation: "query_expansion",
    inputTokens,
    outputTokens,
    estimatedUsd,
    latencyMs: dt,
  });

  return {
    expansion: parsed,
    cached: false,
    inputTokens,
    outputTokens,
    estimatedUsd,
    latencyMs: dt,
  };
}

export async function extractVisualTextWithHelium(
  caller: HeliumCaller,
  opts: {
    model: string;
    thinkingLevel?: ThinkingLevel | undefined;
    bytes: Uint8Array;
    mimeType: string;
    contentHash: string;
    pageRange: string;
    kind: "pdf_ocr" | "image_caption";
    cacheDb?: CacheDb | undefined;
    maxRetries?: number | undefined;
  },
): Promise<{ text: string; cached: boolean; estimatedUsd: number }> {
  const cached = opts.cacheDb?.getEnrichmentCache(
    opts.model,
    opts.contentHash,
    opts.pageRange,
    opts.kind,
  );
  if (cached !== null && cached !== undefined) {
    return { text: cached, cached: true, estimatedUsd: 0 };
  }

  const b64 = Buffer.from(
    opts.bytes.buffer,
    opts.bytes.byteOffset,
    opts.bytes.byteLength,
  ).toString("base64");

  const instruction =
    opts.kind === "pdf_ocr"
      ? "Transcribe all readable text from this PDF page faithfully into Markdown. Preserve headings, lists, and tables. Do not add commentary."
      : "Provide a concise, factual description of this image (subjects, setting, diagrams, and any visible text verbatim) for search indexing.";

  const block =
    opts.mimeType === "application/pdf"
      ? {
          type: "document",
          data: b64,
          mime_type: "application/pdf",
          resolution: "medium",
          processing: { page_options: { content_layers: ["page_image"] } },
        }
      : {
          type: "image",
          data: b64,
          mime_type: opts.mimeType,
          resolution: "low",
        };

  const t0 = performance.now();
  const res = await withRetry(
    () =>
      caller.generateText({
        model: opts.model,
        thinkingLevel: opts.thinkingLevel ?? "minimal",
        maxOutputTokens: opts.kind === "pdf_ocr" ? 2048 : 300,
        input: [block, { type: "text", text: instruction }],
      }),
    { maxRetries: opts.maxRetries ?? 2 },
  );
  const dt = Math.round(performance.now() - t0);
  const text = res.text.trim();
  const inputTokens = res.inputTokens || 560;
  const outputTokens = res.outputTokens || estimateTokensFromChars(text.length);
  const estimatedUsd = estimateCostUsd(opts.model, inputTokens, 0, outputTokens);

  opts.cacheDb?.setEnrichmentCache(opts.model, opts.contentHash, opts.pageRange, opts.kind, text);
  opts.cacheDb?.logApiUsage({
    command: "update",
    model: opts.model,
    operation: opts.kind,
    inputTokens,
    outputTokens,
    estimatedUsd,
    latencyMs: dt,
  });

  return { text, cached: false, estimatedUsd };
}
