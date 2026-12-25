import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import picomatch from "picomatch";
import type { CollectionConfig, EzidxConfig } from "../config/schema.ts";

export interface ScannedFile {
  collection: string;
  absPath: string;
  relPath: string; // NFC-normalized POSIX path relative to collection root
  size: number;
  mtimeMs: number;
  birthtimeMs: number;
}

function toPosixNfc(relPath: string): string {
  return relPath.split(sep).join("/").normalize("NFC");
}

function loadIgnoreFilePatterns(dir: string, filename: string): string[] {
  const full = join(dir, filename);
  if (!existsSync(full)) return [];
  try {
    const raw = readFileSync(full, "utf8");
    return raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("!"))
      .map((pattern) => {
        if (pattern.endsWith("/")) return `**/${pattern}**`;
        if (!pattern.includes("/")) return `**/${pattern}`;
        return pattern.replace(/^\/+/, "");
      });
  } catch {
    return [];
  }
}

export function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  const realRoot = realpathSync(rootDir);
  const realTarget = realpathSync(targetPath);
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  return realTarget === realRoot || realTarget.startsWith(prefix);
}

export function scanCollectionFiles(
  collectionName: string,
  colConfig: CollectionConfig,
  globalConfig: EzidxConfig,
): { files: ScannedFile[]; warnings: string[] } {
  const warnings: string[] = [];
  const rootDir = colConfig.path;

  if (!existsSync(rootDir)) {
    throw new Error(
      `ROOT_MISSING: Collection "${collectionName}" root directory does not exist: ${rootDir}. Refusing to deactivate indexed documents.`,
    );
  }
  const realRoot = realpathSync(rootDir);
  const rootStat = statSync(realRoot);
  if (!rootStat.isDirectory()) {
    throw new Error(`ROOT_MISSING: Collection "${collectionName}" path is not a directory: ${rootDir}`);
  }

  const maxBytes = globalConfig.indexing.max_file_size_mb * 1024 * 1024;
  const ignorePatterns = [
    ...globalConfig.indexing.ignore,
    ...(colConfig.ignore ?? []),
  ];
  if (globalConfig.indexing.respect_gitignore) {
    ignorePatterns.push(...loadIgnoreFilePatterns(realRoot, ".gitignore"));
  }
  ignorePatterns.push(...loadIgnoreFilePatterns(realRoot, ".ezidxignore"));

  const isIgnored = picomatch(ignorePatterns, { dot: true });
  const hasInclude = Boolean(colConfig.include && colConfig.include.length > 0);
  const isIncluded = hasInclude
    ? picomatch(colConfig.include!, { dot: false })
    : (): boolean => true;

  const files: ScannedFile[] = [];

  const walk = (currentDir: string): void => {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      warnings.push(
        `Could not read directory ${currentDir}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      const relPosix = toPosixNfc(relative(realRoot, fullPath));
      if (isIgnored(relPosix) || isIgnored(`${relPosix}/`)) continue;

      if (entry.isSymbolicLink()) {
        if (!globalConfig.indexing.follow_symlinks) continue;
        try {
          if (!isPathInsideDir(fullPath, realRoot)) {
            warnings.push(`Skipped symlink escaping collection root: ${relPosix}`);
            continue;
          }
          const st = statSync(fullPath);
          if (st.isDirectory()) {
            walk(fullPath);
          } else if (st.isFile() && isIncluded(relPosix)) {
            if (st.size > maxBytes) {
              warnings.push(`Skipped oversized file (${(st.size / 1024 / 1024).toFixed(1)} MB): ${relPosix}`);
              continue;
            }
            files.push({
              collection: collectionName,
              absPath: fullPath,
              relPath: relPosix,
              size: st.size,
              mtimeMs: st.mtimeMs,
              birthtimeMs: st.birthtimeMs,
            });
          }
        } catch {
          warnings.push(`Skipped broken symlink: ${relPosix}`);
        }
        continue;
      }

      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!isIncluded(relPosix)) continue;

      try {
        const st = statSync(fullPath);
        if (st.size === 0) continue;
        if (st.size > maxBytes) {
          warnings.push(`Skipped oversized file (${(st.size / 1024 / 1024).toFixed(1)} MB): ${relPosix}`);
          continue;
        }
        files.push({
          collection: collectionName,
          absPath: fullPath,
          relPath: relPosix,
          size: st.size,
          mtimeMs: st.mtimeMs,
          birthtimeMs: st.birthtimeMs,
        });
      } catch (err) {
        warnings.push(`Could not stat ${relPosix}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  walk(realRoot);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files, warnings };
}
