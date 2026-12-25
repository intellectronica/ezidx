export interface StructuredSubQuery {
  type: "lex" | "vec" | "hyde";
  query: string;
}

export interface ParsedStructuredQuery {
  isStructured: boolean;
  intent?: string | undefined;
  rawBareQuery?: string | undefined;
  searches: StructuredSubQuery[];
}

const PREFIX_RE = /^(intent|lex|vec|hyde):\s*(.+)$/i;

export function parseStructuredQuery(input: string): ParsedStructuredQuery {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return { isStructured: false, searches: [] };
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const hasTypedPrefix = lines.some((l) => PREFIX_RE.test(l));
  if (!hasTypedPrefix) {
    return {
      isStructured: false,
      rawBareQuery: trimmed,
      searches: [],
    };
  }

  let intent: string | undefined;
  const searches: StructuredSubQuery[] = [];
  for (const line of lines) {
    const m = PREFIX_RE.exec(line);
    if (!m?.[1] || !m[2]) {
      // Append continuation lines onto the previous field if present.
      const prev = searches[searches.length - 1];
      if (prev) {
        prev.query = `${prev.query} ${line}`;
      } else if (intent !== undefined) {
        intent = `${intent} ${line}`;
      }
      continue;
    }
    const kind = m[1].toLowerCase() as "intent" | "lex" | "vec" | "hyde";
    const body = m[2].trim();
    if (!body) continue;
    if (kind === "intent") {
      intent = intent ? `${intent} ${body}` : body;
    } else {
      searches.push({ type: kind, query: body });
    }
  }

  if (searches.length === 0 && intent) {
    return {
      isStructured: true,
      intent,
      searches: [{ type: "vec", query: intent }, { type: "lex", query: intent }],
    };
  }

  return {
    isStructured: true,
    intent,
    searches: searches.slice(0, 10),
  };
}

export function countQueryTokens(query: string): number {
  return query.trim().split(/\s+/).filter(Boolean).length;
}
