export { buildFts5Query, normalizeCjkForFts } from "./fts.ts";
export {
  buildVirtualUri,
  isDocidRef,
  parseVirtualUri,
  resolveTargetDoc,
  searchHybrid,
  searchLexical,
  searchSimilar,
  searchVector,
  type SearchExplain,
  type SearchResponse,
  type SearchResultItem,
  type SearchServices,
} from "./pipeline.ts";
export {
  blendRrfAndRerank,
  reciprocalRankFusion,
  type FusedCandidate,
  type RankedCandidateInput,
  type RrfListInput,
} from "./rrf.ts";
export { extractSnippet, pickBestPassage, type ExtractedSnippet } from "./snippets.ts";
export {
  countQueryTokens,
  parseStructuredQuery,
  type ParsedStructuredQuery,
  type StructuredSubQuery,
} from "./structured-query.ts";
