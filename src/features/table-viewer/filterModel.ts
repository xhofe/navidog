import type { FilterCondition, FilterOperator } from "../../lib/native";

/** Sentinel column value representing a row-level Raw SQL WHERE expression. */
export const RAW_SQL_COLUMN = "__raw_sql__";

export type ColumnFilterOperator = Exclude<FilterOperator, "rawSql">;

export interface FilterOperatorOption {
  value: ColumnFilterOperator;
  label: string;
}

/** Ordered TablePlus-aligned column filter operators. */
export const TABLEPLUS_OPERATORS: readonly FilterOperatorOption[] = [
  { value: "eq", label: "=" },
  { value: "neq", label: "!=" },
  { value: "lt", label: "<" },
  { value: "gt", label: ">" },
  { value: "lte", label: "<=" },
  { value: "gte", label: ">=" },
  { value: "contains", label: "Contains" },
  { value: "notContains", label: "Not Contains" },
  { value: "containsCi", label: "Contains (CI)" },
  { value: "notContainsCi", label: "Not Contains (CI)" },
  { value: "startsWith", label: "Starts With" },
  { value: "endsWith", label: "Ends With" },
  { value: "like", label: "LIKE" },
  { value: "notLike", label: "NOT LIKE" },
  { value: "in", label: "IN" },
  { value: "notIn", label: "NOT IN" },
  { value: "between", label: "BETWEEN" },
  { value: "isNull", label: "IS NULL" },
  { value: "isNotNull", label: "IS NOT NULL" },
] as const;

export interface FilterRowDraft {
  /** Monotonic UI-only key so `<Each>` preserves input focus across edits and row mutations. */
  id: string;
  enabled: boolean;
  /** Column name or `RAW_SQL_COLUMN`. */
  column: string;
  operator: ColumnFilterOperator;
  value: string;
}

let nextFilterRowSeq = 1;

export function createFilterRow(
  column = "",
  operator: ColumnFilterOperator = "eq",
  value = "",
  enabled = true,
): FilterRowDraft {
  return {
    id: `flt:${nextFilterRowSeq++}`,
    enabled,
    column,
    operator,
    value,
  };
}

export function isRawSqlRow(row: Pick<FilterRowDraft, "column">): boolean {
  return row.column === RAW_SQL_COLUMN;
}

export function isUnaryOperator(op: FilterOperator): boolean {
  return op === "isNull" || op === "isNotNull";
}

/** Converts a single UI filter row into a Rust `FilterCondition`, or `null` if incomplete. */
export function rowToNativeCondition(row: FilterRowDraft): FilterCondition | null {
  if (isRawSqlRow(row)) {
    const trimmed = row.value.trim();
    if (!trimmed) return null;
    return { column: "", operator: "rawSql", value: trimmed };
  }
  const col = row.column.trim();
  if (!col) return null;
  if (isUnaryOperator(row.operator)) {
    return { column: col, operator: row.operator, value: null };
  }
  return { column: col, operator: row.operator, value: row.value };
}

/** Converts all enabled UI filter rows into Rust `FilterCondition` items. */
export function rowsToNativeConditions(rows: readonly FilterRowDraft[]): FilterCondition[] {
  const out: FilterCondition[] = [];
  for (const row of rows) {
    if (!row.enabled) continue;
    const cond = rowToNativeCondition(row);
    if (cond) out.push(cond);
  }
  return out;
}

/**
 * Inserts a new filter row directly after `afterId` (or at the end when omitted).
 * Inherits `Raw SQL` mode if the anchor row is in `Raw SQL` mode, otherwise picks `defaultColumn`.
 */
export function insertRowAfter(
  rows: readonly FilterRowDraft[],
  afterId: string | null,
  defaultColumn: string,
): { rows: FilterRowDraft[]; inserted: FilterRowDraft } {
  const idx = afterId ? rows.findIndex((r) => r.id === afterId) : -1;
  const anchor = idx >= 0 ? rows[idx] : rows[rows.length - 1];
  const nextCol =
    anchor && isRawSqlRow(anchor)
      ? RAW_SQL_COLUMN
      : defaultColumn || anchor?.column || RAW_SQL_COLUMN;
  const inserted = createFilterRow(nextCol, "eq", "", true);
  if (idx < 0) {
    return { rows: [...rows, inserted], inserted };
  }
  const next = [...rows];
  next.splice(idx + 1, 0, inserted);
  return { rows: next, inserted };
}

/**
 * Removes a filter row by `targetId`. If it is the last remaining row, replaces it with a
 * fresh clean row so the panel stays ready for input.
 */
export function removeRowById(
  rows: readonly FilterRowDraft[],
  targetId: string,
  fallbackColumn: string,
): { rows: FilterRowDraft[]; nextActiveId: string; wasResetLast: boolean } {
  const idx = rows.findIndex((r) => r.id === targetId);
  if (idx < 0) {
    const existing = rows[0] ?? createFilterRow(fallbackColumn);
    return {
      rows: rows.length > 0 ? [...rows] : [existing],
      nextActiveId: existing.id,
      wasResetLast: false,
    };
  }
  if (rows.length <= 1) {
    const anchor = rows[0]!;
    const col = isRawSqlRow(anchor) ? RAW_SQL_COLUMN : fallbackColumn || anchor.column;
    const fresh = createFilterRow(col, "eq", "", true);
    return { rows: [fresh], nextActiveId: fresh.id, wasResetLast: true };
  }
  const next = rows.filter((r) => r.id !== targetId);
  const focusIdx = Math.min(idx, next.length - 1);
  return { rows: next, nextActiveId: next[focusIdx]!.id, wasResetLast: false };
}

/** Steps focus up (-1) or down (+1) across filter rows, clamping at the ends. */
export function stepActiveRowId(
  rows: readonly FilterRowDraft[],
  currentId: string | null,
  delta: -1 | 1,
): string | null {
  if (rows.length === 0) return null;
  const curIdx = currentId ? rows.findIndex((r) => r.id === currentId) : -1;
  if (curIdx < 0) return delta > 0 ? rows[0]!.id : rows[rows.length - 1]!.id;
  const nextIdx = Math.max(0, Math.min(rows.length - 1, curIdx + delta));
  return rows[nextIdx]!.id;
}
