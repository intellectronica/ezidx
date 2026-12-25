import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFts5Query } from "../src/search/fts.ts";
import { blendRrfAndRerank, reciprocalRankFusion } from "../src/search/rrf.ts";
import { parseStructuredQuery } from "../src/search/structured-query.ts";
import { rerankWithDecision, type DecisionCaller } from "../src/gemini/decision-rerank.ts";
import { CacheDb } from "../src/storage/cache-db.ts";

describe("FTS5 sanitizer, RRF, structured queries, and Decision 2 reranker", () => {
  it("sanitizes nasty punctuation and boolean keywords for FTS5", () => {
    assert.equal(buildFts5Query('C++ node:sqlite "exact phrase" -redis AND foo-bar'), '"C" AND "node sqlite" AND "exact phrase" AND "foo bar" NOT "redis"');
    assert.equal(buildFts5Query("AND OR NOT ???"), null);
    assert.equal(buildFts5Query('"unclosed quote'), '"unclosed quote"');
  });

  it("parses structured query syntax and blends RRF + intent veto correctly", () => {
    const parsed = parseStructuredQuery(
      "intent: Find metrics as instruments, not OKR templates.\nlex: cockpit Goodhart\nvec: data informed product judgment",
    );
    assert.equal(parsed.isStructured, true);
    assert.equal(parsed.intent, "Find metrics as instruments, not OKR templates.");
    assert.equal(parsed.searches.length, 2);

    const fused = reciprocalRankFusion([
      { weight: 2.0, items: [{ docId: 1, score: 0.9 }, { docId: 2, score: 0.8 }] },
      { weight: 1.0, items: [{ docId: 2, score: 0.95 }, { docId: 3, score: 0.7 }] },
    ]);
    // doc 2 appears in BOTH lists (and rank 1 in list 2), outscoring single-list doc 1
    assert.equal(fused[0]?.docId, 2);
    // primary-list doc 1 outscores secondary-only doc 3
    assert.ok(fused[1]?.docId === 1 && fused[2]?.docId === 3);

    const normal = blendRrfAndRerank({
      rrfRank: 1,
      rrfNormalized: 1.0,
      rerankScore: 0.05,
      rerankConfidence: 0.95,
      hasIntent: false,
    });
    const vetoed = blendRrfAndRerank({
      rrfRank: 1,
      rrfNormalized: 1.0,
      rerankScore: 0.05,
      rerankConfidence: 0.95,
      hasIntent: true,
    });
    assert.ok(vetoed < normal * 0.5, `expected vetoed ${vetoed} < ${normal * 0.5}`);
  });

  it("uses inverted polarity, per-candidate cache hits, and bisects on HTTP 200 prompt_feedback safety block", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ezidx-rerank-"));
    const cacheDb = await CacheDb.open("rerank-test", { cacheDir: dir });
    const calls: number[] = [];

    const caller: DecisionCaller = {
      async createDecision(req) {
        const qKeys = Object.keys(req.questions);
        calls.push(qKeys.length);
        // Verify inverted polarity: query lives in input, candidate passage lives in question instructions
        assert.ok(req.input[0]?.type === "text" && req.input[0].text.includes("cockpit"));
        const hasUnsafe = qKeys.some((k) => req.questions[k]?.instructions.includes("UNSAFE_DOC"));
        if (hasUnsafe) {
          // Simulate HTTP 200 prompt_feedback safety block
          return {
            answers: {},
            prompt_feedback: { block_reason: "safety" },
            usage: { total_input_tokens: 100, total_output_tokens: 0 },
          };
        }
        const answers: Record<string, { type: "score"; score: number; confidence: number }> = {};
        for (const k of qKeys) {
          const isBest = req.questions[k]?.instructions.includes("GOOD_DOC");
          answers[k] = { type: "score", score: isBest ? 2.8 : 0.4, confidence: 0.92 };
        }
        return { answers, usage: { total_input_tokens: 200, total_output_tokens: 0 } };
      },
    };

    const candidates = [
      { docId: 1, embedKey: "ek1", virtualPath: "ezidx://n/1.md", collection: "n", modality: "text" as const, passage: "GOOD_DOC metrics" },
      { docId: 2, embedKey: "ek2", virtualPath: "ezidx://n/2.md", collection: "n", modality: "text" as const, passage: "UNSAFE_DOC trigger" },
      { docId: 3, embedKey: "ek3", virtualPath: "ezidx://n/3.md", collection: "n", modality: "text" as const, passage: "OTHER_DOC text" },
    ];

    const first = await rerankWithDecision(caller, {
      model: "gemini-decision-2",
      questionType: "score",
      query: "cockpit",
      candidates,
      cacheDb,
    });
    assert.ok(first.scores.get(1)!.score > 0.9);
    assert.equal(first.scores.get(2)!.safetyBlocked, true);
    assert.ok(first.scores.get(3)!.score < 0.2);
    assert.equal(first.stats.safetyFallbacks, 1);

    // Repeat call with docs 1 & 3 must hit cache with 0 API calls!
    calls.length = 0;
    const second = await rerankWithDecision(caller, {
      model: "gemini-decision-2",
      questionType: "score",
      query: "cockpit",
      candidates: [candidates[0]!, candidates[2]!],
      cacheDb,
    });
    assert.equal(calls.length, 0);
    assert.equal(second.stats.cacheHits, 2);
    cacheDb.close();
  });
});
