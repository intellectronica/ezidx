import { basename, extname } from "node:path";
import { countWords } from "./mime.ts";
import type { ExtractedDocument } from "./types.ts";

const SKIP_GROUPS = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "pict",
  "object",
  "themedata",
  "colorschememapping",
  "datastore",
  "latentstyles",
]);

/** Pure-TS RTF control-word stripper producing readable UTF-8 text and basic \info metadata. */
export function extractRtfDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
): ExtractedDocument {
  const raw = new TextDecoder("latin1").decode(bytes);
  const out: string[] = [];
  const meta: Record<string, unknown> = {};
  const stack: Array<{ skip: boolean; uc: number; infoField: string | null }> = [];
  let skip = false;
  let uc = 1;
  let infoField: string | null = null;
  let inInfo = false;
  let skipNextChars = 0;

  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] as string;
    if (ch === "{") {
      stack.push({ skip, uc, infoField });
      i += 1;
      continue;
    }
    if (ch === "}") {
      const prev = stack.pop();
      if (prev) {
        if (infoField && !prev.infoField) infoField = null;
        skip = prev.skip;
        uc = prev.uc;
        infoField = prev.infoField;
      }
      if (stack.length <= 1) inInfo = false;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      const next = raw[i + 1];
      if (!next) break;
      if (next === "\\" || next === "{" || next === "}") {
        if (skipNextChars > 0) {
          skipNextChars -= 1;
        } else if (!skip) {
          out.push(next);
        }
        i += 2;
        continue;
      }
      if (next === "'") {
        const hex = raw.slice(i + 2, i + 4);
        const code = Number.parseInt(hex, 16);
        if (skipNextChars > 0) {
          skipNextChars -= 1;
        } else if (!skip && Number.isFinite(code)) {
          const decoded = String.fromCharCode(code);
          if (infoField) meta[infoField] = String(meta[infoField] ?? "") + decoded;
          else out.push(decoded);
        }
        i += 4;
        continue;
      }
      if (next === "*") {
        skip = true;
        i += 2;
        continue;
      }
      const ctrlMatch = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(raw.slice(i));
      if (ctrlMatch) {
        const word = ctrlMatch[1] as string;
        const param = ctrlMatch[2] !== undefined ? Number(ctrlMatch[2]) : undefined;
        i += ctrlMatch[0].length;
        if (SKIP_GROUPS.has(word)) {
          skip = true;
        } else if (word === "info") {
          inInfo = true;
          skip = true;
        } else if (inInfo && (word === "title" || word === "author" || word === "subject" || word === "keywords")) {
          infoField = word;
          skip = false;
        } else if (word === "uc" && param !== undefined) {
          uc = Math.max(0, param);
        } else if (word === "u" && param !== undefined) {
          const cp = param < 0 ? param + 65536 : param;
          const decoded = String.fromCharCode(cp);
          if (infoField) meta[infoField] = String(meta[infoField] ?? "") + decoded;
          else if (!skip) out.push(decoded);
          skipNextChars = uc;
        } else if (!skip) {
          if (word === "par" || word === "line") out.push("\n");
          else if (word === "tab") out.push("\t");
        }
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (skipNextChars > 0) {
      skipNextChars -= 1;
    } else if (infoField) {
      meta[infoField] = String(meta[infoField] ?? "") + ch;
    } else if (!skip) {
      out.push(ch);
    }
    i += 1;
  }

  const bodyText = out.join("").replace(/\n{3,}/g, "\n\n").trim();
  const stem = basename(relPath, extname(relPath)) || relPath;
  const title = typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : stem;

  return {
    title,
    aliases: [],
    kind: "office",
    mime,
    ext: "rtf",
    bodyText,
    pageCount: null,
    wordCount: countWords(bodyText),
    rawMetadata: { doc: meta },
    formatMetadata: { doc: meta },
    warnings: [],
  };
}
