import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import picomatch from "picomatch";
import { resolveContextForPath } from "../config/loader.ts";
import type { EzidxConfig } from "../config/schema.ts";
import { buildVirtualUri, isDocidRef, parseVirtualUri } from "../search/pipeline.ts";
import type { StorageAdapter } from "../storage/types.ts";

export interface DocumentSliceResult {
  docId: number;
  docid: string;
  uri: string;
  collection: string;
  path: string;
  absPath?: string | undefined;
  title: string;
  kind: string;
  mime: string;
  ext: string;
  size: number;
  modifiedAt: string;
  context?: string | undefined;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  metadata: Record<string, unknown>;
  content: string;
}

export function parseLineSliceSuffix(raw: string): {
  target: string;
  fromLine?: number | undefined;
  lineCount?: number | undefined;
} {
  // Match trailing :from or :from:count without interfering with ezidx://
  const m = /^(.*?):(\d+)(?::(\d+))?$/.exec(raw.trim());
  if (!m?.[1] || m[1].endsWith("://")) {
    return { target: raw.trim() };
  }
  const target = m[1];
  if (target === "ezidx" || target === "http" || target === "https") {
    return { target: raw.trim() };
  }
  const fromLine = Math.max(1, Number(m[2]));
  const lineCount = m[3] !== undefined ? Math.max(1, Number(m[3])) : undefined;
  return { target, fromLine, lineCount };
}

export function addLineNumbers(text: string, startLine = 1): string {
  const lines = text.split(/\r?\n/);
  return lines.map((line, i) => `${startLine + i}: ${line}`).join("\n");
}

function safeParseJsonObj(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore
  }
  return {};
}

export function resolveSafeCollectionFilePath(
  config: EzidxConfig,
  collection: string,
  relPath: string,
): string | null {
  const col = config.collections[collection];
  if (!col) return null;
  const full = join(col.path, relPath);
  if (!existsSync(full)) return null;
  try {
    const realRoot = realpathSync(col.path);
    const realFile = realpathSync(full);
    const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
    if (!realFile.startsWith(prefix)) return null;
    return realFile;
  } catch {
    return null;
  }
}

export async function getDocumentSlice(
  config: EzidxConfig,
  storage: StorageAdapter,
  input: string,
  opts: {
    from?: number | undefined;
    lines?: number | undefined;
    lineNumbers?: boolean | undefined;
    maxBytes?: number | undefined;
    includeFullPath?: boolean | undefined;
  } = {},
): Promise<DocumentSliceResult | null> {
  const parsedSuffix = parseLineSliceSuffix(input);
  const target = parsedSuffix.target;
  const from = opts.from ?? parsedSuffix.fromLine ?? 1;
  const lineCount = opts.lines ?? parsedSuffix.lineCount;
  const useLineNumbers = opts.lineNumbers !== false;
  const maxBytes = opts.maxBytes ?? 65_536;

  type FullDocRow = {
    id: number;
    collection: string;
    path: string;
    docid: string;
    title: string;
    kind: string;
    mime: string;
    ext: string;
    size: number;
    modified_at: string;
    metadata_json: string;
    text_body: string;
  };

  let row: FullDocRow | undefined;
  const docid = isDocidRef(target);
  if (docid) {
    const rows = await storage.query<FullDocRow>(
      `SELECT d.id, d.collection, d.path, d.docid, d.title, d.kind, d.mime, d.ext,
              d.size, d.modified_at, d.metadata_json, ct.text_body
       FROM documents d JOIN content ct ON ct.text_hash = d.text_hash
       WHERE d.docid LIKE ? AND d.active = 1 LIMIT 1`,
      [`${docid}%`],
    );
    row = rows[0];
  } else {
    const uri = parseVirtualUri(target);
    if (uri) {
      const rows = await storage.query<FullDocRow>(
        `SELECT d.id, d.collection, d.path, d.docid, d.title, d.kind, d.mime, d.ext,
                d.size, d.modified_at, d.metadata_json, ct.text_body
         FROM documents d JOIN content ct ON ct.text_hash = d.text_hash
         WHERE d.collection = ? AND d.path = ? AND d.active = 1 LIMIT 1`,
        [uri.collection, uri.path],
      );
      row = rows[0];
    } else {
      const norm = target.replace(/\\/g, "/").normalize("NFC");
      const rows = await storage.query<FullDocRow>(
        `SELECT d.id, d.collection, d.path, d.docid, d.title, d.kind, d.mime, d.ext,
                d.size, d.modified_at, d.metadata_json, ct.text_body
         FROM documents d JOIN content ct ON ct.text_hash = d.text_hash
         WHERE ((d.collection || '/' || d.path) = ? OR d.path = ?) AND d.active = 1 LIMIT 1`,
        [norm, norm],
      );
      row = rows[0];
    }
  }

  if (!row) return null;

  const allLines = row.text_body.split(/\r?\n/);
  const totalLines = allLines.length;
  const startIdx = Math.max(0, Math.min(from - 1, Math.max(0, totalLines - 1)));
  const endIdxExclusive =
    lineCount !== undefined ? Math.min(totalLines, startIdx + lineCount) : totalLines;
  let bodySlice = allLines.slice(startIdx, endIdxExclusive).join("\n");
  let truncated = endIdxExclusive < totalLines;

  if (Buffer.byteLength(bodySlice, "utf8") > maxBytes) {
    // Truncate cleanly on UTF-8 boundary
    const buf = Buffer.from(bodySlice, "utf8");
    bodySlice = buf.subarray(0, maxBytes).toString("utf8");
    truncated = true;
  }

  const content = useLineNumbers ? addLineNumbers(bodySlice, startIdx + 1) : bodySlice;
  const absPath = opts.includeFullPath
    ? (resolveSafeCollectionFilePath(config, row.collection, row.path) ?? undefined)
    : undefined;

  return {
    docId: Number(row.id),
    docid: `#${row.docid}`,
    uri: buildVirtualUri(row.collection, row.path),
    collection: row.collection,
    path: row.path,
    absPath,
    title: row.title,
    kind: row.kind,
    mime: row.mime,
    ext: row.ext,
    size: Number(row.size),
    modifiedAt: row.modified_at,
    context: resolveContextForPath(config, row.collection, row.path),
    totalLines,
    startLine: startIdx + 1,
    endLine: Math.max(startIdx + 1, endIdxExclusive),
    truncated,
    metadata: safeParseJsonObj(row.metadata_json),
    content,
  };
}

export async function multiGetDocuments(
  config: EzidxConfig,
  storage: StorageAdapter,
  pattern: string,
  opts: {
    collections?: readonly string[] | undefined;
    lines?: number | undefined;
    lineNumbers?: boolean | undefined;
    maxBytes?: number | undefined;
    includeFullPath?: boolean | undefined;
  } = {},
): Promise<{
  documents: DocumentSliceResult[];
  skipped: Array<{ target: string; reason: string }>;
  totalBytes: number;
}> {
  const maxBytes = opts.maxBytes ?? 65_536;
  const documents: DocumentSliceResult[] = [];
  const skipped: Array<{ target: string; reason: string }> = [];
  let totalBytes = 0;

  // Expand comma-separated items (supporting globs in each part, e.g. "*.docx,*.html").
  const rawParts = pattern
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  let targets: string[] = [];
  const hasGlobPart = rawParts.some((p) => /[*?[\]{}]/.test(p));

  if (!hasGlobPart) {
    targets = rawParts;
  } else {
    const where = ["active = 1"];
    const params: string[] = [];
    if (opts.collections && opts.collections.length > 0) {
      where.push(`collection IN (${opts.collections.map(() => "?").join(", ")})`);
      params.push(...opts.collections);
    }
    const rows = await storage.query<{ collection: string; path: string; docid: string }>(
      `SELECT collection, path, docid FROM documents WHERE ${where.join(" AND ")} ORDER BY collection, path`,
      params,
    );
    const seen = new Set<string>();
    for (const part of rawParts) {
      if (!/[*?[\]{}]/.test(part) || isDocidRef(part) !== null || parseVirtualUri(part) !== null) {
        if (!seen.has(part)) {
          seen.add(part);
          targets.push(part);
        }
        continue;
      }
      const matcher = picomatch(part, { dot: true });
      for (const r of rows) {
        if (matcher(r.path) || matcher(`${r.collection}/${r.path}`)) {
          const uri = buildVirtualUri(r.collection, r.path);
          if (!seen.has(uri)) {
            seen.add(uri);
            targets.push(uri);
          }
        }
      }
    }
  }

  for (const target of targets) {
    const remaining = maxBytes - totalBytes;
    if (remaining <= 0) {
      skipped.push({ target, reason: `Exceeded maxBytes budget (${maxBytes})` });
      continue;
    }
    const doc = await getDocumentSlice(config, storage, target, {
      lines: opts.lines,
      lineNumbers: opts.lineNumbers,
      maxBytes: remaining,
      includeFullPath: opts.includeFullPath,
    });
    if (!doc) {
      skipped.push({ target, reason: "Document not found" });
      continue;
    }
    const byteLen = Buffer.byteLength(doc.content, "utf8");
    totalBytes += byteLen;
    documents.push(doc);
  }

  return { documents, skipped, totalBytes };
}

export function readBinaryResourceIfAllowed(
  config: EzidxConfig,
  collection: string,
  relPath: string,
  maxBytes: number = 4 * 1024 * 1024,
): { bytes: Uint8Array; absPath: string } | null {
  const safePath = resolveSafeCollectionFilePath(config, collection, relPath);
  if (!safePath) return null;
  const bytes = new Uint8Array(readFileSync(safePath));
  if (bytes.byteLength > maxBytes) return null;
  return { bytes, absPath: safePath };
}
