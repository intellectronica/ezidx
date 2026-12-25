import { basename, dirname, extname, posix } from "node:path";
import { unzipSync } from "fflate";
import { XMLParser } from "fast-xml-parser";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { countWords } from "./mime.ts";
import type { ExtractedDocument, RawExtractedChunk } from "./types.ts";

const MAX_ENTRY_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const MAX_ODS_REPEAT_CAP = 512;

const utf8 = new TextDecoder("utf-8", { fatal: false });
const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  trimValues: false,
  parseTagValue: false,
});

function asArray<T>(val: T | T[] | undefined): T[] {
  if (val === undefined) return [];
  return Array.isArray(val) ? val : [val];
}

function asObj(val: unknown): Record<string, unknown> | undefined {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function safeUnzip(bytes: Uint8Array): Record<string, Uint8Array> {
  let total = 0;
  return unzipSync(bytes, {
    filter(file) {
      if (file.name.includes("..") || file.name.startsWith("/")) {
        throw new Error(`Unsafe ZIP entry path rejected: "${file.name}"`);
      }
      const size = file.originalSize ?? 0;
      if (size > MAX_ENTRY_BYTES) {
        throw new Error(
          `ZIP entry "${file.name}" exceeds ${MAX_ENTRY_BYTES / 1024 / 1024} MB uncompressed safety limit.`,
        );
      }
      total += size;
      if (total > MAX_TOTAL_BYTES) {
        throw new Error(`ZIP archive exceeds ${MAX_TOTAL_BYTES / 1024 / 1024} MB total uncompressed safety limit.`);
      }
      return true;
    },
  });
}

function readXmlEntry(files: Record<string, Uint8Array>, key: string): Record<string, unknown> | null {
  const bytes = files[key];
  if (!bytes) return null;
  const text = utf8.decode(bytes);
  const parsed = xmlParser.parse(text) as unknown;
  return asObj(parsed) ?? null;
}

function readTextValue(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(readTextValue).join("");
  const obj = asObj(node);
  if (!obj) return "";
  if (typeof obj["#text"] === "string" || typeof obj["#text"] === "number") {
    return String(obj["#text"]);
  }
  return "";
}

function extractCoreProps(files: Record<string, Uint8Array>): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  const core = asObj(readXmlEntry(files, "docProps/core.xml")?.["cp:coreProperties"]);
  if (core) {
    const title = readTextValue(core["dc:title"]).trim();
    const author = readTextValue(core["dc:creator"]).trim();
    const subject = readTextValue(core["dc:subject"]).trim();
    const keywords = readTextValue(core["cp:keywords"]).trim();
    const desc = readTextValue(core["dc:description"]).trim();
    const created = readTextValue(core["dcterms:created"]).trim();
    const modified = readTextValue(core["dcterms:modified"]).trim();
    if (title) meta.title = title;
    if (author) meta.author = author;
    if (subject) meta.subject = subject;
    if (keywords) meta.keywords = keywords;
    if (desc) meta.description = desc;
    if (created) meta.created = created;
    if (modified) meta.modified = modified;
  }
  return meta;
}

function collectNodeText(node: unknown, targetTags: Set<string>, out: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectNodeText(item, targetTags, out);
    return;
  }
  const obj = asObj(node);
  if (!obj) return;
  for (const [k, v] of Object.entries(obj)) {
    if (targetTags.has(k)) {
      const t = readTextValue(v);
      if (t.length > 0) out.push(t);
    } else if (!k.startsWith("@_")) {
      collectNodeText(v, targetTags, out);
    }
  }
}

export function extractDocxDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
): ExtractedDocument {
  const files = safeUnzip(bytes);
  const docProps = extractCoreProps(files);
  const doc = readXmlEntry(files, "word/document.xml");
  const body = asObj(asObj(doc?.["w:document"])?.["w:body"]);
  const lines: string[] = [];

  if (body) {
    const renderParagraph = (pObj: Record<string, unknown>): string => {
      const pPr = asObj(pObj["w:pPr"]);
      const styleVal = asObj(pPr?.["w:pStyle"])?.["@_w:val"];
      const runs: string[] = [];
      collectNodeText(pObj, new Set(["w:t"]), runs);
      const text = runs.join("").trim();
      if (!text) return "";
      if (typeof styleVal === "string") {
        const hMatch = /Heading([1-6])/i.exec(styleVal);
        if (hMatch) return `${"#".repeat(Number(hMatch[1]))} ${text}`;
        if (/^Title$/i.test(styleVal)) return `# ${text}`;
      }
      return pPr?.["w:numPr"] ? `- ${text}` : text;
    };

    for (const p of asArray(body["w:p"])) {
      const pObj = asObj(p);
      if (pObj) {
        const line = renderParagraph(pObj);
        if (line) lines.push(line);
      }
    }
    for (const tbl of asArray(body["w:tbl"])) {
      const tblObj = asObj(tbl);
      if (!tblObj) continue;
      const rows = asArray(tblObj["w:tr"]);
      rows.forEach((tr, rowIdx) => {
        const trObj = asObj(tr);
        if (!trObj) return;
        const cells = asArray(trObj["w:tc"]).map((tc) => {
          const texts: string[] = [];
          collectNodeText(tc, new Set(["w:t"]), texts);
          return texts.join(" ").replace(/\s+/g, " ").trim();
        });
        if (cells.length === 0) return;
        lines.push(`| ${cells.join(" | ")} |`);
        if (rowIdx === 0) lines.push(`| ${cells.map(() => "---").join(" | ")} |`);
      });
    }
  }

  const app = asObj(readXmlEntry(files, "docProps/app.xml")?.Properties);
  const pagesRaw = app ? Number(readTextValue(app.Pages)) : Number.NaN;
  const pageCount = Number.isFinite(pagesRaw) && pagesRaw > 0 ? pagesRaw : null;

  const bodyText = lines.join("\n\n").trim();
  const stem = basename(relPath, extname(relPath)) || relPath;
  const title = typeof docProps.title === "string" && docProps.title ? docProps.title : stem;

  return {
    title,
    aliases: [],
    kind: "office",
    mime,
    ext: "docx",
    bodyText,
    pageCount,
    wordCount: countWords(bodyText),
    rawMetadata: { doc: docProps },
    formatMetadata: { doc: docProps },
    warnings: [],
  };
}

export function extractPptxDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
): ExtractedDocument {
  const files = safeUnzip(bytes);
  const docProps = extractCoreProps(files);
  const slideEntries = Object.keys(files)
    .map((k) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(k);
      return m ? { key: k, num: Number(m[1]) } : null;
    })
    .filter((x): x is { key: string; num: number } => x !== null)
    .sort((a, b) => a.num - b.num);

  const slideTitles: string[] = [];
  const sections: string[] = [];
  const preChunked: RawExtractedChunk[] = [];
  let offset = 0;

  for (const slide of slideEntries) {
    const sXml = readXmlEntry(files, slide.key);
    const texts: string[] = [];
    collectNodeText(sXml, new Set(["a:t"]), texts);
    const slideTitle = texts[0]?.trim() || `Slide ${slide.num}`;
    slideTitles.push(slideTitle);

    const notesKey = `ppt/notesSlides/notesSlide${slide.num}.xml`;
    const notesXml = readXmlEntry(files, notesKey);
    const noteTexts: string[] = [];
    if (notesXml) collectNodeText(notesXml, new Set(["a:t"]), noteTexts);

    const parts = [`# Slide ${slide.num}: ${slideTitle}`];
    const bodyRest = texts.slice(1).join("\n").trim();
    if (bodyRest) parts.push(bodyRest);
    const notesBody = noteTexts.join("\n").trim();
    if (notesBody) parts.push(`Speaker notes:\n${notesBody}`);

    const section = parts.join("\n\n");
    const start = offset;
    sections.push(section);
    offset += section.length + 2;

    preChunked.push({
      modality: "text",
      textContent: section,
      locator: {
        page_start: slide.num,
        page_end: slide.num,
        heading_path: [slideTitle],
      },
      charStart: start,
      charEnd: start + section.length,
    });
  }

  docProps.slide_count = slideEntries.length;
  docProps.slide_titles = slideTitles;
  const bodyText = sections.join("\n\n");
  const stem = basename(relPath, extname(relPath)) || relPath;
  const title = typeof docProps.title === "string" && docProps.title ? docProps.title : stem;

  return {
    title,
    aliases: [],
    kind: "office",
    mime,
    ext: "pptx",
    bodyText,
    pageCount: slideEntries.length,
    wordCount: countWords(bodyText),
    rawMetadata: { doc: docProps },
    formatMetadata: { doc: docProps },
    preChunked,
    warnings: [],
  };
}

function colLettersToIndex(ref: string): number {
  const letters = /^[A-Z]+/i.exec(ref)?.[0]?.toUpperCase() ?? "";
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

export function extractXlsxDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
): ExtractedDocument {
  const files = safeUnzip(bytes);
  const docProps = extractCoreProps(files);

  const sharedStrings: string[] = [];
  const sst = asObj(readXmlEntry(files, "xl/sharedStrings.xml")?.sst);
  if (sst) {
    for (const si of asArray(sst.si)) {
      const parts: string[] = [];
      collectNodeText(si, new Set(["t"]), parts);
      sharedStrings.push(parts.join(""));
    }
  }

  const relMap = new Map<string, string>();
  const rels = asObj(readXmlEntry(files, "xl/_rels/workbook.xml.rels")?.Relationships);
  for (const rel of asArray(rels?.Relationship)) {
    const r = asObj(rel);
    const id = r?.["@_Id"];
    const target = r?.["@_Target"];
    if (typeof id === "string" && typeof target === "string") {
      const normalized = target.startsWith("/") ? target.slice(1) : posix.join("xl", target);
      relMap.set(id, normalized);
    }
  }

  const wb = asObj(readXmlEntry(files, "xl/workbook.xml")?.workbook);
  const sheetNodes = asArray(asObj(wb?.sheets)?.sheet);
  const sheetNames: string[] = [];
  const sections: string[] = [];
  const preChunked: RawExtractedChunk[] = [];
  let offset = 0;

  for (let sIdx = 0; sIdx < sheetNodes.length; sIdx++) {
    const sObj = asObj(sheetNodes[sIdx]);
    const name = typeof sObj?.["@_name"] === "string" ? sObj["@_name"] : `Sheet${sIdx + 1}`;
    const rId = typeof sObj?.["@_r:id"] === "string" ? sObj["@_r:id"] : undefined;
    const sheetPath = (rId ? relMap.get(rId) : undefined) ?? `xl/worksheets/sheet${sIdx + 1}.xml`;
    const ws = asObj(readXmlEntry(files, sheetPath)?.worksheet);
    const rowsData = asArray(asObj(ws?.sheetData)?.row);
    if (rowsData.length === 0) continue;

    sheetNames.push(name);
    const tableRows: string[][] = [];
    for (const rNode of rowsData) {
      const rObj = asObj(rNode);
      if (!rObj) continue;
      const cells: string[] = [];
      for (const cNode of asArray(rObj.c)) {
        const cObj = asObj(cNode);
        if (!cObj) continue;
        const ref = typeof cObj["@_r"] === "string" ? cObj["@_r"] : "";
        const colIdx = ref ? colLettersToIndex(ref) : cells.length;
        const cType = cObj["@_t"];
        let val = "";
        if (cType === "s") {
          const sNum = Number(readTextValue(cObj.v));
          val = sharedStrings[sNum] ?? "";
        } else if (cType === "inlineStr") {
          const parts: string[] = [];
          collectNodeText(cObj.is, new Set(["t"]), parts);
          val = parts.join("");
        } else {
          val = readTextValue(cObj.v);
        }
        cells[colIdx] = val.trim();
      }
      if (cells.some((c) => c && c.length > 0)) {
        tableRows.push(cells.map((c) => c ?? ""));
      }
    }
    if (tableRows.length === 0) continue;

    const header = tableRows[0] ?? [];
    const windowSize = 40;
    const sheetLines = [`# Sheet: ${name}`, ...tableRows.map((r) => `| ${r.join(" | ")} |`)];
    const sheetSection = sheetLines.join("\n");
    const sheetStart = offset;
    sections.push(sheetSection);
    offset += sheetSection.length + 2;

    for (let rStart = 0; rStart < tableRows.length; rStart += windowSize) {
      const slice = tableRows.slice(rStart, rStart + windowSize);
      const chunkRows = rStart === 0 ? slice : [header, ...slice];
      const chunkText = [`Sheet: ${name}`, ...chunkRows.map((r) => r.join("\t"))].join("\n");
      preChunked.push({
        modality: "text",
        textContent: chunkText,
        locator: {
          sheet: name,
          row_start: rStart + 1,
          row_end: Math.min(tableRows.length, rStart + windowSize),
          heading_path: [name],
        },
        charStart: sheetStart,
        charEnd: sheetStart + sheetSection.length,
      });
    }
  }

  docProps.sheet_names = sheetNames;
  docProps.sheet_count = sheetNames.length;
  const bodyText = sections.join("\n\n");
  const stem = basename(relPath, extname(relPath)) || relPath;
  const title = typeof docProps.title === "string" && docProps.title ? docProps.title : stem;

  return {
    title,
    aliases: [],
    kind: "office",
    mime,
    ext: "xlsx",
    bodyText,
    pageCount: sheetNames.length,
    wordCount: countWords(bodyText),
    rawMetadata: { doc: docProps },
    formatMetadata: { doc: docProps },
    preChunked,
    warnings: [],
  };
}

function extractOdfMeta(files: Record<string, Uint8Array>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const meta = asObj(asObj(readXmlEntry(files, "meta.xml")?.["office:document-meta"])?.["office:meta"]);
  if (!meta) return out;
  const title = readTextValue(meta["dc:title"]).trim();
  const author = readTextValue(meta["dc:creator"]).trim();
  const subject = readTextValue(meta["dc:subject"]).trim();
  const desc = readTextValue(meta["dc:description"]).trim();
  const created = readTextValue(meta["meta:creation-date"]).trim();
  const modified = readTextValue(meta["dc:date"]).trim();
  if (title) out.title = title;
  if (author) out.author = author;
  if (subject) out.subject = subject;
  if (desc) out.description = desc;
  if (created) out.created = created;
  if (modified) out.modified = modified;
  return out;
}

export function extractOdfDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
  ext: "odt" | "ods" | "odp",
): ExtractedDocument {
  const files = safeUnzip(bytes);
  const docProps = extractOdfMeta(files);
  const content = asObj(
    asObj(readXmlEntry(files, "content.xml")?.["office:document-content"])?.["office:body"],
  );
  const sections: string[] = [];

  if (ext === "odt" && content) {
    const body = asObj(content["office:text"]);
    if (body) {
      const lines: string[] = [];
      for (const h of asArray(body["text:h"])) {
        const hObj = asObj(h);
        const level = Number(hObj?.["@_text:outline-level"] ?? 1);
        const text = readTextValue(h).trim();
        if (text) lines.push(`${"#".repeat(Math.min(6, Math.max(1, level)))} ${text}`);
      }
      const pTexts: string[] = [];
      collectNodeText(body, new Set(["text:p", "text:span"]), pTexts);
      if (pTexts.length > 0) lines.push(...pTexts.map((t) => t.trim()).filter(Boolean));
      sections.push(lines.join("\n\n"));
    }
  } else if (ext === "odp" && content) {
    const pres = asObj(content["office:presentation"]);
    const pages = asArray(pres?.["draw:page"]);
    pages.forEach((p, idx) => {
      const pObj = asObj(p);
      const name = typeof pObj?.["@_draw:name"] === "string" ? pObj["@_draw:name"] : `Slide ${idx + 1}`;
      const texts: string[] = [];
      collectNodeText(p, new Set(["text:p", "text:h", "text:span"]), texts);
      sections.push(`# ${name}\n\n${texts.join("\n").trim()}`);
    });
    docProps.slide_count = pages.length;
  } else if (ext === "ods" && content) {
    const sheet = asObj(content["office:spreadsheet"]);
    const tables = asArray(sheet?.["table:table"]);
    const sheetNames: string[] = [];
    for (const tbl of tables) {
      const tObj = asObj(tbl);
      if (!tObj) continue;
      const name = typeof tObj["@_table:name"] === "string" ? tObj["@_table:name"] : "Sheet";
      const rows = asArray(tObj["table:table-row"]);
      const rowLines: string[] = [];
      for (const row of rows) {
        const rObj = asObj(row);
        if (!rObj) continue;
        const cells: string[] = [];
        for (const cell of asArray(rObj["table:table-cell"])) {
          const cObj = asObj(cell);
          const repeatRaw = Number(cObj?.["@_table:number-columns-repeated"] ?? 1);
          const repeat = Number.isFinite(repeatRaw) ? Math.min(Math.max(1, repeatRaw), MAX_ODS_REPEAT_CAP) : 1;
          const texts: string[] = [];
          collectNodeText(cell, new Set(["text:p"]), texts);
          const val = texts.join(" ").trim();
          // Skip trailing empty repeated cell blowups (e.g. 16384 empty cells in LibreOffice Calc).
          if (!val && repeat > 16) continue;
          for (let r = 0; r < repeat; r++) cells.push(val);
        }
        if (cells.some((c) => c.length > 0)) {
          rowLines.push(`| ${cells.join(" | ")} |`);
        }
      }
      if (rowLines.length > 0) {
        sheetNames.push(String(name));
        sections.push(`# Sheet: ${String(name)}\n${rowLines.join("\n")}`);
      }
    }
    docProps.sheet_names = sheetNames;
    docProps.sheet_count = sheetNames.length;
  }

  const bodyText = sections.join("\n\n").trim();
  const stem = basename(relPath, extname(relPath)) || relPath;
  const title = typeof docProps.title === "string" && docProps.title ? docProps.title : stem;

  return {
    title,
    aliases: [],
    kind: "office",
    mime,
    ext,
    bodyText,
    pageCount: null,
    wordCount: countWords(bodyText),
    rawMetadata: { doc: docProps },
    formatMetadata: { doc: docProps },
    warnings: [],
  };
}

export function extractEpubDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
): ExtractedDocument {
  const files = safeUnzip(bytes);
  const warnings: string[] = [];
  const container = readXmlEntry(files, "META-INF/container.xml");
  const rootfiles = asObj(asObj(asObj(container?.container)?.rootfiles)?.rootfile);
  const opfPath = typeof rootfiles?.["@_full-path"] === "string" ? rootfiles["@_full-path"] : undefined;
  const stem = basename(relPath, extname(relPath)) || relPath;

  if (!opfPath || !files[opfPath]) {
    throw new Error("Invalid EPUB: missing OPF package file referenced in META-INF/container.xml.");
  }

  const opfDir = dirname(opfPath) === "." ? "" : dirname(opfPath);
  const pkg = asObj(readXmlEntry(files, opfPath)?.package);
  const metaNode = asObj(pkg?.metadata);

  const epubMeta: Record<string, unknown> = {};
  const title = readTextValue(asArray(metaNode?.["dc:title"])[0]).trim() || stem;
  const authors = asArray(metaNode?.["dc:creator"]).map((x) => readTextValue(x).trim()).filter(Boolean);
  const publisher = readTextValue(asArray(metaNode?.["dc:publisher"])[0]).trim();
  const identifier = readTextValue(asArray(metaNode?.["dc:identifier"])[0]).trim();
  const language = readTextValue(asArray(metaNode?.["dc:language"])[0]).trim();
  if (authors.length > 0) epubMeta.authors = authors;
  if (publisher) epubMeta.publisher = publisher;
  if (identifier) epubMeta.identifier = identifier;
  if (language) epubMeta.language = language;

  const manifestMap = new Map<string, { href: string; mediaType: string }>();
  for (const item of asArray(asObj(pkg?.manifest)?.item)) {
    const obj = asObj(item);
    const id = obj?.["@_id"];
    const href = obj?.["@_href"];
    const mediaType = obj?.["@_media-type"];
    if (typeof id === "string" && typeof href === "string") {
      manifestMap.set(id, {
        href: decodeURIComponent(href),
        mediaType: typeof mediaType === "string" ? mediaType : "",
      });
    }
  }

  const spineItems = asArray(asObj(pkg?.spine)?.itemref);
  const sections: string[] = [];
  const chapterTitles: string[] = [];
  const preChunked: RawExtractedChunk[] = [];
  let offset = 0;

  spineItems.forEach((ref, idx) => {
    const idref = asObj(ref)?.["@_idref"];
    if (typeof idref !== "string") return;
    const item = manifestMap.get(idref);
    if (!item || !item.mediaType.includes("html")) return;
    const fullKey = opfDir ? posix.join(opfDir, item.href) : item.href;
    const rawChapter = files[fullKey];
    if (!rawChapter) return;
    try {
      const html = utf8.decode(rawChapter);
      const { document } = parseHTML(html);
      const chTitle =
        document.querySelector("h1, h2, title")?.textContent?.trim() || `Chapter ${idx + 1}`;
      const md = turndown.turndown(document.body?.innerHTML ?? html).trim();
      if (!md) return;
      chapterTitles.push(chTitle);
      const start = offset;
      sections.push(md);
      offset += md.length + 2;
      preChunked.push({
        modality: "text",
        textContent: md,
        locator: {
          chapter: chTitle,
          chapter_index: idx + 1,
          heading_path: [title, chTitle],
        },
        charStart: start,
        charEnd: start + md.length,
      });
    } catch (err) {
      warnings.push(`Failed parsing EPUB chapter ${fullKey}: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  epubMeta.chapter_count = chapterTitles.length;
  epubMeta.chapter_titles = chapterTitles;
  const bodyText = sections.join("\n\n");

  return {
    title,
    aliases: [],
    kind: "ebook",
    mime,
    ext: "epub",
    bodyText,
    pageCount: chapterTitles.length,
    wordCount: countWords(bodyText),
    rawMetadata: { epub: epubMeta },
    formatMetadata: { epub: epubMeta },
    preChunked,
    warnings,
  };
}
