import { resolveContextForPath } from "../config/loader.ts";
import type { EzidxConfig } from "../config/schema.ts";
import type { GeminiClients } from "../gemini/client.ts";
import {
  createSdkDecisionCaller,
  rerankWithDecision,
  type DecisionCaller,
  type RerankCandidate,
} from "../gemini/decision-rerank.ts";
import {
  embedItems,
  embedSingleQuery,
  formatHydeEmbeddingText,
  formatQueryEmbeddingText,
} from "../gemini/embeddings.ts";
import { createSdkHeliumCaller, expandBareQuery, type HeliumCaller } from "../gemini/helium.ts";
import type { CacheDb } from "../storage/cache-db.ts";
import { decodeF16LE, decodeF32LE, l2Normalize } from "../storage/f16.ts";
import type { SqlValue, StorageAdapter } from "../storage/types.ts";
import type { FilterNode } from "../metadata/ast.ts";
import { compileFilterToSql } from "../metadata/sql-compiler.ts";
import { buildFts5Query } from "./fts.ts";
import { blendRrfAndRerank, reciprocalRankFusion, type RrfListInput } from "./rrf.ts";
import { countQueryTokens, parseStructuredQuery, type StructuredSubQuery } from "./structured-query.ts";
import { extractSnippet, pickBestPassage } from "./snippets.ts";

export interface SearchResultItem {
  docId: number;
  docid: string;
  uri: string;
  collection: string;
  path: string;
  title: string;
  kind: string;
  mime: string;
  ext: string;
  size: number;
  modifiedAt: string;
  context?: string | undefined;
  score: number;
  rrfScore?: number | undefined;
  rerankScore?: number | undefined;
  rerankConfidence?: number | null | undefined;
  line: number;
  snippet: string;
  metadata: Record<string, unknown>;
}

export interface SearchExplain {
  mode: "lexical" | "vector" | "similar" | "hybrid";
  compiledFilter?: { sql: string; params: SqlValue[] } | undefined;
  ftsQueries: string[];
  subQueries: StructuredSubQuery[];
  fastPath: string | null;
  expansionUsed: boolean;
  expansionCached: boolean;
  rerankCacheHits: number;
  rerankApiCalls: number;
  safetyFallbacks: number;
  pendingEmbeds: number;
  latencyMs: number;
  tokens: {
    embedding: number;
    decisionIn: number;
    heliumIn: number;
    heliumOut: number;
  };
  estimatedUsd: number;
  warnings: string[];
}

export interface SearchResponse {
  results: SearchResultItem[];
  totalCandidates: number;
  pendingEmbeds: number;
  warnings: string[];
  explain?: SearchExplain | undefined;
}

export interface SearchServices {
  config: EzidxConfig;
  storage: StorageAdapter;
  cacheDb?: CacheDb | undefined;
  getGeminiClients: () => GeminiClients;
  decisionCaller?: DecisionCaller | undefined;
  heliumCaller?: HeliumCaller | undefined;
  isMcp?: boolean | undefined;
}

type DocRow = {
  id: number;
  collection: string;
  path: string;
  docid: string;
  title: string;
  ext: string;
  mime: string;
  kind: string;
  size: number;
  modified_at: string;
  metadata_json: string;
  text_body: string;
};

export function buildVirtualUri(collection: string, relPath: string): string {
  const encoded = relPath
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
  return `ezidx://${collection}/${encoded}`;
}

export function isDocidRef(input: string): string | null {
  const cleaned = input.trim().replace(/^["']|["']$/g, "").replace(/^#/, "");
  if (/^[0-9a-f]{6,64}$/i.test(cleaned)) {
    return cleaned.toLowerCase();
  }
  return null;
}

export function parseVirtualUri(input: string): { collection: string; path: string } | null {
  const m = /^ezidx:\/\/([^/]+)\/(.+)$/.exec(input.trim());
  if (!m?.[1] || !m[2]) return null;
  return {
    collection: m[1],
    path: m[2]
      .split("/")
      .map((s) => decodeURIComponent(s))
      .join("/")
      .normalize("NFC"),
  };
}

async function countPendingEmbeds(storage: StorageAdapter): Promise<number> {
  const rows = await storage.query<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt
     FROM chunks c
     JOIN documents d ON d.id = c.doc_id
     LEFT JOIN chunk_embeddings ce ON ce.chunk_id = c.id
     WHERE d.active = 1 AND ce.chunk_id IS NULL`,
  );
  return Number(rows[0]?.cnt ?? 0);
}

async function fetchDocsByIds(storage: StorageAdapter, docIds: readonly number[]): Promise<Map<number, DocRow>> {
  const map = new Map<number, DocRow>();
  if (docIds.length === 0) return map;
  const rows = await storage.query<DocRow>(
    `SELECT d.id, d.collection, d.path, d.docid, d.title, d.ext, d.mime, d.kind,
            d.size, d.modified_at, d.metadata_json, ct.text_body
     FROM documents d
     JOIN content ct ON ct.text_hash = d.text_hash
     WHERE d.id IN (${docIds.map(() => "?").join(", ")})`,
    docIds,
  );
  for (const r of rows) map.set(Number(r.id), r);
  return map;
}

function safeParseJsonObj(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed metadata JSON
  }
  return {};
}

export async function searchLexical(
  services: SearchServices,
  opts: {
    query?: string | undefined;
    collections?: readonly string[] | undefined;
    filter?: FilterNode | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
    sort?: "relevance" | "modified" | "created" | "size" | "path" | undefined;
    explain?: boolean | undefined;
  },
): Promise<SearchResponse> {
  const t0 = performance.now();
  const limit = opts.limit ?? services.config.search.default_limit;
  const offset = opts.offset ?? 0;
  const compiledFilter = opts.filter ? compileFilterToSql(opts.filter, "d.id") : undefined;
  const rawQuery = (opts.query ?? "").trim();

  // Pure metadata listing when query is empty.
  if (rawQuery.length === 0) {
    const where: string[] = ["d.active = 1"];
    const params: SqlValue[] = [];
    if (opts.collections && opts.collections.length > 0) {
      where.push(`d.collection IN (${opts.collections.map(() => "?").join(", ")})`);
      params.push(...opts.collections);
    }
    if (compiledFilter) {
      where.push(`(${compiledFilter.sql})`);
      params.push(...compiledFilter.params);
    }
    const orderBy =
      opts.sort === "created"
        ? "d.created_at DESC, d.id DESC"
        : opts.sort === "size"
          ? "d.size DESC"
          : opts.sort === "path"
            ? "d.collection ASC, d.path ASC"
            : "d.modified_at DESC, d.id DESC";
    params.push(limit, offset);

    const rows = await services.storage.query<DocRow>(
      `SELECT d.id, d.collection, d.path, d.docid, d.title, d.ext, d.mime, d.kind,
              d.size, d.modified_at, d.metadata_json, ct.text_body
       FROM documents d
       JOIN content ct ON ct.text_hash = d.text_hash
       WHERE ${where.join(" AND ")}
       ORDER BY ${orderBy}
       LIMIT ? OFFSET ?`,
      params,
    );

    const results: SearchResultItem[] = rows.map((r) => ({
      docId: Number(r.id),
      docid: `#${r.docid}`,
      uri: buildVirtualUri(r.collection, r.path),
      collection: r.collection,
      path: r.path,
      title: r.title,
      kind: r.kind,
      mime: r.mime,
      ext: r.ext,
      size: Number(r.size),
      modifiedAt: r.modified_at,
      context: resolveContextForPath(services.config, r.collection, r.path),
      score: 1,
      line: 1,
      snippet: r.text_body.slice(0, 300).trim(),
      metadata: safeParseJsonObj(r.metadata_json),
    }));

    return {
      results,
      totalCandidates: results.length,
      pendingEmbeds: 0,
      warnings: [],
      explain: opts.explain
        ? {
            mode: "lexical",
            compiledFilter,
            ftsQueries: [],
            subQueries: [],
            fastPath: "metadata_only",
            expansionUsed: false,
            expansionCached: false,
            rerankCacheHits: 0,
            rerankApiCalls: 0,
            safetyFallbacks: 0,
            pendingEmbeds: 0,
            latencyMs: Math.round(performance.now() - t0),
            tokens: { embedding: 0, decisionIn: 0, heliumIn: 0, heliumOut: 0 },
            estimatedUsd: 0,
            warnings: [],
          }
        : undefined,
    };
  }

  const ftsQuery = buildFts5Query(rawQuery);
  if (!ftsQuery) {
    return { results: [], totalCandidates: 0, pendingEmbeds: 0, warnings: [] };
  }

  const hits = await services.storage.searchLexical(ftsQuery, {
    collections: opts.collections,
    filterDocIdsSql: compiledFilter?.sql,
    filterDocIdsParams: compiledFilter?.params,
    limit: limit + offset,
  });
  const sliced = hits.slice(offset, offset + limit);
  const docs = await fetchDocsByIds(
    services.storage,
    sliced.map((h) => h.docId),
  );

  const results: SearchResultItem[] = sliced.map((h) => {
    const doc = docs.get(h.docId);
    const body = doc?.text_body ?? "";
    const sn = extractSnippet(body, rawQuery, {
      contextLines: services.config.search.snippet_lines,
    });
    return {
      docId: h.docId,
      docid: `#${h.docid}`,
      uri: buildVirtualUri(h.collection, h.path),
      collection: h.collection,
      path: h.path,
      title: h.title,
      kind: h.kind,
      mime: h.mime,
      ext: h.ext,
      size: h.size,
      modifiedAt: h.modifiedAt,
      context: resolveContextForPath(services.config, h.collection, h.path),
      score: h.score,
      line: sn.line,
      snippet: sn.snippet,
      metadata: doc ? safeParseJsonObj(doc.metadata_json) : {},
    };
  });

  return {
    results,
    totalCandidates: hits.length,
    pendingEmbeds: 0,
    warnings: [],
    explain: opts.explain
      ? {
          mode: "lexical",
          compiledFilter,
          ftsQueries: [ftsQuery],
          subQueries: [{ type: "lex", query: rawQuery }],
          fastPath: null,
          expansionUsed: false,
          expansionCached: false,
          rerankCacheHits: 0,
          rerankApiCalls: 0,
          safetyFallbacks: 0,
          pendingEmbeds: 0,
          latencyMs: Math.round(performance.now() - t0),
          tokens: { embedding: 0, decisionIn: 0, heliumIn: 0, heliumOut: 0 },
          estimatedUsd: 0,
          warnings: [],
        }
      : undefined,
  };
}

export async function searchVector(
  services: SearchServices,
  opts: {
    query?: string | undefined;
    media?: { bytes: Uint8Array; mimeType: string } | undefined;
    collections?: readonly string[] | undefined;
    filter?: FilterNode | undefined;
    limit?: number | undefined;
    minScore?: number | undefined;
    explain?: boolean | undefined;
  },
): Promise<SearchResponse> {
  const t0 = performance.now();
  const limit = opts.limit ?? services.config.search.default_limit;
  const minScore = opts.minScore ?? services.config.search.min_score;
  const compiledFilter = opts.filter ? compileFilterToSql(opts.filter, "d.id") : undefined;
  const pendingEmbeds = await countPendingEmbeds(services.storage);
  const warnings: string[] = [];
  if (pendingEmbeds > 0) {
    warnings.push(`${pendingEmbeds} chunk(s) pending embedding — run \`ezidx embed\`.`);
  }

  const clients = services.getGeminiClients();
  const embedRes = await embedSingleQuery(clients, {
    model: services.config.gemini.embedding.model,
    dimensions: services.config.gemini.embedding.dimensions,
    dtype: services.config.gemini.embedding.dtype,
    text: opts.query,
    media: opts.media,
    maxRetries: services.config.gemini.max_retries,
    cacheDb: services.cacheDb,
    command: "vsearch",
  });

  const hits = await services.storage.searchVector(embedRes.vectorF32, {
    collections: opts.collections,
    filterDocIdsSql: compiledFilter?.sql,
    filterDocIdsParams: compiledFilter?.params,
    limit: limit * 2,
    maxChunksPerDoc: 2,
    dtype: services.config.gemini.embedding.dtype,
    dimensions: services.config.gemini.embedding.dimensions,
  });

  // Dedupe to best chunk per document.
  const bestByDoc = new Map<number, (typeof hits)[number]>();
  for (const h of hits) {
    const prev = bestByDoc.get(h.docId);
    if (!prev || h.similarity > prev.similarity) {
      bestByDoc.set(h.docId, h);
    }
  }
  const uniqueHits = [...bestByDoc.values()]
    .sort((a, b) => b.similarity - a.similarity)
    .filter((h) => h.similarity >= minScore)
    .slice(0, limit);

  const docs = await fetchDocsByIds(
    services.storage,
    uniqueHits.map((h) => h.docId),
  );

  const results: SearchResultItem[] = uniqueHits.map((h) => {
    const doc = docs.get(h.docId);
    const body = doc?.text_body ?? h.textContent;
    const sn = extractSnippet(body, opts.query ?? h.title, {
      chunkCharStart: h.charStart,
      chunkCharEnd: h.charEnd,
      contextLines: services.config.search.snippet_lines,
    });
    return {
      docId: h.docId,
      docid: `#${h.docid}`,
      uri: buildVirtualUri(h.collection, h.path),
      collection: h.collection,
      path: h.path,
      title: h.title,
      kind: h.kind,
      mime: h.mime,
      ext: h.ext,
      size: h.size,
      modifiedAt: h.modifiedAt,
      context: resolveContextForPath(services.config, h.collection, h.path),
      score: Math.max(0, Math.min(1, h.similarity)),
      line: sn.line,
      snippet: sn.snippet,
      metadata: doc ? safeParseJsonObj(doc.metadata_json) : {},
    };
  });

  return {
    results,
    totalCandidates: hits.length,
    pendingEmbeds,
    warnings,
    explain: opts.explain
      ? {
          mode: "vector",
          compiledFilter,
          ftsQueries: [],
          subQueries: opts.query ? [{ type: "vec", query: opts.query }] : [],
          fastPath: null,
          expansionUsed: false,
          expansionCached: false,
          rerankCacheHits: 0,
          rerankApiCalls: 0,
          safetyFallbacks: 0,
          pendingEmbeds,
          latencyMs: Math.round(performance.now() - t0),
          tokens: { embedding: embedRes.tokens, decisionIn: 0, heliumIn: 0, heliumOut: 0 },
          estimatedUsd: embedRes.estimatedUsd,
          warnings,
        }
      : undefined,
  };
}

export async function searchSimilar(
  services: SearchServices,
  opts: {
    target: string;
    chunkSeq?: number | undefined;
    collections?: readonly string[] | undefined;
    filter?: FilterNode | undefined;
    limit?: number | undefined;
    includeSelf?: boolean | undefined;
    explain?: boolean | undefined;
  },
): Promise<SearchResponse> {
  const t0 = performance.now();
  const limit = opts.limit ?? services.config.search.default_limit;
  const targetDoc = await resolveTargetDoc(services.storage, opts.target);
  if (!targetDoc) {
    throw new Error(`Document not found for similar search: "${opts.target}"`);
  }

  const embRows = await services.storage.query<{ embedding: Uint8Array; seq: number }>(
    `SELECT ce.embedding, c.seq
     FROM chunks c
     JOIN chunk_embeddings ce ON ce.chunk_id = c.id
     WHERE c.doc_id = ?
     ORDER BY c.seq ASC`,
    [targetDoc.id],
  );
  if (embRows.length === 0) {
    throw new Error(`Document "${opts.target}" has no embeddings yet — run \`ezidx embed\`.`);
  }

  const dtype = services.config.gemini.embedding.dtype;
  let queryVec: Float32Array;
  if (opts.chunkSeq !== undefined) {
    const chosen = embRows.find((r) => Number(r.seq) === opts.chunkSeq) ?? embRows[0]!;
    queryVec = dtype === "f16" ? decodeF16LE(chosen.embedding) : decodeF32LE(chosen.embedding);
  } else {
    // Average across chunks and re-normalize as the document representative vector.
    const first = embRows[0]!;
    const firstVec = dtype === "f16" ? decodeF16LE(first.embedding) : decodeF32LE(first.embedding);
    const avg = new Float32Array(firstVec.length);
    for (const r of embRows) {
      const v = dtype === "f16" ? decodeF16LE(r.embedding) : decodeF32LE(r.embedding);
      for (let i = 0; i < avg.length; i++) avg[i] = (avg[i] ?? 0) + (v[i] ?? 0);
    }
    queryVec = l2Normalize(avg);
  }

  const compiledFilter = opts.filter ? compileFilterToSql(opts.filter, "d.id") : undefined;
  const hits = await services.storage.searchVector(queryVec, {
    collections: opts.collections,
    filterDocIdsSql: compiledFilter?.sql,
    filterDocIdsParams: compiledFilter?.params,
    limit: (limit + 2) * 2,
    maxChunksPerDoc: 1,
    dtype,
    dimensions: services.config.gemini.embedding.dimensions,
  });

  const filtered = hits
    .filter((h) => opts.includeSelf || h.docId !== targetDoc.id)
    .slice(0, limit);
  const docs = await fetchDocsByIds(
    services.storage,
    filtered.map((h) => h.docId),
  );

  const results: SearchResultItem[] = filtered.map((h) => {
    const doc = docs.get(h.docId);
    const body = doc?.text_body ?? h.textContent;
    const sn = extractSnippet(body, targetDoc.title, {
      chunkCharStart: h.charStart,
      chunkCharEnd: h.charEnd,
      contextLines: services.config.search.snippet_lines,
    });
    return {
      docId: h.docId,
      docid: `#${h.docid}`,
      uri: buildVirtualUri(h.collection, h.path),
      collection: h.collection,
      path: h.path,
      title: h.title,
      kind: h.kind,
      mime: h.mime,
      ext: h.ext,
      size: h.size,
      modifiedAt: h.modifiedAt,
      context: resolveContextForPath(services.config, h.collection, h.path),
      score: Math.max(0, Math.min(1, h.similarity)),
      line: sn.line,
      snippet: sn.snippet,
      metadata: doc ? safeParseJsonObj(doc.metadata_json) : {},
    };
  });

  return {
    results,
    totalCandidates: hits.length,
    pendingEmbeds: 0,
    warnings: [],
    explain: opts.explain
      ? {
          mode: "similar",
          compiledFilter,
          ftsQueries: [],
          subQueries: [],
          fastPath: null,
          expansionUsed: false,
          expansionCached: false,
          rerankCacheHits: 0,
          rerankApiCalls: 0,
          safetyFallbacks: 0,
          pendingEmbeds: 0,
          latencyMs: Math.round(performance.now() - t0),
          tokens: { embedding: 0, decisionIn: 0, heliumIn: 0, heliumOut: 0 },
          estimatedUsd: 0,
          warnings: [],
        }
      : undefined,
  };
}

export async function resolveTargetDoc(
  storage: StorageAdapter,
  target: string,
): Promise<{ id: number; title: string; collection: string; path: string; docid: string } | null> {
  const docid = isDocidRef(target);
  if (docid) {
    const rows = await storage.query<{
      id: number;
      title: string;
      collection: string;
      path: string;
      docid: string;
    }>("SELECT id, title, collection, path, docid FROM documents WHERE docid LIKE ? AND active = 1 LIMIT 1", [
      `${docid}%`,
    ]);
    return rows[0] ?? null;
  }
  const uri = parseVirtualUri(target);
  if (uri) {
    const rows = await storage.query<{
      id: number;
      title: string;
      collection: string;
      path: string;
      docid: string;
    }>(
      "SELECT id, title, collection, path, docid FROM documents WHERE collection = ? AND path = ? AND active = 1 LIMIT 1",
      [uri.collection, uri.path],
    );
    return rows[0] ?? null;
  }
  const normalized = target.trim().replace(/\\/g, "/").normalize("NFC");
  const rows = await storage.query<{
    id: number;
    title: string;
    collection: string;
    path: string;
    docid: string;
  }>(
    "SELECT id, title, collection, path, docid FROM documents WHERE (collection || '/' || path) = ? OR path = ? AND active = 1 LIMIT 1",
    [normalized, normalized],
  );
  return rows[0] ?? null;
}

export async function searchHybrid(
  services: SearchServices,
  opts: {
    query?: string | undefined;
    searches?: readonly StructuredSubQuery[] | undefined;
    intent?: string | undefined;
    collections?: readonly string[] | undefined;
    filter?: FilterNode | undefined;
    limit?: number | undefined;
    minScore?: number | undefined;
    rerank?: boolean | undefined;
    expand?: boolean | undefined;
    explain?: boolean | undefined;
  },
): Promise<SearchResponse> {
  const t0 = performance.now();
  const limit = opts.limit ?? services.config.search.default_limit;
  const minScore = opts.minScore ?? services.config.search.min_score;
  const shouldRerank = opts.rerank ?? services.config.gemini.reranker.enabled;
  const compiledFilter = opts.filter ? compileFilterToSql(opts.filter, "d.id") : undefined;
  const pendingEmbeds = await countPendingEmbeds(services.storage);
  const warnings: string[] = [];
  if (pendingEmbeds > 0) {
    warnings.push(`${pendingEmbeds} chunk(s) pending embedding — run \`ezidx embed\`.`);
  }

  let intent = opts.intent;
  let subQueries: StructuredSubQuery[] = opts.searches ? [...opts.searches] : [];
  let isStructured = subQueries.length > 0;
  let primaryQueryText = "";

  if (!isStructured && opts.query) {
    const parsed = parseStructuredQuery(opts.query);
    if (parsed.isStructured) {
      isStructured = true;
      intent = intent ?? parsed.intent;
      subQueries = parsed.searches;
      primaryQueryText = parsed.searches[0]?.query ?? parsed.intent ?? "";
    } else {
      primaryQueryText = parsed.rawBareQuery ?? opts.query.trim();
      subQueries = [
        { type: "lex", query: primaryQueryText },
        { type: "vec", query: primaryQueryText },
      ];
    }
  } else {
    primaryQueryText = subQueries[0]?.query ?? intent ?? "";
  }

  if (subQueries.length === 0) {
    return { results: [], totalCandidates: 0, pendingEmbeds, warnings };
  }

  const ftsQueriesRun: string[] = [];
  const rrfLists: RrfListInput[] = [];
  let fastPath: string | null = null;
  let expansionUsed = false;
  let expansionCached = false;
  let totalEmbedTokens = 0;
  let totalDecisionTokens = 0;
  let totalHeliumIn = 0;
  let totalHeliumOut = 0;
  let totalUsd = 0;
  let rerankCacheHits = 0;
  let rerankApiCalls = 0;
  let safetyFallbacks = 0;

  const candidateLimit = Math.max(services.config.gemini.reranker.top_k, limit * 3);

  // Run initial bare lexical probe first to evaluate strong-signal fast-path.
  let bareBm25Top1 = 0;
  let bareBm25Gap = 0;
  const lexSubQueries = subQueries.filter((sq) => sq.type === "lex");
  if (!isStructured && lexSubQueries.length > 0) {
    const firstLex = lexSubQueries[0]!;
    const fts = buildFts5Query(firstLex.query);
    if (fts) {
      ftsQueriesRun.push(fts);
      const hits = await services.storage.searchLexical(fts, {
        collections: opts.collections,
        filterDocIdsSql: compiledFilter?.sql,
        filterDocIdsParams: compiledFilter?.params,
        limit: candidateLimit,
      });
      bareBm25Top1 = hits[0]?.score ?? 0;
      bareBm25Gap = bareBm25Top1 - (hits[1]?.score ?? 0);
      rrfLists.push({
        weight: 2.0,
        items: hits.map((h) => ({ docId: h.docId, score: h.score })),
      });
    }
  }

  // Decide sparing gemini-helium bare-query expansion.
  const expandSetting = services.isMcp
    ? services.config.gemini.llm.mcp_query_expansion
    : services.config.gemini.llm.query_expansion;
  const strongSignal =
    services.config.search.strong_signal.enabled &&
    !intent &&
    bareBm25Top1 >= services.config.search.strong_signal.top1_min &&
    bareBm25Gap >= services.config.search.strong_signal.gap_min;

  if (strongSignal && !isStructured) {
    fastPath = "strong_bm25_skip_expansion";
  }

  const shouldExpand =
    !isStructured &&
    !services.isMcp &&
    (opts.expand === true ||
      (opts.expand !== false &&
        expandSetting === "always") ||
      (opts.expand !== false &&
        expandSetting === "auto" &&
        !strongSignal &&
        countQueryTokens(primaryQueryText) > 2));

  if (shouldExpand) {
    try {
      const heliumCaller = services.heliumCaller ?? createSdkHeliumCaller(services.getGeminiClients());
      const exp = await expandBareQuery(heliumCaller, primaryQueryText, {
        model: services.config.gemini.llm.model,
        thinkingLevel: services.config.gemini.llm.thinking_level,
        cacheDb: services.cacheDb,
        maxRetries: services.config.gemini.max_retries,
        collectionNames: Object.keys(services.config.collections),
      });
      expansionUsed = true;
      expansionCached = exp.cached;
      totalHeliumIn += exp.inputTokens;
      totalHeliumOut += exp.outputTokens;
      totalUsd += exp.estimatedUsd;
      for (const l of exp.expansion.lex) subQueries.push({ type: "lex", query: l });
      for (const v of exp.expansion.vec) subQueries.push({ type: "vec", query: v });
      if (exp.expansion.hyde.trim().length > 0) {
        subQueries.push({ type: "hyde", query: exp.expansion.hyde.trim() });
      }
    } catch (err) {
      warnings.push(
        `Query expansion skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Run remaining lexical sub-queries.
  const startLexIdx = !isStructured ? 1 : 0;
  let seenFirstList = rrfLists.length > 0;
  for (let i = 0; i < subQueries.length; i++) {
    const sq = subQueries[i]!;
    if (sq.type !== "lex") continue;
    if (!isStructured && i === 0 && startLexIdx === 1) continue;
    const fts = buildFts5Query(sq.query);
    if (!fts) continue;
    ftsQueriesRun.push(fts);
    const hits = await services.storage.searchLexical(fts, {
      collections: opts.collections,
      filterDocIdsSql: compiledFilter?.sql,
      filterDocIdsParams: compiledFilter?.params,
      limit: candidateLimit,
    });
    const weight = !seenFirstList || (!isStructured && i === 0) ? 2.0 : 1.0;
    if (hits.length > 0) seenFirstList = true;
    rrfLists.push({
      weight,
      items: hits.map((h) => ({ docId: h.docId, score: h.score })),
    });
  }

  // Batch-embed all vec & hyde sub-queries in ONE call!
  const semanticSubs = subQueries
    .map((sq, idx) => ({ sq, idx }))
    .filter(({ sq }) => sq.type === "vec" || sq.type === "hyde");

  if (semanticSubs.length > 0) {
    const clients = services.getGeminiClients();
    const embedInputs = semanticSubs.map(({ sq }, k) => ({
      id: `q_${k}`,
      modality: "text" as const,
      text:
        sq.type === "hyde"
          ? formatHydeEmbeddingText(sq.query)
          : formatQueryEmbeddingText(sq.query, "search result"),
    }));
    const { results: embResults, stats: embStats } = await embedItems(clients, embedInputs, {
      model: services.config.gemini.embedding.model,
      dimensions: services.config.gemini.embedding.dimensions,
      dtype: services.config.gemini.embedding.dtype,
      batchSize: semanticSubs.length,
      concurrency: 1,
      maxRetries: services.config.gemini.max_retries,
      cacheDb: services.cacheDb,
      command: "query",
    });
    totalEmbedTokens += embStats.estimatedTextTokens + embStats.estimatedImageTokens;
    totalUsd += embStats.estimatedUsd;

    for (let k = 0; k < semanticSubs.length; k++) {
      const sub = semanticSubs[k]!;
      const vecRes = embResults[k];
      if (!vecRes) continue;
      const hits = await services.storage.searchVector(vecRes.vectorF32, {
        collections: opts.collections,
        filterDocIdsSql: compiledFilter?.sql,
        filterDocIdsParams: compiledFilter?.params,
        limit: candidateLimit,
        maxChunksPerDoc: 2,
        dtype: services.config.gemini.embedding.dtype,
        dimensions: services.config.gemini.embedding.dimensions,
      });
      // Dedupe to best chunk per doc inside RRF list.
      const seenDoc = new Set<number>();
      const unique: Array<{ docId: number; score: number }> = [];
      for (const h of hits) {
        if (seenDoc.has(h.docId)) continue;
        seenDoc.add(h.docId);
        unique.push({ docId: h.docId, score: h.similarity });
      }
      const isPrimary = (!isStructured && sub.idx === 1) || !seenFirstList;
      if (unique.length > 0) seenFirstList = true;
      rrfLists.push({
        weight: isPrimary ? 2.0 : 1.0,
        items: unique,
      });
    }
  }

  const fused = reciprocalRankFusion(rrfLists, { k: services.config.search.rrf_k });
  const topK = fused.slice(0, services.config.gemini.reranker.top_k);
  const docs = await fetchDocsByIds(
    services.storage,
    topK.map((f) => f.docId),
  );

  // Fetch chunks for top-K candidates to extract targeted passages for reranking and snippets.
  const chunksByDoc = new Map<
    number,
    Array<{ textContent: string; charStart: number; charEnd: number; embedKey: string }>
  >();
  if (topK.length > 0) {
    const chunkRows = await services.storage.query<{
      doc_id: number;
      text_content: string;
      char_start: number;
      char_end: number;
      embed_key: string;
    }>(
      `SELECT doc_id, text_content, char_start, char_end, embed_key
       FROM chunks
       WHERE doc_id IN (${topK.map(() => "?").join(", ")})
       ORDER BY seq ASC`,
      topK.map((f) => f.docId),
    );
    for (const r of chunkRows) {
      const id = Number(r.doc_id);
      const list = chunksByDoc.get(id) ?? [];
      list.push({
        textContent: r.text_content,
        charStart: Number(r.char_start),
        charEnd: Number(r.char_end),
        embedKey: r.embed_key,
      });
      chunksByDoc.set(id, list);
    }
  }

  const passageByDoc = new Map<number, ReturnType<typeof pickBestPassage>>();
  const rerankCandidates: RerankCandidate[] = [];
  for (const f of topK) {
    const doc = docs.get(f.docId);
    if (!doc) continue;
    const picked = pickBestPassage(
      doc.text_body,
      chunksByDoc.get(f.docId) ?? [],
      primaryQueryText,
      intent,
      services.config.gemini.reranker.max_passage_chars,
    );
    passageByDoc.set(f.docId, picked);
    rerankCandidates.push({
      docId: f.docId,
      embedKey: picked.embedKey ?? `${doc.docid}:0`,
      virtualPath: buildVirtualUri(doc.collection, doc.path),
      collection: doc.collection,
      collectionContext: resolveContextForPath(services.config, doc.collection, doc.path),
      title: doc.title,
      modality: doc.kind === "image" ? "image" : "text",
      passage: picked.passage,
    });
  }

  let rerankScores = new Map<
    number,
    { score: number; confidence: number | null; safetyBlocked?: boolean | undefined }
  >();
  if (shouldRerank && rerankCandidates.length > 0) {
    try {
      const caller =
        services.decisionCaller ?? createSdkDecisionCaller(services.getGeminiClients());
      const rr = await rerankWithDecision(caller, {
        model: services.config.gemini.reranker.model,
        questionType: services.config.gemini.reranker.question_type,
        query: primaryQueryText,
        intent,
        candidates: rerankCandidates,
        cacheDb: services.cacheDb,
        command: "query",
        maxRetries: services.config.gemini.max_retries,
        visualRerank: services.config.gemini.reranker.visual_rerank,
        mediaResolution: services.config.gemini.reranker.media_resolution,
      });
      rerankScores = rr.scores;
      rerankCacheHits = rr.stats.cacheHits;
      rerankApiCalls = rr.stats.apiCalls;
      safetyFallbacks = rr.stats.safetyFallbacks;
      totalDecisionTokens = rr.stats.inputTokens;
      totalUsd += rr.stats.estimatedUsd;
    } catch (err) {
      warnings.push(
        `Reranking skipped (using RRF order): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const finalItems: SearchResultItem[] = [];
  for (const f of topK) {
    const doc = docs.get(f.docId);
    if (!doc) continue;
    const rr = rerankScores.get(f.docId);
    const finalScore = rr
      ? blendRrfAndRerank({
          rrfRank: f.rrfRank,
          rrfNormalized: f.rrfNormalized,
          rerankScore: rr.score,
          rerankConfidence: rr.confidence,
          hasIntent: Boolean(intent),
        })
      : f.rrfNormalized;
    if (finalScore < minScore) continue;
    const picked = passageByDoc.get(f.docId);
    const sn = extractSnippet(doc.text_body, primaryQueryText, {
      intent,
      chunkCharStart: picked?.charStart,
      chunkCharEnd: picked?.charEnd,
      contextLines: services.config.search.snippet_lines,
    });
    finalItems.push({
      docId: f.docId,
      docid: `#${doc.docid}`,
      uri: buildVirtualUri(doc.collection, doc.path),
      collection: doc.collection,
      path: doc.path,
      title: doc.title,
      kind: doc.kind,
      mime: doc.mime,
      ext: doc.ext,
      size: Number(doc.size),
      modifiedAt: doc.modified_at,
      context: resolveContextForPath(services.config, doc.collection, doc.path),
      score: finalScore,
      rrfScore: f.rrfNormalized,
      rerankScore: rr?.score,
      rerankConfidence: rr?.confidence,
      line: sn.line,
      snippet: sn.snippet,
      metadata: safeParseJsonObj(doc.metadata_json),
    });
  }

  finalItems.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const confA = a.rerankConfidence ?? 0;
    const confB = b.rerankConfidence ?? 0;
    if (confB !== confA) return confB - confA;
    return (b.rrfScore ?? 0) - (a.rrfScore ?? 0);
  });

  return {
    results: finalItems.slice(0, limit),
    totalCandidates: fused.length,
    pendingEmbeds,
    warnings,
    explain: opts.explain
      ? {
          mode: "hybrid",
          compiledFilter,
          ftsQueries: ftsQueriesRun,
          subQueries,
          fastPath,
          expansionUsed,
          expansionCached,
          rerankCacheHits,
          rerankApiCalls,
          safetyFallbacks,
          pendingEmbeds,
          latencyMs: Math.round(performance.now() - t0),
          tokens: {
            embedding: totalEmbedTokens,
            decisionIn: totalDecisionTokens,
            heliumIn: totalHeliumIn,
            heliumOut: totalHeliumOut,
          },
          estimatedUsd: totalUsd,
          warnings,
        }
      : undefined,
  };
}
