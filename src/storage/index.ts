import type { EzidxConfig } from "../config/schema.ts";
import { getCorpusId, resolveEnvSecret } from "../config/loader.ts";
import { LocalSqliteAdapter } from "./local-sqlite.ts";
import { TursoHttpAdapter } from "./turso-http.ts";
import { SCHEMA_VERSION } from "./schema.ts";
import type { IndexFingerprint, StorageAdapter } from "./types.ts";

export {
  decodeF16LE,
  decodeF32LE,
  dotProductF16,
  dotProductF32,
  encodeF16LE,
  encodeF32LE,
  float32ToHalfBits,
  getFloat16Lut,
  l2Normalize,
  vectorToJsonArray,
} from "./f16.ts";
export {
  LocalSqliteAdapter,
  openRawSqlite,
  type RawSqliteDatabase,
} from "./local-sqlite.ts";
export {
  fromHranaValue,
  inferTursoDialect,
  normalizeTursoEndpoint,
  toHranaArg,
  TursoHttpAdapter,
  type TursoDialect,
  type TursoHttpOptions,
} from "./turso-http.ts";
export {
  acquireIndexingLock,
  CacheDb,
  type LockHandle,
  type RerankCacheEntry,
  type SyncStateRow,
  type UsageRollup,
  type UsageSummary,
} from "./cache-db.ts";
export {
  buildCorpusSchemaStatements,
  CACHE_SCHEMA_STATEMENTS,
  SCHEMA_VERSION,
} from "./schema.ts";
export type {
  IndexFingerprint,
  LexicalHit,
  LexicalSearchOptions,
  RunResult,
  SqlStatement,
  SqlValue,
  StorageAdapter,
  VectorHit,
  VectorSearchOptions,
} from "./types.ts";

export interface ResolvedTursoAuthToken {
  readonly token: string;
  readonly source: string;
}

const ENV_REF_RE = /^\$\{([A-Z_][A-Z0-9_]*)\}$|^\$([A-Z_][A-Z0-9_]*)$/;

export function resolveTursoAuthTokenWithSource(
  config: EzidxConfig,
): ResolvedTursoAuthToken | undefined {
  const configured = config.database.auth_token?.trim();
  if (configured && configured.length > 0) {
    const match = ENV_REF_RE.exec(configured);
    if (match) {
      const varName = match[1] ?? match[2]!;
      const value = process.env[varName]?.trim();
      return value && value.length > 0
        ? { token: value, source: `env ${varName} (via database.auth_token)` }
        : undefined;
    }
    return { token: configured, source: "config.yaml (database.auth_token)" };
  }

  const envName = config.database.auth_token_env ?? "TURSO_AUTH_TOKEN";
  const value = resolveEnvSecret(envName);
  return value ? { token: value, source: `env ${envName}` } : undefined;
}

export function resolveTursoAuthToken(config: EzidxConfig): string | undefined {
  return resolveTursoAuthTokenWithSource(config)?.token;
}

export function getIndexFingerprint(config: EzidxConfig): IndexFingerprint {
  return {
    schemaVersion: SCHEMA_VERSION,
    embedModel: config.gemini.embedding.model,
    embedDims: config.gemini.embedding.dimensions,
    vectorDtype: config.gemini.embedding.dtype,
  };
}

export async function openStorage(
  config: EzidxConfig,
  options: {
    readOnly?: boolean | undefined;
    enableVectorCache?: boolean | undefined;
    initSchema?: boolean | undefined;
  } = {},
): Promise<StorageAdapter> {
  const readOnly = Boolean(options.readOnly || config.database.read_only);
  const fingerprint = getIndexFingerprint(config);
  let adapter: StorageAdapter;
  if (config.database.url) {
    const authToken = resolveTursoAuthToken(config);
    adapter = new TursoHttpAdapter({
      url: config.database.url,
      authToken,
      readOnly,
      timeoutMs: config.gemini.timeout_ms,
      corpusId: getCorpusId(config),
    });
  } else {
    adapter = await LocalSqliteAdapter.open(config.database.path, {
      readOnly,
      enableVectorCache: options.enableVectorCache,
    });
  }
  if (options.initSchema && !readOnly) {
    await adapter.initSchema(fingerprint);
  }
  return adapter;
}
