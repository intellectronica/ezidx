import { z } from "zod";

export type ScalarFilterValue = string | number | boolean;

export type FilterNode =
  | { operator: "and" | "or"; operands: FilterNode[] }
  | { operator: "not"; operand: FilterNode }
  | {
      field: string;
      operator: "eq" | "ne" | "gt" | "gte" | "lt" | "lte";
      value: ScalarFilterValue;
      caseInsensitive?: boolean | undefined;
    }
  | {
      field: string;
      operator: "in" | "nin" | "all";
      value: ScalarFilterValue[];
      caseInsensitive?: boolean | undefined;
    }
  | {
      field: string;
      operator: "contains" | "prefix" | "suffix";
      value: string;
      caseInsensitive?: boolean | undefined;
    }
  | {
      field: string;
      operator: "type";
      value: "string" | "number" | "boolean" | "date";
    }
  | {
      field: string;
      operator: "exists";
      value: boolean;
    };

const MAX_DEPTH = 16;
const MAX_NODES = 256;
const MAX_OPERANDS = 32;
const MAX_LIST_VALUES = 64;

const ScalarSchema = z.union([z.string(), z.number().finite(), z.boolean()]);

export const FILE_FIELD_ALIASES: Record<string, string> = {
  ext: "file.ext",
  mime: "file.mime",
  kind: "file.kind",
  size: "file.size",
  collection: "file.collection",
  path: "file.path",
  modified: "file.modified",
  modified_at: "file.modified",
  created: "file.created",
  created_at: "file.created",
  pages: "file.pages",
  page_count: "file.pages",
  words: "file.words",
  word_count: "file.words",
};

export function normalizeFilterField(rawField: string): string {
  const trimmed = rawField.trim().replace(/^@/, "").toLowerCase();
  if (rawField.trim().startsWith("@")) {
    return FILE_FIELD_ALIASES[trimmed] ?? trimmed;
  }
  return trimmed;
}

const FilterNodeInternalSchema: z.ZodType<FilterNode> = z.lazy(() =>
  z.union([
    z.object({
      operator: z.enum(["and", "or"]),
      operands: z.array(FilterNodeInternalSchema).min(1).max(MAX_OPERANDS),
    }),
    z.object({
      operator: z.literal("not"),
      operand: FilterNodeInternalSchema,
    }),
    z.object({
      field: z.string().min(1).max(128),
      operator: z.enum(["eq", "ne", "gt", "gte", "lt", "lte"]),
      value: ScalarSchema,
      caseInsensitive: z.boolean().optional(),
    }),
    z.object({
      field: z.string().min(1).max(128),
      operator: z.enum(["in", "nin", "all"]),
      value: z.array(ScalarSchema).min(1).max(MAX_LIST_VALUES),
      caseInsensitive: z.boolean().optional(),
    }),
    z.object({
      field: z.string().min(1).max(128),
      operator: z.enum(["contains", "prefix", "suffix"]),
      value: z.string(),
      caseInsensitive: z.boolean().optional(),
    }),
    z.object({
      field: z.string().min(1).max(128),
      operator: z.literal("type"),
      value: z.enum(["string", "number", "boolean", "date"]),
    }),
    z.object({
      field: z.string().min(1).max(128),
      operator: z.literal("exists"),
      value: z.boolean(),
    }),
  ]),
);

function checkLimits(node: FilterNode, depth: number, counter: { count: number }): void {
  counter.count += 1;
  if (depth > MAX_DEPTH) {
    throw new Error(`Metadata filter exceeds maximum nesting depth of ${MAX_DEPTH}.`);
  }
  if (counter.count > MAX_NODES) {
    throw new Error(`Metadata filter exceeds maximum node count of ${MAX_NODES}.`);
  }
  if (node.operator === "and" || node.operator === "or") {
    for (const op of node.operands) checkLimits(op, depth + 1, counter);
  } else if (node.operator === "not") {
    checkLimits(node.operand, depth + 1, counter);
  } else {
    if (
      (node.operator === "gt" ||
        node.operator === "gte" ||
        node.operator === "lt" ||
        node.operator === "lte") &&
      typeof node.value === "boolean"
    ) {
      throw new Error(`Operator "${node.operator}" does not support boolean values.`);
    }
  }
}

export function validateFilterAst(raw: unknown): FilterNode {
  const parsed = FilterNodeInternalSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(
      `Invalid metadata filter AST: ${first ? `${first.path.join(".")}: ${first.message}` : parsed.error.message}`,
    );
  }
  checkLimits(parsed.data, 1, { count: 0 });
  return parsed.data;
}

export function validateMatchAst(raw: unknown): FilterNode {
  const node = validateFilterAst(raw);
  const check = (n: FilterNode): void => {
    if (n.operator === "and" || n.operator === "or") {
      for (const op of n.operands) check(op);
      return;
    }
    if (n.operator === "not") {
      check(n.operand);
      return;
    }
    if (!("field" in n)) return;
    const field = n.field.toLowerCase();
    if (field !== "key" && field !== "value") {
      throw new Error(`--match condition field must be "key" or "value", got "${n.field}".`);
    }
    if (n.operator === "exists" || n.operator === "all") {
      throw new Error(`--match does not support operator "${n.operator}".`);
    }
  };
  check(node);
  return node;
}

export function combineFiltersAnd(filters: readonly FilterNode[]): FilterNode | undefined {
  if (filters.length === 0) return undefined;
  if (filters.length === 1) return filters[0];
  return { operator: "and", operands: [...filters] };
}
