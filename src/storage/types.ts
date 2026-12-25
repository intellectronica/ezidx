export type SqlValue = string | number | bigint | Uint8Array | null;

export interface SqlStatement {
  sql: string;
  params?: readonly SqlValue[] | undefined;
}

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface LexicalSearchOptions {
  collections?: readonly string[] | undefined;
  filterDocIdsSql?: string | undefined;
  filterDocIdsParams?: readonly SqlValue[] | undefined;
  limit: number;
}

export interface LexicalHit {
  docId: number;
  collection: string;
  path: string;
  docid: string;
  title: string;
  ext: string;
  mime: string;
  kind: string;
  size: number;
  modifiedAt: string;
  rawBm25: number;
  score: number;
}

export interface VectorSearchOptions {
  collections?: readonly string[] | undefined;
  filterDocIdsSql?: string | undefined;
  filterDocIdsParams?: readonly SqlValue[] | undefined;
  limit: number;
  maxChunksPerDoc?: number | undefined;
  dtype: "f16" | "f32";
  dimensions: number;
}

export interface VectorHit {
  chunkId: number;
  docId: number;
  seq: number;
  embedKey: string;
  modality: string;
  locatorJson: string;
  charStart: number;
  charEnd: number;
  textContent: string;
  collection: string;
  path: string;
  docid: string;
  title: string;
  ext: string;
  mime: string;
  kind: string;
  size: number;
  modifiedAt: string;
  similarity: number;
}

export interface StorageAdapter {
  readonly driver: "sqlite" | "turso-http";
  readonly readOnly: boolean;
  initSchema(meta: IndexFingerprint): Promise<void>;
  verifyOrInitFingerprint(meta: IndexFingerprint): Promise<void>;
  query<T extends Record<string, unknown>>(sql: string, params?: readonly SqlValue[]): Promise<T[]>;
  execute(sql: string, params?: readonly SqlValue[]): Promise<RunResult>;
  batch(stmts: readonly SqlStatement[]): Promise<RunResult[]>;
  searchLexical(ftsQuery: string, opts: LexicalSearchOptions): Promise<LexicalHit[]>;
  searchVector(queryVecF32: Float32Array, opts: VectorSearchOptions): Promise<VectorHit[]>;
  getDataVersion(): Promise<number>;
  close(): Promise<void>;
}

export interface IndexFingerprint {
  schemaVersion: string;
  embedModel: string;
  embedDims: number;
  vectorDtype: "f16" | "f32";
}
