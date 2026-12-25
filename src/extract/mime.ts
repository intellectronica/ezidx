import { extname } from "node:path";
import { fileTypeFromBuffer } from "file-type";
import { lookup as lookupMime } from "mrmime";
import type { FormatsConfig } from "../config/schema.ts";
import type { DocumentKind } from "./types.ts";

const EXTENSION_MIME_OVERRIDES: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  mdx: "text/mdx",
  txt: "text/plain",
  log: "text/plain",
  rst: "text/x-rst",
  org: "text/org",
  adoc: "text/asciidoc",
  asciidoc: "text/asciidoc",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  jsonl: "application/x-ndjson",
  ndjson: "application/x-ndjson",
  yaml: "application/yaml",
  yml: "application/yaml",
  toml: "application/toml",
  xml: "application/xml",
  svg: "image/svg+xml",
  html: "text/html",
  htm: "text/html",
  xhtml: "application/xhtml+xml",
  ipynb: "application/x-ipynb+json",
  eml: "message/rfc822",
  rtf: "application/rtf",
  ts: "text/x-typescript",
  tsx: "text/x-typescript",
  mts: "text/x-typescript",
  cts: "text/x-typescript",
  js: "text/javascript",
  jsx: "text/javascript",
  mjs: "text/javascript",
  cjs: "text/javascript",
  py: "text/x-python",
  go: "text/x-go",
  rs: "text/x-rust",
  java: "text/x-java",
  kt: "text/x-kotlin",
  c: "text/x-c",
  h: "text/x-c",
  cpp: "text/x-c++",
  hpp: "text/x-c++",
  cs: "text/x-csharp",
  rb: "text/x-ruby",
  php: "text/x-php",
  sh: "text/x-shellscript",
  bash: "text/x-shellscript",
  zsh: "text/x-shellscript",
  sql: "application/sql",
  css: "text/css",
  scss: "text/x-scss",
  vue: "text/x-vue",
  svelte: "text/x-svelte",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  epub: "application/epub+zip",
};

const CODE_EXTS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "py", "go", "rs",
  "java", "kt", "c", "h", "cpp", "hpp", "cs", "rb", "php", "sh", "bash",
  "zsh", "sql", "css", "scss", "vue", "svelte",
]);

const DATA_EXTS = new Set(["json", "jsonl", "ndjson", "yaml", "yml", "toml", "csv", "tsv", "xml"]);
const TEXT_EXTS = new Set(["txt", "log", "rst", "org", "adoc", "asciidoc"]);
const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "heic", "heif", "avif", "gif", "bmp", "tif", "tiff"]);
const OFFICE_EXTS = new Set(["docx", "pptx", "xlsx", "odt", "ods", "odp", "rtf"]);
const HTML_EXTS = new Set(["html", "htm", "xhtml"]);

export function getNormalizedExt(filenameOrPath: string): string {
  const raw = extname(filenameOrPath).toLowerCase();
  return raw.startsWith(".") ? raw.slice(1) : raw;
}

export function classifyFormatKind(ext: string, mime: string): DocumentKind | null {
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  if (ext === "svg" || mime === "image/svg+xml") return "svg";
  if (IMAGE_EXTS.has(ext) || mime.startsWith("image/")) return "image";
  if (HTML_EXTS.has(ext) || mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (ext === "epub" || mime === "application/epub+zip") return "ebook";
  if (ext === "eml" || mime === "message/rfc822") return "email";
  if (ext === "ipynb" || mime === "application/x-ipynb+json") return "notebook";
  if (OFFICE_EXTS.has(ext) || mime === "application/rtf" || mime === "text/rtf") return "office";
  if (DATA_EXTS.has(ext)) return "data";
  if (CODE_EXTS.has(ext)) return "code";
  if (TEXT_EXTS.has(ext)) return "text";
  return null;
}

export function isKindEnabled(kind: DocumentKind, formats: FormatsConfig): boolean {
  switch (kind) {
    case "markdown":
      return formats.markdown;
    case "text":
    case "data":
      return formats.text;
    case "code":
      return formats.code;
    case "pdf":
      return formats.pdf;
    case "image":
      return formats.images;
    case "svg":
      return formats.svg;
    case "html":
      return formats.html;
    case "office":
      return formats.office;
    case "ebook":
      return formats.ebook;
    case "email":
      return formats.email;
    case "notebook":
      return formats.notebook;
  }
}

export async function sniffMimeAndExt(
  filenameOrPath: string,
  bytes: Uint8Array,
): Promise<{ ext: string; mime: string; kind: DocumentKind | null }> {
  const ext = getNormalizedExt(filenameOrPath);
  let mime = EXTENSION_MIME_OVERRIDES[ext] ?? lookupMime(ext) ?? "text/plain";

  // Magic-byte sniffing overrides ambiguous binary extensions (PDF, images, OOXML/ODF/EPUB).
  if (!MARKDOWN_EXTS.has(ext) && !CODE_EXTS.has(ext) && !DATA_EXTS.has(ext) && !TEXT_EXTS.has(ext) && ext !== "svg") {
    try {
      const detected = await fileTypeFromBuffer(bytes);
      if (detected) {
        // Keep exact Office/EPUB MIME if magic bytes returned generic application/zip.
        if (detected.mime !== "application/zip" || !OFFICE_EXTS.has(ext) && ext !== "epub") {
          mime = detected.mime;
        }
      }
    } catch {
      // Fallback to extension-derived MIME
    }
  }

  // Never emit generic application/octet-stream to Gemini.
  if (mime === "application/octet-stream") {
    mime = EXTENSION_MIME_OVERRIDES[ext] ?? "text/plain";
  }

  return { ext, mime, kind: classifyFormatKind(ext, mime) };
}

export function countWords(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return trimmed.split(/\s+/).length;
}

export function humanizeStem(stem: string): string {
  return stem
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
