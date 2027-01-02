import { signal, Storage } from "nsh";
import {
  type CellValue,
  type ConnectionConfig,
  type ConnectionGroup,
  type ConnectionStatusResult,
  type DatabaseInfo,
  type Dialect,
  type ObjectKind,
  type ObjectSummary,
  type RedisDbInfo,
  type ResultColumn,
  type SavedQueryFile,
  type SchemaInfo,
  type SqlHistoryEntry,
  type SqlSnippet,
  type TableMetadata,
  type VaultStatus,
  nativeApi,
} from "../../lib/native";
import { openInspector, statusInfo } from "../workspace";
import {
  mainActiveConnectionId,
  mainActiveDatabase,
  mainActiveSchema,
} from "../workspaceSessions";

let quickOpenSyncHandler: (() => void) | null = null;

/** Registers the quick-open sync callback to avoid circular imports with tab/session modules. */
export function registerQuickOpenSync(handler: () => void): void {
  quickOpenSyncHandler = handler;
}

/** Triggers quick-open entry synchronization if registered. */
export function triggerQuickOpenSync(): void {
  quickOpenSyncHandler?.();
}

export const activeConnectionId = mainActiveConnectionId;

/** Switches the active connection and resets per-connection status bar metrics. */
export function setActiveConnectionId(id: string | null): void {
  if (activeConnectionId() === id) return;
  activeConnectionId.set(id);
  const status = id ? connectedStatus()[id] : undefined;
  const cfg = id ? connections().find((c) => c.id === id) : undefined;
  statusInfo.set({
    connectionId: id ?? undefined,
    connected: Boolean(status),
    connectionLabel: cfg
      ? status
        ? `${cfg.name} · ${status.version}`
        : cfg.name
      : undefined,
  });
}
export const activeDatabase = mainActiveDatabase;
export const activeSchema = mainActiveSchema;

export interface InspectorTarget {
  connectionId: string;
  dialect: Dialect;
  database?: string | null;
  schema?: string | null;
  kind: "connection" | "database" | ObjectKind;
  name: string;
  summary?: ObjectSummary;
  metadata?: TableMetadata | null;
  ddl?: string | null;
  ddlLoaded?: boolean;
  ddlLoading?: boolean;
  ddlFailed?: boolean;
  loading?: boolean;
}

export interface PasswordPromptState {
  /** Monotonic identity for one auth attempt; preserved across field upgrades within the same attempt. */
  attemptId?: number;
  connectionId: string;
  connectionName: string;
  /** Whether to show the database password input (defaults to true). */
  needsDbPassword?: boolean;
  needsSshSecret: boolean;
  /** Already-entered secrets carried across a chained SSH -> DB prompt. */
  presetDbPassword?: string | null;
  presetSshSecret?: string | null;
  error?: string | null;
  parentWindowId?: string;
  /** Preserves whether the originating caller wants to mutate the main session's active connection. */
  updateActive?: boolean;
  /** Continuation invoked after interactive authentication succeeds (e.g. finish opening in originating session). */
  onConnected?: () => Promise<void> | void;
  /** Optional custom submit handler (e.g. ConnectionDialog Test Connection) instead of `connectToConnection`. */
  onSubmit?: (
    dbPassword: string | null,
    sshSecret: string | null,
  ) => Promise<{ ok: boolean; error?: string | null }>;
}

export const groups = signal<ConnectionGroup[]>([]);
export const connections = signal<ConnectionConfig[]>([]);
export const snippets = signal<SqlSnippet[]>([]);
export const connectedStatus = signal<Record<string, ConnectionStatusResult>>({});
export const connectingIds = signal<Record<string, boolean>>({});
/** Tracks in-flight database / schema / object list fetches for loading indicators. */
export const loadingScopes = signal<Record<string, boolean>>({});
/** Reference-counted per-connection active query/table/designer operations driving the top status pill sweep. */
export const connectionActivityByConn = signal<Record<string, number>>({});

/** Marks an active database operation on `connectionId` and returns an idempotent cleanup callback. */
export function beginConnectionActivity(connectionId: string | null | undefined): () => void {
  if (!connectionId) return () => {};
  connectionActivityByConn.update((prev) => ({
    ...prev,
    [connectionId]: (prev[connectionId] ?? 0) + 1,
  }));
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    connectionActivityByConn.update((prev) => {
      const cur = prev[connectionId] ?? 0;
      if (cur <= 1) {
        if (!(connectionId in prev)) return prev;
        const next = { ...prev };
        delete next[connectionId];
        return next;
      }
      return { ...prev, [connectionId]: cur - 1 };
    });
  };
}
/** Non-reactive cache of already-loaded object & schema scopes to avoid re-fetching on tree re-expand. */
export const loadedObjectScopes = new Set<string>();
export const loadedSchemaScopes = new Set<string>();
/** Bounded LRU cache of inspected object metadata/DDL to avoid unbounded growth across long sessions. */
const MAX_INSPECTED_CACHE = 64;
export const inspectedObjectCache = new Map<
  string,
  { metadata: TableMetadata | null; ddl: string | null; ddlLoaded: boolean }
>();
let inspectRequestSeq = 0;
export function getInspectRequestSeq(): number {
  return inspectRequestSeq;
}
export function nextInspectRequestSeq(): number {
  return ++inspectRequestSeq;
}

export function getInspectedCache(key: string) {
  const hit = inspectedObjectCache.get(key);
  if (!hit) return undefined;
  inspectedObjectCache.delete(key);
  inspectedObjectCache.set(key, hit);
  return hit;
}

export function setInspectedCache(
  key: string,
  val: { metadata: TableMetadata | null; ddl: string | null; ddlLoaded: boolean },
): void {
  if (inspectedObjectCache.has(key)) inspectedObjectCache.delete(key);
  inspectedObjectCache.set(key, val);
  while (inspectedObjectCache.size > MAX_INSPECTED_CACHE) {
    const oldest = inspectedObjectCache.keys().next().value;
    if (oldest === undefined) break;
    inspectedObjectCache.delete(oldest);
  }
}

/** Shared bounded completion column cache keyed by `connId::db::schema::table`. */
const MAX_COMPLETION_TABLES = 256;
const completionColumnsCache = new Map<string, string[]>();

export function completionTableKey(
  connectionId: string,
  database: string | null | undefined,
  schema: string | null | undefined,
  table: string,
): string {
  return `${connectionId}::${database ?? ""}::${schema ?? ""}::${table}`;
}

export function getCachedTableColumns(key: string): string[] | undefined {
  const hit = completionColumnsCache.get(key);
  if (!hit) return undefined;
  completionColumnsCache.delete(key);
  completionColumnsCache.set(key, hit);
  return hit;
}

export function setCachedTableColumns(key: string, columns: string[]): void {
  if (completionColumnsCache.has(key)) completionColumnsCache.delete(key);
  completionColumnsCache.set(key, columns);
  while (completionColumnsCache.size > MAX_COMPLETION_TABLES) {
    const oldest = completionColumnsCache.keys().next().value;
    if (oldest === undefined) break;
    completionColumnsCache.delete(oldest);
  }
}

export function clearCompletionColumnsForPrefix(prefix: string): void {
  for (const key of completionColumnsCache.keys()) {
    if (key.startsWith(prefix)) completionColumnsCache.delete(key);
  }
}

/** Per-connection monotonic generation bumped whenever caches are dropped on disconnect/removal. */
const connectionCacheGen = new Map<string, number>();
export function getConnCacheGen(connectionId: string): number {
  return connectionCacheGen.get(connectionId) ?? 0;
}
function bumpConnCacheGen(connectionId: string): void {
  connectionCacheGen.set(connectionId, getConnCacheGen(connectionId) + 1);
}

/** Per-scope monotonic generation so superseded `refreshAllObjects` batches cannot overwrite newer ones. */
export const scopeRefreshGen = new Map<string, number>();
/** Per-object monotonic sequence so overlapping `inspectObject` calls cannot overwrite newer cache entries. */
export const inspectKeySeq = new Map<string, number>();

/** Shared SQL execution history signal (avoids duplicating 100 entries per open Query tab). */
export const sqlHistory = signal<SqlHistoryEntry[]>([]);

export interface RecentConnectionEntry {
  id: string;
  lastConnectedAt: number;
}

export const RECENT_CONNECTIONS_STORAGE_KEY = "navidog.recent_connections.v1";
export const recentConnections = signal<RecentConnectionEntry[]>([]);
let recentConnectionsHydrated = false;

export async function hydrateRecentConnections(): Promise<void> {
  if (recentConnectionsHydrated) return;
  recentConnectionsHydrated = true;
  try {
    const raw = await Storage.getItem(RECENT_CONNECTIONS_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return;
    const cleaned = parsed
      .filter(
        (item): item is RecentConnectionEntry =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as RecentConnectionEntry).id === "string" &&
          typeof (item as RecentConnectionEntry).lastConnectedAt === "number",
      )
      .slice(0, 30);
    recentConnections.set(cleaned);
  } catch {
    // Ignore malformed storage payload.
  }
}

export function recordRecentConnection(connectionId: string): void {
  const now = Date.now();
  const next: RecentConnectionEntry[] = [
    { id: connectionId, lastConnectedAt: now },
    ...recentConnections().filter((entry) => entry.id !== connectionId),
  ].slice(0, 30);
  recentConnections.set(next);
  void Storage.setItem(RECENT_CONNECTIONS_STORAGE_KEY, JSON.stringify(next));
}

export function getLastConnectedId(): string | null {
  const validIds = new Set(connections().map((c) => c.id));
  for (const entry of recentConnections()) {
    if (validIds.has(entry.id)) return entry.id;
  }
  return null;
}

export function refreshSqlHistory(limit = 100): void {
  try {
    sqlHistory.set(nativeApi.listHistory(limit));
  } catch {
    // Ignore if store not ready
  }
}

export function clearLoadedScopesForConnection(connectionId: string): void {
  const objPrefix = `objs:${connectionId}:`;
  for (const key of loadedObjectScopes) {
    if (key.startsWith(objPrefix)) loadedObjectScopes.delete(key);
  }
  const scPrefix = `${connectionId}::`;
  for (const key of loadedSchemaScopes) {
    if (key.startsWith(scPrefix)) loadedSchemaScopes.delete(key);
  }
  for (const key of loadedQueryScopes) {
    if (key.startsWith(scPrefix)) loadedQueryScopes.delete(key);
  }
  for (const key of inspectedObjectCache.keys()) {
    if (key.startsWith(scPrefix)) inspectedObjectCache.delete(key);
  }
  clearCompletionColumnsForPrefix(scPrefix);
}

function omitKeysWithPrefix<T>(
  map: Record<string, T>,
  prefix: string,
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(map)) {
    if (k.startsWith(prefix)) {
      changed = true;
    } else {
      next[k] = v;
    }
  }
  return changed ? next : map;
}

/** Releases all cached databases, schemas, objects, saved queries, and quick-open entries for a connection. */
export function dropConnectionCaches(connectionId: string): void {
  bumpConnCacheGen(connectionId);
  clearLoadedScopesForConnection(connectionId);
  const prefix = `${connectionId}::`;
  databasesByConn.update((m) => {
    if (!(connectionId in m)) return m;
    const copy = { ...m };
    delete copy[connectionId];
    return copy;
  });
  redisDbsByConn.update((m) => {
    if (!(connectionId in m)) return m;
    const copy = { ...m };
    delete copy[connectionId];
    return copy;
  });
  schemasByConnDb.update((m) => omitKeysWithPrefix(m, prefix));
  objectsByScope.update((m) => omitKeysWithPrefix(m, prefix));
  savedQueriesByScope.update((m) => omitKeysWithPrefix(m, prefix));
  if (inspectorTarget()?.connectionId === connectionId) {
    inspectRequestSeq++;
    inspectorTarget.set(null);
  }
  triggerQuickOpenSync();
}
export const databasesByConn = signal<Record<string, DatabaseInfo[]>>({});
export const redisDbsByConn = signal<Record<string, RedisDbInfo[]>>({});
export const redisDbInvalidation = signal<{
  connectionId: string;
  db: number;
  seq: number;
} | null>(null);
let redisDbInvalidationSeq = 0;

/** Notifies open Redis key browsers to clear stale details and re-scan after an external DB flush. */
export function invalidateRedisDb(connectionId: string, db: number): void {
  redisDbInvalidationSeq += 1;
  redisDbInvalidation.set({ connectionId, db, seq: redisDbInvalidationSeq });
}
export const schemasByConnDb = signal<Record<string, SchemaInfo[]>>({});
export const objectsByScope = signal<Record<string, ObjectSummary[]>>({});
/** Saved `.sql` query files keyed by `queryScopeKey(connId, db, schema)`. */
export const savedQueriesByScope = signal<Record<string, SavedQueryFile[]>>({});
/** Non-reactive cache of scopes whose saved queries have already been read from disk. */
export const loadedQueryScopes = new Set<string>();

export function queryScopeKey(
  connectionId: string,
  database?: string | null,
  schema?: string | null,
): string {
  const db = database || "default";
  const sc = schema && schema !== db ? schema : "";
  return `${connectionId || "_local"}::${db}::${sc}`;
}

export function refreshSavedQueries(
  connectionId: string,
  database?: string | null,
  schema?: string | null,
): SavedQueryFile[] {
  const cid = connectionId || "_local";
  const db = database || "default";
  const sc = schema && schema !== db ? schema : null;
  const key = queryScopeKey(cid, db, sc);
  try {
    const list = nativeApi.listSavedQueries(cid, db, sc);
    loadedQueryScopes.add(key);
    savedQueriesByScope.update((m) => ({
      ...m,
      [key]: list,
    }));
    return list;
  } catch {
    return [];
  }
}

/** Lazily loads saved queries for a scope on first visit; subsequent switches use the cached list. */
export function ensureSavedQueriesLoaded(
  connectionId: string,
  database?: string | null,
  schema?: string | null,
): SavedQueryFile[] {
  const cid = connectionId || "_local";
  const db = database || "default";
  const sc = schema && schema !== db ? schema : null;
  const key = queryScopeKey(cid, db, sc);
  if (loadedQueryScopes.has(key)) {
    return savedQueriesByScope()[key] ?? [];
  }
  return refreshSavedQueries(connectionId, database, schema);
}
export type InspectorTabId = "general" | "fields" | "ddl" | "row";

export interface RowDetailTarget {
  tabId: string;
  tableName: string;
  connectionName?: string | null;
  database?: string | null;
  schema?: string | null;
  rowIndex: number;
  columns: ResultColumn[];
  values: CellValue[];
  /** Exact edit text parallel to `values`. */
  texts: string[];
  originalValues?: CellValue[];
  dirtyColumns: ReadonlySet<number>;
  editable: boolean;
  onEditCell: (colIndex: number, value: CellValue) => void;
  onEditText: (colIndex: number, text: string) => void;
}

export const inspectorTarget = signal<InspectorTarget | null>(null);
export const inspectorActiveTab = signal<InspectorTabId>("general");
export const rowDetailTarget = signal<RowDetailTarget | null>(null);
let activeRowDetailOwner: string | null = null;

export function openRowDetail(detail: RowDetailTarget): void {
  activeRowDetailOwner = detail.tabId;
  rowDetailTarget.set(detail);
  inspectorActiveTab.set("row");
  openInspector();
}

export function isRowDetailOwner(tabId: string): boolean {
  return activeRowDetailOwner === tabId;
}

export function updateRowDetailIfOwner(detail: RowDetailTarget): void {
  if (activeRowDetailOwner !== detail.tabId) return;
  rowDetailTarget.set(detail);
}

export function clearRowDetailForTab(tabId: string): void {
  if (activeRowDetailOwner === tabId) {
    activeRowDetailOwner = null;
    rowDetailTarget.set(null);
    if (inspectorActiveTab() === "row") inspectorActiveTab.set("general");
  }
}
export const passwordPrompt = signal<PasswordPromptState | null>(null);
let nextPasswordPromptAttemptSeq = 1;
export function nextPasswordPromptAttemptId(): number {
  return nextPasswordPromptAttemptSeq++;
}
export const connectionError = signal<string | null>(null);
export const connectionErrorById = signal<Record<string, string>>({});

export const vaultStatus = signal<VaultStatus>({
  mode: "machine",
  locked: false,
  secretCount: 0,
});

export interface MasterUnlockPromptState {
  error?: string | null;
  parentWindowId?: string;
  onUnlocked?: () => void;
}
export const masterUnlockPrompt = signal<MasterUnlockPromptState | null>(null);

export function refreshVaultStatus(): void {
  try {
    vaultStatus.set(nativeApi.vaultStatus());
  } catch {
    // Graceful fallback in isolated headless tests.
  }
}

/** Returns true when a native error indicates the Master Password vault is locked. */
export function isVaultLockedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return msg.includes("VAULT_LOCKED") || msg.toLowerCase().includes("vault is locked");
}

/**
 * Classifies a database or SSH connection error as a missing/rejected password error
 * so callers can trigger `PasswordPromptDialog` instead of displaying a dead-end error.
 */
export function classifyAuthError(
  err: unknown,
  cfg: Pick<ConnectionConfig, "dialect" | "ssh">,
): { needsDbPassword: boolean; needsSshSecret: boolean } | null {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const lower = msg.toLowerCase();

  if (cfg.ssh.enabled) {
    const isSshAuth =
      lower.includes("ssh authentication rejected") ||
      lower.includes("ssh password authentication failed") ||
      lower.includes("ssh public key authentication failed") ||
      lower.includes("the key is encrypted") ||
      (lower.includes("ssh key") &&
        (lower.includes("encrypted") ||
          lower.includes("passphrase") ||
          lower.includes("decrypt") ||
          lower.includes("password")));
    if (isSshAuth) {
      return { needsDbPassword: false, needsSshSecret: true };
    }
  }

  if (cfg.dialect === "sqlite") return null;

  const isDbAuth =
    lower.includes("access denied for user") ||
    lower.includes("using password: no") ||
    lower.includes("using password: yes") ||
    lower.includes("password authentication failed") ||
    lower.includes("no password supplied") ||
    lower.includes("password missing") ||
    lower.includes("fe_sendauth") ||
    lower.includes("noauth") ||
    lower.includes("wrongpass") ||
    lower.includes("authentication required") ||
    lower.includes("auth failed") ||
    lower.includes("invalid password") ||
    lower.includes("invalid username-password") ||
    lower.includes("client sent auth");
  if (isDbAuth) {
    return { needsDbPassword: true, needsSshSecret: false };
  }

  return null;
}

export function scopeKey(
  connectionId: string,
  database: string | null | undefined,
  schema: string | null | undefined,
  kind: ObjectKind,
): string {
  return `${connectionId}::${database ?? ""}::${schema ?? ""}::${kind}`;
}

export function getConnectionById(id: string | null | undefined): ConnectionConfig | undefined {
  if (!id) return undefined;
  return connections().find((c) => c.id === id);
}

