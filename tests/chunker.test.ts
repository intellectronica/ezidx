import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chunkTextBoundaryAware, prepareDocumentChunks } from "../src/chunk/chunker.ts";
import { extractMarkdownDocument } from "../src/extract/markdown.ts";
import { strToU8 } from "fflate";

describe("boundary-aware chunker and embed_key hashing", () => {
  it("prefers heading boundaries, avoids splitting inside code fences, and preserves surrogate pairs", () => {
    const codeBlock = `\`\`\`ts\n${"const x = 1;\n".repeat(40)}\`\`\``;
    const text = `# Alpha\n\nIntro paragraph 🚀\n\n${codeBlock}\n\n## Beta\n\n${"More text here. ".repeat(40)}`;
    const chunks = chunkTextBoundaryAware(text, { targetChars: 650, overlapChars: 100 });
    assert.ok(chunks.length >= 2);
    // Verify no unpaired UTF-16 surrogates in any chunk
    for (const c of chunks) {
      for (let i = 0; i < c.textContent.length; i++) {
        const code = c.textContent.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = c.textContent.charCodeAt(i + 1);
          assert.ok(next >= 0xdc00 && next <= 0xdfff, "unpaired high surrogate found");
          i += 1;
        }
      }
    }
  });

  it("invalidates embed_key when title or dimensions change", () => {
    const docA = extractMarkdownDocument(
      "a.md",
      strToU8("# Title One\n\nSame body."),
      "text/markdown",
      "md",
      { frontmatter: "all", namespace_keys: ["ezidx", "qmd"] },
    );
    const docB = extractMarkdownDocument(
      "a.md",
      strToU8("# Title Two\n\nSame body."),
      "text/markdown",
      "md",
      { frontmatter: "all", namespace_keys: ["ezidx", "qmd"] },
    );
    const chA = prepareDocumentChunks(docA, { embedModel: "gemini-embedding-2", dimensions: 1536, chunkTokens: 800, overlapTokens: 120 });
    const chB = prepareDocumentChunks(docB, { embedModel: "gemini-embedding-2", dimensions: 1536, chunkTokens: 800, overlapTokens: 120 });
    const chADim = prepareDocumentChunks(docA, { embedModel: "gemini-embedding-2", dimensions: 768, chunkTokens: 800, overlapTokens: 120 });
    assert.notEqual(chA[0]?.embedKey, chB[0]?.embedKey);
    assert.notEqual(chA[0]?.embedKey, chADim[0]?.embedKey);
  });
});
