export interface ExtractedSnippet {
  line: number; // 1-based anchor line
  snippet: string;
}

function tokenizeTerms(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2);
}

export function extractSnippet(
  body: string,
  query: string,
  opts: {
    intent?: string | undefined;
    chunkCharStart?: number | undefined;
    chunkCharEnd?: number | undefined;
    contextLines?: number | undefined;
    maxChars?: number | undefined;
  } = {},
): ExtractedSnippet {
  const contextLines = opts.contextLines ?? 6;
  const maxChars = opts.maxChars ?? 500;
  const lines = body.split(/\r?\n/);
  if (lines.length === 0 || (lines.length === 1 && (lines[0] ?? "").trim().length === 0)) {
    return { line: 1, snippet: "" };
  }

  const queryTerms = tokenizeTerms(query);
  const intentTerms = opts.intent ? tokenizeTerms(opts.intent) : [];

  // Map chunk character offset to line window if available.
  let startLineIdx = 0;
  let endLineIdx = lines.length;
  if (typeof opts.chunkCharStart === "number" && opts.chunkCharStart > 0) {
    const before = body.slice(0, Math.max(0, opts.chunkCharStart - 100));
    startLineIdx = Math.max(0, before.split(/\r?\n/).length - 1);
    const endOff = opts.chunkCharEnd ?? opts.chunkCharStart + 2000;
    const upToEnd = body.slice(0, Math.min(body.length, endOff + 100));
    endLineIdx = Math.min(lines.length, upToEnd.split(/\r?\n/).length);
  }

  let bestIdx = startLineIdx;
  let bestScore = -1;

  for (let i = startLineIdx; i < endLineIdx; i++) {
    const lower = (lines[i] ?? "").toLowerCase();
    if (lower.trim().length === 0) continue;
    let score = 0;
    for (const qt of queryTerms) {
      if (lower.includes(qt)) score += 1;
    }
    for (const it of intentTerms) {
      if (lower.includes(it)) score += 0.3;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestScore <= 0 && startLineIdx > 0) {
    // Fallback to scanning full doc if anchor chunk had no lexical match.
    for (let i = 0; i < lines.length; i++) {
      const lower = (lines[i] ?? "").toLowerCase();
      if (lower.trim().length === 0) continue;
      let score = 0;
      for (const qt of queryTerms) {
        if (lower.includes(qt)) score += 1;
      }
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
  }

  const sliceStart = Math.max(0, bestIdx - 1);
  const sliceEnd = Math.min(lines.length, sliceStart + contextLines);
  const chosen = lines.slice(sliceStart, sliceEnd);
  let text = chosen.join("\n");
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars - 1)}…`;
  }
  const beforeCount = sliceStart;
  const afterCount = Math.max(0, lines.length - sliceEnd);
  const header = `@@ -${sliceStart + 1},${chosen.length} @@ (${beforeCount} before, ${afterCount} after)`;

  return {
    line: bestIdx + 1,
    snippet: `${header}\n${text}`,
  };
}

export function pickBestPassage(
  body: string,
  chunks: ReadonlyArray<{ textContent: string; charStart: number; charEnd: number; embedKey: string }>,
  query: string,
  intent: string | undefined,
  maxChars: number,
): { passage: string; embedKey: string | null; charStart: number; charEnd: number } {
  if (chunks.length === 0) {
    return {
      passage: body.slice(0, maxChars).trim(),
      embedKey: null,
      charStart: 0,
      charEnd: Math.min(body.length, maxChars),
    };
  }
  const qTerms = tokenizeTerms(query);
  const iTerms = intent ? tokenizeTerms(intent) : [];
  let best = chunks[0]!;
  let bestScore = -1;
  for (const ch of chunks) {
    const lower = ch.textContent.toLowerCase();
    let score = 0;
    for (const t of qTerms) {
      if (lower.includes(t)) score += 1;
    }
    for (const t of iTerms) {
      if (lower.includes(t)) score += 0.5;
    }
    if (score > bestScore) {
      bestScore = score;
      best = ch;
    }
  }
  const text = best.textContent.length > maxChars ? best.textContent.slice(0, maxChars) : best.textContent;
  return {
    passage: text,
    embedKey: best.embedKey,
    charStart: best.charStart,
    charEnd: best.charEnd,
  };
}
