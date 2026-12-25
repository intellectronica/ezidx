# gsi — Gemini Search Index

Pure-TypeScript command-line utility and local MCP server for hybrid semantic, BM25, and metadata search powered by Gemini models:

- **`gemini-embedding-2`** (`v1`): unified multimodal embeddings (text, PDFs, and images; 1536d `F16_BLOB` by default, auto L2-normalized)
- **`gemini-decision-2`** (`v1beta`): single-pass inverted-polarity reranking (`$0.10/1M` input tokens, **0 output tokens**)
- **`gemini-helium`** (`v1`, sparingly): bare-query expansion (`query_expansion: auto`, skipped on strong BM25 hits, ≤2-token queries, structured queries, and MCP) and optional opt-in OCR/captioning

Runs natively on **Node.js 22.18+ (26 recommended)** and **Bun 1.5+** with **zero native runtime binaries** and **zero external CLI tools**. Stores your index in either a **local SQLite file** (`bun:sqlite` / `node:sqlite`) or **remote hosted Turso** (zero-dependency Hrana v2 `/v2/pipeline` HTTP).

---

## Quick Start

```bash
export GEMINI_API_KEY="your-paid-tier-gemini-api-key"

# 1. Create starter config (~/.config/gsi/config.yaml)
gsi init

# 2. Register a collection
gsi collection add ~/notes --name notes

# 3. Scan, extract, sync FTS5, and embed pending chunks
gsi index

# 4. Search
gsi search "exact keyword" -f type=note
gsi vsearch "semantic concept"
gsi vsearch --image diagram.png
gsi query "why do distributed locks fail" --explain
gsi similar "#a1b2c3"
```

---

## Single YAML Configuration (`~/.config/gsi/config.yaml`)

Override via `--config <path>` or `$GSI_CONFIG`. A minimal config requires only `collections:`:

```yaml
gemini:
  api_key_env: GEMINI_API_KEY         # Env var name (falls back to GOOGLE_API_KEY)
  # Or set api_key directly (hardcoded key or ${ENV_VAR} / $ENV_VAR reference):
  # api_key: "${GEMINI_API_KEY}"

collections:
  notes:
    path: ~/repos/obsidian/intellectronica
  papers:
    path: ~/Documents/papers
```

To use **remote hosted Turso** instead of a local SQLite file (use `turso://` for new TursoDB databases, which automatically default to `dtype: f32`, or `libsql://` for legacy libSQL databases):

```yaml
database:
  url: turso://your-db.turso.io
  auth_token_env: TURSO_AUTH_TOKEN   # Env var name (or use auth_token below)
  # Or set auth_token directly (hardcoded token or ${ENV_VAR} / $ENV_VAR reference):
  # auth_token: "${TURSO_AUTH_TOKEN}"
  read_only: false                   # set true on secondary reader machines

collections:
  notes:
    path: ~/notes
```

> **Security & Privacy:** `gemini.api_key` and `database.auth_token` accept either a literal secret or an env-var reference (`"${VAR}"` / `"$VAR"`); avoid committing YAML configs that contain hardcoded keys or tokens. `gsi` continues to reject literal `AIza...` keys or JWT tokens in `*_env` fields. Use a **Paid Tier** Gemini API key for private notes and documents, as Free Tier inputs may be used by Google to improve its products.

---

## Supported Formats (Pure TypeScript, Zero External Binaries)

- **Markdown & MDX:** YAML/TOML frontmatter, Obsidian `aliases`, inline `#tags`, `[[wikilinks]]`, `qmd.metadata` compatibility
- **Text, code & data:** `.txt`, `.log`, `.rst`, `.org`, `.adoc`, `.json`, `.jsonl`, `.yaml`, `.toml`, `.csv`, `.tsv`, `.xml`, and common source files (`code: true`)
- **PDF (`pdf_mode: text_first`):** digital text pages extracted locally via `unpdf`; image-based/scanned pages split in memory into 1-page sub-PDFs via `@cantoo/pdf-lib` and embedded natively with `gemini-embedding-2`
- **Images:** `.png`, `.jpg`, `.jpeg` natively embedded via `gemini-embedding-2` + EXIF/IPTC/XMP/`PNG tEXt` metadata via `exifreader` and `image-size`
- **HTML:** clean article Markdown + OpenGraph/metadata via `defuddle`, `linkedom`, and `turndown`
- **Office, e-books & more:** `.docx`, `.pptx`, `.xlsx`, `.odt`, `.ods`, `.odp`, `.epub` (shared `fflate` + `fast-xml-parser` with zip-bomb and ODS repeated-cell guards), `.svg`, `.ipynb`, `.eml`, `.rtf`

---

## Metadata Filtering & Discovery

```bash
# Discover keys, types, coverage & ranges before filtering
gsi metadata notes
gsi metadata notes --match key=tags -f now=true

# CLI shorthand (-f, repeatable, ANDed)
gsi search "architecture" -f ext=md,pdf -f modified>=2026-01-01 -f '!draft'
gsi search "" -f projects~=Factory -f tags+=typescript,mcp

# Full recursive qmd-compatible JSON AST
gsi query "deployment" --filter '{"operator":"and","operands":[{"field":"ext","operator":"in","value":["md","pdf"]}]}'
```

---

## Local MCP Server (`stdio`)

`gsi mcp` exposes a strictly read-only MCP v2 server (built on `@modelcontextprotocol/server`, compatible with both MCP `2026-07-28` and `2025` clients) with 7 tools (`query`, `search`, `vsearch` incl. `similarTo`, `get`, `multi_get`, `metadata`, `status`) and the `gsi://{collection}/{+path}` resource template.

```json
{
  "mcpServers": {
    "gsi": {
      "command": "gsi",
      "args": ["mcp"],
      "env": {
        "GEMINI_API_KEY": "${GEMINI_API_KEY}"
      }
    }
  }
}
```

---

## Development

```bash
npm install
npm run typecheck
npm run lint
npm run build
npm run test:node   # Node.js 26+ (tests node:sqlite)
npm run test:bun    # Bun 1.5+ (tests bun:sqlite)
npm pack --dry-run
```

## Licence

MIT
