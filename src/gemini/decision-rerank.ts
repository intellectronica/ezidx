import { createHash } from "node:crypto";
import type { CacheDb } from "../storage/cache-db.ts";
import type { GeminiClients } from "./client.ts";
import { estimateCostUsd, estimateTokensFromChars } from "./pricing.ts";
import { isSafetyBlockError, withRetry } from "./retry.ts";

export const RELEVANCE_RUBRIC: readonly string[] = [
  "Not relevant: off-topic, wrong sense of the terms, or matches what the search intent says to avoid.",
  "Tangential: mentions related keywords or entities briefly without addressing the query.",
  "Partially relevant: provides useful background, partial evidence, or addresses part of the query.",
  "Directly relevant: squarely answers or satisfies the query and search intent.",
];

export const NOUL_CRITERIA = {
  true_description: "Directly answers or provides key evidence for the query and intent.",
  false_description: "Off-topic, tangential keyword overlap, or violates intent exclusions.",
} as const;

export interface RerankCandidate {
  docId: number;
  embedKey: string;
  virtualPath: string;
  collection: string;
  collectionContext?: string | undefined;
  title?: string | undefined;
  modality: "text" | "pdf_page" | "image";
  passage: string;
  inlineMedia?: { bytes: Uint8Array; mimeType: string } | undefined;
}

export interface RerankScore {
  docId: number;
  score: number; // Normalized [0, 1]
  confidence: number | null;
  rawScore: number | null;
  cached: boolean;
  safetyBlocked?: boolean | undefined;
}

export interface RerankStats {
  totalCandidates: number;
  cacheHits: number;
  apiCalls: number;
  safetyFallbacks: number;
  inputTokens: number;
  outputTokens: number;
  estimatedUsd: number;
  latencyMs: number;
}

export interface DecisionCaller {
  createDecision(req: {
    model: string;
    input: Array<
      | { type: "text"; text: string }
      | { type: "image"; data: string; mime_type: string; resolution?: "low" | "medium" | "high" }
      | {
          type: "document";
          data: string;
          mime_type: "application/pdf";
          resolution?: "low" | "medium" | "high";
        }
    >;
    questions: Record<
      string,
      | {
          type: "score";
          instructions: string;
          criteria: string[];
        }
      | {
          type: "noul";
          instructions: string;
          criteria?: { true_description: string; false_description: string };
        }
    >;
  }): Promise<{
    answers?: Record<
      string,
      | { type: "score"; score: number; confidence?: number; probabilities?: Record<string, number> }
      | { type: "noul"; noul: number; confidence?: number }
      | { type: string }
    >;
    prompt_feedback?: { block_reason?: string | null; block_reason_message?: string | null };
    usage?: { total_input_tokens?: number; total_output_tokens?: number };
  }>;
}

export function createSdkDecisionCaller(clients: GeminiClients): DecisionCaller {
  return {
    async createDecision(req) {
      const res = await clients.v1beta.decisions.create(
        req as Parameters<typeof clients.v1beta.decisions.create>[0],
      );
      return res as unknown as Awaited<ReturnType<DecisionCaller["createDecision"]>>;
    },
  };
}

function sha256Short(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

const MAX_BATCH_QUESTIONS = 25;
const MAX_BATCH_TOKEN_BUDGET = 180_000;

export async function rerankWithDecision(
  caller: DecisionCaller,
  opts: {
    model: string;
    questionType: "score" | "noul";
    query: string;
    intent?: string | undefined;
    candidates: readonly RerankCandidate[];
    cacheDb?: CacheDb | undefined;
    command?: string | undefined;
    maxRetries?: number | undefined;
    visualRerank?: boolean | undefined;
    mediaResolution?: "low" | "medium" | "high" | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<{ scores: Map<number, RerankScore>; stats: RerankStats }> {
  const startAll = performance.now();
  const scores = new Map<number, RerankScore>();
  const stats: RerankStats = {
    totalCandidates: opts.candidates.length,
    cacheHits: 0,
    apiCalls: 0,
    safetyFallbacks: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedUsd: 0,
    latencyMs: 0,
  };

  if (opts.candidates.length === 0) {
    return { scores, stats };
  }

  const rubricKey =
    opts.questionType === "score" ? RELEVANCE_RUBRIC.join("\n") : JSON.stringify(NOUL_CRITERIA);
  const rubricHash = sha256Short(`${opts.questionType}:${rubricKey}`);
  const queryHash = sha256Short(
    `${opts.query.trim().toLowerCase()}\0${(opts.intent ?? "").trim().toLowerCase()}`,
  );

  const uncachedText: RerankCandidate[] = [];
  const uncachedVisual: RerankCandidate[] = [];

  for (const c of opts.candidates) {
    const cached = opts.cacheDb?.getRerankCache(opts.model, queryHash, c.embedKey, rubricHash);
    if (cached) {
      stats.cacheHits += 1;
      scores.set(c.docId, {
        docId: c.docId,
        score: cached.score,
        confidence: cached.confidence,
        rawScore: null,
        cached: true,
      });
      continue;
    }
    if (opts.visualRerank && c.inlineMedia && (c.modality === "image" || c.modality === "pdf_page")) {
      uncachedVisual.push(c);
    } else {
      uncachedText.push(c);
    }
  }

  const sharedInputText = [
    `Search Query: ${opts.query}`,
    opts.intent ? `Search Intent (follow strictly, including exclusions): ${opts.intent}` : null,
    "Score how relevant the candidate document described in each question is to this search query.",
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  const runTextBatch = async (batch: readonly RerankCandidate[]): Promise<void> => {
    if (batch.length === 0) return;
    const questions: Parameters<DecisionCaller["createDecision"]>[0]["questions"] = {};
    let estTokens = estimateTokensFromChars(sharedInputText.length);

    for (let i = 0; i < batch.length; i++) {
      const c = batch[i] as RerankCandidate;
      const instructions = [
        `Candidate Document: ${c.virtualPath}`,
        `Title: ${c.title && c.title.trim().length > 0 ? c.title.trim() : "none"}`,
        c.collectionContext ? `Collection Context: ${c.collectionContext}` : null,
        "---",
        c.passage,
        "---",
        `Rate how relevant this candidate document is to the Search Query${opts.intent ? " and Search Intent" : ""}.`,
      ]
        .filter((line): line is string => line !== null)
        .join("\n");
      estTokens += estimateTokensFromChars(instructions.length + rubricKey.length);

      questions[`c_${i}`] =
        opts.questionType === "noul"
          ? {
              type: "noul",
              instructions,
              criteria: { ...NOUL_CRITERIA },
            }
          : {
              type: "score",
              instructions,
              criteria: [...RELEVANCE_RUBRIC],
            };
    }

    const t0 = performance.now();
    try {
      const res = await withRetry(
        () =>
          caller.createDecision({
            model: opts.model,
            input: [{ type: "text", text: sharedInputText }],
            questions,
          }),
        { maxRetries: opts.maxRetries ?? 3, signal: opts.signal },
      );
      const dt = Math.round(performance.now() - t0);
      stats.apiCalls += 1;

      const inputTokens = res.usage?.total_input_tokens ?? estTokens;
      const outputTokens = res.usage?.total_output_tokens ?? 0;
      const usd = estimateCostUsd(opts.model, inputTokens, 0, outputTokens);
      stats.inputTokens += inputTokens;
      stats.outputTokens += outputTokens;
      stats.estimatedUsd += usd;

      opts.cacheDb?.logApiUsage({
        command: opts.command ?? "query",
        model: opts.model,
        operation: "rerank_batch",
        inputTokens,
        outputTokens,
        estimatedUsd: usd,
        latencyMs: dt,
      });

      const answers = res.answers ?? {};
      const blockedReason = res.prompt_feedback?.block_reason;
      if (blockedReason && Object.keys(answers).length === 0) {
        if (batch.length > 1) {
          const mid = Math.ceil(batch.length / 2);
          await runTextBatch(batch.slice(0, mid));
          await runTextBatch(batch.slice(mid));
          return;
        }
        const only = batch[0] as RerankCandidate;
        stats.safetyFallbacks += 1;
        scores.set(only.docId, {
          docId: only.docId,
          score: 0.5,
          confidence: null,
          rawScore: null,
          cached: false,
          safetyBlocked: true,
        });
        return;
      }

      for (let i = 0; i < batch.length; i++) {
        const c = batch[i] as RerankCandidate;
        const ans = answers[`c_${i}`];
        if (!ans) {
          stats.safetyFallbacks += 1;
          scores.set(c.docId, {
            docId: c.docId,
            score: 0.5,
            confidence: null,
            rawScore: null,
            cached: false,
            safetyBlocked: true,
          });
          continue;
        }
        let normalized = 0.5;
        let confidence: number | null = null;
        let rawScore: number | null = null;
        if (ans.type === "score" && "score" in ans && typeof ans.score === "number") {
          rawScore = ans.score;
          normalized = Math.max(0, Math.min(1, ans.score / (RELEVANCE_RUBRIC.length - 1)));
          confidence = typeof ans.confidence === "number" ? ans.confidence : null;
        } else if (ans.type === "noul" && "noul" in ans && typeof ans.noul === "number") {
          rawScore = ans.noul;
          normalized = Math.max(0, Math.min(1, ans.noul));
          confidence = typeof ans.confidence === "number" ? ans.confidence : null;
        }
        scores.set(c.docId, {
          docId: c.docId,
          score: normalized,
          confidence,
          rawScore,
          cached: false,
        });
        opts.cacheDb?.setRerankCache(opts.model, queryHash, c.embedKey, rubricHash, {
          score: normalized,
          confidence,
          rawJson: JSON.stringify(ans),
        });
      }
    } catch (err) {
      if (isSafetyBlockError(err)) {
        if (batch.length > 1) {
          const mid = Math.ceil(batch.length / 2);
          await runTextBatch(batch.slice(0, mid));
          await runTextBatch(batch.slice(mid));
          return;
        }
        const only = batch[0] as RerankCandidate;
        stats.safetyFallbacks += 1;
        scores.set(only.docId, {
          docId: only.docId,
          score: 0.5,
          confidence: null,
          rawScore: null,
          cached: false,
          safetyBlocked: true,
        });
        return;
      }
      throw err;
    }
  };

  // Chunk text candidates by question count & approximate token budget.
  const textBatches: RerankCandidate[][] = [];
  let cur: RerankCandidate[] = [];
  let curTokens = estimateTokensFromChars(sharedInputText.length);
  for (const c of uncachedText) {
    const itemTokens = estimateTokensFromChars(c.passage.length + rubricKey.length + 120);
    if (
      cur.length > 0 &&
      (cur.length >= MAX_BATCH_QUESTIONS || curTokens + itemTokens > MAX_BATCH_TOKEN_BUDGET)
    ) {
      textBatches.push(cur);
      cur = [];
      curTokens = estimateTokensFromChars(sharedInputText.length);
    }
    cur.push(c);
    curTokens += itemTokens;
  }
  if (cur.length > 0) textBatches.push(cur);

  await Promise.all(textBatches.map((b) => runTextBatch(b)));

  // Opt-in pointwise visual reranking (media goes into `input`; question instructions stay text-only).
  const mediaRes = opts.mediaResolution ?? "low";
  await Promise.all(
    uncachedVisual.map(async (c) => {
      if (!c.inlineMedia) return;
      const b64 = Buffer.from(
        c.inlineMedia.bytes.buffer,
        c.inlineMedia.bytes.byteOffset,
        c.inlineMedia.bytes.byteLength,
      ).toString("base64");
      const mediaBlock =
        c.modality === "pdf_page"
          ? ({
              type: "document",
              data: b64,
              mime_type: "application/pdf",
              resolution: mediaRes,
            } as const)
          : ({
              type: "image",
              data: b64,
              mime_type: c.inlineMedia.mimeType,
              resolution: mediaRes,
            } as const);

      const qText = `Rate how relevant this ${c.modality === "pdf_page" ? "PDF page" : "image"} (${c.virtualPath}) is to the query: ${opts.query}${opts.intent ? `\nIntent: ${opts.intent}` : ""}`;
      const t0 = performance.now();
      try {
        const res = await withRetry(
          () =>
            caller.createDecision({
              model: opts.model,
              input: [
                { type: "text", text: sharedInputText + "\n" },
                mediaBlock,
              ],
              questions: {
                rel:
                  opts.questionType === "noul"
                    ? { type: "noul", instructions: qText, criteria: { ...NOUL_CRITERIA } }
                    : { type: "score", instructions: qText, criteria: [...RELEVANCE_RUBRIC] },
              },
            }),
          { maxRetries: opts.maxRetries ?? 3, signal: opts.signal },
        );
        const dt = Math.round(performance.now() - t0);
        stats.apiCalls += 1;
        const inputTokens = res.usage?.total_input_tokens ?? 350;
        const outputTokens = res.usage?.total_output_tokens ?? 0;
        const usd = estimateCostUsd(opts.model, inputTokens, 0, outputTokens);
        stats.inputTokens += inputTokens;
        stats.outputTokens += outputTokens;
        stats.estimatedUsd += usd;
        opts.cacheDb?.logApiUsage({
          command: opts.command ?? "query",
          model: opts.model,
          operation: "rerank_visual",
          inputTokens,
          outputTokens,
          estimatedUsd: usd,
          latencyMs: dt,
        });
        const ans = res.answers?.rel;
        if (!ans) {
          stats.safetyFallbacks += 1;
          scores.set(c.docId, {
            docId: c.docId,
            score: 0.5,
            confidence: null,
            rawScore: null,
            cached: false,
            safetyBlocked: true,
          });
          return;
        }
        const normalized =
          ans.type === "score" && "score" in ans && typeof ans.score === "number"
            ? Math.max(0, Math.min(1, ans.score / (RELEVANCE_RUBRIC.length - 1)))
            : ans.type === "noul" && "noul" in ans && typeof ans.noul === "number"
              ? Math.max(0, Math.min(1, ans.noul))
              : 0.5;
        const confidence = "confidence" in ans && typeof ans.confidence === "number" ? ans.confidence : null;
        scores.set(c.docId, {
          docId: c.docId,
          score: normalized,
          confidence,
          rawScore: normalized,
          cached: false,
        });
        opts.cacheDb?.setRerankCache(opts.model, queryHash, c.embedKey, rubricHash, {
          score: normalized,
          confidence,
          rawJson: JSON.stringify(ans),
        });
      } catch (err) {
        if (isSafetyBlockError(err)) {
          stats.safetyFallbacks += 1;
          scores.set(c.docId, {
            docId: c.docId,
            score: 0.5,
            confidence: null,
            rawScore: null,
            cached: false,
            safetyBlocked: true,
          });
          return;
        }
        throw err;
      }
    }),
  );

  stats.latencyMs = Math.round(performance.now() - startAll);
  return { scores, stats };
}
