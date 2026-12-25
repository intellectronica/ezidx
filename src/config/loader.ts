import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { EzidxConfigSchema, type EzidxConfig } from "./schema.ts";
import { expandHome, getDefaultDbPath, resolveConfigPath, resolveLocalPath } from "./paths.ts";

export interface LoadedConfig {
  config: EzidxConfig;
  configPath: string;
  exists: boolean;
  warnings: string[];
  corpusId: string;
}

const KNOWN_TOP_KEYS = new Set([
  "database",
  "gemini",
  "indexing",
  "search",
  "collections",
  "mcp",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function getCorpusId(config: EzidxConfig): string {
  if (config.database.url) {
    return `turso:${config.database.url.replace(/\/+$/, "")}`;
  }
  return `sqlite:${resolveLocalPath(config.database.path)}`;
}

export function parseConfigObject(raw: unknown, configDir?: string): { config: EzidxConfig; warnings: string[] } {
  const warnings: string[] = [];
  if (raw !== null && raw !== undefined && !isPlainObject(raw)) {
    throw new Error("Configuration root must be a YAML mapping (object).");
  }
  const input = isPlainObject(raw) ? raw : {};
  const rawDb = isPlainObject(input.database) ? input.database : undefined;
  const rawUrl = typeof rawDb?.url === "string" ? rawDb.url.trim() : undefined;
  const rawGemini = isPlainObject(input.gemini) ? input.gemini : undefined;
  const rawEmbedding = isPlainObject(rawGemini?.embedding) ? rawGemini.embedding : undefined;
  const rawDtype = rawEmbedding?.dtype;

  for (const key of Object.keys(input)) {
    if (!KNOWN_TOP_KEYS.has(key)) {
      warnings.push(`Unknown top-level config key "${key}" (ignored).`);
    }
  }
  const parsed = EzidxConfigSchema.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid ezidx configuration:\n${details}`);
  }
  const config = parsed.data;
  if (rawUrl?.startsWith("turso://")) {
    if (rawDtype === "f16") {
      throw new Error(
        'Invalid ezidx configuration:\n  - gemini.embedding.dtype: TursoDB (turso://) requires embedding.dtype "f32" for native vector_distance_cos support.',
      );
    }
    if (rawDtype === undefined) {
      config.gemini.embedding.dtype = "f32";
    }
  }
  config.database.path = config.database.path
    ? resolveLocalPath(config.database.path, configDir)
    : getDefaultDbPath();
  for (const col of Object.values(config.collections)) {
    col.path = resolveLocalPath(col.path, configDir);
  }
  return { config, warnings };
}

export function loadConfig(explicitPath?: string): LoadedConfig {
  const configPath = resolveConfigPath(explicitPath);
  if (!existsSync(configPath)) {
    const { config, warnings } = parseConfigObject({});
    return {
      config,
      configPath,
      exists: false,
      warnings,
      corpusId: getCorpusId(config),
    };
  }
  const text = readFileSync(configPath, "utf8");
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse YAML config at ${configPath}: ${msg}`, { cause: err });
  }
  const { config, warnings } = parseConfigObject(raw, dirname(configPath));
  return {
    config,
    configPath,
    exists: true,
    warnings,
    corpusId: getCorpusId(config),
  };
}

export function readRawConfigObject(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) return {};
  const text = readFileSync(configPath, "utf8");
  const raw: unknown = parseYaml(text);
  if (raw === null || raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new Error(`Config at ${configPath} must be a YAML mapping.`);
  }
  return raw;
}

export function writeRawConfigObject(configPath: string, data: Record<string, unknown>): void {
  const dir = dirname(configPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.config.${process.pid}.${Date.now()}.tmp`);
  const content = stringifyYaml(data, { lineWidth: 100 });
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, configPath);
}

export function buildStarterConfigYaml(): string {
  return [
    "# ezidx — Easy Index configuration",
    "# Docs: https://github.com/intellectronica/ezidx",
    "# Minimal config only needs `collections:`. Defaults use local SQLite, gemini-embedding-2 (1536d f16),",
    "# gemini-decision-2 reranking, and sparing gemini-helium bare-query expansion (off on MCP).",
    "",
    "database:",
    `  path: ${getDefaultDbPath()}`,
    "  # Or connect to remote hosted Turso (turso:// for TursoDB with dtype: f32, or libsql:// for legacy libSQL):",
    "  # url: turso://your-db.turso.io",
    '  # auth_token: "${TURSO_AUTH_TOKEN}"  # Or a literal token (defaults to $TURSO_AUTH_TOKEN if omitted)',
    "  # read_only: false",
    "",
    "gemini:",
    '  api_key: "${GEMINI_API_KEY}"  # Or a literal key (defaults to $GEMINI_API_KEY / $GOOGLE_API_KEY if omitted)',
    "  embedding:",
    "    model: gemini-embedding-2",
    "    dimensions: 1536",
    "    dtype: f16",
    "  reranker:",
    "    enabled: true",
    "    model: gemini-decision-2",
    "    question_type: score",
    "  llm:",
    "    model: gemini-helium",
    "    thinking_level: minimal",
    "    query_expansion: auto",
    "    vision_extract: never",
    "",
    "indexing:",
    "  pdf_mode: text_first",
    "",
    "collections: {}",
    "",
  ].join("\n");
}

export function resolveContextForPath(
  config: EzidxConfig,
  collectionName: string,
  relPosixPath: string,
): string | undefined {
  const col = config.collections[collectionName];
  if (!col) return undefined;
  const parts: string[] = [];
  if (col.context && col.context.trim().length > 0) {
    parts.push(col.context.trim());
  }
  if (col.path_contexts) {
    const matches = Object.entries(col.path_contexts)
      .map(([prefix, text]) => [prefix.replace(/^\/+/, ""), text] as const)
      .filter(([prefix]) => prefix.length === 0 || relPosixPath === prefix || relPosixPath.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`))
      .sort(([a], [b]) => a.length - b.length);
    for (const [, text] of matches) {
      if (text.trim().length > 0) parts.push(text.trim());
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

export interface ResolvedSecret {
  readonly value: string;
  readonly source: string;
}

const ENV_REF_RE = /^\$\{([A-Z_][A-Z0-9_]*)\}$|^\$([A-Z_][A-Z0-9_]*)$/;

export function resolveSecretValue(
  configured: string | undefined,
  fieldPath: string,
  fallbackEnvVars: readonly string[],
): ResolvedSecret | undefined {
  const trimmed = configured?.trim();
  if (trimmed && trimmed.length > 0) {
    const match = ENV_REF_RE.exec(trimmed);
    if (match) {
      const varName = match[1] ?? match[2]!;
      const envVal = process.env[varName]?.trim();
      return envVal && envVal.length > 0
        ? { value: envVal, source: `env ${varName} (via ${fieldPath})` }
        : undefined;
    }
    return { value: trimmed, source: `config.yaml (${fieldPath})` };
  }

  for (const envName of fallbackEnvVars) {
    const envVal = process.env[envName]?.trim();
    if (envVal && envVal.length > 0) {
      return { value: envVal, source: `env ${envName}` };
    }
  }
  return undefined;
}

export function formatDisplayPath(absPath: string): string {
  const home = expandHome("~");
  if (absPath === home) return "~";
  if (absPath.startsWith(`${home}/`)) return `~${absPath.slice(home.length)}`;
  return absPath;
}

export function resolveCollectionFormats(
  base: EzidxConfig["indexing"]["formats"],
  override?: EzidxConfig["collections"][string]["formats"],
): EzidxConfig["indexing"]["formats"] {
  if (!override) return { ...base };
  const merged = { ...base };
  for (const key of Object.keys(base) as Array<keyof typeof base>) {
    const val = override[key];
    if (val !== undefined) merged[key] = val;
  }
  return merged;
}

export function resolveCollectionMetadataConfig(
  base: EzidxConfig["indexing"]["metadata"],
  override?: EzidxConfig["collections"][string]["metadata"],
): EzidxConfig["indexing"]["metadata"] {
  if (!override) return { ...base };
  return {
    frontmatter: override.frontmatter ?? base.frontmatter,
    namespace_keys: override.namespace_keys ?? base.namespace_keys,
  };
}
