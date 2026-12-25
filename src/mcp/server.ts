import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { loadConfig } from "../config/loader.ts";
import type { EzidxConfig } from "../config/schema.ts";
import { createGeminiClients } from "../gemini/client.ts";
import { validateFilterAst, validateMatchAst } from "../metadata/ast.ts";
import { listMetadataFacets } from "../metadata/facet.ts";
import {
  getDocumentSlice,
  multiGetDocuments,
  readBinaryResourceIfAllowed,
} from "../retrieval/docs.ts";
import {
  parseVirtualUri,
  searchHybrid,
  searchLexical,
  searchSimilar,
  searchVector,
  type SearchResultItem,
} from "../search/pipeline.ts";
import { CacheDb } from "../storage/cache-db.ts";
import { openStorage } from "../storage/index.ts";
import type { StorageAdapter } from "../storage/types.ts";
import { VERSION } from "../version.ts";

export const EZIDX_VERSION: string = VERSION;

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export interface McpRuntimeContext {
  config: EzidxConfig;
  storage: StorageAdapter;
  cacheDb?: CacheDb | undefined;
}

function formatCompactResults(results: readonly SearchResultItem[], label: string): string {
  if (results.length === 0) return `No results found for ${label}.`;
  const lines = [`Found ${results.length} result(s) for ${label}:\n`];
  for (const r of results) {
    lines.push(`${r.docid} ${Math.round(r.score * 100)}% ${r.uri}:${r.line} — ${r.title}`);
  }
  return lines.join("\n");
}

function toMcpResultObject(r: SearchResultItem): Record<string, unknown> {
  return {
    docid: r.docid,
    uri: r.uri,
    collection: r.collection,
    path: r.path,
    title: r.title,
    kind: r.kind,
    mime: r.mime,
    score: Number(r.score.toFixed(4)),
    ...(r.rrfScore !== undefined ? { rrfScore: Number(r.rrfScore.toFixed(4)) } : {}),
    ...(r.rerankScore !== undefined ? { rerankScore: Number(r.rerankScore.toFixed(4)) } : {}),
    ...(r.rerankConfidence !== undefined ? { rerankConfidence: r.rerankConfidence } : {}),
    line: r.line,
    snippet: r.snippet,
    ...(r.context ? { context: r.context } : {}),
    metadata: r.metadata,
  };
}

async function buildInstructions(ctx: McpRuntimeContext): Promise<string> {
  const docRow = await ctx.storage.query<{ cnt: number }>(
    "SELECT COUNT(*) AS cnt FROM documents WHERE active = 1",
  );
  const pendingRow = await ctx.storage.query<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt
     FROM chunks c
     JOIN documents d ON d.id = c.doc_id
     LEFT JOIN chunk_embeddings ce ON ce.chunk_id = c.id
     WHERE d.active = 1 AND ce.chunk_id IS NULL`,
  );
  const totalDocs = Number(docRow[0]?.cnt ?? 0);
  const pending = Number(pendingRow[0]?.cnt ?? 0);
  const colNames = Object.keys(ctx.config.collections);

  const lines = [
    `Easy Index searches ${totalDocs} indexed documents (Markdown, text, PDF, images, HTML, Office) via hybrid BM25, Gemini embeddings (${ctx.config.gemini.embedding.model}), and ${ctx.config.gemini.reranker.model} reranking.`,
  ];
  if (colNames.length > 0) {
    lines.push(`Collections: ${colNames.join(", ")}.`);
  }
  if (pending > 0) {
    lines.push(`Note: ${pending} chunk(s) are pending embedding (run \`ezidx embed\` on the CLI).`);
  }
  lines.push(
    "",
    "Workflow:",
    "1. Prefer structured `query` with `intent` (what to find AND avoid) plus targeted `lex`, `vec`, and optional `hyde` sub-queries.",
    "2. Use `search` (zero API calls, offline) for exact terms, titles, or pure metadata lookups (`query: \"\"` + `filter`).",
    "3. Use `vsearch` for semantic recall or `similarTo` (`#docid` or `ezidx://` URI) for nearest-neighbour search.",
    "4. Never filter blind: call `metadata` first to inspect keys, types, coverage, and ranges before constructing a `filter` AST.",
    "5. Always retrieve full passages with `get` or `multi_get` before making factual claims, citing `#docid` and line numbers.",
  );
  return lines.join("\n");
}

export function createEzidxMcpServer(ctx: McpRuntimeContext, instructions: string): McpServer {
  const server = new McpServer(
    { name: "ezidx", version: EZIDX_VERSION },
    {
      instructions,
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  const services = {
    config: ctx.config,
    storage: ctx.storage,
    cacheDb: ctx.cacheDb,
    getGeminiClients: () => createGeminiClients(ctx.config),
    isMcp: true,
  };

  // 1. query — Primary structured hybrid search (Helium expansion disabled by default on MCP)
  server.registerTool(
    "query",
    {
      title: "Query",
      description:
        "Hybrid search combining BM25 lexical search, Gemini multimodal embeddings, RRF fusion, and Gemini Decision 2 reranking. Supply structured `searches` (`lex`/`vec`/`hyde`) and `intent` for best results.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        query: z.string().optional().describe("Single query string (plain or structured multi-line lex:/vec:/hyde:/intent:)."),
        searches: z
          .array(
            z.object({
              type: z.enum(["lex", "vec", "hyde"]),
              query: z.string().min(1),
            }),
          )
          .max(10)
          .optional()
          .describe("Explicit typed sub-queries; first gets 2x RRF weight."),
        intent: z.string().optional().describe("What to find and what to avoid — passed to reranker."),
        collections: z.array(z.string()).optional(),
        filter: z.record(z.string(), z.unknown()).optional().describe("Recursive JSON metadata filter AST."),
        limit: z.number().int().min(1).max(50).optional(),
        minScore: z.number().min(0).max(1).optional(),
        rerank: z.boolean().optional(),
        explain: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const filter = args.filter !== undefined ? validateFilterAst(args.filter) : undefined;
        const res = await searchHybrid(services, {
          query: args.query,
          searches: args.searches,
          intent: args.intent,
          collections: args.collections,
          filter,
          limit: args.limit ?? ctx.config.search.default_limit,
          minScore: args.minScore,
          rerank: args.rerank,
          expand: false,
          explain: args.explain,
        });
        const payload = {
          results: res.results.map(toMcpResultObject),
          totalCandidates: res.totalCandidates,
          pendingEmbeds: res.pendingEmbeds,
          ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
          ...(res.explain ? { explain: res.explain } : {}),
        };
        const label = args.query ?? args.searches?.map((s) => `${s.type}:${s.query}`).join("; ") ?? "query";
        return {
          content: [{ type: "text", text: formatCompactResults(res.results, label) }],
          structuredContent: payload,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    },
  );

  // 2. search — Instant offline BM25 + metadata filtering
  server.registerTool(
    "search",
    {
      title: "Search",
      description:
        "Fast offline SQLite FTS5 BM25 lexical search with optional metadata filter AST. Omit `query` (or pass empty string) with `filter` for pure metadata listing.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        query: z.string().optional(),
        collections: z.array(z.string()).optional(),
        filter: z.record(z.string(), z.unknown()).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
        sort: z.enum(["relevance", "modified", "created", "size", "path"]).optional(),
      },
    },
    async (args) => {
      try {
        const filter = args.filter !== undefined ? validateFilterAst(args.filter) : undefined;
        const res = await searchLexical(services, {
          query: args.query,
          collections: args.collections,
          filter,
          limit: args.limit ?? ctx.config.search.default_limit,
          offset: args.offset,
          sort: args.sort,
        });
        const payload = {
          results: res.results.map(toMcpResultObject),
          totalMatched: res.totalCandidates,
          hasMore: res.totalCandidates > (args.offset ?? 0) + res.results.length,
        };
        return {
          content: [{ type: "text", text: formatCompactResults(res.results, args.query ?? "filter") }],
          structuredContent: payload,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    },
  );

  // 3. vsearch — Vector semantic search OR similar-document lookup (`similarTo`)
  server.registerTool(
    "vsearch",
    {
      title: "Vector Search",
      description:
        "Semantic vector search across unified multimodal embeddings (text, PDF, images). Pass `similarTo` (`#docid` or `ezidx://collection/path`) to find similar indexed documents offline.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        query: z.string().optional(),
        similarTo: z.string().optional().describe("Existing #docid or ezidx:// URI to search by similarity (0 API calls)."),
        collections: z.array(z.string()).optional(),
        filter: z.record(z.string(), z.unknown()).optional(),
        limit: z.number().int().min(1).max(50).optional(),
        minScore: z.number().min(0).max(1).optional(),
      },
    },
    async (args) => {
      try {
        const filter = args.filter !== undefined ? validateFilterAst(args.filter) : undefined;
        const res = args.similarTo
          ? await searchSimilar(services, {
              target: args.similarTo,
              collections: args.collections,
              filter,
              limit: args.limit ?? ctx.config.search.default_limit,
            })
          : await searchVector(services, {
              query: args.query,
              collections: args.collections,
              filter,
              limit: args.limit ?? ctx.config.search.default_limit,
              minScore: args.minScore,
            });
        const payload = {
          results: res.results.map(toMcpResultObject),
          pendingEmbeds: res.pendingEmbeds,
          ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
        };
        return {
          content: [
            {
              type: "text",
              text: formatCompactResults(res.results, args.similarTo ?? args.query ?? "vsearch"),
            },
          ],
          structuredContent: payload,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    },
  );

  // 4. get — Retrieve document or :from:count line slice
  server.registerTool(
    "get",
    {
      title: "Get Document",
      description:
        "Retrieve a document by `#docid`, `ezidx://collection/path`, or relative path. Supports `:from` and `:from:count` suffixes. Line numbers are enabled by default.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        path: z.string().min(1),
        from: z.number().int().min(1).optional(),
        lines: z.number().int().min(1).optional(),
        lineNumbers: z.boolean().optional(),
        maxBytes: z.number().int().min(128).optional(),
      },
    },
    async (args) => {
      const maxBytes = Math.min(args.maxBytes ?? ctx.config.mcp.max_get_bytes, ctx.config.mcp.max_get_bytes);
      const doc = await getDocumentSlice(ctx.config, ctx.storage, args.path, {
        from: args.from,
        lines: args.lines,
        lineNumbers: args.lineNumbers ?? true,
        maxBytes,
        includeFullPath: ctx.config.mcp.allow_full_path,
      });
      if (!doc) {
        return {
          isError: true,
          content: [{ type: "text", text: `Document not found: ${args.path}` }],
        };
      }
      const header = `${ctx.config.mcp.allow_full_path && doc.absPath ? doc.absPath : `${doc.uri}  ${doc.docid}`}\n---`;
      return {
        content: [{ type: "text", text: `${header}\n\n${doc.content}` }],
        structuredContent: {
          docid: doc.docid,
          uri: doc.uri,
          collection: doc.collection,
          path: doc.path,
          ...(doc.absPath ? { absPath: doc.absPath } : {}),
          title: doc.title,
          kind: doc.kind,
          mime: doc.mime,
          totalLines: doc.totalLines,
          startLine: doc.startLine,
          endLine: doc.endLine,
          truncated: doc.truncated,
          metadata: doc.metadata,
          content: doc.content,
        },
      };
    },
  );

  // 5. multi_get — Batch retrieval by glob or comma-separated refs
  server.registerTool(
    "multi_get",
    {
      title: "Multi-Get Documents",
      description:
        "Retrieve multiple documents by glob pattern or comma-separated `#docid` / `ezidx://` list within a total byte budget.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        pattern: z.string().min(1),
        collections: z.array(z.string()).optional(),
        lines: z.number().int().min(1).optional(),
        lineNumbers: z.boolean().optional(),
        maxBytes: z.number().int().min(256).optional(),
      },
    },
    async (args) => {
      const maxBytes = Math.min(args.maxBytes ?? ctx.config.mcp.max_get_bytes, ctx.config.mcp.max_get_bytes);
      const res = await multiGetDocuments(ctx.config, ctx.storage, args.pattern, {
        collections: args.collections,
        lines: args.lines,
        lineNumbers: args.lineNumbers ?? true,
        maxBytes,
        includeFullPath: ctx.config.mcp.allow_full_path,
      });
      const textBlocks = res.documents.map(
        (d) => `${d.uri}  ${d.docid}\n---\n\n${d.content}`,
      );
      if (res.skipped.length > 0) {
        textBlocks.push(
          `Skipped ${res.skipped.length} item(s):\n${res.skipped.map((s) => `- ${s.target}: ${s.reason}`).join("\n")}`,
        );
      }
      return {
        content: [{ type: "text", text: textBlocks.join("\n\n===\n\n") || "No matching documents." }],
        structuredContent: {
          documents: res.documents.map((d) => ({
            docid: d.docid,
            uri: d.uri,
            title: d.title,
            startLine: d.startLine,
            endLine: d.endLine,
            truncated: d.truncated,
            metadata: d.metadata,
            content: d.content,
          })),
          skipped: res.skipped,
          totalBytes: res.totalBytes,
        },
      };
    },
  );

  // 6. metadata — Faceted key/type/coverage/range discovery
  server.registerTool(
    "metadata",
    {
      title: "Metadata Discovery",
      description:
        "Inspect indexed metadata keys, types, document coverage, numeric/date ranges, and top values before writing a `filter` AST.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        collections: z.array(z.string()).optional(),
        match: z.record(z.string(), z.unknown()).optional(),
        filter: z.record(z.string(), z.unknown()).optional(),
        keyLimit: z.number().int().min(1).max(200).optional(),
        keyOffset: z.number().int().min(0).optional(),
        valueLimit: z.number().int().min(1).max(100).optional(),
        valueOffset: z.number().int().min(0).optional(),
        minCount: z.number().int().min(1).optional(),
        sort: z.enum(["count", "value"]).optional(),
      },
    },
    async (args) => {
      try {
        const filter = args.filter !== undefined ? validateFilterAst(args.filter) : undefined;
        const match = args.match !== undefined ? validateMatchAst(args.match) : undefined;
        const facets = await listMetadataFacets(ctx.storage, {
          collections: args.collections,
          filter,
          match,
          keyLimit: args.keyLimit,
          keyOffset: args.keyOffset,
          valueLimit: args.valueLimit,
          valueOffset: args.valueOffset,
          minCount: args.minCount,
          sort: args.sort,
        });
        const lines = [`Metadata (${facets.filteredDocs} of ${facets.totalDocs} documents, ${facets.totalKeys} keys):`];
        for (const k of facets.keys) {
          const typesLabel = k.types.map((t) => `${t.type}${k.isArray ? "[]" : ""} (${t.docCount})`).join(" | ");
          lines.push(`- ${k.key}: ${typesLabel} · ${k.distinctValues} distinct`);
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: facets as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    },
  );

  // 7. status — Index health, collections, models, usage rollup
  server.registerTool(
    "status",
    {
      title: "Status",
      description: "Inspect index collections, document counts, pending embeddings, models, and cache statistics.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {},
    },
    async () => {
      const colRows = await ctx.storage.query<{
        collection: string;
        docs: number;
        chunks: number;
        embedded: number;
      }>(`
        SELECT d.collection,
               COUNT(DISTINCT d.id) AS docs,
               COUNT(DISTINCT c.id) AS chunks,
               COUNT(DISTINCT ce.chunk_id) AS embedded
        FROM documents d
        LEFT JOIN chunks c ON c.doc_id = d.id
        LEFT JOIN chunk_embeddings ce ON ce.chunk_id = c.id
        WHERE d.active = 1
        GROUP BY d.collection
        ORDER BY d.collection
      `);
      const usage = ctx.cacheDb?.getUsageRollup();
      const statusObj = {
        version: EZIDX_VERSION,
        database: { driver: ctx.storage.driver, readOnly: ctx.storage.readOnly },
        models: {
          embedding: `${ctx.config.gemini.embedding.model} (${ctx.config.gemini.embedding.dimensions}d ${ctx.config.gemini.embedding.dtype})`,
          reranker: ctx.config.gemini.reranker.enabled ? ctx.config.gemini.reranker.model : "disabled",
          llm: ctx.config.gemini.llm.model,
        },
        collections: colRows.map((r) => ({
          name: r.collection,
          context: ctx.config.collections[r.collection]?.context ?? null,
          docCount: Number(r.docs),
          chunkCount: Number(r.chunks),
          embeddedChunks: Number(r.embedded),
          pendingEmbeds: Math.max(0, Number(r.chunks) - Number(r.embedded)),
        })),
        ...(usage ? { usage } : {}),
      };
      const lines = [
        `Easy Index (ezidx) ${EZIDX_VERSION} (${ctx.storage.driver})`,
        `Models: ${statusObj.models.embedding}, reranker=${statusObj.models.reranker}, llm=${statusObj.models.llm}`,
        ...statusObj.collections.map(
          (c) => `- ${c.name}: ${c.docCount} docs, ${c.embeddedChunks}/${c.chunkCount} embedded chunks`,
        ),
      ];
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: statusObj,
      };
    },
  );

  // Resource template: ezidx://{collection}/{+path}
  server.registerResource(
    "document",
    new ResourceTemplate("ezidx://{collection}/{+path}", { list: undefined }),
    {
      description: "Read an indexed Easy Index document (text/Markdown or bounded image blob).",
      mimeType: "text/markdown",
    },
    async (uri) => {
      const parsed = parseVirtualUri(uri.href);
      if (!parsed) {
        throw new Error(`Invalid Easy Index resource URI: ${uri.href}`);
      }
      const doc = await getDocumentSlice(ctx.config, ctx.storage, uri.href, {
        lineNumbers: false,
        maxBytes: ctx.config.mcp.max_get_bytes,
      });
      if (!doc) {
        throw new Error(`Document not found: ${uri.href}`);
      }
      if (doc.kind === "image" && (doc.mime === "image/png" || doc.mime === "image/jpeg")) {
        const bin = readBinaryResourceIfAllowed(ctx.config, doc.collection, doc.path);
        if (bin) {
          return {
            contents: [
              {
                uri: uri.href,
                mimeType: doc.mime,
                blob: Buffer.from(bin.bytes.buffer, bin.bytes.byteOffset, bin.bytes.byteLength).toString("base64"),
              },
            ],
          };
        }
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: doc.kind === "markdown" ? "text/markdown" : doc.mime,
            text: doc.content,
          },
        ],
      };
    },
  );

  return server;
}

export async function runMcpStdioServer(configPath?: string): Promise<void> {
  const loaded = loadConfig(configPath);
  const storage = await openStorage(loaded.config, {
    readOnly: true,
    enableVectorCache: true,
  });
  const cacheDb = await CacheDb.open(loaded.corpusId, { readOnly: false });
  const ctx: McpRuntimeContext = { config: loaded.config, storage, cacheDb };
  const instructions = await buildInstructions(ctx);

  const handle = serveStdio(() => createEzidxMcpServer(ctx, instructions), {
    legacy: "serve",
    onerror: (err) => {
      process.stderr.write(`[ezidx mcp] ${err.message}\n`);
    },
  });

  let closed = false;
  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await handle.close().catch(() => {});
    cacheDb.close();
    await storage.close().catch(() => {});
  };

  process.once("SIGINT", () => {
    void shutdown().then(() => {
      process.exitCode = 130;
    });
  });
  process.once("SIGTERM", () => {
    void shutdown().then(() => {
      process.exitCode = 143;
    });
  });
  process.stdin.once("end", () => {
    void shutdown();
  });
}
