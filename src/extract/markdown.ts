import { basename, extname } from "node:path";
import { parse as parseYaml } from "yaml";
import { parse as parseToml } from "smol-toml";
import type { MetadataIndexingConfig } from "../config/schema.ts";
import { countWords } from "./mime.ts";
import type { ExtractedDocument } from "./types.ts";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function splitFrontmatter(rawText: string): {
  rawFrontmatter: string | null;
  format: "yaml" | "toml" | null;
  body: string;
} {
  const normalized = rawText.replace(/^\uFEFF/, "");
  if (normalized.startsWith("---\n") || normalized.startsWith("---\r\n")) {
    const start = normalized.startsWith("---\r\n") ? 5 : 4;
    const endMatch = /\r?\n(---|\.\.\.)(\r?\n|$)/.exec(normalized.slice(start));
    if (endMatch) {
      const fm = normalized.slice(start, start + endMatch.index);
      const body = normalized.slice(start + endMatch.index + endMatch[0].length);
      return { rawFrontmatter: fm, format: "yaml", body };
    }
  }
  if (normalized.startsWith("+++\n") || normalized.startsWith("+++\r\n")) {
    const start = normalized.startsWith("+++\r\n") ? 5 : 4;
    const endMatch = /\r?\n\+\+\+(\r?\n|$)/.exec(normalized.slice(start));
    if (endMatch) {
      const fm = normalized.slice(start, start + endMatch.index);
      const body = normalized.slice(start + endMatch.index + endMatch[0].length);
      return { rawFrontmatter: fm, format: "toml", body };
    }
  }
  return { rawFrontmatter: null, format: null, body: normalized };
}

/** Unwrap Obsidian unquoted YAML wikilinks (e.g. `up: [[Project]]` parses as `[["Project"]]`). */
export function unwrapYamlWikilink(value: unknown): unknown {
  if (
    Array.isArray(value) &&
    value.length === 1 &&
    Array.isArray(value[0]) &&
    value[0].length === 1 &&
    typeof value[0][0] === "string"
  ) {
    return value[0][0];
  }
  if (Array.isArray(value)) {
    return value.map(unwrapYamlWikilink);
  }
  if (typeof value === "string") {
    const m = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/.exec(value.trim());
    if (m) return (m[1] ?? value).trim();
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = unwrapYamlWikilink(v);
    }
    return out;
  }
  return value;
}

function stripFencedCodeBlocks(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1]?.[0] ?? "`";
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        continue;
      }
      if (ch === fenceChar) {
        inFence = false;
        fenceChar = "";
        continue;
      }
    }
    if (!inFence) {
      out.push(line.replace(/`[^`]+`/g, ""));
    }
  }
  return out.join("\n");
}

export function extractInlineTags(markdownBody: string): string[] {
  const cleaned = stripFencedCodeBlocks(markdownBody);
  const tags = new Set<string>();
  const re = /(?:^|[\s([{"'])#([A-Za-z_][A-Za-z0-9_/-]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const tag = m[1];
    if (!tag) continue;
    // Skip pure hex colours (#ff00aa, #abc)
    if (/^[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?(?:[0-9a-fA-F]{2})?$/.test(tag)) continue;
    tags.add(tag.toLowerCase());
  }
  return [...tags];
}

export function extractWikilinks(markdownBody: string): string[] {
  const cleaned = stripFencedCodeBlocks(markdownBody);
  const links = new Set<string>();
  const re = /!?\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const target = m[1]?.trim();
    if (target) links.add(target);
  }
  return [...links];
}

export function expandWikilinksForSearch(text: string): string {
  return text.replace(/!?\[\[([^\]|#]+)(?:#([^\]|]*))?(?:\|([^\]]*))?\]\]/g, (_m, target: string, heading?: string, alias?: string) => {
    const parts = [target.trim()];
    if (heading && heading.trim().length > 0) parts.push(heading.trim());
    if (alias && alias.trim().length > 0 && alias.trim() !== target.trim()) parts.push(alias.trim());
    return parts.join(" ");
  });
}

function extractMarkdownTitle(
  frontmatter: Record<string, unknown>,
  body: string,
  relPath: string,
): string {
  for (const key of Object.keys(frontmatter)) {
    if (key.toLowerCase() === "title") {
      const val = frontmatter[key];
      if (typeof val === "string" && val.trim().length > 0) return val.trim();
    }
  }
  const headings = [...body.matchAll(/^(#{1,2})\s+(.+)$/gm)];
  for (let i = 0; i < headings.length; i++) {
    const text = (headings[i]?.[2] ?? "").replace(/#+\s*$/, "").trim();
    if (text.length === 0) continue;
    if ((text === "📝 Notes" || text === "Notes") && headings[i + 1]) {
      continue;
    }
    return text;
  }
  const base = basename(relPath, extname(relPath));
  return base || relPath;
}

function toStringArray(val: unknown): string[] {
  if (typeof val === "string") {
    return val.trim().length > 0 ? [val.trim()] : [];
  }
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === "string" ? item.trim() : typeof item === "number" ? String(item) : ""))
      .filter((s) => s.length > 0);
  }
  return [];
}

export function extractMarkdownDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
  ext: string,
  metaConfig: MetadataIndexingConfig,
): ExtractedDocument {
  const warnings: string[] = [];
  const rawText = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  const { rawFrontmatter, format, body } = splitFrontmatter(rawText);

  let frontmatter: Record<string, unknown> = {};
  if (rawFrontmatter !== null && format !== null && metaConfig.frontmatter !== "none") {
    try {
      const parsed: unknown =
        format === "yaml"
          ? parseYaml(rawFrontmatter, { maxAliasCount: 100 })
          : parseToml(rawFrontmatter);
      if (isPlainObject(parsed)) {
        frontmatter = unwrapYamlWikilink(parsed) as Record<string, unknown>;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Malformed ${format.toUpperCase()} frontmatter ignored: ${msg.split("\n")[0]}`);
    }
  }

  // Merge configured namespace blocks (e.g. qmd.metadata / ezidx.metadata) for drop-in migration.
  const mergedFm: Record<string, unknown> =
    metaConfig.frontmatter === "all" ? { ...frontmatter } : {};
  for (const nsKey of metaConfig.namespace_keys) {
    const nsBlock = frontmatter[nsKey];
    if (isPlainObject(nsBlock) && isPlainObject(nsBlock.metadata)) {
      for (const [k, v] of Object.entries(nsBlock.metadata)) {
        if (!(k in mergedFm)) {
          mergedFm[k] = v;
        }
      }
    }
  }

  const aliases: string[] = [];
  const fmTags: string[] = [];
  for (const [k, v] of Object.entries(frontmatter)) {
    const lower = k.toLowerCase();
    if (lower === "aliases" || lower === "alias") {
      aliases.push(...toStringArray(v));
    }
    if (lower === "tags" || lower === "tag") {
      fmTags.push(...toStringArray(v).map((t) => t.replace(/^#/, "").toLowerCase()));
    }
  }

  const inlineTags = extractInlineTags(body);
  const allTags = [...new Set([...fmTags, ...inlineTags])];
  if (allTags.length > 0 && metaConfig.frontmatter === "all") {
    mergedFm.tags = allTags;
  }

  const wikilinks = extractWikilinks(body);
  const title = extractMarkdownTitle(frontmatter, body, relPath);
  const cleanBody = rawText.replace(/^\uFEFF/, "");
  const ftsBodyText = expandWikilinksForSearch(body);

  return {
    title,
    aliases: [...new Set(aliases)],
    kind: "markdown",
    mime,
    ext,
    bodyText: cleanBody,
    ftsBodyText,
    pageCount: null,
    wordCount: countWords(body),
    rawMetadata: {
      ...mergedFm,
      obsidian: {
        links: wikilinks,
        inline_tags: inlineTags,
      },
    },
    formatMetadata: {
      obsidian: {
        links: wikilinks,
        inline_tags: inlineTags,
      },
    },
    frontmatter: mergedFm,
    warnings,
  };
}
