import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";

export function expandHome(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return join(homedir(), input.slice(2));
  }
  return input;
}

export function resolveConfigPath(explicit?: string): string {
  if (explicit && explicit.trim().length > 0) {
    return resolve(expandHome(explicit));
  }
  const envConfig = process.env.EZIDX_CONFIG;
  if (envConfig && envConfig.trim().length > 0) {
    return resolve(expandHome(envConfig));
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && xdg.trim().length > 0 ? expandHome(xdg) : join(homedir(), ".config");
  return join(base, "ezidx", "config.yaml");
}

export function getDefaultDbPath(): string {
  const xdg = process.env.XDG_DATA_HOME;
  const base =
    xdg && xdg.trim().length > 0 ? expandHome(xdg) : join(homedir(), ".local", "share");
  return join(base, "ezidx", "index.sqlite");
}

export function getCacheDir(): string {
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg && xdg.trim().length > 0 ? expandHome(xdg) : join(homedir(), ".cache");
  return join(base, "ezidx");
}

export function getCorpusProfileHash(corpusId: string): string {
  return createHash("sha256").update(corpusId).digest("hex").slice(0, 12);
}

export function resolveLocalPath(rawPath: string, relativeToDir?: string): string {
  const expanded = expandHome(rawPath);
  if (isAbsolute(expanded)) return resolve(expanded);
  return resolve(relativeToDir ?? process.cwd(), expanded);
}
