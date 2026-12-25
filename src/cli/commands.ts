import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  buildStarterConfigYaml,
  formatDisplayPath,
  loadConfig,
  readRawConfigObject,
  resolveContextForPath,
  writeRawConfigObject,
} from "../config/loader.ts";
import { COLLECTION_NAME_RE } from "../config/schema.ts";
import { sniffMimeAndExt } from "../extract/mime.ts";
import { createGeminiClients, resolveGeminiApiKeyWithSource } from "../gemini/client.ts";
import { runCleanup } from "../index/cleanup.ts";
import { embedPendingChunks } from "../index/embedder.ts";
import { updateCollections } from "../index/updater.ts";
import { runMcpStdioServer, EZIDX_VERSION } from "../mcp/server.ts";
import { listMetadataFacets } from "../metadata/facet.ts";
import { parseFilterFlags, parseMatchExpression } from "../metadata/shorthand.ts";
import { getDocumentSlice, multiGetDocuments } from "../retrieval/docs.ts";
import {
  buildVirtualUri,
  searchHybrid,
  searchLexical,
  searchSimilar,
  searchVector,
} from "../search/pipeline.ts";
import { acquireIndexingLock, CacheDb } from "../storage/cache-db.ts";
import { getIndexFingerprint, inferTursoDialect, openStorage, resolveTursoAuthTokenWithSource } from "../storage/index.ts";
import { formatMetadataFacetsCli, formatSearchResponse, type OutputFormat } from "./formatters.ts";

function printHelp(): void {
  process.stdout.write(`ezidx ${EZIDX_VERSION} — Easy Index

Usage: ezidx <command> [options]

Setup & Collections:
  init                           Create starter ~/.config/ezidx/config.yaml
  collection <add|rm|list|rename|show>
  context <add|list|rm>          Manage collection & path-prefix contexts

Indexing:
  update [-c name] [--dry-run]   Scan files, extract text/metadata, sync FTS5
  embed  [-c name] [--force] [--dry-run]
                                 Embed pending chunks with gemini-embedding-2
  index  [-c name] [--dry-run]   Run update followed by embed
  cleanup [--dry-run]            Purge tombstones, orphans, caches, VACUUM

Search & Retrieval:
  search [query] [-c name] [-f expr] [-n limit]
                                 Offline BM25 + metadata search (empty query lists metadata matches)
  vsearch [query] [--image file] [--file file]
                                 Multimodal semantic vector search
  similar <docid|ezidx://path>     Offline nearest-neighbour similarity search
  query <text|structured>        Hybrid BM25 + vector + RRF + gemini-decision-2 reranking
                                 Supports multi-line intent:/lex:/vec:/hyde: fields
  get <ref>[:from[:count]]       Retrieve document or line slice (line-numbered by default)
  multi-get <glob|csv-list>      Batch retrieve within --max-bytes (default 65536)
  ls [collection[/prefix]]       Browse collections and indexed files
  metadata [collection]          Discover metadata keys, types, coverage & ranges

Status, Diagnostics & MCP:
  status                         Show database stats, pending embeds, cache & cost rollup
  doctor                         Check SQLite/Turso, Gemini API key, models & config hygiene
  mcp                            Run read-only local MCP server over stdio

Global Options:
  --config <path>                Override YAML config path (or $EZIDX_CONFIG)
  -c, --collection <name>        Filter to collection(s) (repeatable)
  -f, --filter <expr|json>       Metadata filter shorthand or JSON AST (repeatable)
  -n, --limit <num>              Max results (default from config)
  --min-score <num>              Minimum score threshold [0..1]
  --format <cli|json|csv|md|xml|files>
  --json | --csv | --md | --xml | --files
  --full-path                    Print on-disk paths instead of ezidx:// URIs
  --explain                      Show query plan, cache hits, token counts & est. USD
  --no-rerank                    Skip gemini-decision-2 reranking on query
  --no-expand                    Skip gemini-helium bare-query expansion on query
  --expand                       Force gemini-helium bare-query expansion
  --no-line-numbers              Omit line numbers in get / multi-get
  --from <line>                  Start line for get
  -l, --lines <count>            Max lines for get / multi-get
  --max-bytes <bytes>            Byte budget for get / multi-get (default 65536)
  -v, --version                  Print version
  -h, --help                     Print help
`);
}

function resolveFormat(values: Record<string, unknown>): OutputFormat {
  if (typeof values.format === "string") {
    const f = values.format.toLowerCase();
    if (f === "cli" || f === "json" || f === "csv" || f === "md" || f === "xml" || f === "files") {
      return f;
    }
    throw new Error(`Unsupported output format "${values.format}".`);
  }
  if (values.json) return "json";
  if (values.csv) return "csv";
  if (values.md) return "md";
  if (values.xml) return "xml";
  if (values.files) return "files";
  return "cli";
}

function asStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map(String);
  if (typeof val === "string") return [val];
  return [];
}

function parseIntOpt(val: unknown, name: string): number | undefined {
  if (val === undefined) return undefined;
  const n = Number(val);
  if (!Number.isInteger(n)) throw new Error(`Option ${name} must be an integer, got "${String(val)}".`);
  return n;
}

function parseNumOpt(val: unknown, name: string): number | undefined {
  if (val === undefined) return undefined;
  const n = Number(val);
  if (!Number.isFinite(n)) throw new Error(`Option ${name} must be a number, got "${String(val)}".`);
  return n;
}

export async function runCli(argv: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: false,
    options: {
      config: { type: "string" },
      collection: { type: "string", short: "c", multiple: true },
      filter: { type: "string", short: "f", multiple: true },
      match: { type: "string", short: "m" },
      limit: { type: "string", short: "n" },
      offset: { type: "string" },
      sort: { type: "string" },
      "min-score": { type: "string" },
      format: { type: "string" },
      json: { type: "boolean" },
      csv: { type: "boolean" },
      md: { type: "boolean" },
      xml: { type: "boolean" },
      files: { type: "boolean" },
      "full-path": { type: "boolean" },
      explain: { type: "boolean" },
      "dry-run": { type: "boolean" },
      force: { type: "boolean" },
      "no-rerank": { type: "boolean" },
      "no-expand": { type: "boolean" },
      expand: { type: "boolean" },
      "no-line-numbers": { type: "boolean" },
      from: { type: "string" },
      lines: { type: "string", short: "l" },
      "max-bytes": { type: "string" },
      image: { type: "string" },
      file: { type: "string" },
      name: { type: "string" },
      include: { type: "string", multiple: true },
      ignore: { type: "string", multiple: true },
      "key-limit": { type: "string" },
      "key-offset": { type: "string" },
      "value-limit": { type: "string" },
      "value-offset": { type: "string" },
      "min-count": { type: "string" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.version) {
    process.stdout.write(`ezidx ${EZIDX_VERSION}\n`);
    return;
  }

  const command = positionals[0];
  if (!command || values.help) {
    printHelp();
    return;
  }

  const configPathOpt = typeof values.config === "string" ? values.config : undefined;

  if (command === "mcp") {
    await runMcpStdioServer(configPathOpt);
    return;
  }

  if (command === "init") {
    const loaded = loadConfig(configPathOpt);
    if (loaded.exists && !values.force) {
      process.stdout.write(`Config already exists at ${loaded.configPath}\n`);
    } else {
      const { mkdirSync } = await import("node:fs");
      const { dirname } = await import("node:path");
      mkdirSync(dirname(loaded.configPath), { recursive: true });
      writeFileSync(loaded.configPath, buildStarterConfigYaml(), "utf8");
      process.stdout.write(`Created starter config at ${loaded.configPath}\n`);
    }
    const resolved = resolveGeminiApiKeyWithSource(loaded.config);
    if (!resolved) {
      process.stderr.write(
        `Warning: No Gemini API key found. Set gemini.api_key in ${loaded.configPath} (literal key or "\${ENV_VAR}") or export ${loaded.config.gemini.api_key_env} before running \`ezidx embed\` or \`ezidx query\`.\n`,
      );
    }
    process.stderr.write(
      "Privacy note: Gemini Free Tier usage may be used to improve Google products. Use a Paid Tier API key for private notes and documents.\n",
    );
    return;
  }

  const loaded = loadConfig(configPathOpt);
  for (const w of loaded.warnings) {
    process.stderr.write(`[config warning] ${w}\n`);
  }
  const config = loaded.config;
  const format = resolveFormat(values as Record<string, unknown>);
  const collections = asStringArray(values.collection);
  const filterExprs = asStringArray(values.filter);

  if (command === "collection") {
    await handleCollectionCommand(loaded.configPath, positionals.slice(1), values as Record<string, unknown>, config, format);
    return;
  }

  if (command === "context") {
    await handleContextCommand(loaded.configPath, positionals.slice(1));
    return;
  }

  if (command === "doctor") {
    await handleDoctor(loaded.configPath, loaded.exists, loaded.corpusId, config);
    return;
  }

  const isMutating =
    command === "update" || command === "embed" || command === "index" || command === "cleanup";

  const lock = isMutating && !values["dry-run"] ? acquireIndexingLock(loaded.corpusId) : null;
  const storage = await openStorage(config, {
    readOnly: !isMutating,
    initSchema: isMutating && !values["dry-run"],
  });
  const cacheDb = await CacheDb.open(loaded.corpusId, { readOnly: false });

  try {
    if (isMutating && !values["dry-run"]) {
      await storage.verifyOrInitFingerprint(getIndexFingerprint(config));
    }

    const searchServices = {
      config,
      storage,
      cacheDb,
      getGeminiClients: () => createGeminiClients(config),
      isMcp: false,
    };

    switch (command) {
      case "update": {
        const stats = await updateCollections(config, storage, {
          collections: collections.length > 0 ? collections : undefined,
          dryRun: Boolean(values["dry-run"]),
          cacheDb,
          getGeminiClients: () => createGeminiClients(config),
          onProgress: (m) => process.stderr.write(`${m}\n`),
        });
        if (format === "json") {
          process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
        } else {
          for (const s of stats) {
            process.stdout.write(
              `${s.collection}: scanned=${s.scanned} added=${s.added} updated=${s.updated} unchanged=${s.skippedUnchanged} deactivated=${s.deactivated} chunks=${s.chunksCreated}\n`,
            );
            for (const w of s.warnings) process.stderr.write(`  [warn] ${w}\n`);
          }
        }
        return;
      }

      case "embed": {
        const stats = await embedPendingChunks(config, storage, {
          collections: collections.length > 0 ? collections : undefined,
          force: Boolean(values.force),
          dryRun: Boolean(values["dry-run"]),
          cacheDb,
          getGeminiClients: () => createGeminiClients(config),
          onProgress: (m) => process.stderr.write(`${m}\n`),
        });
        if (format === "json") {
          process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
        } else {
          const prefix = values["dry-run"] ? "[dry-run] " : "";
          process.stdout.write(
            `${prefix}pending=${stats.pendingChunks} reused=${stats.reusedFromCache} embedded=${stats.embeddedChunks} calls=${stats.apiCalls} est_tokens=${stats.estimatedTextTokens + stats.estimatedImageTokens} est_usd=$${stats.estimatedUsd.toFixed(6)}\n`,
          );
          for (const w of stats.warnings) process.stderr.write(`  [warn] ${w}\n`);
        }
        return;
      }

      case "index": {
        const dryRun = Boolean(values["dry-run"]);
        const upd = await updateCollections(config, storage, {
          collections: collections.length > 0 ? collections : undefined,
          dryRun,
          cacheDb,
          getGeminiClients: () => createGeminiClients(config),
          onProgress: (m) => process.stderr.write(`${m}\n`),
        });
        const emb = await embedPendingChunks(config, storage, {
          collections: collections.length > 0 ? collections : undefined,
          force: Boolean(values.force),
          dryRun,
          cacheDb,
          getGeminiClients: () => createGeminiClients(config),
          onProgress: (m) => process.stderr.write(`${m}\n`),
        });
        if (format === "json") {
          process.stdout.write(`${JSON.stringify({ update: upd, embed: emb }, null, 2)}\n`);
        } else {
          for (const s of upd) {
            process.stdout.write(
              `${dryRun ? "[dry-run] " : ""}${s.collection}: added=${s.added} updated=${s.updated} unchanged=${s.skippedUnchanged} deactivated=${s.deactivated} chunks=${s.chunksCreated}\n`,
            );
            for (const w of s.warnings) process.stderr.write(`  [warn] ${w}\n`);
          }
          process.stdout.write(
            `${dryRun ? "[dry-run] " : ""}embed: pending=${emb.pendingChunks} reused=${emb.reusedFromCache} embedded=${emb.embeddedChunks} calls=${emb.apiCalls} est_usd=$${emb.estimatedUsd.toFixed(6)}\n`,
          );
          for (const w of emb.warnings) process.stderr.write(`  [warn] ${w}\n`);
        }
        return;
      }

      case "cleanup": {
        const report = await runCleanup(storage, {
          dryRun: Boolean(values["dry-run"]),
          cacheDb,
        });
        if (format === "json") {
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        } else {
          process.stdout.write(
            `${values["dry-run"] ? "[dry-run] " : ""}inactive_docs=${report.inactiveDocsRemoved} orphan_chunks=${report.orphanedChunksRemoved} orphan_embeddings=${report.orphanedEmbeddingsRemoved} orphan_content=${report.orphanedContentRemoved} rerank_cache_pruned=${report.rerankCachePruned} fts_optimized=${report.optimizedFts} vacuumed=${report.vacuumed}\n`,
          );
        }
        return;
      }

      case "search": {
        const query = positionals.slice(1).join(" ");
        const filter = parseFilterFlags(filterExprs);
        const res = await searchLexical(searchServices, {
          query,
          collections: collections.length > 0 ? collections : undefined,
          filter,
          limit: parseIntOpt(values.limit, "--limit"),
          offset: parseIntOpt(values.offset, "--offset"),
          sort: typeof values.sort === "string"
            ? (values.sort as "relevance" | "modified" | "created" | "size" | "path")
            : undefined,
          explain: Boolean(values.explain),
        });
        process.stdout.write(
          `${formatSearchResponse(config, res, { format, fullPath: Boolean(values["full-path"]), explain: Boolean(values.explain) })}\n`,
        );
        return;
      }

      case "vsearch": {
        const query = positionals.slice(1).join(" ").trim() || undefined;
        const mediaPath =
          typeof values.image === "string"
            ? values.image
            : typeof values.file === "string"
              ? values.file
              : undefined;
        let media: { bytes: Uint8Array; mimeType: string } | undefined;
        if (mediaPath) {
          const abs = resolve(mediaPath);
          const bytes = new Uint8Array(readFileSync(abs));
          const { mime } = await sniffMimeAndExt(abs, bytes);
          media = { bytes, mimeType: mime };
        }
        if (!query && !media) {
          throw new Error("vsearch requires a query string, --image <file>, or --file <file>.");
        }
        const filter = parseFilterFlags(filterExprs);
        const res = await searchVector(searchServices, {
          query,
          media,
          collections: collections.length > 0 ? collections : undefined,
          filter,
          limit: parseIntOpt(values.limit, "--limit"),
          minScore: parseNumOpt(values["min-score"], "--min-score"),
          explain: Boolean(values.explain),
        });
        for (const w of res.warnings) process.stderr.write(`[warn] ${w}\n`);
        process.stdout.write(
          `${formatSearchResponse(config, res, { format, fullPath: Boolean(values["full-path"]), explain: Boolean(values.explain) })}\n`,
        );
        return;
      }

      case "similar": {
        const target = positionals[1];
        if (!target) throw new Error("Usage: ezidx similar <docid|ezidx://path>");
        const filter = parseFilterFlags(filterExprs);
        const res = await searchSimilar(searchServices, {
          target,
          collections: collections.length > 0 ? collections : undefined,
          filter,
          limit: parseIntOpt(values.limit, "--limit"),
          explain: Boolean(values.explain),
        });
        process.stdout.write(
          `${formatSearchResponse(config, res, { format, fullPath: Boolean(values["full-path"]), explain: Boolean(values.explain) })}\n`,
        );
        return;
      }

      case "query": {
        const query = positionals.slice(1).join(" ").trim();
        if (!query) throw new Error("Usage: ezidx query <text|structured>");
        const filter = parseFilterFlags(filterExprs);
        const expandOpt = values.expand ? true : values["no-expand"] ? false : undefined;
        const res = await searchHybrid(searchServices, {
          query,
          collections: collections.length > 0 ? collections : undefined,
          filter,
          limit: parseIntOpt(values.limit, "--limit"),
          minScore: parseNumOpt(values["min-score"], "--min-score"),
          rerank: values["no-rerank"] ? false : undefined,
          expand: expandOpt,
          explain: Boolean(values.explain),
        });
        for (const w of res.warnings) process.stderr.write(`[warn] ${w}\n`);
        process.stdout.write(
          `${formatSearchResponse(config, res, { format, fullPath: Boolean(values["full-path"]), explain: Boolean(values.explain) })}\n`,
        );
        return;
      }

      case "get": {
        const ref = positionals[1];
        if (!ref) throw new Error("Usage: ezidx get <docid|ezidx://path>[:from[:count]]");
        const doc = await getDocumentSlice(config, storage, ref, {
          from: parseIntOpt(values.from, "--from"),
          lines: parseIntOpt(values.lines, "--lines"),
          lineNumbers: !values["no-line-numbers"],
          maxBytes: parseIntOpt(values["max-bytes"], "--max-bytes"),
          includeFullPath: Boolean(values["full-path"]),
        });
        if (!doc) {
          throw new Error(`Document not found: ${ref}`);
        }
        if (format === "json") {
          process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
          return;
        }
        const header = values["full-path"] && doc.absPath
          ? doc.absPath
          : `${doc.uri}  ${doc.docid}`;
        process.stdout.write(
          `${header}${doc.context ? `\nContext: ${doc.context}` : ""}\n---\n\n${doc.content}\n`,
        );
        return;
      }

      case "multi-get": {
        const pattern = positionals[1];
        if (!pattern) throw new Error("Usage: ezidx multi-get <glob|comma-list>");
        const res = await multiGetDocuments(config, storage, pattern, {
          collections: collections.length > 0 ? collections : undefined,
          lines: parseIntOpt(values.lines, "--lines"),
          lineNumbers: !values["no-line-numbers"],
          maxBytes: parseIntOpt(values["max-bytes"], "--max-bytes"),
          includeFullPath: Boolean(values["full-path"]),
        });
        if (format === "json") {
          process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
          return;
        }
        for (const doc of res.documents) {
          const header = values["full-path"] && doc.absPath ? doc.absPath : `${doc.uri}  ${doc.docid}`;
          process.stdout.write(`${header}\n---\n\n${doc.content}\n\n`);
        }
        for (const s of res.skipped) {
          process.stderr.write(`[skipped] ${s.target}: ${s.reason}\n`);
        }
        return;
      }

      case "ls": {
        const target = positionals[1];
        const filter = parseFilterFlags(filterExprs);
        if (!target) {
          const rows = await storage.query<{ collection: string; docs: number; bytes: number }>(
            "SELECT collection, COUNT(*) AS docs, COALESCE(SUM(size), 0) AS bytes FROM documents WHERE active = 1 GROUP BY collection ORDER BY collection",
          );
          if (format === "json") {
            process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
            return;
          }
          if (rows.length === 0) {
            process.stdout.write("No indexed documents yet. Run `ezidx index`.\n");
            return;
          }
          for (const r of rows) {
            process.stdout.write(
              `${r.collection}  (${r.docs} docs, ${(Number(r.bytes) / 1024).toFixed(1)} KiB)\n`,
            );
          }
          return;
        }
        const [col, ...rest] = target.replace(/^ezidx:\/\//, "").split("/");
        const prefix = rest.join("/");
        const res = await searchLexical(searchServices, {
          query: "",
          collections: col ? [col] : undefined,
          filter,
          limit: parseIntOpt(values.limit, "--limit") ?? 500,
          sort: "path",
        });
        const items = prefix ? res.results.filter((r) => r.path.startsWith(prefix)) : res.results;
        if (format === "json") {
          process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
          return;
        }
        for (const item of items) {
          const ctx = resolveContextForPath(config, item.collection, item.path);
          process.stdout.write(
            `${item.docid}  ${item.kind.padEnd(8)}  ${String(item.size).padStart(8)}  ${buildVirtualUri(item.collection, item.path)}${ctx ? "  *" : ""}\n`,
          );
        }
        return;
      }

      case "metadata": {
        const colArg = positionals[1];
        const scopedCols = colArg ? [colArg, ...collections] : collections;
        const filter = parseFilterFlags(filterExprs);
        const match =
          typeof values.match === "string" ? parseMatchExpression(values.match) : undefined;
        const facets = await listMetadataFacets(storage, {
          collections: scopedCols.length > 0 ? scopedCols : undefined,
          filter,
          match,
          keyLimit: parseIntOpt(values["key-limit"], "--key-limit"),
          keyOffset: parseIntOpt(values["key-offset"], "--key-offset"),
          valueLimit: parseIntOpt(values["value-limit"], "--value-limit"),
          valueOffset: parseIntOpt(values["value-offset"], "--value-offset"),
          minCount: parseIntOpt(values["min-count"], "--min-count"),
          sort: values.sort === "value" ? "value" : "count",
        });
        if (format === "json") {
          process.stdout.write(`${JSON.stringify(facets, null, 2)}\n`);
        } else {
          process.stdout.write(`${formatMetadataFacetsCli(facets)}\n`);
        }
        return;
      }

      case "status": {
        const colRows = await storage.query<{
          collection: string;
          docs: number;
          chunks: number;
          embedded: number;
          bytes: number;
        }>(`
          SELECT d.collection,
                 COUNT(DISTINCT d.id) AS docs,
                 COUNT(DISTINCT c.id) AS chunks,
                 COUNT(DISTINCT ce.chunk_id) AS embedded,
                 COALESCE(SUM(DISTINCT d.size), 0) AS bytes
          FROM documents d
          LEFT JOIN chunks c ON c.doc_id = d.id
          LEFT JOIN chunk_embeddings ce ON ce.chunk_id = c.id
          WHERE d.active = 1
          GROUP BY d.collection
          ORDER BY d.collection
        `);
        const usage = cacheDb.getUsageRollup();
        const statusObj = {
          version: EZIDX_VERSION,
          configPath: loaded.configPath,
          database: {
            driver: storage.driver,
            target: config.database.url ?? formatDisplayPath(config.database.path),
            readOnly: storage.readOnly,
          },
          models: {
            embedding: `${config.gemini.embedding.model} (${config.gemini.embedding.dimensions}d ${config.gemini.embedding.dtype})`,
            reranker: config.gemini.reranker.enabled ? config.gemini.reranker.model : "disabled",
            llm: `${config.gemini.llm.model} (expand=${config.gemini.llm.query_expansion}, vision=${config.gemini.llm.vision_extract})`,
          },
          collections: colRows.map((r) => ({
            name: r.collection,
            docs: Number(r.docs),
            chunks: Number(r.chunks),
            embedded: Number(r.embedded),
            pending: Math.max(0, Number(r.chunks) - Number(r.embedded)),
          })),
          cache: {
            rerankEntries: usage.rerankCacheRows,
            expansionEntries: usage.expansionCacheRows,
          },
          usage,
        };
        if (format === "json") {
          process.stdout.write(`${JSON.stringify(statusObj, null, 2)}\n`);
          return;
        }
        process.stdout.write(
          [
            `ezidx ${EZIDX_VERSION}`,
            `Config:   ${loaded.configPath}${loaded.exists ? "" : " (not created yet — using defaults)"}`,
            `Database: ${statusObj.database.driver} (${statusObj.database.target})`,
            `Models:   embed=${statusObj.models.embedding}`,
            `          rerank=${statusObj.models.reranker}`,
            `          llm=${statusObj.models.llm}`,
            "",
            "Collections:",
            ...(statusObj.collections.length === 0
              ? ["  (none indexed)"]
              : statusObj.collections.map(
                  (c) => `  - ${c.name}: ${c.docs} docs, ${c.embedded}/${c.chunks} embedded (${c.pending} pending)`,
                )),
            "",
            `Cache: rerank=${usage.rerankCacheRows} entries, expansion=${usage.expansionCacheRows} entries`,
            `Usage (24h): ${usage.last24h.calls} calls, $${usage.last24h.estimatedUsd.toFixed(5)}`,
            `Usage (30d): ${usage.last30d.calls} calls, $${usage.last30d.estimatedUsd.toFixed(5)}`,
          ].join("\n") + "\n",
        );
        return;
      }

      default:
        throw new Error(`Unknown command "${command}". Run \`ezidx --help\` for usage.`);
    }
  } finally {
    cacheDb.close();
    await storage.close();
    lock?.release();
  }
}

async function handleCollectionCommand(
  configPath: string,
  args: readonly string[],
  values: Record<string, unknown>,
  config: ReturnType<typeof loadConfig>["config"],
  format: OutputFormat,
): Promise<void> {
  const sub = args[0] ?? "list";
  const raw = readRawConfigObject(configPath);
  const cols =
    typeof raw.collections === "object" && raw.collections !== null && !Array.isArray(raw.collections)
      ? (raw.collections as Record<string, Record<string, unknown>>)
      : {};

  switch (sub) {
    case "list": {
      if (format === "json") {
        process.stdout.write(`${JSON.stringify(config.collections, null, 2)}\n`);
        return;
      }
      const names = Object.keys(config.collections);
      if (names.length === 0) {
        process.stdout.write("No collections configured. Run `ezidx collection add <path> --name <name>`.\n");
        return;
      }
      for (const n of names) {
        const c = config.collections[n]!;
        process.stdout.write(`${n}: ${formatDisplayPath(c.path)}${c.context ? ` — ${c.context}` : ""}\n`);
      }
      return;
    }
    case "add": {
      const targetPath = args[1];
      const name = typeof values.name === "string" ? values.name : undefined;
      if (!targetPath || !name) {
        throw new Error("Usage: ezidx collection add <path> --name <name> [--include glob] [--ignore glob]");
      }
      if (!COLLECTION_NAME_RE.test(name)) {
        throw new Error(`Invalid collection name "${name}". Use letters, digits, _ or -.`);
      }
      const abs = resolve(targetPath);
      const entry: Record<string, unknown> = { path: abs };
      const inc = asStringArray(values.include);
      const ign = asStringArray(values.ignore);
      if (inc.length > 0) entry.include = inc;
      if (ign.length > 0) entry.ignore = ign;
      cols[name] = entry;
      raw.collections = cols;
      writeRawConfigObject(configPath, raw);
      process.stdout.write(`Added collection "${name}" -> ${abs}\n`);
      return;
    }
    case "rm":
    case "remove": {
      const name = args[1];
      if (!name || !(name in cols)) throw new Error(`Collection "${name ?? ""}" not found.`);
      delete cols[name];
      raw.collections = cols;
      writeRawConfigObject(configPath, raw);
      process.stdout.write(`Removed collection "${name}" from config.\n`);
      return;
    }
    case "rename":
    case "mv": {
      const oldName = args[1];
      const newName = args[2];
      if (!oldName || !newName || !(oldName in cols)) {
        throw new Error("Usage: ezidx collection rename <old> <new>");
      }
      if (!COLLECTION_NAME_RE.test(newName)) {
        throw new Error(`Invalid collection name "${newName}".`);
      }
      cols[newName] = cols[oldName]!;
      delete cols[oldName];
      raw.collections = cols;
      writeRawConfigObject(configPath, raw);
      process.stdout.write(`Renamed collection "${oldName}" -> "${newName}" in config.\n`);
      return;
    }
    case "show": {
      const name = args[1];
      if (!name || !config.collections[name]) {
        throw new Error(`Collection "${name ?? ""}" not found.`);
      }
      process.stdout.write(`${JSON.stringify(config.collections[name], null, 2)}\n`);
      return;
    }
    default:
      throw new Error(`Unknown collection subcommand "${sub}".`);
  }
}

async function handleContextCommand(configPath: string, args: readonly string[]): Promise<void> {
  const sub = args[0] ?? "list";
  const raw = readRawConfigObject(configPath);
  const cols =
    typeof raw.collections === "object" && raw.collections !== null && !Array.isArray(raw.collections)
      ? (raw.collections as Record<string, Record<string, unknown>>)
      : {};

  if (sub === "list") {
    for (const [name, c] of Object.entries(cols)) {
      if (typeof c.context === "string") process.stdout.write(`${name}/: ${c.context}\n`);
      const pcs = c.path_contexts;
      if (typeof pcs === "object" && pcs !== null && !Array.isArray(pcs)) {
        for (const [p, text] of Object.entries(pcs as Record<string, string>)) {
          process.stdout.write(`${name}/${p}: ${text}\n`);
        }
      }
    }
    return;
  }
  if (sub === "add") {
    const target = args[1];
    const text = args.slice(2).join(" ").trim();
    if (!target || !text) throw new Error('Usage: ezidx context add <collection[/subpath]> "<description>"');
    const [colName, ...rest] = target.split("/");
    if (!colName || !cols[colName]) throw new Error(`Collection "${colName ?? ""}" not found.`);
    const subPath = rest.join("/").replace(/^\/+/, "");
    if (!subPath) {
      cols[colName]!.context = text;
    } else {
      const pcs =
        typeof cols[colName]!.path_contexts === "object" && cols[colName]!.path_contexts !== null
          ? (cols[colName]!.path_contexts as Record<string, string>)
          : {};
      pcs[subPath.endsWith("/") ? subPath : `${subPath}/`] = text;
      cols[colName]!.path_contexts = pcs;
    }
    raw.collections = cols;
    writeRawConfigObject(configPath, raw);
    process.stdout.write(`Updated context for ${target}\n`);
    return;
  }
  if (sub === "rm" || sub === "remove") {
    const target = args[1];
    if (!target) throw new Error("Usage: ezidx context rm <collection[/subpath]>");
    const [colName, ...rest] = target.split("/");
    if (!colName || !cols[colName]) throw new Error(`Collection "${colName ?? ""}" not found.`);
    const subPath = rest.join("/").replace(/^\/+/, "");
    if (!subPath) {
      delete cols[colName]!.context;
    } else {
      const pcs = cols[colName]!.path_contexts as Record<string, string> | undefined;
      if (pcs) {
        delete pcs[subPath];
        delete pcs[`${subPath}/`];
      }
    }
    raw.collections = cols;
    writeRawConfigObject(configPath, raw);
    process.stdout.write(`Removed context for ${target}\n`);
    return;
  }
  throw new Error(`Unknown context subcommand "${sub}".`);
}

async function handleDoctor(
  configPath: string,
  configExists: boolean,
  _corpusId: string,
  config: ReturnType<typeof loadConfig>["config"],
): Promise<void> {
  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
  const runtimeLabel = isBun
    ? `Bun ${(globalThis as unknown as { Bun: { version: string } }).Bun.version}`
    : `Node ${process.version}`;
  const hasF16 = typeof (globalThis as { Float16Array?: unknown }).Float16Array === "function";
  let issues = 0;

  process.stdout.write(`ezidx ${EZIDX_VERSION} doctor\n`);
  process.stdout.write(`  Runtime:      ${runtimeLabel} (native Float16Array: ${hasF16 ? "yes" : "fallback LUT"})\n`);
  process.stdout.write(`  Config:       ${configPath} (${configExists ? "found" : "default — run `ezidx init`"})\n`);

  const resolvedKey = resolveGeminiApiKeyWithSource(config);
  if (resolvedKey) {
    process.stdout.write(`  Gemini key:   OK (${resolvedKey.source})\n`);
    // Quick read-only metadata check for all 3 configured models.
    for (const model of [
      config.gemini.embedding.model,
      config.gemini.reranker.model,
      config.gemini.llm.model,
    ]) {
      try {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}`, {
          headers: { "x-goog-api-key": resolvedKey.apiKey },
          signal: AbortSignal.timeout(8_000),
        });
        if (res.ok) {
          process.stdout.write(`  Model OK:     ${model}\n`);
        } else {
          issues += 1;
          process.stdout.write(`  Model ERROR:  ${model} (HTTP ${res.status})\n`);
        }
      } catch (err) {
        issues += 1;
        process.stdout.write(`  Model ERROR:  ${model} (${err instanceof Error ? err.message : String(err)})\n`);
      }
    }
  } else {
    issues += 1;
    process.stdout.write(
      `  Gemini key:   MISSING (set gemini.api_key in config or export ${config.gemini.api_key_env})\n`,
    );
  }

  if (config.database.url) {
    const resolvedToken = resolveTursoAuthTokenWithSource(config);
    const dialect = inferTursoDialect(config.database.url);
    const dialectLabel = dialect === "tursodb" ? "TursoDB" : "libSQL";
    process.stdout.write(`  Database:     Turso HTTP / ${dialectLabel} (${config.database.url}, token=${resolvedToken ? resolvedToken.source : "missing"})\n`);
    try {
      const s = await openStorage(config, { readOnly: true });
      await s.query("SELECT 1 AS ok");
      await s.close();
      process.stdout.write("  Turso ping:   OK\n");
    } catch (err) {
      issues += 1;
      process.stdout.write(`  Turso ping:   ERROR (${err instanceof Error ? err.message : String(err)})\n`);
    }
  } else {
    const exists = existsSync(config.database.path);
    process.stdout.write(`  Database:     Local SQLite (${formatDisplayPath(config.database.path)}, ${exists ? "exists" : "not created yet"})\n`);
    if (exists) {
      try {
        const s = await openStorage(config, { readOnly: true });
        await s.verifyOrInitFingerprint(getIndexFingerprint(config));
        await s.close();
        process.stdout.write("  Fingerprint:  OK\n");
      } catch (err) {
        issues += 1;
        process.stdout.write(`  Fingerprint:  ERROR (${err instanceof Error ? err.message : String(err)})\n`);
      }
    }
  }

  process.stdout.write(
    "  Privacy:      Ensure your Gemini API key uses a Paid Tier project (Free Tier inputs may be used to improve Google products).\n",
  );
  if (issues > 0) {
    process.exitCode = 1;
  }
}
