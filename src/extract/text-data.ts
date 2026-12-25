import { basename, extname } from "node:path";
import { parse as parseCsv } from "csv-parse/sync";
import { parse as parseYaml } from "yaml";
import { parse as parseToml } from "smol-toml";
import { XMLParser } from "fast-xml-parser";
import { countWords } from "./mime.ts";
import type { DocumentKind, ExtractedDocument } from "./types.ts";

const xmlParser = new XMLParser({ ignoreAttributes: true, trimValues: true });

function collectXmlText(node: unknown, out: string[]): void {
  if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
    const s = String(node).trim();
    if (s.length > 0) out.push(s);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectXmlText(item, out);
    return;
  }
  if (typeof node === "object" && node !== null) {
    for (const v of Object.values(node)) collectXmlText(v, out);
  }
}

export function extractTextOrDataDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
  ext: string,
  kind: Extract<DocumentKind, "text" | "code" | "data">,
): ExtractedDocument {
  const warnings: string[] = [];
  const raw = new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/^\uFEFF/, "");
  const stem = basename(relPath, extname(relPath)) || relPath;
  let title = stem;
  let bodyText = raw;
  const formatMeta: Record<string, Record<string, unknown>> = {};

  if (ext === "org") {
    const m = /^#\+TITLE:\s*(.+)$/im.exec(raw);
    if (m?.[1]) title = m[1].trim();
  } else if (ext === "adoc" || ext === "asciidoc") {
    const m = /^=\s+(.+)$/m.exec(raw);
    if (m?.[1]) title = m[1].trim();
  } else if (ext === "csv" || ext === "tsv") {
    const delimiter = ext === "tsv" ? "\t" : ",";
    try {
      const records = parseCsv(raw, {
        delimiter,
        relax_column_count: true,
        skip_empty_lines: true,
      }) as string[][];
      const header = records[0] ?? [];
      const rows = records.slice(1);
      formatMeta.data = {
        columns: header,
        col_count: header.length,
        row_count: rows.length,
        delimiter: ext === "tsv" ? "tab" : "comma",
      };
      if (header.length > 0) {
        const lines: string[] = [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`];
        for (const r of rows) {
          lines.push(`| ${r.join(" | ")} |`);
        }
        bodyText = lines.join("\n");
      }
    } catch (err) {
      warnings.push(`CSV parse warning: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (ext === "json") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        formatMeta.data = { row_count: parsed.length };
      } else if (typeof parsed === "object" && parsed !== null) {
        formatMeta.data = { keys: Object.keys(parsed).slice(0, 50) };
      }
    } catch (err) {
      warnings.push(`JSON parse warning: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (ext === "yaml" || ext === "yml") {
    try {
      const parsed: unknown = parseYaml(raw, { maxAliasCount: 100 });
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        formatMeta.data = { keys: Object.keys(parsed).slice(0, 50) };
      }
    } catch (err) {
      warnings.push(`YAML parse warning: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (ext === "toml") {
    try {
      const parsed = parseToml(raw);
      formatMeta.data = { keys: Object.keys(parsed).slice(0, 50) };
    } catch (err) {
      warnings.push(`TOML parse warning: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (ext === "xml") {
    try {
      const parsed: unknown = xmlParser.parse(raw);
      const parts: string[] = [];
      collectXmlText(parsed, parts);
      bodyText = parts.join("\n");
      if (typeof parsed === "object" && parsed !== null) {
        formatMeta.data = { root: Object.keys(parsed)[0] ?? "" };
      }
    } catch (err) {
      warnings.push(`XML parse warning: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (kind === "code") {
    formatMeta.code = {
      language: ext,
      line_count: raw.split(/\r?\n/).length,
    };
  }

  return {
    title,
    aliases: [],
    kind,
    mime,
    ext,
    bodyText,
    pageCount: null,
    wordCount: countWords(bodyText),
    rawMetadata: { ...formatMeta },
    formatMetadata: formatMeta,
    warnings,
  };
}
