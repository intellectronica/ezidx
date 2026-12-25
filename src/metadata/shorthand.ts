import {
  combineFiltersAnd,
  validateFilterAst,
  validateMatchAst,
  type FilterNode,
  type ScalarFilterValue,
} from "./ast.ts";

function parseScalar(raw: string): ScalarFilterValue {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return trimmed;
}

function splitCommaList(raw: string): string[] {
  const items: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      items.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  items.push(cur);
  return items.map((s) => s.trim()).filter((s) => s.length > 0);
}

export function parseFilterExpression(expr: string): FilterNode {
  const trimmed = expr.trim();
  if (trimmed.length === 0) {
    throw new Error("Filter expression must not be empty.");
  }
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Invalid JSON filter: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
    return validateFilterAst(parsed);
  }

  // `!key?` -> exists: false
  const notExists = /^!([^?!=<>~^$:]+)\?$/.exec(trimmed);
  if (notExists?.[1]) {
    return { field: notExists[1].trim(), operator: "exists", value: false };
  }
  // `key?` -> exists: true
  const exists = /^([^?!=<>~^$:]+)\?$/.exec(trimmed);
  if (exists?.[1]) {
    return { field: exists[1].trim(), operator: "exists", value: true };
  }
  // `!flag` -> not(eq(flag, true))
  const negatedBool = /^!([^!=<>~^$:]+)$/.exec(trimmed);
  if (negatedBool?.[1]) {
    return {
      operator: "not",
      operand: { field: negatedBool[1].trim(), operator: "eq", value: true },
    };
  }
  // `field:type=string|number|boolean|date`
  const typeExpr = /^([^:]+):type=(string|number|boolean|date)$/i.exec(trimmed);
  if (typeExpr?.[1] && typeExpr[2]) {
    return {
      field: typeExpr[1].trim(),
      operator: "type",
      value: typeExpr[2].toLowerCase() as "string" | "number" | "boolean" | "date",
    };
  }

  // Binary operators ordered longest-first.
  const opMatch = /^([@A-Za-z0-9_.-]+)\s*(~==|~=|!=|\+=|\^=|\$=|>=|<=|>|<|=)(.+)$/.exec(trimmed);
  if (opMatch?.[1] && opMatch[2] && opMatch[3] !== undefined) {
    const field = opMatch[1].trim();
    const op = opMatch[2];
    const rhs = opMatch[3].trim();

    switch (op) {
      case "=": {
        const parts = splitCommaList(rhs);
        if (parts.length > 1) {
          return { field, operator: "in", value: parts.map(parseScalar) };
        }
        return { field, operator: "eq", value: parseScalar(rhs) };
      }
      case "!=": {
        const parts = splitCommaList(rhs);
        if (parts.length > 1) {
          return { field, operator: "nin", value: parts.map(parseScalar) };
        }
        return { field, operator: "ne", value: parseScalar(rhs) };
      }
      case ">=":
        return { field, operator: "gte", value: parseScalar(rhs) };
      case "<=":
        return { field, operator: "lte", value: parseScalar(rhs) };
      case ">":
        return { field, operator: "gt", value: parseScalar(rhs) };
      case "<":
        return { field, operator: "lt", value: parseScalar(rhs) };
      case "~=":
        return {
          field,
          operator: "contains",
          value: String(parseScalar(rhs)),
          caseInsensitive: true,
        };
      case "~==":
        return {
          field,
          operator: "contains",
          value: String(parseScalar(rhs)),
          caseInsensitive: false,
        };
      case "+=":
        return { field, operator: "all", value: splitCommaList(rhs).map(parseScalar) };
      case "^=":
        return { field, operator: "prefix", value: String(parseScalar(rhs)) };
      case "$=":
        return { field, operator: "suffix", value: String(parseScalar(rhs)) };
    }
  }

  // Bare field -> boolean true check
  if (/^[@A-Za-z0-9_.-]+$/.test(trimmed)) {
    return { field: trimmed, operator: "eq", value: true };
  }

  throw new Error(`Could not parse filter expression "${expr}".`);
}

export function parseFilterFlags(expressions: readonly string[]): FilterNode | undefined {
  if (expressions.length === 0) return undefined;
  const nodes = expressions.map(parseFilterExpression);
  return combineFiltersAnd(nodes);
}

export function parseMatchExpression(expr: string): FilterNode {
  const node = parseFilterExpression(expr);
  return validateMatchAst(node);
}
