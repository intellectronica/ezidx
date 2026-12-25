// Bulletproof FTS5 query sanitizer + CJK spacing helper (applied ONLY to documents_fts,
// never mutating stored content.text_body).

const CJK_RUN_RE = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)/gu;

export function normalizeCjkForFts(text: string): string {
  return text.replace(CJK_RUN_RE, (run) => [...run].join(" "));
}

function escapeFtsPhrase(term: string): string {
  const spaced = normalizeCjkForFts(term);
  return `"${spaced.replace(/"/g, '""')}"`;
}

function hasAlnumOrCjk(s: string): boolean {
  return /[\p{L}\p{N}]/u.test(s);
}

/**
 * Parses a human or agent lexical query into safe SQLite FTS5 MATCH syntax.
 * - Preserves `"exact phrases"`
 * - Preserves `-term` / `-"phrase"` exclusions (when at least one positive term exists)
 * - Handles punctuation/operators (`C++`, `node:sqlite`, `foo-bar`, unbalanced quotes, bare `AND`/`OR`/`NOT`)
 * - Spaces CJK character runs into phrase matches so unicode61 finds CJK substrings.
 */
export function buildFts5Query(rawQuery: string): string | null {
  const trimmed = rawQuery.trim();
  if (trimmed.length === 0) return null;

  const positives: string[] = [];
  const negatives: string[] = [];

  let i = 0;
  while (i < trimmed.length) {
    while (i < trimmed.length && /\s/.test(trimmed[i] as string)) i += 1;
    if (i >= trimmed.length) break;

    let isNeg = false;
    if (trimmed[i] === "-" && i + 1 < trimmed.length && !/\s/.test(trimmed[i + 1] as string)) {
      isNeg = true;
      i += 1;
    }

    if (trimmed[i] === '"') {
      const endQuote = trimmed.indexOf('"', i + 1);
      const phrase = endQuote === -1 ? trimmed.slice(i + 1) : trimmed.slice(i + 1, endQuote);
      i = endQuote === -1 ? trimmed.length : endQuote + 1;
      const cleanPhrase = phrase.replace(/[^\p{L}\p{N}\s]+/gu, " ").trim();
      if (hasAlnumOrCjk(cleanPhrase)) {
        const expr = escapeFtsPhrase(cleanPhrase);
        if (isNeg) negatives.push(expr);
        else positives.push(expr);
      }
      continue;
    }

    let end = i;
    while (end < trimmed.length && !/\s/.test(trimmed[end] as string)) end += 1;
    const token = trimmed.slice(i, end);
    i = end;

    if (!hasAlnumOrCjk(token)) continue;
    const wantsPrefix = token.endsWith("*") && !isNeg;
    const bare = wantsPrefix ? token.slice(0, -1) : token;

    // Ignore bare FTS5 boolean keywords so natural queries never throw syntax errors.
    if (/^(AND|OR|NOT|NEAR)$/i.test(bare) && !isNeg) {
      continue;
    }

    // Compound tokens containing punctuation/separators (e.g. `node:sqlite`, `foo-bar`, `C++`, `2026.12.25`).
    const parts = bare.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    if (parts.length === 0) continue;

    let expr: string;
    if (parts.length > 1) {
      expr = escapeFtsPhrase(parts.join(" "));
    } else {
      const single = parts[0]!;
      const spacedCjk = normalizeCjkForFts(single);
      if (spacedCjk !== single) {
        expr = escapeFtsPhrase(single);
      } else if (wantsPrefix || (!isNeg && single.length >= 2)) {
        expr = `"${single.replace(/"/g, '""')}"*`;
      } else {
        expr = `"${single.replace(/"/g, '""')}"`;
      }
    }

    if (isNeg) negatives.push(expr);
    else positives.push(expr);
  }

  if (positives.length === 0) return null;
  let query = positives.join(" AND ");
  for (const neg of negatives) {
    query = `${query} NOT ${neg}`;
  }
  return query;
}
