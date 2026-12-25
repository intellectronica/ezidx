export interface RankedCandidateInput {
  docId: number;
  score: number;
}

export interface RrfListInput {
  weight: number;
  items: readonly RankedCandidateInput[];
}

export interface FusedCandidate {
  docId: number;
  rrfRaw: number;
  rrfNormalized: number;
  rrfRank: number; // 1-based
  bestSourceRank: number; // 1-based across contributing lists
}

export function reciprocalRankFusion(
  lists: readonly RrfListInput[],
  opts: { k?: number | undefined; topRankBonuses?: readonly [number, number, number] | undefined } = {},
): FusedCandidate[] {
  const k = opts.k ?? 60;
  const bonuses = opts.topRankBonuses ?? [0.05, 0.02, 0.02];

  const scores = new Map<number, number>();
  const bestRanks = new Map<number, number>();

  for (const list of lists) {
    const seen = new Set<number>();
    let rank = 0;
    for (const item of list.items) {
      if (seen.has(item.docId)) continue;
      seen.add(item.docId);
      rank += 1;
      const prev = scores.get(item.docId) ?? 0;
      scores.set(item.docId, prev + list.weight / (k + rank));
      const best = bestRanks.get(item.docId);
      if (best === undefined || rank < best) {
        bestRanks.set(item.docId, rank);
      }
    }
  }

  // Apply single top-rank bonus per doc based on its best position in any contributing list.
  const fused: Array<{ docId: number; rrfRaw: number; bestSourceRank: number }> = [];
  for (const [docId, baseScore] of scores.entries()) {
    const best = bestRanks.get(docId) ?? Number.MAX_SAFE_INTEGER;
    const bonus = best === 1 ? bonuses[0] : best === 2 ? bonuses[1] : best === 3 ? bonuses[2] : 0;
    fused.push({
      docId,
      rrfRaw: baseScore + bonus,
      bestSourceRank: best,
    });
  }

  fused.sort((a, b) => b.rrfRaw - a.rrfRaw || a.bestSourceRank - b.bestSourceRank);
  const maxRrf = fused[0]?.rrfRaw ?? 1;

  return fused.map((item, idx) => ({
    docId: item.docId,
    rrfRaw: item.rrfRaw,
    rrfNormalized: maxRrf > 0 ? item.rrfRaw / maxRrf : 0,
    rrfRank: idx + 1,
    bestSourceRank: item.bestSourceRank,
  }));
}

export function blendRrfAndRerank(opts: {
  rrfRank: number;
  rrfNormalized: number;
  rerankScore: number;
  rerankConfidence: number | null;
  hasIntent: boolean;
}): number {
  const rrfWeight = opts.hasIntent
    ? opts.rrfRank <= 3
      ? 0.5
      : opts.rrfRank <= 10
        ? 0.3
        : 0.15
    : opts.rrfRank <= 3
      ? 0.7
      : opts.rrfRank <= 10
        ? 0.45
        : 0.2;

  let blended = rrfWeight * opts.rrfNormalized + (1 - rrfWeight) * opts.rerankScore;

  // Intent hard-veto guard: penalize confident exclusions so lexical overlap cannot hold rank 1.
  if (
    opts.hasIntent &&
    opts.rerankScore < 0.15 &&
    opts.rerankConfidence !== null &&
    opts.rerankConfidence >= 0.8
  ) {
    blended *= 0.5;
  }

  return Math.max(0, Math.min(1, blended));
}
