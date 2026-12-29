import { signal, Storage } from "nsh";
import { Application, isAvailable as desktopAvailable } from "nsh/desktop";

export const DEFAULT_QUERY_SQL_STORAGE_KEY = "navidog.defaultQuerySql.v1";
const MAX_PERSISTED_DEFAULT_QUERIES = 200;
const MAX_CLOSED_QUERY_HISTORY = 10;

export interface ClosedQuerySnapshot {
  connectionId: string;
  database?: string;
  schema?: string;
  sql: string;
}

const defaultSqlCache = new Map<string, string>();
const closedQueryStack: ClosedQuerySnapshot[] = [];
export const closedQueryCount = signal(0);

let hydrated = false;
let quitHookRegistered = false;
let hydratePromise: Promise<void> | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let dirty = false;

/** Builds an unambiguous persistence key scoped to connection + database. */
export function buildDefaultQueryKey(
  connectionId: string,
  database?: string | null,
): string {
  return JSON.stringify([connectionId || "", database ?? ""]);
}

function trimLru(): void {
  while (defaultSqlCache.size > MAX_PERSISTED_DEFAULT_QUERIES) {
    const oldestKey = defaultSqlCache.keys().next().value;
    if (oldestKey === undefined) break;
    defaultSqlCache.delete(oldestKey);
  }
}

/** Hydrates persisted per-database default SQL buffers from NSH `Storage` (idempotent). */
export async function hydrateDefaultQuerySqls(): Promise<void> {
  if (desktopAvailable && !quitHookRegistered) {
    quitHookRegistered = true;
    Application.on("quit", () => flushDefaultQuerySqlsPersist());
  }
  if (hydrated) return;
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    try {
      const raw = await Storage.getItem(DEFAULT_QUERY_SQL_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
            if (defaultSqlCache.has(key)) continue;
            if (typeof val === "string") {
              defaultSqlCache.set(key, val);
            }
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

/** Reads the last-used default SQL for a connection + database scope. */
export function getDefaultQuerySql(connectionId: string, database?: string | null): string {
  const key = buildDefaultQueryKey(connectionId, database);
  const value = defaultSqlCache.get(key);
  if (value === undefined) return "";
  // Refresh LRU recency on read.
  defaultSqlCache.delete(key);
  defaultSqlCache.set(key, value);
  return value;
}

function writeStorageNow(): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  dirty = false;
  const payload: Record<string, string> = {};
  for (const [key, value] of defaultSqlCache) {
    payload[key] = value;
  }
  return Storage.setItem(DEFAULT_QUERY_SQL_STORAGE_KEY, JSON.stringify(payload));
}

function schedulePersist(): void {
  dirty = true;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (dirty) void writeStorageNow();
  }, 200);
}

/** Saves the default SQL buffer for a connection + database scope and schedules disk persistence. */
export function saveDefaultQuerySql(
  connectionId: string,
  database: string | null | undefined,
  sqlText: string,
  immediate = false,
): void {
  const key = buildDefaultQueryKey(connectionId, database);
  const prev = defaultSqlCache.get(key);
  if (prev === sqlText) {
    if (immediate && dirty) {
      void writeStorageNow();
    }
    return;
  }
  defaultSqlCache.delete(key);
  defaultSqlCache.set(key, sqlText);
  trimLru();
  if (immediate) {
    void writeStorageNow();
  } else {
    schedulePersist();
  }
}

/** Flushes any pending debounced default-SQL write immediately. */
export function flushDefaultQuerySqlsPersist(): Promise<void> {
  if (!dirty) return Promise.resolve();
  return writeStorageNow();
}

/** Pushes a closed non-default SQL tab onto the recent recovery stack (ignoring blank tabs). */
export function pushClosedQueryTab(snapshot: ClosedQuerySnapshot): void {
  if (snapshot.sql.trim().length === 0) return;
  closedQueryStack.push(snapshot);
  while (closedQueryStack.length > MAX_CLOSED_QUERY_HISTORY) {
    closedQueryStack.shift();
  }
  closedQueryCount.set(closedQueryStack.length);
}

/** Pops the most recently closed non-default SQL tab for reopening. */
export function popClosedQueryTab(): ClosedQuerySnapshot | null {
  const item = closedQueryStack.pop() ?? null;
  closedQueryCount.set(closedQueryStack.length);
  return item;
}

/** Resets in-memory caches and closed-tab history (for isolated unit tests). */
export function resetQueryDraftStoreForTest(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  dirty = false;
  hydrated = false;
  hydratePromise = null;
  defaultSqlCache.clear();
  closedQueryStack.length = 0;
  closedQueryCount.set(0);
}
