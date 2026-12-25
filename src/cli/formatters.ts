import { existsSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import type { EzidxConfig } from "../config/schema.ts";
import type { MetadataFacetResult } from "../metadata/facet.ts";
import type { SearchExplain, SearchResponse, SearchResultItem } from "../search/pipeline.ts";

export type OutputFormat = "cli" | "json" | "csv" | "md" | "xml" | "files";

function useColor(): boolean {
  return Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
}

function ansi(code: string, text: string): string {
  return useColor() ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function csvEscape(val: string | number): string {
  const s = String(val);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function xmlEscape(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function resolveDisplayPath(
  config: EzidxConfig,
  item: { collection: string; path: string; uri: string; docid: string },
  fullPath: boolean,
): { display: string; includeDocid: boolean } {
  if (!fullPath) {
    return { display: item.uri, includeDocid: true };
  }
  const col = config.collections[item.collection];
  if (!col) return { display: item.uri, includeDocid: true };
  const candidate = join(col.path, item.path);
  if (!existsSync(candidate)) {
    return { display: item.uri, includeDocid: true };
  }
  const real = realpathSync(candidate);
  const cwd = process.cwd();
  if (real.startsWith(`${cwd}/`)) {
    return { display: `./${relative(cwd, real)}`, includeDocid: false };
  }
  return { display: real, includeDocid: false };
}

export function formatSearchResponse(
  config: EzidxConfig,
  res: SearchResponse,
  opts: { format: OutputFormat; fullPath?: boolean | undefined; explain?: boolean | undefined },
): string {
  const fullPath = Boolean(opts.fullPath);

  if (opts.format === "json") {
    const arr = res.results.map((r) => {
      const p = resolveDisplayPath(config, r, fullPath);
      return {
        ...(p.includeDocid ? { docid: r.docid } : {}),
        score: Number(r.score.toFixed(4)),
        file: p.display,
        line: r.line,
        title: r.title,
        kind: r.kind,
        ...(r.context ? { context: r.context } : {}),
        metadata: r.metadata,
        snippet: r.snippet,
      };
    });
    if (opts.explain && res.explain) {
      return JSON.stringify({ results: arr, explain: res.explain }, null, 2);
    }
    return JSON.stringify(arr, null, 2);
  }

  if (opts.format === "csv") {
    const lines = ["docid,score,file,title,context,line,snippet"];
    for (const r of res.results) {
      const p = resolveDisplayPath(config, r, fullPath);
      lines.push(
        [
          csvEscape(p.includeDocid ? r.docid : ""),
          r.score.toFixed(4),
          csvEscape(p.display),
          csvEscape(r.title),
          csvEscape(r.context ?? ""),
          r.line,
          csvEscape(r.snippet.replace(/\n/g, " ")),
        ].join(","),
      );
    }
    return lines.join("\n");
  }

  if (opts.format === "files") {
    return res.results
      .map((r) => {
        const p = resolveDisplayPath(config, r, fullPath);
        const parts = p.includeDocid
          ? [r.docid, r.score.toFixed(2), p.display]
          : [r.score.toFixed(2), p.display];
        if (r.context) parts.push(csvEscape(r.context));
        return parts.join(",");
      })
      .join("\n");
  }

  if (opts.format === "md") {
    return res.results
      .map((r) => {
        const p = resolveDisplayPath(config, r, fullPath);
        return [
          "---",
          `# ${r.title}`,
          `**file:** \`${p.display}:${r.line}\``,
          p.includeDocid ? `**docid:** \`${r.docid}\`` : null,
          r.context ? `**context:** ${r.context}` : null,
          `**score:** ${Math.round(r.score * 100)}%`,
          "",
          r.snippet,
        ]
          .filter((x): x is string => x !== null)
          .join("\n");
      })
      .join("\n\n");
  }

  if (opts.format === "xml") {
    if (res.results.length === 0) return "<results></results>";
    const items = res.results.map((r) => {
      const p = resolveDisplayPath(config, r, fullPath);
      const attrs = [
        p.includeDocid ? `docid="${xmlEscape(r.docid)}"` : null,
        `name="${xmlEscape(p.display)}"`,
        `title="${xmlEscape(r.title)}"`,
        `score="${r.score.toFixed(4)}"`,
        `line="${r.line}"`,
      ]
        .filter((x): x is string => x !== null)
        .join(" ");
      return `<file ${attrs}>\n${xmlEscape(r.snippet)}\n</file>`;
    });
    return `<results>\n${items.join("\n")}\n</results>`;
  }

  // Default human-readable CLI output
  const blocks: string[] = [];
  if (res.results.length === 0) {
    blocks.push(ansi("2", "No results found."));
  } else {
    for (const r of res.results) {
      blocks.push(formatSingleCliResult(config, r, fullPath));
    }
  }
  if (opts.explain && res.explain) {
    blocks.push(formatExplainBlock(res.explain));
  }
  return blocks.join("\n\n");
}

function formatSingleCliResult(config: EzidxConfig, r: SearchResultItem, fullPath: boolean): string {
  const p = resolveDisplayPath(config, r, fullPath);
  const pct = Math.round(r.score * 100);
  const scoreColor = pct >= 70 ? "32" : pct >= 40 ? "33" : "2";
  const headerParts = [ansi("36", `${p.display}:${r.line}`)];
  if (p.includeDocid) headerParts.push(ansi("2", r.docid));
  const lines = [
    headerParts.join("  "),
    `Title: ${r.title}`,
  ];
  if (r.context) lines.push(`Context: ${r.context}`);
  const scoreLine = [`Score: ${ansi(scoreColor, `${pct}%`)}`];
  if (r.rerankScore !== undefined) {
    scoreLine.push(`(rrf=${Math.round((r.rrfScore ?? 0) * 100)}%, decision=${Math.round(r.rerankScore * 100)}%${r.rerankConfidence !== null && r.rerankConfidence !== undefined ? `, conf=${r.rerankConfidence.toFixed(2)}` : ""})`);
  }
  lines.push(scoreLine.join(" "));
  if (r.snippet) {
    lines.push(ansi("2", r.snippet));
  }
  return lines.join("\n");
}

function formatExplainBlock(ex: SearchExplain): string {
  const lines = [
    ansi("1", "── Explain ──"),
    `mode: ${ex.mode} | latency: ${ex.latencyMs}ms | est cost: $${ex.estimatedUsd.toFixed(6)}`,
    `fast_path: ${ex.fastPath ?? "none"} | expansion: ${ex.expansionUsed ? (ex.expansionCached ? "cached" : "live") : "skipped"}`,
    `rerank: calls=${ex.rerankApiCalls}, cache_hits=${ex.rerankCacheHits}, safety_fallbacks=${ex.safetyFallbacks}`,
    `tokens: embed=${ex.tokens.embedding}, decision_in=${ex.tokens.decisionIn}, helium_in=${ex.tokens.heliumIn}, helium_out=${ex.tokens.heliumOut}`,
  ];
  if (ex.ftsQueries.length > 0) lines.push(`fts: ${ex.ftsQueries.join(" | ")}`);
  if (ex.subQueries.length > 0) {
    lines.push(`sub-queries: ${ex.subQueries.map((s) => `${s.type}:${s.query}`).join(" ; ")}`);
  }
  if (ex.compiledFilter) {
    lines.push(`filter_sql: ${ex.compiledFilter.sql}  params=${JSON.stringify(ex.compiledFilter.params)}`);
  }
  if (ex.pendingEmbeds > 0) lines.push(`pending_embeds: ${ex.pendingEmbeds}`);
  return lines.join("\n");
}

export function formatMetadataFacetsCli(facets: MetadataFacetResult): string {
  const lines = [
    `Metadata (${facets.filteredDocs} of ${facets.totalDocs} documents, ${facets.totalKeys} keys)`,
    "",
  ];
  for (const k of facets.keys) {
    const typeLabel = k.types
      .map((t) => `${t.type}${k.isArray ? "[]" : ""}${facets.keys.length > 0 && k.types.length > 1 ? ` (${t.docCount})` : ""}`)
      .join(" | ");
    lines.push(`${ansi("1", k.key)}  ${typeLabel}  ${k.coverageDocs} of ${facets.filteredDocs} docs · ${k.distinctValues} distinct`);
    if (k.range) {
      const mid = k.range.median !== undefined ? `, median=${k.range.median}` : "";
      lines.push(`  range: min=${k.range.min}${mid}, max=${k.range.max}`);
    }
    const vals = k.values.map((v) => `${typeof v.value === "string" && /^(\d+|true|false|)$/.test(v.value) ? JSON.stringify(v.value) : String(v.value)} (${v.docCount})`);
    if (vals.length > 0) lines.push(`  values: ${vals.join(", ")}`);
    if (k.remainingValues > 0) lines.push(`  … ${k.remainingValues} more value(s)`);
  }
  if (facets.remainingKeys > 0) {
    lines.push("", `… ${facets.remainingKeys} more key(s) — use --key-offset to page.`);
  }
  return lines.join("\n");
}
