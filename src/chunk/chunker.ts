import type { ChunkLocator, ExtractedDocument, RawExtractedChunk } from "../extract/types.ts";
import { computeEmbedKey, formatDocEmbeddingText } from "../gemini/embeddings.ts";

export interface PreparedChunk {
  seq: number;
  modality: "text" | "pdf_page" | "image";
  locator: ChunkLocator;
  charStart: number;
  charEnd: number;
  textContent: string;
  embedText?: string | undefined;
  inlineMedia?: { bytes: Uint8Array; mimeType: string } | undefined;
  embedKey: string;
}

interface BreakPoint {
  pos: number;
  score: number;
}

const BREAK_PATTERNS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\n# [^\n]+/g, 100],
  [/\n## [^\n]+/g, 90],
  [/\n### [^\n]+/g, 80],
  [/\n```/g, 80],
  [/\n#### [^\n]+/g, 70],
  [/\n##### [^\n]+/g, 60],
  [/\n(?:---|\*\*\*|___)\s*\n/g, 60],
  [/\n###### [^\n]+/g, 50],
  [/\n\n+/g, 20],
  [/\n[-*]\s/g, 5],
  [/\n\d+\.\s/g, 5],
  [/\n/g, 1],
];

function findCodeFenceRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const re = /(?:^|\n)```/g;
  let openStart: number | null = null;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const pos = m[0].startsWith("\n") ? m.index + 1 : m.index;
    if (openStart === null) {
      openStart = pos;
    } else {
      ranges.push([openStart, pos + 3]);
      openStart = null;
    }
  }
  if (openStart !== null) {
    ranges.push([openStart, text.length]);
  }
  return ranges;
}

function isInsideFence(pos: number, fences: ReadonlyArray<readonly [number, number]>): boolean {
  for (const [start, end] of fences) {
    if (pos > start && pos < end) return true;
  }
  return false;
}

function adjustSurrogateBoundary(text: string, pos: number, direction: "left" | "right"): number {
  if (pos <= 0 || pos >= text.length) return pos;
  const code = text.charCodeAt(pos);
  // Low surrogate (0xDC00–0xDFFF) preceded by high surrogate (0xD800–0xDBFF)
  if (code >= 0xdc00 && code <= 0xdfff) {
    const prev = text.charCodeAt(pos - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return direction === "left" ? pos - 1 : pos + 1;
    }
  }
  return pos;
}

function computeLineNumber(text: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function collectHeadingStackUpTo(text: string, offset: number): string[] {
  const stack: Array<{ level: number; text: string }> = [];
  const slice = text.slice(0, offset);
  const lines = slice.split("\n");
  let inFence = false;
  for (const line of lines) {
    if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const level = m[1]!.length;
    const heading = m[2]!.replace(/#+\s*$/, "").trim();
    if (!heading) continue;
    while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= level) {
      stack.pop();
    }
    stack.push({ level, text: heading });
  }
  return stack.map((s) => s.text);
}

export function chunkTextBoundaryAware(
  text: string,
  opts: {
    targetChars: number;
    overlapChars: number;
    windowChars?: number | undefined;
  },
): RawExtractedChunk[] {
  const clean = text.trim();
  if (clean.length === 0) return [];
  const targetChars = Math.max(200, opts.targetChars);
  const overlapChars = Math.max(0, Math.min(opts.overlapChars, Math.floor(targetChars * 0.4)));
  const windowChars = opts.windowChars ?? Math.min(800, Math.floor(targetChars * 0.25));

  if (text.length <= targetChars) {
    const headings = collectHeadingStackUpTo(text, 0);
    const lineEnd = computeLineNumber(text, text.length);
    return [
      {
        modality: "text",
        textContent: clean,
        locator: {
          line_start: 1,
          line_end: lineEnd,
          ...(headings.length > 0 ? { heading_path: headings } : {}),
        },
        charStart: 0,
        charEnd: text.length,
      },
    ];
  }

  const fences = findCodeFenceRanges(text);
  const scoreByPos = new Map<number, number>();
  for (const [pattern, score] of BREAK_PATTERNS) {
    pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pattern.exec(text)) !== null) {
      const pos = m.index + 1;
      if (isInsideFence(pos, fences)) continue;
      const existing = scoreByPos.get(pos) ?? 0;
      if (score > existing) scoreByPos.set(pos, score);
    }
  }
  const breaks: BreakPoint[] = [...scoreByPos.entries()]
    .map(([pos, score]) => ({ pos, score }))
    .sort((a, b) => a.pos - b.pos);

  const chunks: RawExtractedChunk[] = [];
  let pos = 0;

  while (pos < text.length) {
    const idealEnd = Math.min(text.length, pos + targetChars);
    let cutoff = idealEnd;

    if (idealEnd < text.length) {
      const winStart = Math.max(pos + Math.floor(targetChars * 0.4), idealEnd - windowChars);
      let bestPos = -1;
      let bestScore = -1;
      for (const bp of breaks) {
        if (bp.pos < winStart) continue;
        if (bp.pos > idealEnd) break;
        const dist = idealEnd - bp.pos;
        const decay = 1 - 0.7 * (dist / Math.max(1, windowChars)) ** 2;
        const weighted = bp.score * decay;
        if (weighted > bestScore) {
          bestScore = weighted;
          bestPos = bp.pos;
        }
      }
      if (bestPos > pos) {
        cutoff = bestPos;
      }
      cutoff = adjustSurrogateBoundary(text, cutoff, "left");
    }

    const slice = text.slice(pos, cutoff).trim();
    if (slice.length > 0) {
      const headings = collectHeadingStackUpTo(text, pos);
      const lineStart = computeLineNumber(text, pos);
      const lineEnd = computeLineNumber(text, cutoff);
      chunks.push({
        modality: "text",
        textContent: slice,
        locator: {
          line_start: lineStart,
          line_end: lineEnd,
          ...(headings.length > 0 ? { heading_path: headings } : {}),
        },
        charStart: pos,
        charEnd: cutoff,
      });
    }

    if (cutoff >= text.length) break;
    const nextPos = adjustSurrogateBoundary(text, Math.max(pos + 1, cutoff - overlapChars), "right");
    pos = nextPos;
  }

  return chunks;
}

export function prepareDocumentChunks(
  doc: ExtractedDocument,
  opts: {
    embedModel: string;
    dimensions: number;
    chunkTokens: number;
    overlapTokens: number;
  },
): PreparedChunk[] {
  const targetChars = opts.chunkTokens * 4;
  const overlapChars = opts.overlapTokens * 4;
  const rawChunks =
    doc.preChunked && doc.preChunked.length > 0
      ? doc.preChunked
      : chunkTextBoundaryAware(doc.bodyText, { targetChars, overlapChars });

  const aliasesJoined = doc.aliases.join(", ");

  return rawChunks.map((rc, seq) => {
    if (rc.inlineMedia && (rc.modality === "pdf_page" || rc.modality === "image")) {
      return {
        seq,
        modality: rc.modality,
        locator: rc.locator,
        charStart: rc.charStart,
        charEnd: rc.charEnd,
        textContent: rc.textContent,
        inlineMedia: rc.inlineMedia,
        embedKey: computeEmbedKey(opts.embedModel, opts.dimensions, rc.modality, rc.inlineMedia.bytes),
      };
    }
    const embedText =
      rc.embedText ??
      formatDocEmbeddingText({
        title: doc.title,
        aliases: aliasesJoined || undefined,
        headingPath: rc.locator.heading_path,
        text: rc.textContent,
      });
    return {
      seq,
      modality: "text",
      locator: rc.locator,
      charStart: rc.charStart,
      charEnd: rc.charEnd,
      textContent: rc.textContent,
      embedText,
      embedKey: computeEmbedKey(opts.embedModel, opts.dimensions, "text", embedText),
    };
  });
}
