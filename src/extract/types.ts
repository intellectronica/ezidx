export type DocumentKind =
  | "markdown"
  | "text"
  | "code"
  | "data"
  | "pdf"
  | "image"
  | "svg"
  | "office"
  | "ebook"
  | "html"
  | "notebook"
  | "email";

export interface ChunkLocator {
  heading_path?: string[] | undefined;
  line_start?: number | undefined;
  line_end?: number | undefined;
  page_start?: number | undefined;
  page_end?: number | undefined;
  sheet?: string | undefined;
  row_start?: number | undefined;
  row_end?: number | undefined;
  chapter?: string | undefined;
  chapter_index?: number | undefined;
  cell_start?: number | undefined;
  cell_end?: number | undefined;
}

export interface RawExtractedChunk {
  modality: "text" | "pdf_page" | "image";
  textContent: string;
  embedText?: string | undefined;
  inlineMedia?: { bytes: Uint8Array; mimeType: string } | undefined;
  locator: ChunkLocator;
  charStart: number;
  charEnd: number;
}

export interface ExtractedDocument {
  title: string;
  aliases: string[];
  kind: DocumentKind;
  mime: string;
  ext: string;
  /** Verbatim extracted UTF-8 body stored in content.text_body and used for get/snippets. */
  bodyText: string;
  /** Optional cleaned text fed into FTS5 (e.g. wikilinks expanded to plain words). */
  ftsBodyText?: string | undefined;
  pageCount: number | null;
  wordCount: number;
  /** Full metadata preserved in documents.metadata_json. */
  rawMetadata: Record<string, unknown>;
  /** Format-specific curated metadata namespaces (pdf, img, exif, doc, epub, html, email, nb, data, obsidian). */
  formatMetadata: Record<string, Record<string, unknown>>;
  /** Frontmatter raw key/values (Markdown only). */
  frontmatter?: Record<string, unknown> | undefined;
  /** Pre-split structured chunks (used by PDF, images, PPTX, XLSX, EPUB, notebooks). When absent, the text chunker runs on bodyText. */
  preChunked?: RawExtractedChunk[] | undefined;
  warnings: string[];
}
