import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfigObject, loadConfig, expandHome } from "../src/config/index.ts";
import { resolveGeminiApiKey, resolveGeminiApiKeyWithSource } from "../src/gemini/index.ts";
import { resolveTursoAuthToken, resolveTursoAuthTokenWithSource } from "../src/storage/index.ts";

describe("config schema and loader", () => {
  it("parses a minimal 5-line config with expected defaults", () => {
    const { config, warnings } = parseConfigObject({
      collections: {
        notes: { path: "~/notes" },
      },
    });
    assert.equal(warnings.length, 0);
    assert.equal(config.gemini.embedding.model, "gemini-embedding-2");
    assert.equal(config.gemini.embedding.dimensions, 1536);
    assert.equal(config.gemini.embedding.dtype, "f16");
    assert.equal(config.gemini.reranker.model, "gemini-decision-2");
    assert.equal(config.gemini.llm.model, "gemini-helium");
    assert.equal(config.gemini.llm.thinking_level, "minimal");
    assert.equal(config.gemini.llm.query_expansion, "auto");
    assert.equal(config.gemini.llm.mcp_query_expansion, "never");
    assert.equal(config.indexing.pdf_mode, "text_first");
    assert.equal(config.collections.notes?.path, join(expandHome("~"), "notes"));
  });

  it("rejects literal Gemini API keys and Turso JWTs in *_env fields", () => {
    assert.throws(
      () =>
        parseConfigObject({
          gemini: { api_key_env: "AIzaSyFakeExampleKeyForValidationTest123" },
        }),
      /Use gemini\.api_key for a literal key, or set gemini\.api_key_env/,
    );
    assert.throws(
      () =>
        parseConfigObject({
          database: {
            url: "libsql://example.turso.io",
            auth_token_env: "eyJhbGciOiJFZERTQSJ9.payload.sig",
          },
        }),
      /Use database\.auth_token for a literal token, or set database\.auth_token_env/,
    );
  });

  it("resolves gemini.api_key from a literal key or an env-var reference", () => {
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevGoogle = process.env.GOOGLE_API_KEY;
    const prevCustom = process.env.CUSTOM_EZIDX_KEY;
    try {
      process.env.GEMINI_API_KEY = "env-fallback-key";
      process.env.GOOGLE_API_KEY = "google-fallback-key";
      delete process.env.CUSTOM_EZIDX_KEY;

      const literal = parseConfigObject({
        gemini: { api_key: "AIzaSyFakeTestKey123" },
      }).config;
      assert.deepEqual(resolveGeminiApiKeyWithSource(literal), {
        apiKey: "AIzaSyFakeTestKey123",
        source: "config.yaml (gemini.api_key)",
      });
      assert.equal(resolveGeminiApiKey(literal), "AIzaSyFakeTestKey123");

      const bracedRef = parseConfigObject({
        gemini: { api_key: "${CUSTOM_EZIDX_KEY}" },
      }).config;
      assert.equal(resolveGeminiApiKeyWithSource(bracedRef), undefined);
      assert.equal(resolveGeminiApiKey(bracedRef), undefined);

      process.env.CUSTOM_EZIDX_KEY = "  custom-secret-value  ";
      assert.deepEqual(resolveGeminiApiKeyWithSource(bracedRef), {
        apiKey: "custom-secret-value",
        source: "env CUSTOM_EZIDX_KEY (via gemini.api_key)",
      });

      const bareRef = parseConfigObject({
        gemini: { api_key: "$CUSTOM_EZIDX_KEY" },
      }).config;
      assert.deepEqual(resolveGeminiApiKeyWithSource(bareRef), {
        apiKey: "custom-secret-value",
        source: "env CUSTOM_EZIDX_KEY (via gemini.api_key)",
      });

      const envNameOnly = parseConfigObject({
        gemini: { api_key_env: "CUSTOM_EZIDX_KEY" },
      }).config;
      assert.deepEqual(resolveGeminiApiKeyWithSource(envNameOnly), {
        apiKey: "custom-secret-value",
        source: "env CUSTOM_EZIDX_KEY",
      });
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevGoogle === undefined) delete process.env.GOOGLE_API_KEY;
      else process.env.GOOGLE_API_KEY = prevGoogle;
      if (prevCustom === undefined) delete process.env.CUSTOM_EZIDX_KEY;
      else process.env.CUSTOM_EZIDX_KEY = prevCustom;
    }
  });

  it("resolves database.auth_token from a literal token or an env-var reference", () => {
    const prevTurso = process.env.TURSO_AUTH_TOKEN;
    const prevCustom = process.env.CUSTOM_TURSO_TOKEN;
    try {
      process.env.TURSO_AUTH_TOKEN = "default-turso-token";
      delete process.env.CUSTOM_TURSO_TOKEN;

      const literal = parseConfigObject({
        database: {
          url: "turso://example.turso.io",
          auth_token: "eyJhbGciOiJFZERTQSJ9.payload.sig",
        },
      }).config;
      assert.deepEqual(resolveTursoAuthTokenWithSource(literal), {
        token: "eyJhbGciOiJFZERTQSJ9.payload.sig",
        source: "config.yaml (database.auth_token)",
      });
      assert.equal(resolveTursoAuthToken(literal), "eyJhbGciOiJFZERTQSJ9.payload.sig");

      const bracedRef = parseConfigObject({
        database: {
          url: "turso://example.turso.io",
          auth_token: "${CUSTOM_TURSO_TOKEN}",
        },
      }).config;
      assert.equal(resolveTursoAuthTokenWithSource(bracedRef), undefined);
      assert.equal(resolveTursoAuthToken(bracedRef), undefined);

      process.env.CUSTOM_TURSO_TOKEN = "  custom-turso-secret  ";
      assert.deepEqual(resolveTursoAuthTokenWithSource(bracedRef), {
        token: "custom-turso-secret",
        source: "env CUSTOM_TURSO_TOKEN (via database.auth_token)",
      });

      const bareRef = parseConfigObject({
        database: {
          url: "turso://example.turso.io",
          auth_token: "$CUSTOM_TURSO_TOKEN",
        },
      }).config;
      assert.deepEqual(resolveTursoAuthTokenWithSource(bareRef), {
        token: "custom-turso-secret",
        source: "env CUSTOM_TURSO_TOKEN (via database.auth_token)",
      });

      const envNameOnly = parseConfigObject({
        database: {
          url: "turso://example.turso.io",
          auth_token_env: "CUSTOM_TURSO_TOKEN",
        },
      }).config;
      assert.deepEqual(resolveTursoAuthTokenWithSource(envNameOnly), {
        token: "custom-turso-secret",
        source: "env CUSTOM_TURSO_TOKEN",
      });

      const defaultEnv = parseConfigObject({
        database: { url: "turso://example.turso.io" },
      }).config;
      assert.deepEqual(resolveTursoAuthTokenWithSource(defaultEnv), {
        token: "default-turso-token",
        source: "env TURSO_AUTH_TOKEN",
      });
    } finally {
      if (prevTurso === undefined) delete process.env.TURSO_AUTH_TOKEN;
      else process.env.TURSO_AUTH_TOKEN = prevTurso;
      if (prevCustom === undefined) delete process.env.CUSTOM_TURSO_TOKEN;
      else process.env.CUSTOM_TURSO_TOKEN = prevCustom;
    }
  });

  it("accepts turso:// URLs, auto-defaults dtype to f32, and rejects explicit f16", () => {
    const tursodb = parseConfigObject({
      database: { url: "turso://example.turso.io" },
    }).config;
    assert.equal(tursodb.database.url, "turso://example.turso.io");
    assert.equal(tursodb.gemini.embedding.dtype, "f32");

    assert.throws(
      () =>
        parseConfigObject({
          database: { url: "turso://example.turso.io" },
          gemini: { embedding: { dtype: "f16" } },
        }),
      /TursoDB \(turso:\/\/\) requires embedding\.dtype "f32"/,
    );
  });

  it("loads YAML from an explicit path and warns on unknown top-level keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "ezidx-cfg-"));
    const cfgPath = join(dir, "config.yaml");
    writeFileSync(cfgPath, "extra_key: 1\ncollections:\n  docs:\n    path: ./sub\n", "utf8");
    const loaded = loadConfig(cfgPath);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.warnings.length, 1);
    assert.equal(loaded.config.collections.docs?.path, join(dir, "sub"));
  });
});
