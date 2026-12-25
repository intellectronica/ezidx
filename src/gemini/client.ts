import { GoogleGenAI } from "@google/genai";
import type { EzidxConfig } from "../config/schema.ts";

export interface GeminiClients {
  readonly apiKey: string;
  readonly v1: GoogleGenAI;
  readonly v1beta: GoogleGenAI;
}

export interface ResolvedGeminiApiKey {
  readonly apiKey: string;
  readonly source: string;
}

const ENV_REF_RE = /^\$\{([A-Z_][A-Z0-9_]*)\}$|^\$([A-Z_][A-Z0-9_]*)$/;

export function resolveGeminiApiKeyWithSource(config: EzidxConfig): ResolvedGeminiApiKey | undefined {
  const configured = config.gemini.api_key?.trim();
  if (configured && configured.length > 0) {
    const match = ENV_REF_RE.exec(configured);
    if (match) {
      const varName = match[1] ?? match[2]!;
      const value = process.env[varName]?.trim();
      return value && value.length > 0
        ? { apiKey: value, source: `env ${varName} (via gemini.api_key)` }
        : undefined;
    }
    return { apiKey: configured, source: "config.yaml (gemini.api_key)" };
  }

  const primary = process.env[config.gemini.api_key_env]?.trim();
  if (primary && primary.length > 0) {
    return { apiKey: primary, source: `env ${config.gemini.api_key_env}` };
  }

  const fallback = process.env.GOOGLE_API_KEY?.trim();
  if (fallback && fallback.length > 0) {
    return { apiKey: fallback, source: "env GOOGLE_API_KEY" };
  }

  return undefined;
}

export function resolveGeminiApiKey(config: EzidxConfig): string | undefined {
  return resolveGeminiApiKeyWithSource(config)?.apiKey;
}

export function createGeminiClients(config: EzidxConfig): GeminiClients {
  const apiKey = resolveGeminiApiKey(config);
  if (!apiKey) {
    throw new Error(
      `Missing Gemini API key. Set gemini.api_key in config (literal key or "\${ENV_VAR}"), or export ${config.gemini.api_key_env} (or GOOGLE_API_KEY) and retry.`,
    );
  }
  // Dual clients: @google/genai >= 3.0 defaults to v1, while Decisions API requires v1beta
  // and caches its inner Speakeasy client when apiVersion is configured on the parent instance.
  return {
    apiKey,
    v1: new GoogleGenAI({ apiKey }),
    v1beta: new GoogleGenAI({ apiKey, apiVersion: "v1beta" }),
  };
}
