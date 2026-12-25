import { basename, extname } from "node:path";
import { PDFDocument } from "@cantoo/pdf-lib";
import { extractText, getDocumentProxy, getMeta } from "unpdf";
import type { PdfMode } from "../config/schema.ts";
import { countWords } from "./mime.ts";
import type { ExtractedDocument, RawExtractedChunk } from "./types.ts";

const MIN_TEXT_PAGE_CHARS = 100;
const MIN_PRINTABLE_RATIO = 0.75;
const MAX_SINGLE_PAGE_PDF_BYTES = 5 * 1024 * 1024;

function isCleanTextPage(text: string): boolean {
  const nonWs = text.replace(/\s+/g, "");
  if (nonWs.length < MIN_TEXT_PAGE_CHARS) return false;
  let printable = 0;
  for (let i = 0; i < nonWs.length; i++) {
    const code = nonWs.charCodeAt(i);
    if (code >= 0x20 && code !== 0xfffd && (code <= 0x7e || code >= 0xa0)) {
      printable += 1;
    }
  }
  return printable / nonWs.length >= MIN_PRINTABLE_RATIO;
}

function toIsoMaybe(val: unknown): string | null {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString();
  }
  if (typeof val === "string" && val.trim().length > 0) {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
    return val.trim();
  }
  return null;
}

export interface PdfExtractionOptions {
  pdfMode: PdfMode;
  maxChunkChars: number;
  overlapChars: number;
  onVisualPageOcr?: ((pageNumber: number, pagePdfBytes: Uint8Array) => Promise<string>) | undefined;
}

function splitLongPageText(
  text: string,
  maxChars: number,
  overlapChars: number,
): Array<{ text: string; start: number; end: number }> {
  if (text.length <= maxChars) {
    return [{ text, start: 0, end: text.length }];
  }
  const out: Array<{ text: string; start: number; end: number }> = [];
  let pos = 0;
  while (pos < text.length) {
    let end = Math.min(text.length, pos + maxChars);
    if (end < text.length) {
      const breakIdx = text.lastIndexOf("\n\n", end);
      if (breakIdx > pos + Math.floor(maxChars * 0.5)) {
        end = breakIdx;
      } else {
        const nlIdx = text.lastIndexOf("\n", end);
        if (nlIdx > pos + Math.floor(maxChars * 0.6)) {
          end = nlIdx;
        }
      }
    }
    out.push({ text: text.slice(pos, end).trim(), start: pos, end });
    if (end >= text.length) break;
    pos = Math.max(pos + 1, end - overlapChars);
  }
  return out.filter((c) => c.text.length > 0);
}

export async function extractPdfDocument(
  relPath: string,
  bytes: Uint8Array,
  options: PdfExtractionOptions,
): Promise<ExtractedDocument> {
  const warnings: string[] = [];
  // Clone bytes because PDF.js may transfer/detach the underlying ArrayBuffer.
  const proxy = await getDocumentProxy(bytes.slice());
  let metaInfo: Record<string, unknown> = {};
  let pageTexts: string[] = [];

  try {
    const meta = await getMeta(proxy, { parseDates: true });
    metaInfo = (meta.info ?? {}) as unknown as Record<string, unknown>;
    const extracted = await extractText(proxy, { mergePages: false });
    pageTexts = Array.isArray(extracted.text) ? extracted.text : [String(extracted.text ?? "")];
  } finally {
    const maybeDestroy = (proxy as unknown as { destroy?: () => Promise<void> }).destroy;
    if (typeof maybeDestroy === "function") {
      await maybeDestroy.call(proxy).catch(() => {});
    }
  }

  const pageCount = pageTexts.length;
  const stem = basename(relPath, extname(relPath)) || relPath;
  const title =
    typeof metaInfo.Title === "string" && metaInfo.Title.trim().length > 0
      ? metaInfo.Title.trim()
      : stem;

  const pdfMeta: Record<string, unknown> = {
    page_count: pageCount,
  };
  if (typeof metaInfo.Author === "string" && metaInfo.Author.trim()) pdfMeta.author = metaInfo.Author.trim();
  if (typeof metaInfo.Subject === "string" && metaInfo.Subject.trim()) pdfMeta.subject = metaInfo.Subject.trim();
  if (typeof metaInfo.Keywords === "string" && metaInfo.Keywords.trim()) pdfMeta.keywords = metaInfo.Keywords.trim();
  if (typeof metaInfo.Creator === "string" && metaInfo.Creator.trim()) pdfMeta.creator = metaInfo.Creator.trim();
  if (typeof metaInfo.Producer === "string" && metaInfo.Producer.trim()) pdfMeta.producer = metaInfo.Producer.trim();
  const created = toIsoMaybe(metaInfo.CreationDate);
  if (created) pdfMeta.creation_date = created;
  const modified = toIsoMaybe(metaInfo.ModDate);
  if (modified) pdfMeta.mod_date = modified;

  const pageIsVisual: boolean[] = pageTexts.map((t) => {
    if (options.pdfMode === "visual") return true;
    if (options.pdfMode === "text_only") return false;
    return !isCleanTextPage(t);
  });

  const visualPageCount = pageIsVisual.filter(Boolean).length;
  const isScanned = pageCount > 0 && visualPageCount / pageCount >= 0.5;
  pdfMeta.is_scanned = isScanned;
  pdfMeta.visual_page_count = visualPageCount;

  // Lazy-load PDF splitter only if at least one page needs visual 1-page sub-PDF extraction.
  let sourcePdf: PDFDocument | null = null;
  if (visualPageCount > 0) {
    try {
      sourcePdf = await PDFDocument.load(bytes, { ignoreEncryption: true });
    } catch (err) {
      warnings.push(
        `Could not load PDF for page splitting (${err instanceof Error ? err.message : String(err)}); falling back to extracted text.`,
      );
    }
  }

  const preChunked: RawExtractedChunk[] = [];
  const bodySections: string[] = [];
  let bodyOffset = 0;

  for (let i = 0; i < pageCount; i++) {
    const pageNum = i + 1;
    const rawPageText = (pageTexts[i] ?? "").trim();
    const wantsVisual = Boolean(pageIsVisual[i]);
    let pageSectionText = rawPageText;

    if (wantsVisual && sourcePdf && i < sourcePdf.getPageCount()) {
      let pagePdfBytes: Uint8Array | null = null;
      try {
        const single = await PDFDocument.create();
        const [copied] = await single.copyPages(sourcePdf, [i]);
        if (copied) {
          single.addPage(copied);
          const saved = await single.save();
          if (saved.byteLength <= MAX_SINGLE_PAGE_PDF_BYTES) {
            pagePdfBytes = saved;
          } else {
            warnings.push(
              `PDF page ${pageNum} sub-PDF exceeded 5 MB (${(saved.byteLength / 1024 / 1024).toFixed(1)} MB); skipping native visual embed.`,
            );
          }
        }
      } catch (err) {
        warnings.push(
          `Failed splitting PDF page ${pageNum}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (pagePdfBytes && options.onVisualPageOcr) {
        try {
          const ocrText = await options.onVisualPageOcr(pageNum, pagePdfBytes);
          if (ocrText.trim().length > 0) {
            pageSectionText = ocrText.trim();
          }
        } catch (err) {
          warnings.push(
            `Helium OCR failed for PDF page ${pageNum}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const header = `[Page ${pageNum}]`;
      const section = pageSectionText.length > 0 ? `${header}\n${pageSectionText}` : header;
      const start = bodyOffset;
      bodySections.push(section);
      bodyOffset += section.length + 2;

      if (pagePdfBytes) {
        preChunked.push({
          modality: "pdf_page",
          textContent: pageSectionText || `${title} — page ${pageNum}`,
          inlineMedia: { bytes: pagePdfBytes, mimeType: "application/pdf" },
          locator: { page_start: pageNum, page_end: pageNum },
          charStart: start,
          charEnd: start + section.length,
        });
        continue;
      }
    }

    const header = `[Page ${pageNum}]`;
    const section = pageSectionText.length > 0 ? `${header}\n${pageSectionText}` : header;
    const start = bodyOffset;
    bodySections.push(section);
    bodyOffset += section.length + 2;

    if (pageSectionText.length > 0) {
      const slices = splitLongPageText(pageSectionText, options.maxChunkChars, options.overlapChars);
      for (const s of slices) {
        preChunked.push({
          modality: "text",
          textContent: s.text,
          locator: { page_start: pageNum, page_end: pageNum },
          charStart: start + header.length + 1 + s.start,
          charEnd: start + header.length + 1 + s.end,
        });
      }
    }
  }

  const bodyText = bodySections.join("\n\n");
  return {
    title,
    aliases: [],
    kind: "pdf",
    mime: "application/pdf",
    ext: "pdf",
    bodyText,
    pageCount,
    wordCount: countWords(bodyText),
    rawMetadata: { pdf: pdfMeta },
    formatMetadata: { pdf: pdfMeta },
    preChunked,
    warnings,
  };
}
