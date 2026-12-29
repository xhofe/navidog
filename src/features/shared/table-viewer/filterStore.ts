import { Storage } from "nsh";
import { Application, isAvailable as desktopAvailable } from "nsh/desktop";
import type { FilterCondition, FilterOperator } from "../../../lib/native";
import {
  createFilterRow,
  TABLEPLUS_OPERATORS,
  type ColumnFilterOperator,
  type FilterRowDraft,
  type FilterRowMode,
} from "./filterModel";

export const TABLE_FILTER_STORAGE_KEY = "navidog.table-filters.v1";
const MAX_PERSISTED_TABLE_FILTERS = 200;

export interface PersistedFilterRow {
  enabled: boolean;
  mode: FilterRowMode;
  column: string;
  operator: ColumnFilterOperator;
  value: string;
}

export interface PersistedTableFilter {
  open: boolean;
  combinator: "and" | "or";
  rows: PersistedFilterRow[];
  appliedConditions: FilterCondition[];
  appliedCombinator: "and" | "or";
}

const VALID_COLUMN_OPERATORS = new Set<string>(TABLEPLUS_OPERATORS.map((o) => o.value));
const VALID_NATIVE_OPERATORS = new Set<string>([...VALID_COLUMN_OPERATORS, "rawSql"]);

const cache = new Map<string, PersistedTableFilter>();
let hydrated = false;
let quitHookRegistered = false;
let hydratePromise: Promise<void> | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let dirty = false;

/** Builds an unambiguous persistence key scoped to connection + database + schema + table. */
export function buildTableFilterKey(
  connectionId: string,
  database: string | null | undefined,
  schema: string | null | undefined,
  table: string,
): string {
  return JSON.stringify([connectionId, database ?? "", schema ?? "", table]);
}

function isCombinator(v: unknown): v is "and" | "or" {
  return v === "and" || v === "or";
}

function sanitizeRow(raw: unknown): PersistedFilterRow | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<PersistedFilterRow>;
  const mode: FilterRowMode = r.mode === "column" ? "column" : "rawSql";
  const operator: ColumnFilterOperator =
    typeof r.operator === "string" && VALID_COLUMN_OPERATORS.has(r.operator)
      ? (r.operator as ColumnFilterOperator)
      : "eq";
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : true,
    mode,
    column: typeof r.column === "string" ? r.column : "",
    operator,
    value: typeof r.value === "string" ? r.value : "",
  };
}

function sanitizeCondition(raw: unknown): FilterCondition | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Partial<FilterCondition>;
  if (typeof c.operator !== "string" || !VALID_NATIVE_OPERATORS.has(c.operator)) return null;
  return {
    column: typeof c.column === "string" ? c.column : "",
    operator: c.operator as FilterOperator,
    value: typeof c.value === "string" ? c.value : null,
  };
}

function sanitizeEntry(raw: unknown): PersistedTableFilter | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Partial<PersistedTableFilter>;
  const rows = Array.isArray(e.rows)
    ? e.rows.map(sanitizeRow).filter((r): r is PersistedFilterRow => r !== null)
    : [];
  if (rows.length === 0) return null;
  const combinator = isCombinator(e.combinator) ? e.combinator : "and";
  const appliedCombinator = isCombinator(e.appliedCombinator) ? e.appliedCombinator : combinator;
  const appliedConditions = Array.isArray(e.appliedConditions)
    ? e.appliedConditions
        .map(sanitizeCondition)
        .filter((c): c is FilterCondition => c !== null)
    : [];
  return {
    open: typeof e.open === "boolean" ? e.open : true,
    combinator,
    rows,
    appliedConditions,
    appliedCombinator,
  };
}

/** Returns true when a snapshot matches the pristine default state and needs no storage entry. */
export function isPristineTableFilter(entry: PersistedTableFilter): boolean {
  if (!entry.open || entry.combinator !== "and" || entry.appliedConditions.length > 0) {
    return false;
  }
  if (entry.rows.length !== 1) return false;
  const only = entry.rows[0]!;
  return only.enabled && only.mode === "rawSql" && only.value === "";
}

/** Converts UI `FilterRowDraft[]` into serializable rows (stripping ephemeral client IDs). */
export function serializeFilterRows(rows: readonly FilterRowDraft[]): PersistedFilterRow[] {
  return rows.map((r) => ({
    enabled: r.enabled,
    mode: r.mode,
    column: r.column,
    operator: r.operator,
    value: r.value,
  }));
}

/** Restores fresh `FilterRowDraft[]` with new monotonic client keys from persisted rows. */
export function deserializeFilterRows(rows: readonly PersistedFilterRow[]): FilterRowDraft[] {
  if (rows.length === 0) return [createFilterRow({ mode: "rawSql" })];
  return rows.map((r) =>
    createFilterRow({
      enabled: r.enabled,
      mode: r.mode,
      column: r.column,
      operator: r.operator,
      value: r.value,
    }),
  );
}

export function isTableFiltersHydrated(): boolean {
  return hydrated;
}

/** Hydrates persisted per-table filter snapshots from NSH `Storage` (idempotent). */
export async function hydrateTableFilters(): Promise<void> {
  if (desktopAvailable && !quitHookRegistered) {
    quitHookRegistered = true;
    Application.on("quit", () => flushTableFiltersPersist());
  }
  if (hydrated) return;
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    try {
      const raw = await Storage.getItem(TABLE_FILTER_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
            if (cache.has(key)) continue;
            const entry = sanitizeEntry(val);
            if (entry) cache.set(key, entry);
          }
          trimLru();
        }
      }
    } catch {
      // Ignore malformed or empty storage payloads.
    } finally {
      hydrated = true;
      hydratePromise = null;
    }
  })();
  return hydratePromise;
}

function trimLru(): void {
  while (cache.size > MAX_PERSISTED_TABLE_FILTERS) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

/** Reads the saved filter snapshot for a table (synchronously from the hydrated LRU cache). */
export function getSavedTableFilter(key: string): PersistedTableFilter | null {
  const entry = cache.get(key);
  if (!entry) return null;
  // Refresh LRU recency on read.
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

function writeStorageNow(): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  dirty = false;
  const payload: Record<string, PersistedTableFilter> = {};
  for (const [k, v] of cache) {
    payload[k] = v;
  }
  return Storage.setItem(TABLE_FILTER_STORAGE_KEY, JSON.stringify(payload));
}

function schedulePersist(): void {
  dirty = true;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (dirty) void writeStorageNow();
  }, 200);
}

/** Updates a table's filter snapshot in memory immediately and schedules disk persistence. */
export function saveTableFilter(
  key: string,
  entry: PersistedTableFilter,
  immediate = false,
): void {
  if (isPristineTableFilter(entry)) {
    if (!cache.delete(key)) return;
  } else {
    cache.delete(key);
    cache.set(key, entry);
    trimLru();
  }
  if (immediate) {
    void writeStorageNow();
  } else {
    schedulePersist();
  }
}

/** Flushes any pending debounced table filter write immediately (awaited by quit hooks & tests). */
export function flushTableFiltersPersist(): Promise<void> {
  if (!dirty) return Promise.resolve();
  return writeStorageNow();
}

/** Resets the in-memory hydration cache (for isolated unit tests). */
export function resetTableFiltersCacheForTest(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  dirty = false;
  hydrated = false;
  hydratePromise = null;
  cache.clear();
}
