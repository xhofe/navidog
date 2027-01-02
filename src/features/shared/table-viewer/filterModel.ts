import type { FilterCondition, FilterOperator } from "../../../lib/native";

export type FilterRowMode = "rawSql" | "column";

export type ColumnFilterOperator = Exclude<FilterOperator, "rawSql">;

export type OperatorLabelKey =
  | "grid.op_contains"
  | "grid.op_not_contains"
  | "grid.op_contains_ci"
  | "grid.op_not_contains_ci"
  | "grid.op_starts_with"
  | "grid.op_ends_with";

export interface FilterOperatorOption {
  value: ColumnFilterOperator;
  /** Literal SQL/symbol label for universal operators, or fallback label. */
  label: string;
  /** Translation key for prose operators so non-English locales render localized text. */
  labelKey?: OperatorLabelKey;
}

/** Ordered TablePlus-aligned column filter operators. */
export const TABLEPLUS_OPERATORS: readonly FilterOperatorOption[] = [
  { value: "eq", label: "=" },
  { value: "neq", label: "!=" },
  { value: "lt", label: "<" },
  { value: "gt", label: ">" },
  { value: "lte", label: "<=" },
  { value: "gte", label: ">=" },
  { value: "contains", label: "Contains", labelKey: "grid.op_contains" },
  { value: "notContains", label: "Not Contains", labelKey: "grid.op_not_contains" },
  { value: "containsCi", label: "Contains (CI)", labelKey: "grid.op_contains_ci" },
  { value: "notContainsCi", label: "Not Contains (CI)", labelKey: "grid.op_not_contains_ci" },
  { value: "startsWith", label: "Starts With", labelKey: "grid.op_starts_with" },
  { value: "endsWith", label: "Ends With", labelKey: "grid.op_ends_with" },
  { value: "like", label: "LIKE" },
  { value: "notLike", label: "NOT LIKE" },
  { value: "in", label: "IN" },
  { value: "notIn", label: "NOT IN" },
  { value: "between", label: "BETWEEN" },
  { value: "isNull", label: "IS NULL" },
  { value: "isNotNull", label: "IS NOT NULL" },
] as const;

/** Unambiguous Select option encoding so a real column named `__raw_sql__` never collides with Raw SQL mode. */
export const RAW_SQL_OPTION_VALUE = "mode:raw_sql";
export const COLUMN_OPTION_PREFIX = "col:";

export function encodeColumnOption(row: Pick<FilterRowDraft, "mode" | "column">): string | null {
  if (row.mode === "rawSql") return RAW_SQL_OPTION_VALUE;
  return row.column.length > 0 ? `${COLUMN_OPTION_PREFIX}${row.column}` : null;
}

export function encodeRealColumnOption(columnName: string): string {
  return `${COLUMN_OPTION_PREFIX}${columnName}`;
}

export function decodeColumnOption(
  optionValue: string,
): { mode: "rawSql" } | { mode: "column"; column: string } {
  if (optionValue === RAW_SQL_OPTION_VALUE) {
    return { mode: "rawSql" };
  }
  if (optionValue.startsWith(COLUMN_OPTION_PREFIX)) {
    return { mode: "column", column: optionValue.slice(COLUMN_OPTION_PREFIX.length) };
  }
  return { mode: "column", column: optionValue };
}

export interface FilterRowDraft {
  /** Monotonic UI-only key so `<Each>` preserves input focus across edits and row mutations. */
  id: string;
  enabled: boolean;
  /** Distinguishes row-level Raw SQL mode from structured column predicates. */
  mode: FilterRowMode;
  /** Verbatim table column name when `mode === "column"` (may contain leading/trailing spaces). */
  column: string;
  operator: ColumnFilterOperator;
  value: string;
}

export interface CreateFilterRowOptions {
  mode?: FilterRowMode;
  column?: string;
  operator?: ColumnFilterOperator;
  value?: string;
  enabled?: boolean;
}

let nextFilterRowSeq = 1;

/** Creates a new filter row, defaulting to `Raw SQL` mode to match TablePlus. */
export function createFilterRow(opts: CreateFilterRowOptions = {}): FilterRowDraft {
  const mode: FilterRowMode = opts.mode ?? (opts.column ? "column" : "rawSql");
  return {
    id: `flt:${nextFilterRowSeq++}`,
    enabled: opts.enabled ?? true,
    mode,
    column: opts.column ?? "",
    operator: opts.operator ?? "eq",
    value: opts.value ?? "",
  };
}

export function isRawSqlRow(row: Pick<FilterRowDraft, "mode">): boolean {
  return row.mode === "rawSql";
}

export function isUnaryOperator(op: FilterOperator): boolean {
  return op === "isNull" || op === "isNotNull";
}

export type FilterValidationError = "invalid_between";

/** Validates a single row before applying so malformed BETWEEN bounds are surfaced instead of dropped. */
export function validateFilterRow(row: FilterRowDraft): FilterValidationError | null {
  if (row.mode !== "column" || row.operator !== "between") return null;
  const trimmed = row.value.trim();
  if (!trimmed) return "invalid_between";
  if (trimmed.includes(",")) {
    const commaIdx = trimmed.indexOf(",");
    const low = trimmed.slice(0, commaIdx).trim();
    const high = trimmed.slice(commaIdx + 1).trim();
    return low.length > 0 && high.length > 0 ? null : "invalid_between";
  }
  const lower = trimmed.toLowerCase();
  const andIdx = lower.indexOf(" and ");
  if (andIdx >= 0) {
    const low = trimmed.slice(0, andIdx).trim();
    const high = trimmed.slice(andIdx + 5).trim();
    return low.length > 0 && high.length > 0 ? null : "invalid_between";
  }
  return null;
}

/** Validates all enabled rows and returns the first validation error, if any. */
export function validateFilterRows(rows: readonly FilterRowDraft[]): FilterValidationError | null {
  for (const row of rows) {
    if (!row.enabled) continue;
    const err = validateFilterRow(row);
    if (err) return err;
  }
  return null;
}

/** Converts a single UI filter row into a Rust `FilterCondition`, or `null` if incomplete. */
export function rowToNativeCondition(row: FilterRowDraft): FilterCondition | null {
  if (isRawSqlRow(row)) {
    const trimmed = row.value.trim();
    if (!trimmed) return null;
    return { column: "", operator: "rawSql", value: trimmed };
  }
  // Use trimming only to check completeness; preserve verbatim column names (e.g. `" code "`).
  if (row.column.trim().length === 0) return null;
  if (isUnaryOperator(row.operator)) {
    return { column: row.column, operator: row.operator, value: null };
  }
  return { column: row.column, operator: row.operator, value: row.value };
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
 * Inherits `Raw SQL` mode if the anchor row is in `Raw SQL` mode; otherwise picks `defaultColumn`.
 */
export function insertRowAfter(
  rows: readonly FilterRowDraft[],
  afterId: string | null,
  defaultColumn: string,
): { rows: FilterRowDraft[]; inserted: FilterRowDraft } {
  const idx = afterId ? rows.findIndex((r) => r.id === afterId) : -1;
  const anchor = idx >= 0 ? rows[idx] : rows[rows.length - 1];
  const inserted =
    !anchor || isRawSqlRow(anchor)
      ? createFilterRow({ mode: "rawSql" })
      : defaultColumn.length > 0 || anchor.column.length > 0
        ? createFilterRow({ mode: "column", column: defaultColumn || anchor.column })
        : createFilterRow({ mode: "rawSql" });
  if (idx < 0) {
    return { rows: [...rows, inserted], inserted };
  }
  const next = [...rows];
  next.splice(idx + 1, 0, inserted);
  return { rows: next, inserted };
}

/**
 * Removes a filter row by `targetId`. If it is the last remaining row, replaces it with a
 * fresh clean `Raw SQL` row so the panel stays ready for input.
 */
export function removeRowById(
  rows: readonly FilterRowDraft[],
  targetId: string,
): { rows: FilterRowDraft[]; nextActiveId: string; wasResetLast: boolean } {
  const idx = rows.findIndex((r) => r.id === targetId);
  if (idx < 0) {
    const existing = rows[0] ?? createFilterRow({ mode: "rawSql" });
    return {
      rows: rows.length > 0 ? [...rows] : [existing],
      nextActiveId: existing.id,
      wasResetLast: false,
    };
  }
  if (rows.length <= 1) {
    const fresh = createFilterRow({ mode: "rawSql" });
    return { rows: [fresh], nextActiveId: fresh.id, wasResetLast: true };
  }
  const next = rows.filter((r) => r.id !== targetId);
  const focusIdx = Math.min(idx, next.length - 1);
  return { rows: next, nextActiveId: next[focusIdx]!.id, wasResetLast: false };
}

export interface SingleLineEdit {
  /** The single-line text the row holds after the edit. */
  value: string;
  /** What turns the multi-line text the editor reported back into `value`, as offsets into it. */
  start: number;
  end: number;
  replacement: string;
}

/**
 * Resolves an edit that put a line break into a single-line editor.
 * Return only adds whitespace around its break, so the text before it comes back as it was;
 * a pasted multi-line snippet keeps its content, with each break becoming one space.
 */
export function resolveSingleLineEdit(previous: string, next: string): SingleLineEdit | null {
  if (!/[\r\n]/.test(next)) return null;
  const shortest = Math.min(previous.length, next.length);
  let start = 0;
  while (start < shortest && previous[start] === next[start]) start++;
  let tail = 0;
  while (
    tail < shortest - start &&
    previous[previous.length - 1 - tail] === next[next.length - 1 - tail]
  ) {
    tail++;
  }
  const end = next.length - tail;
  const inserted = next.slice(start, end);
  const before = next.slice(0, start);
  const after = next.slice(end);
  let replacement: string;
  if (inserted.trim().length === 0) {
    replacement = previous.slice(start, previous.length - tail);
  } else {
    const leadingBreak = /^[\r\n]+/.test(inserted);
    const trailingBreak = /[\r\n]+$/.test(inserted);
    const core = inserted
      .replace(/^[\r\n]+|[\r\n]+$/g, "")
      .replace(/\s*[\r\n]+\s*/g, " ");
    const prefix = leadingBreak && before.length > 0 && !/\s$/.test(before) ? " " : "";
    const suffix = trailingBreak && after.length > 0 && !/^\s/.test(after) ? " " : "";
    replacement = `${prefix}${core}${suffix}`;
  }
  return { value: before + replacement + after, start, end, replacement };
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
