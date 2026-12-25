import type { SqlValue, StorageAdapter } from "../storage/types.ts";
import type { FilterNode } from "./ast.ts";
import { compileFilterToSql } from "./sql-compiler.ts";

export interface FacetValueItem {
  value: string | number | boolean;
  type: "string" | "number" | "boolean" | "date";
  docCount: number;
}

export interface FacetKeySummary {
  key: string;
  types: Array<{ type: "string" | "number" | "boolean" | "date"; docCount: number }>;
  isArray: boolean;
  coverageDocs: number;
  distinctValues: number;
  range?: { min: number | string; median?: number | string | undefined; max: number | string } | undefined;
  values: FacetValueItem[];
  remainingValues: number;
}

export interface MetadataFacetResult {
  totalDocs: number;
  filteredDocs: number;
  totalKeys: number;
  remainingKeys: number;
  keys: FacetKeySummary[];
}

export interface FacetOptions {
  collections?: readonly string[] | undefined;
  filter?: FilterNode | undefined;
  match?: FilterNode | undefined;
  keyLimit?: number | undefined;
  keyOffset?: number | undefined;
  valueLimit?: number | undefined;
  valueOffset?: number | undefined;
  minCount?: number | undefined;
  sort?: "count" | "value" | undefined;
}

type RawMetaEntry = {
  doc_id: number;
  key: string;
  value_type: "string" | "number" | "boolean" | "date";
  val_text: string | null;
  val_num: number | null;
  val_bool: number | null;
  is_array: number;
};

function entryMatchesNode(entry: RawMetaEntry, node: FilterNode): boolean {
  if (node.operator === "and") return node.operands.every((op) => entryMatchesNode(entry, op));
  if (node.operator === "or") return node.operands.some((op) => entryMatchesNode(entry, op));
  if (node.operator === "not") return !entryMatchesNode(entry, node.operand);
  if (!("field" in node)) return true;

  const isKey = node.field.toLowerCase() === "key";
  const actualType: "string" | "number" | "boolean" | "date" = isKey ? "string" : entry.value_type;
  const actualVal: string | number | boolean = isKey
    ? entry.key
    : entry.value_type === "boolean"
      ? Boolean(entry.val_bool)
      : entry.value_type === "number"
        ? Number(entry.val_num)
        : String(entry.val_text ?? "");

  const normStr = (s: string, ci?: boolean): string => (ci ? s.toLowerCase() : s);

  switch (node.operator) {
    case "type":
      return actualType === node.value;
    case "eq":
      if (typeof node.value === "string" && typeof actualVal === "string") {
        return normStr(actualVal, node.caseInsensitive) === normStr(node.value, node.caseInsensitive);
      }
      return actualVal === node.value;
    case "ne":
      if (typeof node.value === "string" && typeof actualVal === "string") {
        return normStr(actualVal, node.caseInsensitive) !== normStr(node.value, node.caseInsensitive);
      }
      return actualVal !== node.value;
    case "gt":
      return actualVal > node.value;
    case "gte":
      return actualVal >= node.value;
    case "lt":
      return actualVal < node.value;
    case "lte":
      return actualVal <= node.value;
    case "in":
      return node.value.some((v) =>
        typeof v === "string" && typeof actualVal === "string"
          ? normStr(actualVal, node.caseInsensitive) === normStr(v, node.caseInsensitive)
          : actualVal === v,
      );
    case "nin":
      return !node.value.some((v) =>
        typeof v === "string" && typeof actualVal === "string"
          ? normStr(actualVal, node.caseInsensitive) === normStr(v, node.caseInsensitive)
          : actualVal === v,
      );
    case "contains":
      return (
        typeof actualVal === "string" &&
        normStr(actualVal, node.caseInsensitive !== false).includes(
          normStr(node.value, node.caseInsensitive !== false),
        )
      );
    case "prefix":
      return (
        typeof actualVal === "string" &&
        normStr(actualVal, node.caseInsensitive).startsWith(normStr(node.value, node.caseInsensitive))
      );
    case "suffix":
      return (
        typeof actualVal === "string" &&
        normStr(actualVal, node.caseInsensitive).endsWith(normStr(node.value, node.caseInsensitive))
      );
    case "exists":
    case "all":
      return true;
  }
}

export async function listMetadataFacets(
  storage: StorageAdapter,
  opts: FacetOptions = {},
): Promise<MetadataFacetResult> {
  const keyLimit = opts.keyLimit ?? 20;
  const keyOffset = opts.keyOffset ?? 0;
  const valueLimit = opts.valueLimit ?? 15;
  const valueOffset = opts.valueOffset ?? 0;
  const minCount = opts.minCount ?? 1;
  const sortMode = opts.sort ?? "count";

  const scopeWhere: string[] = ["d.active = 1"];
  const scopeParams: SqlValue[] = [];
  if (opts.collections && opts.collections.length > 0) {
    scopeWhere.push(`d.collection IN (${opts.collections.map(() => "?").join(", ")})`);
    scopeParams.push(...opts.collections);
  }

  const totalRows = await storage.query<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM documents d WHERE ${scopeWhere.join(" AND ")}`,
    scopeParams,
  );
  const totalDocs = Number(totalRows[0]?.cnt ?? 0);

  const filterWhere = [...scopeWhere];
  const filterParams = [...scopeParams];
  if (opts.filter) {
    const compiled = compileFilterToSql(opts.filter, "d.id");
    filterWhere.push(`(${compiled.sql})`);
    filterParams.push(...compiled.params);
  }

  const filteredRows = await storage.query<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt FROM documents d WHERE ${filterWhere.join(" AND ")}`,
    filterParams,
  );
  const filteredDocs = Number(filteredRows[0]?.cnt ?? 0);

  if (filteredDocs === 0) {
    return { totalDocs, filteredDocs: 0, totalKeys: 0, remainingKeys: 0, keys: [] };
  }

  const metaRows = await storage.query<RawMetaEntry>(
    `SELECT m.doc_id, m.key, m.value_type, m.val_text, m.val_num, m.val_bool, m.is_array
     FROM document_metadata m
     JOIN documents d ON d.id = m.doc_id
     WHERE ${filterWhere.join(" AND ")}`,
    filterParams,
  );

  const byKey = new Map<
    string,
    {
      docs: Set<number>;
      typeDocs: Map<"string" | "number" | "boolean" | "date", Set<number>>;
      isArray: boolean;
      valueDocs: Map<string, { value: string | number | boolean; type: "string" | "number" | "boolean" | "date"; docs: Set<number> }>;
      numbers: number[];
      dates: Array<{ iso: string; ms: number }>;
    }
  >();

  for (const row of metaRows) {
    if (opts.match && !entryMatchesNode(row, opts.match)) continue;
    let bucket = byKey.get(row.key);
    if (!bucket) {
      bucket = {
        docs: new Set(),
        typeDocs: new Map(),
        isArray: false,
        valueDocs: new Map(),
        numbers: [],
        dates: [],
      };
      byKey.set(row.key, bucket);
    }
    const docId = Number(row.doc_id);
    bucket.docs.add(docId);
    if (row.is_array === 1) bucket.isArray = true;

    let typeSet = bucket.typeDocs.get(row.value_type);
    if (!typeSet) {
      typeSet = new Set();
      bucket.typeDocs.set(row.value_type, typeSet);
    }
    typeSet.add(docId);

    const typedVal: string | number | boolean =
      row.value_type === "boolean"
        ? Boolean(row.val_bool)
        : row.value_type === "number"
          ? Number(row.val_num)
          : String(row.val_text ?? "");

    const valKey = `${row.value_type}:${String(typedVal)}`;
    let vEntry = bucket.valueDocs.get(valKey);
    if (!vEntry) {
      vEntry = { value: typedVal, type: row.value_type, docs: new Set() };
      bucket.valueDocs.set(valKey, vEntry);
    }
    vEntry.docs.add(docId);

    if (row.value_type === "number" && row.val_num !== null) {
      bucket.numbers.push(Number(row.val_num));
    } else if (row.value_type === "date" && row.val_num !== null && row.val_text !== null) {
      bucket.dates.push({ iso: row.val_text, ms: Number(row.val_num) });
    }
  }

  const summaries: FacetKeySummary[] = [];
  for (const [key, bucket] of byKey.entries()) {
    if (bucket.docs.size < minCount) continue;
    const allValues = [...bucket.valueDocs.values()]
      .filter((v) => v.docs.size >= minCount)
      .map((v) => ({ value: v.value, type: v.type, docCount: v.docs.size }));
    if (sortMode === "count") {
      allValues.sort((a, b) => b.docCount - a.docCount || String(a.value).localeCompare(String(b.value)));
    } else {
      allValues.sort((a, b) => String(a.value).localeCompare(String(b.value)));
    }
    const pageValues = allValues.slice(valueOffset, valueOffset + valueLimit);
    const remainingValues = Math.max(0, allValues.length - (valueOffset + pageValues.length));

    let range: FacetKeySummary["range"];
    if (bucket.numbers.length > 0 && bucket.dates.length === 0) {
      const sorted = [...bucket.numbers].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const median =
        sorted.length % 2 === 1
          ? sorted[mid]
          : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
      range = { min: sorted[0]!, median, max: sorted[sorted.length - 1]! };
    } else if (bucket.dates.length > 0 && bucket.numbers.length === 0) {
      const sorted = [...bucket.dates].sort((a, b) => a.ms - b.ms);
      range = { min: sorted[0]!.iso, max: sorted[sorted.length - 1]!.iso };
    }

    summaries.push({
      key,
      types: [...bucket.typeDocs.entries()]
        .map(([type, set]) => ({ type, docCount: set.size }))
        .sort((a, b) => b.docCount - a.docCount),
      isArray: bucket.isArray,
      coverageDocs: bucket.docs.size,
      distinctValues: allValues.length,
      range,
      values: pageValues,
      remainingValues,
    });
  }

  summaries.sort((a, b) => b.coverageDocs - a.coverageDocs || a.key.localeCompare(b.key));
  const paged = summaries.slice(keyOffset, keyOffset + keyLimit);
  return {
    totalDocs,
    filteredDocs,
    totalKeys: summaries.length,
    remainingKeys: Math.max(0, summaries.length - (keyOffset + paged.length)),
    keys: paged,
  };
}
