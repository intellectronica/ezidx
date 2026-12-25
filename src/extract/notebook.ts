import { basename, extname } from "node:path";
import { countWords } from "./mime.ts";
import type { ExtractedDocument } from "./types.ts";

interface NotebookCell {
  cell_type?: string;
  source?: string | string[];
  outputs?: Array<{
    output_type?: string;
    text?: string | string[];
    data?: Record<string, string | string[]>;
    ename?: string;
    evalue?: string;
  }>;
}

interface NotebookJson {
  cells?: NotebookCell[];
  metadata?: {
    kernelspec?: { name?: string; display_name?: string; language?: string };
    language_info?: { name?: string; version?: string };
  };
}

function joinLines(input: string | string[] | undefined): string {
  if (typeof input === "string") return input;
  if (Array.isArray(input)) return input.join("");
  return "";
}

export function extractNotebookDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
): ExtractedDocument {
  const warnings: string[] = [];
  const raw = new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/^\uFEFF/, "");
  const stem = basename(relPath, extname(relPath)) || relPath;
  let nb: NotebookJson = {};
  try {
    nb = JSON.parse(raw) as NotebookJson;
  } catch (err) {
    warnings.push(`Invalid notebook JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  const cells = Array.isArray(nb.cells) ? nb.cells : [];
  const lang = nb.metadata?.kernelspec?.language ?? nb.metadata?.language_info?.name ?? "";
  let title = stem;
  let codeCount = 0;
  let mdCount = 0;
  const parts: string[] = [];

  for (const cell of cells) {
    const src = joinLines(cell.source).trim();
    if (!src) continue;
    if (cell.cell_type === "markdown") {
      mdCount += 1;
      if (title === stem) {
        const h1 = /^#\s+(.+)$/m.exec(src);
        if (h1?.[1]) title = h1[1].trim();
      }
      parts.push(src);
    } else if (cell.cell_type === "code") {
      codeCount += 1;
      parts.push(`\`\`\`${lang}\n${src}\n\`\`\``);
      const outputs = Array.isArray(cell.outputs) ? cell.outputs : [];
      for (const out of outputs) {
        if (out.text) {
          const txt = joinLines(out.text).trim().slice(0, 1000);
          if (txt) parts.push(`Output:\n${txt}`);
        } else if (out.data?.["text/plain"]) {
          const txt = joinLines(out.data["text/plain"]).trim().slice(0, 1000);
          if (txt) parts.push(`Output:\n${txt}`);
        } else if (out.ename || out.evalue) {
          parts.push(`Error: ${out.ename ?? ""} ${out.evalue ?? ""}`.trim());
        } else if (out.data?.["image/png"]) {
          parts.push("[image output]");
        }
      }
    }
  }

  const nbMeta: Record<string, unknown> = {
    cell_count: cells.length,
    code_cell_count: codeCount,
    markdown_cell_count: mdCount,
  };
  if (nb.metadata?.kernelspec?.display_name) nbMeta.kernel = nb.metadata.kernelspec.display_name;
  if (lang) nbMeta.language = lang;
  if (nb.metadata?.language_info?.version) nbMeta.language_version = nb.metadata.language_info.version;

  const bodyText = parts.join("\n\n").trim();
  return {
    title,
    aliases: [],
    kind: "notebook",
    mime,
    ext: "ipynb",
    bodyText,
    pageCount: null,
    wordCount: countWords(bodyText),
    rawMetadata: { nb: nbMeta },
    formatMetadata: { nb: nbMeta },
    warnings,
  };
}
