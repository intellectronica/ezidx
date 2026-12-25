import { GoogleGenAI } from "@google/genai";
import type { GsiConfig } from "../config/schema.ts";
import { resolveEnvSecret } from "../config/loader.ts";

export interface GeminiClients {
  readonly apiKey: string;
  readonly v1: GoogleGenAI;
  readonly v1beta: GoogleGenAI;
}

export function resolveGeminiApiKey(config: GsiConfig): string | undefined {
  return resolveEnvSecret(config.gemini.api_key_env, "GOOGLE_API_KEY");
}

export function createGeminiClients(config: GsiConfig): GeminiClients {
  const apiKey = resolveGeminiApiKey(config);
  if (!apiKey) {
    throw new Error(
      `Missing Gemini API key. Set environment variable ${config.gemini.api_key_env} (or GOOGLE_API_KEY) and retry.`,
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
