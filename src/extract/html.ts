import { basename, extname } from "node:path";
import { parseHTML } from "linkedom";
import { Defuddle } from "defuddle/node";
import TurndownService from "turndown";
import { countWords } from "./mime.ts";
import type { ExtractedDocument } from "./types.ts";

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

export async function extractHtmlDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
  ext: string,
): Promise<ExtractedDocument> {
  const warnings: string[] = [];
  const rawHtml = new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/^\uFEFF/, "");
  const stem = basename(relPath, extname(relPath)) || relPath;

  let title = stem;
  let bodyText = "";
  const htmlMeta: Record<string, unknown> = {};

  try {
    const parsed = parseHTML(rawHtml);
    const doc = parsed.document;
    const rawTitle = doc.querySelector("title")?.textContent?.trim();
    if (rawTitle) title = rawTitle;

    const canonical = doc.querySelector('link[rel="canonical"]')?.getAttribute("href");
    if (canonical) htmlMeta.canonical = canonical;
    const ogSite = doc.querySelector('meta[property="og:site_name"]')?.getAttribute("content");
    if (ogSite) htmlMeta.site_name = ogSite;
    const metaDesc = doc.querySelector('meta[name="description"]')?.getAttribute("content");
    if (metaDesc) htmlMeta.description = metaDesc;
    const metaAuthor = doc.querySelector('meta[name="author"]')?.getAttribute("content");
    if (metaAuthor) htmlMeta.author = metaAuthor;

    try {
      const result = await Defuddle(rawHtml, undefined, { markdown: true });
      if (result.title && result.title.trim().length > 0) title = result.title.trim();
      if (result.author) htmlMeta.author = result.author;
      if (result.site) htmlMeta.site_name = result.site;
      if (result.description) htmlMeta.description = result.description;
      if (result.published) htmlMeta.published = result.published;
      if (typeof result.content === "string" && result.content.trim().length > 0) {
        bodyText = result.content.trim();
      }
    } catch {
      // Fallback to Turndown body conversion below
    }

    if (bodyText.length < 40) {
      const fallbackHtml = doc.body?.innerHTML ?? rawHtml;
      const converted = turndown.turndown(fallbackHtml).trim();
      if (converted.length > bodyText.length) {
        bodyText = converted;
      }
    }
  } catch (err) {
    warnings.push(`HTML parse fallback used: ${err instanceof Error ? err.message : String(err)}`);
    bodyText = turndown.turndown(rawHtml).trim();
  }

  return {
    title,
    aliases: [],
    kind: "html",
    mime,
    ext,
    bodyText,
    pageCount: null,
    wordCount: countWords(bodyText),
    rawMetadata: { html: htmlMeta },
    formatMetadata: { html: htmlMeta },
    warnings,
  };
}
