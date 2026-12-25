import type { IndexFingerprint } from "./types.ts";

export const SCHEMA_VERSION = "1";

export function buildCorpusSchemaStatements(
  meta: IndexFingerprint,
  dialect: "sqlite" | "turso" | "libsql" | "tursodb",
): string[] {
  const isLibsql = dialect === "libsql" || dialect === "turso";
  const isTursoDb = dialect === "tursodb";
  const vecColumnDef = isLibsql
    ? meta.vectorDtype === "f16"
      ? `F16_BLOB(${meta.embedDims})`
      : `F32_BLOB(${meta.embedDims})`
    : "BLOB";

  const ftsTableStmt = isTursoDb
    ? `CREATE TABLE IF NOT EXISTS documents_fts (
      rowid    INTEGER PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      filepath TEXT NOT NULL,
      title    TEXT NOT NULL,
      aliases  TEXT NOT NULL,
      body     TEXT NOT NULL
    )`
    : `CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
      filepath, title, aliases, body,
      tokenize='porter unicode61'
    )`;

  const stmts = [
    `CREATE TABLE IF NOT EXISTS index_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS content (
      text_hash  TEXT PRIMARY KEY,
      text_body  TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS documents (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      collection    TEXT    NOT NULL,
      path          TEXT    NOT NULL,
      docid         TEXT    NOT NULL,
      title         TEXT    NOT NULL,
      aliases       TEXT    NOT NULL DEFAULT '',
      ext           TEXT    NOT NULL,
      mime          TEXT    NOT NULL,
      kind          TEXT    NOT NULL,
      size          INTEGER NOT NULL,
      page_count    INTEGER,
      word_count    INTEGER,
      created_at    TEXT,
      modified_at   TEXT    NOT NULL,
      content_hash  TEXT    NOT NULL,
      text_hash     TEXT    NOT NULL REFERENCES content(text_hash),
      metadata_json TEXT    NOT NULL DEFAULT '{}',
      active        INTEGER NOT NULL DEFAULT 1,
      indexed_at    TEXT    NOT NULL,
      UNIQUE(collection, path)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_docs_col_active ON documents(collection, active)`,
    `CREATE INDEX IF NOT EXISTS idx_docs_docid      ON documents(docid, active)`,
    `CREATE INDEX IF NOT EXISTS idx_docs_modified   ON documents(modified_at)`,
    ftsTableStmt,
    `CREATE TABLE IF NOT EXISTS chunks (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id       INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      seq          INTEGER NOT NULL,
      embed_key    TEXT    NOT NULL,
      modality     TEXT    NOT NULL,
      locator_json TEXT    NOT NULL,
      char_start   INTEGER NOT NULL DEFAULT 0,
      char_end     INTEGER NOT NULL DEFAULT 0,
      text_content TEXT    NOT NULL DEFAULT '',
      UNIQUE(doc_id, seq)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_chunks_doc       ON chunks(doc_id)`,
    `CREATE INDEX IF NOT EXISTS idx_chunks_embed_key ON chunks(embed_key)`,
    `CREATE TABLE IF NOT EXISTS chunk_embeddings (
      chunk_id  INTEGER PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
      embed_key TEXT    NOT NULL,
      embedding ${vecColumnDef} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_emb_key ON chunk_embeddings(embed_key)`,
    `CREATE TABLE IF NOT EXISTS document_metadata (
      doc_id     INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      key        TEXT    NOT NULL,
      value_type TEXT    NOT NULL CHECK (value_type IN ('string', 'number', 'boolean', 'date')),
      val_text   TEXT,
      val_num    REAL,
      val_bool   INTEGER,
      is_array   INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_meta_text ON document_metadata(key, value_type, val_text, doc_id) WHERE val_text IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_meta_num  ON document_metadata(key, value_type, val_num, doc_id)  WHERE val_num  IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_meta_bool ON document_metadata(key, value_type, val_bool, doc_id) WHERE val_bool IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_meta_key  ON document_metadata(key, value_type, doc_id)`,
    `CREATE INDEX IF NOT EXISTS idx_meta_doc  ON document_metadata(doc_id)`,
  ];

  if (isLibsql) {
    stmts.push(
      `CREATE INDEX IF NOT EXISTS idx_chunk_vec ON chunk_embeddings(libsql_vector_idx(embedding, 'metric=cosine'))`,
    );
  }

  return stmts;
}

export const CACHE_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS file_sync_state (
    collection   TEXT    NOT NULL,
    rel_path     TEXT    NOT NULL,
    mtime_ms     REAL    NOT NULL,
    size         INTEGER NOT NULL,
    content_hash TEXT    NOT NULL,
    doc_id       INTEGER,
    PRIMARY KEY (collection, rel_path)
  )`,
  `CREATE TABLE IF NOT EXISTS rerank_cache (
    model        TEXT    NOT NULL,
    query_hash   TEXT    NOT NULL,
    embed_key    TEXT    NOT NULL,
    rubric_hash  TEXT    NOT NULL,
    score        REAL    NOT NULL,
    confidence   REAL,
    raw_json     TEXT,
    created_at   INTEGER NOT NULL,
    last_hit_at  INTEGER NOT NULL,
    PRIMARY KEY (model, query_hash, embed_key, rubric_hash)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_rerank_cache_hit ON rerank_cache(last_hit_at)`,
  `CREATE TABLE IF NOT EXISTS expansion_cache (
    model       TEXT    NOT NULL,
    query_hash  TEXT    NOT NULL,
    result_json TEXT    NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (model, query_hash)
  )`,
  `CREATE TABLE IF NOT EXISTS enrichment_cache (
    model          TEXT    NOT NULL,
    content_hash   TEXT    NOT NULL,
    page_range     TEXT    NOT NULL,
    kind           TEXT    NOT NULL,
    extracted_text TEXT    NOT NULL,
    created_at     INTEGER NOT NULL,
    PRIMARY KEY (model, content_hash, page_range, kind)
  )`,
  `CREATE TABLE IF NOT EXISTS api_usage_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ts            INTEGER NOT NULL,
    command       TEXT    NOT NULL,
    model         TEXT    NOT NULL,
    operation     TEXT    NOT NULL,
    input_tokens  INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    estimated_usd REAL    NOT NULL,
    latency_ms    INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_ts ON api_usage_log(ts)`,
];
