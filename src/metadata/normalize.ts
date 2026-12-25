import type { ExtractedDocument } from "../extract/types.ts";

export interface MetadataEntry {
  key: string; // lowercase normalized key
  valueType: "string" | "number" | "boolean" | "date";
  valText: string | null;
  valNum: number | null;
  valBool: number | null; // 0 or 1
  isArray: number; // 0 or 1
}

export interface FileAttributesInput {
  collection: string;
  relPath: string;
  ext: string;
  mime: string;
  kind: string;
  size: number;
  createdAt: string | null;
  modifiedAt: string;
  pageCount: number | null;
  wordCount: number;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

export function tryParseIsoDate(value: unknown): { iso: string; epochMs: number } | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return { iso: value.toISOString(), epochMs: value.getTime() };
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!ISO_DATE_RE.test(trimmed)) return null;
  const d = new Date(trimmed.includes(" ") ? trimmed.replace(" ", "T") : trimmed);
  if (Number.isNaN(d.getTime())) return null;
  return { iso: d.toISOString(), epochMs: d.getTime() };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const MAX_ARRAY_ITEMS = 100;
const MAX_STRING_LEN = 1024;
const MAX_NESTING_DEPTH = 3;

function pushScalarEntry(
  entries: MetadataEntry[],
  key: string,
  value: unknown,
  isArray: boolean,
): void {
  if (value === null || value === undefined) return;
  const lowerKey = key.toLowerCase();
  if (typeof value === "boolean") {
    entries.push({
      key: lowerKey,
      valueType: "boolean",
      valText: null,
      valNum: null,
      valBool: value ? 1 : 0,
      isArray: isArray ? 1 : 0,
    });
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    entries.push({
      key: lowerKey,
      valueType: "number",
      valText: null,
      valNum: value,
      valBool: null,
      isArray: isArray ? 1 : 0,
    });
    return;
  }
  const iso = tryParseIsoDate(value);
  if (iso) {
    entries.push({
      key: lowerKey,
      valueType: "date",
      valText: iso.iso,
      valNum: iso.epochMs,
      valBool: null,
      isArray: isArray ? 1 : 0,
    });
    return;
  }
  if (typeof value === "string") {
    const clipped = value.length > MAX_STRING_LEN ? value.slice(0, MAX_STRING_LEN) : value;
    entries.push({
      key: lowerKey,
      valueType: "string",
      valText: clipped,
      valNum: null,
      valBool: null,
      isArray: isArray ? 1 : 0,
    });
  }
}

function flattenObject(
  entries: MetadataEntry[],
  prefix: string,
  obj: Record<string, unknown>,
  depth: number,
): void {
  if (depth > MAX_NESTING_DEPTH) return;
  for (const [rawKey, rawVal] of Object.entries(obj)) {
    if (rawVal === null || rawVal === undefined) continue;
    const key = prefix ? `${prefix}.${rawKey.toLowerCase()}` : rawKey.toLowerCase();
    if (Array.isArray(rawVal)) {
      const seen = new Set<string>();
      const slice = rawVal.slice(0, MAX_ARRAY_ITEMS);
      for (const item of slice) {
        if (item === null || item === undefined || Array.isArray(item) || isPlainObject(item)) {
          continue;
        }
        const dedupKey = `${typeof item}:${String(item)}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        pushScalarEntry(entries, key, item, true);
      }
      continue;
    }
    if (rawVal instanceof Date) {
      pushScalarEntry(entries, key, rawVal, false);
      continue;
    }
    if (isPlainObject(rawVal)) {
      flattenObject(entries, key, rawVal, depth + 1);
      continue;
    }
    pushScalarEntry(entries, key, rawVal, false);
  }
}

export function extractNormalizedMetadataEntries(
  doc: ExtractedDocument,
  fileAttrs: FileAttributesInput,
): MetadataEntry[] {
  const entries: MetadataEntry[] = [];

  // 1. Universal file.* attributes (always 100% coverage).
  pushScalarEntry(entries, "file.collection", fileAttrs.collection, false);
  pushScalarEntry(entries, "file.path", fileAttrs.relPath, false);
  pushScalarEntry(entries, "file.ext", fileAttrs.ext, false);
  pushScalarEntry(entries, "file.mime", fileAttrs.mime, false);
  pushScalarEntry(entries, "file.kind", fileAttrs.kind, false);
  pushScalarEntry(entries, "file.size", fileAttrs.size, false);
  pushScalarEntry(entries, "file.modified", fileAttrs.modifiedAt, false);
  if (fileAttrs.createdAt) pushScalarEntry(entries, "file.created", fileAttrs.createdAt, false);
  if (fileAttrs.pageCount !== null) pushScalarEntry(entries, "file.pages", fileAttrs.pageCount, false);
  pushScalarEntry(entries, "file.words", fileAttrs.wordCount, false);

  // 2. Markdown frontmatter (all top-level + dot-path nested keys).
  if (doc.frontmatter) {
    flattenObject(entries, "", doc.frontmatter, 0);
  }

  // 3. Curated format-specific metadata namespaces (prevents raw EXIF row explosion).
  for (const [ns, nsObj] of Object.entries(doc.formatMetadata)) {
    flattenObject(entries, ns.toLowerCase(), nsObj, 0);
  }

  return entries;
}
