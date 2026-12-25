import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { strToU8, zipSync } from "fflate";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import { extractFile } from "../src/extract/index.ts";
import { EzidxConfigSchema } from "../src/config/schema.ts";

const defaults = EzidxConfigSchema.parse({});
const baseOpts = {
  formats: { ...defaults.indexing.formats, code: true },
  metadata: defaults.indexing.metadata,
  pdfMode: "text_first" as const,
  maxChunkChars: 3200,
  overlapChars: 480,
};

function makeMinimalPng(): Uint8Array {
  // Valid 1x1 PNG with a tEXt chunk (Title = Tiny Test Pixel)
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
    return out;
  };
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  const textPayload = new TextEncoder().encode("Title\0Tiny Test Pixel");
  // Valid zlib-compressed single RGB pixel (filter 0 + 255,0,0)
  const idat = new Uint8Array([0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0xc9, 0xfe, 0x92, 0xef]);
  const parts = [sig, chunk("IHDR", ihdr), chunk("tEXt", textPayload), chunk("IDAT", idat), chunk("IEND", new Uint8Array())];
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const res = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    res.set(p, off);
    off += p.length;
  }
  return res;
}

describe("multimodal pure-TS extractors", () => {
  it("extracts Obsidian Markdown with YAML wikilinks, aliases, inline tags, and qmd.metadata", async () => {
    const md = `---
Type: note
Date: 2026-12-25T09:30:00
Now: true
Up: [[Master Project]]
aliases:
  - Search Spec
Tags:
  - planning
qmd:
  metadata:
    priority: 5
---

# Easy Index Spec

Discussing [[Factory Supplies|FS]] and #typescript #architecture #ff00aa.

\`\`\`md
#notatag
\`\`\`
`;
    const doc = await extractFile("spec.md", strToU8(md), baseOpts);
    assert.ok(doc);
    assert.equal(doc.title, "Easy Index Spec");
    assert.deepEqual(doc.aliases, ["Search Spec"]);
    assert.equal(doc.frontmatter?.Up, "Master Project");
    assert.equal(doc.frontmatter?.priority, 5);
    const tags = doc.frontmatter?.tags;
    assert.ok(Array.isArray(tags));
    assert.ok((tags as string[]).includes("typescript"));
    assert.ok(!(tags as string[]).includes("notatag"));
    assert.ok(!(tags as string[]).includes("ff00aa"));
    assert.ok(doc.ftsBodyText?.includes("Factory Supplies FS"));
  });

  it("tolerates malformed YAML frontmatter without failing ingestion", async () => {
    const md = "---\ntitle: Broken: YAML: Value\n---\n\nBody text survives.\n";
    const doc = await extractFile("broken.md", strToU8(md), baseOpts);
    assert.ok(doc);
    assert.ok(doc.warnings.length >= 1);
    assert.ok(doc.bodyText.includes("Body text survives."));
  });

  it("extracts text-first PDFs and splits image-based pages into 1-page visual sub-PDFs", async () => {
    const pdf = await PDFDocument.create();
    pdf.setTitle("Mixed Test PDF");
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const p1 = pdf.addPage([600, 800]);
    p1.drawText(
      "This first page contains plenty of clean digital text so text_first mode extracts it locally without sending visual bytes to the embedding endpoint. ".repeat(
        2,
      ),
      { x: 40, y: 700, size: 11, font, maxWidth: 500 },
    );
    // Page 2 has no text layer (image-based/scanned simulation)
    const p2 = pdf.addPage([600, 800]);
    p2.drawRectangle({ x: 50, y: 50, width: 200, height: 100 });
    const pdfBytes = await pdf.save();

    const doc = await extractFile("mixed.pdf", pdfBytes, baseOpts);
    assert.ok(doc);
    assert.equal(doc.pageCount, 2);
    assert.equal(doc.title, "Mixed Test PDF");
    assert.ok(doc.preChunked);
    const textPage = doc.preChunked.find((c) => c.locator.page_start === 1);
    const visualPage = doc.preChunked.find((c) => c.locator.page_start === 2);
    assert.equal(textPage?.modality, "text");
    assert.equal(visualPage?.modality, "pdf_page");
    assert.ok(visualPage?.inlineMedia?.bytes.byteLength && visualPage.inlineMedia.bytes.byteLength > 0);
  });

  it("extracts PNG dimensions and tEXt metadata with native image chunk", async () => {
    const png = makeMinimalPng();
    const doc = await extractFile("tiny-diagram.png", png, baseOpts);
    assert.ok(doc);
    assert.equal(doc.kind, "image");
    assert.equal(doc.title, "Tiny Test Pixel");
    assert.equal(doc.formatMetadata.img?.width, 1);
    assert.equal(doc.formatMetadata.img?.height, 1);
    assert.equal(doc.preChunked?.[0]?.modality, "image");
  });

  it("extracts HTML, CSV, SVG, IPYNB, EML, RTF, DOCX, PPTX, XLSX, ODF, and EPUB in pure TS", async () => {
    // HTML
    const html = "<html><head><title>Web Note</title></head><body><article><h1>Web Note</h1><p>Clean markdown extracted by Defuddle from an HTML page with meaningful prose.</p></article></body></html>";
    const hDoc = await extractFile("page.html", strToU8(html), baseOpts);
    assert.equal(hDoc?.title, "Web Note");
    assert.ok(hDoc?.bodyText.includes("Defuddle"));

    // CSV
    const csv = "name,score\nalpha,95\nbeta,88\n";
    const cDoc = await extractFile("data.csv", strToU8(csv), baseOpts);
    assert.equal(cDoc?.formatMetadata.data?.row_count, 2);

    // SVG
    const svg = '<svg width="100" height="50" viewBox="0 0 100 50"><title>Arch</title><text>Gateway</text></svg>';
    const sDoc = await extractFile("arch.svg", strToU8(svg), baseOpts);
    assert.equal(sDoc?.title, "Arch");
    assert.ok(sDoc?.bodyText.includes("Gateway"));

    // IPYNB
    const ipynb = JSON.stringify({
      metadata: { kernelspec: { language: "python", display_name: "Python 3" } },
      cells: [
        { cell_type: "markdown", source: "# Notebook Title\nIntro" },
        { cell_type: "code", source: "print(42)", outputs: [{ output_type: "stream", text: "42\n" }] },
      ],
    });
    const nDoc = await extractFile("nb.ipynb", strToU8(ipynb), baseOpts);
    assert.equal(nDoc?.title, "Notebook Title");
    assert.ok(nDoc?.bodyText.includes("print(42)"));

    // EML
    const eml = "From: Alice <alice@example.com>\r\nTo: Bob <bob@example.com>\r\nSubject: Status Update\r\nDate: Fri, 25 Dec 2026 09:00:00 +0100\r\n\r\nEverything is green.\r\n";
    const eDoc = await extractFile("msg.eml", strToU8(eml), baseOpts);
    assert.equal(eDoc?.title, "Status Update");
    assert.ok(eDoc?.bodyText.includes("Everything is green."));

    // RTF
    const rtf = "{\\rtf1\\ansi{\\info{\\title RTF Title}}Hello\\par World!}";
    const rDoc = await extractFile("doc.rtf", strToU8(rtf), baseOpts);
    assert.equal(rDoc?.title, "RTF Title");
    assert.ok(rDoc?.bodyText.includes("Hello"));

    // DOCX
    const docx = zipSync({
      "docProps/core.xml": strToU8('<cp:coreProperties><dc:title>Word Doc</dc:title><dc:creator>Eleanor</dc:creator></cp:coreProperties>'),
      "word/document.xml": strToU8('<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Intro</w:t></w:r></w:p><w:p><w:r><w:t>Paragraph body</w:t></w:r></w:p></w:body></w:document>'),
    });
    const dDoc = await extractFile("report.docx", docx, baseOpts);
    assert.equal(dDoc?.title, "Word Doc");
    assert.ok(dDoc?.bodyText.includes("# Intro"));

    // PPTX
    const pptx = zipSync({
      "ppt/slides/slide1.xml": strToU8("<p:sld><a:t>Architecture</a:t><a:t>Bullet one</a:t></p:sld>"),
      "ppt/notesSlides/notesSlide1.xml": strToU8("<p:notes><a:t>Speaker note detail</a:t></p:notes>"),
    });
    const pDoc = await extractFile("deck.pptx", pptx, baseOpts);
    assert.equal(pDoc?.pageCount, 1);
    assert.ok(pDoc?.bodyText.includes("Speaker note detail"));

    // XLSX
    const xlsx = zipSync({
      "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="Metrics" r:id="rId1"/></sheets></workbook>'),
      "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
      "xl/sharedStrings.xml": strToU8("<sst><si><t>Metric</t></si><si><t>Recall</t></si></sst>"),
      "xl/worksheets/sheet1.xml": strToU8('<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c></row><row><c r="A2" t="s"><v>1</v></c><c r="B2"><v>0.95</v></c></row></sheetData></worksheet>'),
    });
    const xDoc = await extractFile("metrics.xlsx", xlsx, baseOpts);
    assert.ok(xDoc?.bodyText.includes("Recall"));
    assert.ok(xDoc?.bodyText.includes("0.95"));

    // ODT
    const odt = zipSync({
      "meta.xml": strToU8('<office:document-meta><office:meta><dc:title>OpenDoc</dc:title></office:meta></office:document-meta>'),
      "content.xml": strToU8('<office:document-content><office:body><office:text><text:h text:outline-level="1">Title</text:h><text:p>ODT body text</text:p></office:text></office:body></office:document-content>'),
    });
    const oDoc = await extractFile("sample.odt", odt, baseOpts);
    assert.equal(oDoc?.title, "OpenDoc");
    assert.ok(oDoc?.bodyText.includes("ODT body text"));

    // EPUB
    const epub = zipSync({
      "META-INF/container.xml": strToU8('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'),
      "OEBPS/content.opf": strToU8('<package><metadata><dc:title>Test Book</dc:title><dc:creator>Author A</dc:creator></metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>'),
      "OEBPS/ch1.xhtml": strToU8("<html><body><h1>Chapter One</h1><p>Once upon a test.</p></body></html>"),
    });
    const epDoc = await extractFile("book.epub", epub, baseOpts);
    assert.equal(epDoc?.title, "Test Book");
    assert.ok(epDoc?.bodyText.includes("Once upon a test."));
  });

  it("rejects zip path traversal entries", async () => {
    const evil = zipSync({
      "../evil.xml": strToU8("<bad/>"),
    });
    await assert.rejects(() => extractFile("evil.docx", evil, baseOpts), /Unsafe ZIP entry path/);
  });
});
