import type { SqlValue } from "../storage/types.ts";
import { FILE_FIELD_ALIASES, normalizeFilterField, type FilterNode, type ScalarFilterValue } from "./ast.ts";
import { tryParseIsoDate } from "./normalize.ts";

export interface CompiledSqlPredicate {
  sql: string;
  params: SqlValue[];
}

function escapeLike(val: string): string {
  return val.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function resolveCandidateKeys(rawField: string): string[] {
  const normalized = normalizeFilterField(rawField);
  if (rawField.trim().startsWith("@") || normalized.startsWith("file.")) {
    return [normalized];
  }
  const alias = FILE_FIELD_ALIASES[normalized];
  if (alias) {
    // Allow unshadowed short alias (e.g. `ext`, `modified`, `size`) to match either frontmatter or file.*
    return [normalized, alias];
  }
  return [normalized];
}

function keyPredicate(keys: string[], params: SqlValue[], tableAlias: string): string {
  if (keys.length === 1) {
    params.push(keys[0]!);
    return `${tableAlias}.key = ?`;
  }
  params.push(...keys);
  return `${tableAlias}.key IN (${keys.map(() => "?").join(", ")})`;
}

function compileScalarEquality(
  val: ScalarFilterValue,
  caseInsensitive: boolean | undefined,
  params: SqlValue[],
  alias: string,
): string {
  if (typeof val === "boolean") {
    params.push(val ? 1 : 0);
    return `(${alias}.value_type = 'boolean' AND ${alias}.val_bool = ?)`;
  }
  if (typeof val === "number") {
    params.push(val);
    return `(${alias}.value_type = 'number' AND ${alias}.val_num = ?)`;
  }
  const iso = tryParseIsoDate(val);
  if (iso) {
    params.push(iso.epochMs);
    return `(${alias}.value_type = 'date' AND ${alias}.val_num = ?)`;
  }
  if (caseInsensitive) {
    params.push(val.toLowerCase());
    return `(${alias}.value_type = 'string' AND lower(${alias}.val_text) = ?)`;
  }
  params.push(val);
  return `(${alias}.value_type = 'string' AND ${alias}.val_text = ?)`;
}

function compileScalarComparison(
  op: "gt" | "gte" | "lt" | "lte",
  val: ScalarFilterValue,
  caseInsensitive: boolean | undefined,
  params: SqlValue[],
  alias: string,
): string {
  const sqlOp = op === "gt" ? ">" : op === "gte" ? ">=" : op === "lt" ? "<" : "<=";
  if (typeof val === "number") {
    params.push(val);
    return `(${alias}.value_type = 'number' AND ${alias}.val_num ${sqlOp} ?)`;
  }
  const str = String(val);
  const iso = tryParseIsoDate(str);
  if (iso) {
    params.push(iso.epochMs);
    return `(${alias}.value_type = 'date' AND ${alias}.val_num ${sqlOp} ?)`;
  }
  if (caseInsensitive) {
    params.push(str.toLowerCase());
    return `(${alias}.value_type = 'string' AND lower(${alias}.val_text) ${sqlOp} ?)`;
  }
  params.push(str);
  return `(${alias}.value_type = 'string' AND ${alias}.val_text ${sqlOp} ?)`;
}

export function compileFilterToSql(
  node: FilterNode,
  docIdColumn = "d.id",
): CompiledSqlPredicate {
  const params: SqlValue[] = [];
  const sql = compileNode(node, docIdColumn, params);
  return { sql, params };
}

function compileNode(node: FilterNode, docIdColumn: string, params: SqlValue[]): string {
  if (node.operator === "and") {
    return `(${node.operands.map((op) => compileNode(op, docIdColumn, params)).join(" AND ")})`;
  }
  if (node.operator === "or") {
    return `(${node.operands.map((op) => compileNode(op, docIdColumn, params)).join(" OR ")})`;
  }
  if (node.operator === "not") {
    return `(NOT ${compileNode(node.operand, docIdColumn, params)})`;
  }
  if (!("field" in node)) {
    throw new Error(`Unexpected filter operator: ${String((node as { operator?: unknown }).operator)}`);
  }

  const keys = resolveCandidateKeys(node.field);

  switch (node.operator) {
    case "exists": {
      const kSql = keyPredicate(keys, params, "m");
      const existsSql = `EXISTS (SELECT 1 FROM document_metadata m WHERE m.doc_id = ${docIdColumn} AND ${kSql})`;
      return node.value ? existsSql : `(NOT ${existsSql})`;
    }
    case "type": {
      const kSql = keyPredicate(keys, params, "m");
      params.push(node.value);
      return `EXISTS (SELECT 1 FROM document_metadata m WHERE m.doc_id = ${docIdColumn} AND ${kSql} AND m.value_type = ?)`;
    }
    case "eq": {
      const kSql = keyPredicate(keys, params, "m");
      const eqSql = compileScalarEquality(node.value, node.caseInsensitive, params, "m");
      return `EXISTS (SELECT 1 FROM document_metadata m WHERE m.doc_id = ${docIdColumn} AND ${kSql} AND ${eqSql})`;
    }
    case "ne": {
      // Missing keys do NOT match `ne` (matches qmd semantics).
      const hasParams: SqlValue[] = [];
      const kHas = keyPredicate(keys, hasParams, "m1");
      const notParams: SqlValue[] = [];
      const kNot = keyPredicate(keys, notParams, "m2");
      const eqSql = compileScalarEquality(node.value, node.caseInsensitive, notParams, "m2");
      params.push(...hasParams, ...notParams);
      return `(EXISTS (SELECT 1 FROM document_metadata m1 WHERE m1.doc_id = ${docIdColumn} AND ${kHas}) AND NOT EXISTS (SELECT 1 FROM document_metadata m2 WHERE m2.doc_id = ${docIdColumn} AND ${kNot} AND ${eqSql}))`;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const kSql = keyPredicate(keys, params, "m");
      const cmpSql = compileScalarComparison(
        node.operator,
        node.value,
        node.caseInsensitive,
        params,
        "m",
      );
      return `EXISTS (SELECT 1 FROM document_metadata m WHERE m.doc_id = ${docIdColumn} AND ${kSql} AND ${cmpSql})`;
    }
    case "in": {
      const branches = node.value.map((v) => {
        const kSql = keyPredicate(keys, params, "m");
        const eqSql = compileScalarEquality(v, node.caseInsensitive, params, "m");
        return `EXISTS (SELECT 1 FROM document_metadata m WHERE m.doc_id = ${docIdColumn} AND ${kSql} AND ${eqSql})`;
      });
      return `(${branches.join(" OR ")})`;
    }
    case "nin": {
      const hasParams: SqlValue[] = [];
      const kHas = keyPredicate(keys, hasParams, "m1");
      params.push(...hasParams);
      const notBranches = node.value.map((v) => {
        const kSql = keyPredicate(keys, params, "m2");
        const eqSql = compileScalarEquality(v, node.caseInsensitive, params, "m2");
        return `NOT EXISTS (SELECT 1 FROM document_metadata m2 WHERE m2.doc_id = ${docIdColumn} AND ${kSql} AND ${eqSql})`;
      });
      return `(EXISTS (SELECT 1 FROM document_metadata m1 WHERE m1.doc_id = ${docIdColumn} AND ${kHas}) AND ${notBranches.join(" AND ")})`;
    }
    case "all": {
      const branches = node.value.map((v) => {
        const kSql = keyPredicate(keys, params, "m");
        const eqSql = compileScalarEquality(v, node.caseInsensitive, params, "m");
        return `EXISTS (SELECT 1 FROM document_metadata m WHERE m.doc_id = ${docIdColumn} AND ${kSql} AND ${eqSql})`;
      });
      return `(${branches.join(" AND ")})`;
    }
    case "contains": {
      const kSql = keyPredicate(keys, params, "m");
      const ci = node.caseInsensitive !== false;
      params.push(`%${escapeLike(ci ? node.value.toLowerCase() : node.value)}%`);
      const expr = ci ? "lower(m.val_text)" : "m.val_text";
      return `EXISTS (SELECT 1 FROM document_metadata m WHERE m.doc_id = ${docIdColumn} AND ${kSql} AND m.value_type IN ('string', 'date') AND ${expr} LIKE ? ESCAPE '\\')`;
    }
    case "prefix": {
      const kSql = keyPredicate(keys, params, "m");
      const ci = Boolean(node.caseInsensitive);
      params.push(`${escapeLike(ci ? node.value.toLowerCase() : node.value)}%`);
      const expr = ci ? "lower(m.val_text)" : "m.val_text";
      return `EXISTS (SELECT 1 FROM document_metadata m WHERE m.doc_id = ${docIdColumn} AND ${kSql} AND m.value_type IN ('string', 'date') AND ${expr} LIKE ? ESCAPE '\\')`;
    }
    case "suffix": {
      const kSql = keyPredicate(keys, params, "m");
      const ci = Boolean(node.caseInsensitive);
      params.push(`%${escapeLike(ci ? node.value.toLowerCase() : node.value)}`);
      const expr = ci ? "lower(m.val_text)" : "m.val_text";
      return `EXISTS (SELECT 1 FROM document_metadata m WHERE m.doc_id = ${docIdColumn} AND ${kSql} AND m.value_type IN ('string', 'date') AND ${expr} LIKE ? ESCAPE '\\')`;
    }
  }
}
