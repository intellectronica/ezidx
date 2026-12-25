import { z } from "zod";
import { getDefaultDbPath } from "./paths.ts";

export const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  "**/.git/**",
  "**/.obsidian/**",
  "**/.trash/**",
  "**/node_modules/**",
  "**/.DS_Store",
  "**/.env*",
  "**/*.pem",
  "**/*.key",
  "**/id_rsa*",
  "**/*.sqlite*",
  "**/dist/**",
  "**/build/**",
];

const ENV_VAR_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

function envVarNameSchema(fieldLabel: string): z.ZodString {
  return z.string().superRefine((val, ctx) => {
    if (val.startsWith("AIza")) {
      ctx.addIssue({
        code: "custom",
        message:
          fieldLabel === "gemini.api_key_env"
            ? `Use gemini.api_key for a literal key, or set ${fieldLabel} to an environment variable name (e.g. GEMINI_API_KEY).`
            : `${fieldLabel} must be an environment variable name (e.g. GEMINI_API_KEY), never a literal Gemini API key.`,
      });
      return;
    }
    if (val.startsWith("eyJ") && val.includes(".")) {
      ctx.addIssue({
        code: "custom",
        message:
          fieldLabel === "database.auth_token_env"
            ? `Use database.auth_token for a literal token, or set ${fieldLabel} to an environment variable name (e.g. TURSO_AUTH_TOKEN).`
            : `${fieldLabel} must be an environment variable name (e.g. TURSO_AUTH_TOKEN), never a literal JWT token.`,
      });
      return;
    }
    if (!ENV_VAR_NAME_RE.test(val)) {
      ctx.addIssue({
        code: "custom",
        message: `${fieldLabel} must be a valid uppercase environment variable name (matching ^[A-Z_][A-Z0-9_]*$), got "${val}".`,
      });
    }
  });
}

export const FormatsSchema: z.ZodType<FormatsConfig> = z.object({
  markdown: z.boolean().default(true),
  text: z.boolean().default(true),
  code: z.boolean().default(false),
  pdf: z.boolean().default(true),
  images: z.boolean().default(true),
  html: z.boolean().default(true),
  office: z.boolean().default(true),
  ebook: z.boolean().default(true),
  email: z.boolean().default(true),
  notebook: z.boolean().default(true),
  svg: z.boolean().default(true),
  rtf: z.boolean().default(true),
});

export interface FormatsConfig {
  markdown: boolean;
  text: boolean;
  code: boolean;
  pdf: boolean;
  images: boolean;
  html: boolean;
  office: boolean;
  ebook: boolean;
  email: boolean;
  notebook: boolean;
  svg: boolean;
  rtf: boolean;
}

export type PdfMode = "text_first" | "visual" | "text_only";
export type VisionExtractMode = "never" | "scanned_only" | "always";
export type QueryExpansionMode = "auto" | "always" | "never";
export type FrontmatterMode = "all" | "namespace" | "none";
export type EmbeddingDtype = "f16" | "f32";
export type EmbeddingDimensions = 768 | 1536 | 3072;
export type RerankQuestionType = "score" | "noul";
export type MediaResolution = "low" | "medium" | "high";
export type ThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh";

export interface MetadataIndexingConfig {
  frontmatter: FrontmatterMode;
  namespace_keys: string[];
}

export const MetadataIndexingSchema: z.ZodType<MetadataIndexingConfig> = z.object({
  frontmatter: z.enum(["all", "namespace", "none"]).default("all"),
  namespace_keys: z.array(z.string().min(1)).default(["ezidx", "qmd"]),
});

export interface CollectionConfig {
  path: string;
  include?: string[] | undefined;
  ignore?: string[] | undefined;
  context?: string | undefined;
  path_contexts?: Record<string, string> | undefined;
  formats?: { [K in keyof FormatsConfig]?: FormatsConfig[K] | undefined } | undefined;
  pdf_mode?: PdfMode | undefined;
  vision_extract?: VisionExtractMode | undefined;
  metadata?: { [K in keyof MetadataIndexingConfig]?: MetadataIndexingConfig[K] | undefined } | undefined;
  code_task?: boolean | undefined;
}

export const CollectionSchema: z.ZodType<CollectionConfig> = z.object({
  path: z.string().min(1, "Collection path must not be empty"),
  include: z.array(z.string().min(1)).optional(),
  ignore: z.array(z.string().min(1)).optional(),
  context: z.string().optional(),
  path_contexts: z.record(z.string(), z.string()).optional(),
  formats: z
    .object({
      markdown: z.boolean().optional(),
      text: z.boolean().optional(),
      code: z.boolean().optional(),
      pdf: z.boolean().optional(),
      images: z.boolean().optional(),
      html: z.boolean().optional(),
      office: z.boolean().optional(),
      ebook: z.boolean().optional(),
      email: z.boolean().optional(),
      notebook: z.boolean().optional(),
      svg: z.boolean().optional(),
      rtf: z.boolean().optional(),
    })
    .optional(),
  pdf_mode: z.enum(["text_first", "visual", "text_only"]).optional(),
  vision_extract: z.enum(["never", "scanned_only", "always"]).optional(),
  metadata: z
    .object({
      frontmatter: z.enum(["all", "namespace", "none"]).optional(),
      namespace_keys: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  code_task: z.boolean().optional(),
});

export interface DatabaseConfig {
  path: string;
  url?: string | undefined;
  auth_token?: string | undefined;
  auth_token_env?: string | undefined;
  read_only: boolean;
}

export const DatabaseSchema: z.ZodType<DatabaseConfig> = z
  .object({
    path: z.string().min(1).default(getDefaultDbPath()),
    url: z.string().min(1).optional(),
    auth_token: z.string().min(1).optional(),
    auth_token_env: envVarNameSchema("database.auth_token_env").optional(),
    read_only: z.boolean().default(false),
  })
  .superRefine((db, ctx) => {
    if (db.url !== undefined) {
      if (!/^(turso|libsql|https?):\/\//.test(db.url)) {
        ctx.addIssue({
          code: "custom",
          path: ["url"],
          message: `database.url must start with turso://, libsql://, https://, or http://, got "${db.url}".`,
        });
      }
    }
  });

export interface EmbeddingConfig {
  model: string;
  dimensions: EmbeddingDimensions;
  dtype: EmbeddingDtype;
  batch_size: number;
  concurrency: number;
}

export interface RerankerConfig {
  enabled: boolean;
  model: string;
  question_type: RerankQuestionType;
  top_k: number;
  max_passage_chars: number;
  visual_rerank: boolean;
  media_resolution: MediaResolution;
}

export interface LlmConfig {
  model: string;
  thinking_level: ThinkingLevel;
  query_expansion: QueryExpansionMode;
  mcp_query_expansion: QueryExpansionMode;
  vision_extract: VisionExtractMode;
}

export interface GeminiConfig {
  api_key?: string | undefined;
  api_key_env: string;
  timeout_ms: number;
  max_retries: number;
  embedding: EmbeddingConfig;
  reranker: RerankerConfig;
  llm: LlmConfig;
}

export interface IndexingConfig {
  chunk_tokens: number;
  chunk_overlap_tokens: number;
  max_file_size_mb: number;
  pdf_mode: PdfMode;
  respect_gitignore: boolean;
  follow_symlinks: boolean;
  formats: FormatsConfig;
  metadata: MetadataIndexingConfig;
  ignore: string[];
}

export interface StrongSignalConfig {
  enabled: boolean;
  top1_min: number;
  gap_min: number;
}

export interface SearchConfig {
  default_limit: number;
  min_score: number;
  snippet_lines: number;
  rrf_k: number;
  strong_signal: StrongSignalConfig;
}

export interface McpConfig {
  transport: "stdio";
  max_get_bytes: number;
  allow_full_path: boolean;
}

export interface EzidxConfig {
  database: DatabaseConfig;
  gemini: GeminiConfig;
  indexing: IndexingConfig;
  search: SearchConfig;
  collections: Record<string, CollectionConfig>;
  mcp: McpConfig;
}

export const EzidxConfigSchema: z.ZodType<EzidxConfig> = z.object({
  database: DatabaseSchema.default({
    path: getDefaultDbPath(),
    read_only: false,
  }),
  gemini: z
    .object({
      api_key: z.string().min(1).optional(),
      api_key_env: envVarNameSchema("gemini.api_key_env").default("GEMINI_API_KEY"),
      timeout_ms: z.number().int().positive().max(300_000).default(30_000),
      max_retries: z.number().int().min(0).max(10).default(3),
      embedding: z
        .object({
          model: z.string().min(1).default("gemini-embedding-2"),
          dimensions: z
            .union([z.literal(768), z.literal(1536), z.literal(3072)])
            .default(1536),
          dtype: z.enum(["f16", "f32"]).default("f16"),
          batch_size: z.number().int().min(1).max(100).default(64),
          concurrency: z.number().int().min(1).max(16).default(4),
        })
        .default({
          model: "gemini-embedding-2",
          dimensions: 1536,
          dtype: "f16",
          batch_size: 64,
          concurrency: 4,
        }),
      reranker: z
        .object({
          enabled: z.boolean().default(true),
          model: z.string().min(1).default("gemini-decision-2"),
          question_type: z.enum(["score", "noul"]).default("score"),
          top_k: z.number().int().min(1).max(200).default(40),
          max_passage_chars: z.number().int().min(200).max(12_000).default(1800),
          visual_rerank: z.boolean().default(false),
          media_resolution: z.enum(["low", "medium", "high"]).default("low"),
        })
        .default({
          enabled: true,
          model: "gemini-decision-2",
          question_type: "score",
          top_k: 40,
          max_passage_chars: 1800,
          visual_rerank: false,
          media_resolution: "low",
        }),
      llm: z
        .object({
          model: z.string().min(1).default("gemini-helium"),
          thinking_level: z
            .enum(["minimal", "low", "medium", "high", "xhigh"])
            .default("minimal"),
          query_expansion: z.enum(["auto", "always", "never"]).default("auto"),
          mcp_query_expansion: z.enum(["auto", "always", "never"]).default("never"),
          vision_extract: z.enum(["never", "scanned_only", "always"]).default("never"),
        })
        .default({
          model: "gemini-helium",
          thinking_level: "minimal",
          query_expansion: "auto",
          mcp_query_expansion: "never",
          vision_extract: "never",
        }),
    })
    .default({
      api_key_env: "GEMINI_API_KEY",
      timeout_ms: 30_000,
      max_retries: 3,
      embedding: {
        model: "gemini-embedding-2",
        dimensions: 1536,
        dtype: "f16",
        batch_size: 64,
        concurrency: 4,
      },
      reranker: {
        enabled: true,
        model: "gemini-decision-2",
        question_type: "score",
        top_k: 40,
        max_passage_chars: 1800,
        visual_rerank: false,
        media_resolution: "low",
      },
      llm: {
        model: "gemini-helium",
        thinking_level: "minimal",
        query_expansion: "auto",
        mcp_query_expansion: "never",
        vision_extract: "never",
      },
    }),
  indexing: z
    .object({
      chunk_tokens: z.number().int().min(100).max(4000).default(800),
      chunk_overlap_tokens: z.number().int().min(0).max(1000).default(120),
      max_file_size_mb: z.number().positive().max(250).default(25),
      pdf_mode: z.enum(["text_first", "visual", "text_only"]).default("text_first"),
      respect_gitignore: z.boolean().default(true),
      follow_symlinks: z.boolean().default(false),
      formats: FormatsSchema.default({
        markdown: true,
        text: true,
        code: false,
        pdf: true,
        images: true,
        html: true,
        office: true,
        ebook: true,
        email: true,
        notebook: true,
        svg: true,
        rtf: true,
      }),
      metadata: MetadataIndexingSchema.default({
        frontmatter: "all",
        namespace_keys: ["ezidx", "qmd"],
      }),
      ignore: z.array(z.string().min(1)).default([...DEFAULT_IGNORE_PATTERNS]),
    })
    .default({
      chunk_tokens: 800,
      chunk_overlap_tokens: 120,
      max_file_size_mb: 25,
      pdf_mode: "text_first",
      respect_gitignore: true,
      follow_symlinks: false,
      formats: {
        markdown: true,
        text: true,
        code: false,
        pdf: true,
        images: true,
        html: true,
        office: true,
        ebook: true,
        email: true,
        notebook: true,
        svg: true,
        rtf: true,
      },
      metadata: {
        frontmatter: "all",
        namespace_keys: ["ezidx", "qmd"],
      },
      ignore: [...DEFAULT_IGNORE_PATTERNS],
    }),
  search: z
    .object({
      default_limit: z.number().int().min(1).max(200).default(10),
      min_score: z.number().min(0).max(1).default(0),
      snippet_lines: z.number().int().min(1).max(40).default(6),
      rrf_k: z.number().int().min(1).max(1000).default(60),
      strong_signal: z
        .object({
          enabled: z.boolean().default(true),
          top1_min: z.number().min(0).max(1).default(0.85),
          gap_min: z.number().min(0).max(1).default(0.15),
        })
        .default({
          enabled: true,
          top1_min: 0.85,
          gap_min: 0.15,
        }),
    })
    .default({
      default_limit: 10,
      min_score: 0,
      snippet_lines: 6,
      rrf_k: 60,
      strong_signal: {
        enabled: true,
        top1_min: 0.85,
        gap_min: 0.15,
      },
    }),
  collections: z
    .record(
      z.string().regex(/^[a-zA-Z0-9_-]+$/, "Collection names may only contain letters, digits, _ and -"),
      CollectionSchema,
    )
    .default({}),
  mcp: z
    .object({
      transport: z.literal("stdio").default("stdio"),
      max_get_bytes: z.number().int().min(1024).max(10 * 1024 * 1024).default(65_536),
      allow_full_path: z.boolean().default(false),
    })
    .default({
      transport: "stdio",
      max_get_bytes: 65_536,
      allow_full_path: false,
    }),
});

export const COLLECTION_NAME_RE: RegExp = /^[a-zA-Z0-9_-]+$/;
