import type { FormatsConfig, MetadataIndexingConfig, PdfMode } from "../config/schema.ts";
import { extractEmailDocument } from "./email.ts";
import { extractHtmlDocument } from "./html.ts";
import { extractImageDocument } from "./image.ts";
import { extractMarkdownDocument } from "./markdown.ts";
import { isKindEnabled, sniffMimeAndExt } from "./mime.ts";
import { extractNotebookDocument } from "./notebook.ts";
import { extractPdfDocument } from "./pdf.ts";
import { extractRtfDocument } from "./rtf.ts";
import { extractSvgDocument } from "./svg.ts";
import { extractTextOrDataDocument } from "./text-data.ts";
import type { ExtractedDocument } from "./types.ts";
import {
  extractDocxDocument,
  extractEpubDocument,
  extractOdfDocument,
  extractPptxDocument,
  extractXlsxDocument,
} from "./zip-xml.ts";

export type { ChunkLocator, DocumentKind, ExtractedDocument, RawExtractedChunk } from "./types.ts";
export {
  classifyFormatKind,
  countWords,
  getNormalizedExt,
  humanizeStem,
  isKindEnabled,
  sniffMimeAndExt,
} from "./mime.ts";
export {
  expandWikilinksForSearch,
  extractInlineTags,
  extractMarkdownDocument,
  extractWikilinks,
  splitFrontmatter,
  unwrapYamlWikilink,
} from "./markdown.ts";

export interface ExtractFileOptions {
  formats: FormatsConfig;
  metadata: MetadataIndexingConfig;
  pdfMode: PdfMode;
  maxChunkChars: number;
  overlapChars: number;
  onVisualPageOcr?: ((pageNumber: number, pagePdfBytes: Uint8Array) => Promise<string>) | undefined;
  onCaptionImage?: ((bytes: Uint8Array, mimeType: string) => Promise<string>) | undefined;
}

export async function extractFile(
  relPath: string,
  bytes: Uint8Array,
  options: ExtractFileOptions,
): Promise<ExtractedDocument | null> {
  const { ext, mime, kind } = await sniffMimeAndExt(relPath, bytes);
  if (!kind || !isKindEnabled(kind, options.formats)) return null;

  switch (kind) {
    case "markdown":
      return extractMarkdownDocument(relPath, bytes, mime, ext, options.metadata);
    case "text":
    case "code":
    case "data":
      return extractTextOrDataDocument(relPath, bytes, mime, ext, kind);
    case "pdf":
      return extractPdfDocument(relPath, bytes, {
        pdfMode: options.pdfMode,
        maxChunkChars: options.maxChunkChars,
        overlapChars: options.overlapChars,
        onVisualPageOcr: options.onVisualPageOcr,
      });
    case "image":
      return extractImageDocument(relPath, bytes, mime, ext, {
        onCaptionImage: options.onCaptionImage,
      });
    case "svg":
      return extractSvgDocument(relPath, bytes, mime, ext);
    case "html":
      return extractHtmlDocument(relPath, bytes, mime, ext);
    case "notebook":
      return extractNotebookDocument(relPath, bytes, mime);
    case "email":
      return extractEmailDocument(relPath, bytes, mime);
    case "ebook":
      return extractEpubDocument(relPath, bytes, mime);
    case "office":
      if (ext === "docx") return extractDocxDocument(relPath, bytes, mime);
      if (ext === "pptx") return extractPptxDocument(relPath, bytes, mime);
      if (ext === "xlsx") return extractXlsxDocument(relPath, bytes, mime);
      if (ext === "odt" || ext === "ods" || ext === "odp") {
        return extractOdfDocument(relPath, bytes, mime, ext);
      }
      if (ext === "rtf") return extractRtfDocument(relPath, bytes, mime);
      return null;
  }
}
