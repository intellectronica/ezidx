import { basename, extname } from "node:path";
import { XMLParser } from "fast-xml-parser";
import { imageSize } from "image-size";
import { countWords, humanizeStem } from "./mime.ts";
import type { ExtractedDocument } from "./types.ts";

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  trimValues: true,
});

function collectStrings(node: unknown, keys: Set<string>, out: string[], inTarget = false): void {
  if (typeof node === "string" || typeof node === "number") {
    if (inTarget) {
      const s = String(node).trim();
      if (s.length > 0) out.push(s);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectStrings(item, keys, out, inTarget);
    return;
  }
  if (typeof node === "object" && node !== null) {
    for (const [k, v] of Object.entries(node)) {
      if (k === "#text") {
        if (inTarget) collectStrings(v, keys, out, true);
      } else if (k.startsWith("@_")) {
        if (k === "@_aria-label" && typeof v === "string" && v.trim()) out.push(v.trim());
      } else {
        collectStrings(v, keys, out, inTarget || keys.has(k.toLowerCase()));
      }
    }
  }
}

export function extractSvgDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
  ext: string,
): ExtractedDocument {
  const warnings: string[] = [];
  const raw = new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/^\uFEFF/, "");
  const stem = basename(relPath, extname(relPath)) || relPath;
  let title = humanizeStem(stem) || stem;
  const imgMeta: Record<string, unknown> = {};
  const textParts: string[] = [];

  try {
    const dims = imageSize(bytes);
    if (dims.width) imgMeta.width = dims.width;
    if (dims.height) imgMeta.height = dims.height;
  } catch {
    // Ignore missing SVG dims
  }

  try {
    const parsed = xmlParser.parse(raw) as Record<string, unknown>;
    const svgNode = parsed.svg as Record<string, unknown> | undefined;
    if (svgNode && typeof svgNode["@_viewBox"] === "string") {
      imgMeta.view_box = svgNode["@_viewBox"];
    }
    const titles: string[] = [];
    collectStrings(parsed, new Set(["title"]), titles);
    if (titles[0]) title = titles[0];
    collectStrings(parsed, new Set(["title", "desc", "text", "tspan", "metadata"]), textParts);
  } catch (err) {
    warnings.push(`SVG parse warning: ${err instanceof Error ? err.message : String(err)}`);
  }

  const bodyText = textParts.join("\n").trim() || title;
  return {
    title,
    aliases: [],
    kind: "svg",
    mime,
    ext,
    bodyText,
    pageCount: null,
    wordCount: countWords(bodyText),
    rawMetadata: { img: imgMeta },
    formatMetadata: { img: imgMeta },
    warnings,
  };
}
