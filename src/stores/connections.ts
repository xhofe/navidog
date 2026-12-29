import { signal, Storage } from "nsh";
import { t } from "nsh/i18n";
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
} from "../lib/native";
import type { IconName } from "../components";
import { quickOpenEntries, type QuickObjectEntry } from "../features/shared/command-palette/CommandPalettes";
import { OBJECT_CATEGORIES } from "../features/shared/navigator/navigatorTypes";
import {
  getDefaultQuerySql,
  popClosedQueryTab,
} from "../features/shared/query/queryDraftStore";
import {
  closeConnectionManager,
  closeConnectionDialog,
  closeWorkspaceTab,
  connectionDialogState,
  focusObjectsTab,
  openEditConnectionDialog as openEditConnDialog,
  openInspector,
  resolveActiveParentWindowId,
  statusInfo,
  tabsById,
  updateWorkspaceTab,
} from "./workspace";
import {
  addOpenedDatabaseToSession,
  allocateWorkspaceForConnectionManagerWithMeta,
  closeExtraWorkspaceSession,
  extraWorkspaceSessions,
  getFocusedWorkspaceSession,
  mainActiveConnectionId,
  mainActiveDatabase,
  mainActiveSchema,
  mainWorkspaceSession,
  openedDbKey,
  openTabInSession,
  removeConnectionFromAllSessions,
  switchActiveDatabaseInSession,
  type WorkspaceSession,
} from "./workspaceSessions";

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
  connectionId: string;
  connectionName: string;
  needsSshSecret: boolean;
  error?: string | null;
  parentWindowId?: string;
  /** Preserves whether the originating caller wants to mutate the main session's active connection. */
  updateActive?: boolean;
  /** Continuation invoked after interactive authentication succeeds (e.g. finish opening in originating session). */
  onConnected?: () => Promise<void> | void;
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
const loadedObjectScopes = new Set<string>();
const loadedSchemaScopes = new Set<string>();
/** Bounded LRU cache of inspected object metadata/DDL to avoid unbounded growth across long sessions. */
const MAX_INSPECTED_CACHE = 64;
const inspectedObjectCache = new Map<
  string,
  { metadata: TableMetadata | null; ddl: string | null; ddlLoaded: boolean }
>();
let inspectRequestSeq = 0;

function getInspectedCache(key: string) {
  const hit = inspectedObjectCache.get(key);
  if (!hit) return undefined;
  inspectedObjectCache.delete(key);
  inspectedObjectCache.set(key, hit);
  return hit;
}

function setInspectedCache(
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
function getConnCacheGen(connectionId: string): number {
  return connectionCacheGen.get(connectionId) ?? 0;
}
function bumpConnCacheGen(connectionId: string): void {
  connectionCacheGen.set(connectionId, getConnCacheGen(connectionId) + 1);
}

/** Per-scope monotonic generation so superseded `refreshAllObjects` batches cannot overwrite newer ones. */
const scopeRefreshGen = new Map<string, number>();
/** Per-object monotonic sequence so overlapping `inspectObject` calls cannot overwrite newer cache entries. */
const inspectKeySeq = new Map<string, number>();

/** Shared SQL execution history signal (avoids duplicating 100 entries per open Query tab). */
export const sqlHistory = signal<SqlHistoryEntry[]>([]);

export interface RecentConnectionEntry {
  id: string;
  lastConnectedAt: number;
}

const RECENT_CONNECTIONS_STORAGE_KEY = "navidog.recent_connections.v1";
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

function clearLoadedScopesForConnection(connectionId: string): void {
  const objPrefix = `objs:${connectionId}:`;
  for (const key of loadedObjectScopes) {
    if (key.startsWith(objPrefix)) loadedObjectScopes.delete(key);
  }
  const scPrefix = `${connectionId}::`;
  for (const key of loadedSchemaScopes) {
    if (key.startsWith(scPrefix)) loadedSchemaScopes.delete(key);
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
  syncQuickOpenEntries();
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
  try {
    const list = nativeApi.listSavedQueries(cid, db, sc);
    savedQueriesByScope.update((m) => ({
      ...m,
      [queryScopeKey(cid, db, sc)]: list,
    }));
    return list;
  } catch {
    return [];
  }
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

export function createDefaultConnection(dialect: Dialect = "postgres"): ConnectionConfig {
  const port =
    dialect === "mysql" || dialect === "mariadb"
      ? 3306
      : dialect === "postgres"
        ? 5432
        : dialect === "redis"
          ? 6379
          : 0;
  return {
    id: "",
    name: "",
    dialect,
    groupId: null,
    color: null,
    host: dialect === "sqlite" ? "" : "127.0.0.1",
    port,
    username:
      dialect === "postgres"
        ? "postgres"
        : dialect === "sqlite" || dialect === "redis"
          ? ""
          : "root",
    database: dialect === "postgres" ? "postgres" : dialect === "redis" ? "0" : null,
    sqlitePath: dialect === "sqlite" ? ":memory:" : null,
    savePassword: true,
    connectTimeoutSecs: 10,
    readTimeoutSecs: 30,
    charset: dialect === "mysql" || dialect === "mariadb" ? "utf8mb4" : null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable" },
    ssh: {
      enabled: false,
      host: "",
      port: 22,
      username: "",
      authMethod: "password",
      privateKeyPath: null,
      saveSecret: false,
    },
    redis: {
      mode: "standalone",
      db: 0,
      sentinelMasterName: null,
      nodes: [],
      keySeparator: ":",
    },
    notes: null,
    aiPolicy: "full",
    aiRules: null,
  };
}

export function loadConnectionStore(): void {
  try {
    const store = nativeApi.loadStore();
    groups.set(store.groups ?? []);
    connections.set(store.connections ?? []);
    snippets.set(store.snippets ?? []);
    syncQuickOpenEntries();
    refreshVaultStatus();
  } catch {
    // Graceful fallback when running in isolated headless tests.
  }
}

export function saveConnectionConfig(
  cfg: ConnectionConfig,
  dbPassword?: string | null,
  sshSecret?: string | null,
): ConnectionConfig {
  const saved = nativeApi.saveConnection(cfg, dbPassword, sshSecret);
  loadConnectionStore();
  return saved;
}

export function duplicateConnectionConfig(id: string): void {
  const existing = getConnectionById(id);
  if (!existing) return;
  const copy: ConnectionConfig = {
    ...existing,
    id: "",
    name: `${existing.name} (Copy)`,
    ssl: { ...existing.ssl },
    ssh: { ...existing.ssh },
    extraParams: { ...(existing.extraParams ?? {}) },
  };
  saveConnectionConfig(copy);
}

export function saveConnectionGroup(
  name: string,
  id = "",
  parentId?: string | null,
): void {
  const trimmed = name.trim();
  if (!trimmed) return;
  const existing = id ? groups().find((g) => g.id === id) : undefined;
  const resolvedParent = parentId !== undefined ? parentId : (existing?.parentId ?? null);
  nativeApi.saveGroup({ id, name: trimmed, parentId: resolvedParent });
  loadConnectionStore();
}

export function isGroupDescendant(candidateId: string, ancestorId: string): boolean {
  const all = groups();
  let cur: string | null | undefined = candidateId;
  const seen = new Set<string>();
  while (cur) {
    if (cur === ancestorId) return true;
    if (seen.has(cur)) break;
    seen.add(cur);
    cur = all.find((g) => g.id === cur)?.parentId ?? null;
  }
  return false;
}

export function groupPathLabel(groupId: string): string {
  const all = groups();
  const parts: string[] = [];
  let cur: string | null | undefined = groupId;
  const seen = new Set<string>();
  while (cur) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const grp = all.find((g) => g.id === cur);
    if (!grp) break;
    parts.unshift(grp.name);
    cur = grp.parentId ?? null;
  }
  return parts.join(" / ");
}

/** Moves an existing group into `parentId` (or to root when `null`), preventing cycles. */
export function moveGroupToGroup(groupId: string, parentId: string | null): boolean {
  const existing = groups().find((g) => g.id === groupId);
  if (!existing) return false;
  const current = existing.parentId ?? null;
  if (current === parentId) return false;
  if (parentId && (parentId === groupId || isGroupDescendant(parentId, groupId))) {
    return false;
  }
  nativeApi.saveGroup({ ...existing, parentId });
  loadConnectionStore();
  return true;
}

export function removeConnectionGroup(id: string): void {
  nativeApi.deleteGroup(id);
  loadConnectionStore();
}

/** Moves an existing connection into `groupId` (or ungroups it when `null`). */
export function moveConnectionToGroup(connectionId: string, groupId: string | null): boolean {
  const existing = getConnectionById(connectionId);
  if (!existing) return false;
  const current = existing.groupId ?? null;
  if (current === groupId) return false;
  saveConnectionConfig({ ...existing, groupId });
  return true;
}

export function removeConnectionConfig(id: string): void {
  try {
    nativeApi.disconnect(id);
  } catch {
    // ignore if not connected
  }
  nativeApi.deleteConnection(id);
  connectedStatus.update((m) => {
    if (!(id in m)) return m;
    const copy = { ...m };
    delete copy[id];
    return copy;
  });
  if (activeConnectionId() === id) {
    setActiveConnectionId(null);
    activeDatabase.set(null);
    activeSchema.set(null);
  }
  removeConnectionFromAllSessions(id);
  const nextRecent = recentConnections().filter((entry) => entry.id !== id);
  if (nextRecent.length !== recentConnections().length) {
    recentConnections.set(nextRecent);
    void Storage.setItem(RECENT_CONNECTIONS_STORAGE_KEY, JSON.stringify(nextRecent));
  }
  dropConnectionCaches(id);
  loadConnectionStore();
}

export async function connectToConnection(
  id: string,
  dbPassword?: string | null,
  sshSecret?: string | null,
  options?: { updateActive?: boolean; onAfterAuth?: () => Promise<void> | void },
): Promise<boolean> {
  const cfg = getConnectionById(id);
  if (!cfg) return false;

  // If master-password vault is locked and this connection uses saved credentials,
  // prompt once for the single Master Password instead of failing silently.
  refreshVaultStatus();
  if (
    cfg.dialect !== "sqlite" &&
    dbPassword === undefined &&
    vaultStatus().locked &&
    (cfg.savePassword || nativeApi.hasSavedPassword(id))
  ) {
    masterUnlockPrompt.set({
      error: null,
      parentWindowId: resolveActiveParentWindowId(),
      onUnlocked: () => {
        if (options?.onAfterAuth) {
          void options.onAfterAuth();
        } else {
          void connectToConnection(id, undefined, undefined, options);
        }
      },
    });
    return false;
  }

  // Ask password interactively if user opted out of saving credentials.
  if (
    cfg.dialect !== "sqlite" &&
    !cfg.savePassword &&
    dbPassword === undefined &&
    !nativeApi.hasSavedPassword(id)
  ) {
    passwordPrompt.set({
      connectionId: id,
      connectionName: cfg.name,
      needsSshSecret: cfg.ssh.enabled && !cfg.ssh.saveSecret,
      error: null,
      parentWindowId: resolveActiveParentWindowId(),
      updateActive: options?.updateActive,
      onConnected: options?.onAfterAuth,
    });
    return false;
  }

  connectingIds.update((m) => ({ ...m, [id]: true }));
  connectionError.set(null);
  connectionErrorById.update((m) => {
    if (!(id in m)) return m;
    const copy = { ...m };
    delete copy[id];
    return copy;
  });
  try {
    const status = await nativeApi.connect(id, dbPassword ?? null, sshSecret ?? null);
    connectedStatus.update((m) => ({ ...m, [id]: status }));
    const shouldUpdateActive = options?.updateActive !== false;
    if (shouldUpdateActive) {
      setActiveConnectionId(id);
    }
    recordRecentConnection(id);
    passwordPrompt.set(null);
    statusInfo.set({
      connectionId: id,
      connectionLabel: `${cfg.name} · ${status.version}`,
      connected: true,
      elapsedMs: status.latencyMs,
    });
    const hasSessionScope = getSessionsForConnection(id).some(
      (session) =>
        Boolean(session.activeConnectionId() === id && session.activeDatabase()) ||
        session.openedDatabases().some((entry) => entry.connectionId === id),
    );
    if (!shouldUpdateActive || hasSessionScope) {
      await refreshDatabases(id, { preserveSelection: true });
      if (hasSessionScope) {
        await refreshActiveSessionScopesForConnection(id);
      }
    } else {
      await refreshDatabases(id, { selectDefault: true });
    }
    if (shouldUpdateActive) {
      selectConnectionInspector(cfg);
    }
    refreshSqlHistory();
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    connectionError.set(msg);
    connectionErrorById.update((m) => ({ ...m, [id]: msg }));
    if (passwordPrompt()?.connectionId === id) {
      passwordPrompt.update((p) => (p ? { ...p, error: msg } : null));
    }
    return false;
  } finally {
    connectingIds.update((m) => {
      const copy = { ...m };
      delete copy[id];
      return copy;
    });
  }
}

function getSessionsForConnection(connectionId: string): WorkspaceSession[] {
  return [mainWorkspaceSession, ...extraWorkspaceSessions()].filter(
    (session) =>
      session.activeConnectionId() === connectionId ||
      session.openedDatabases().some((entry) => entry.connectionId === connectionId),
  );
}

/**
 * Refreshes the active database/schema objects for every workspace session
 * currently viewing `connectionId`, preserving each session's selected scope.
 */
async function refreshActiveSessionScopesForConnection(connectionId: string): Promise<void> {
  const cfg = getConnectionById(connectionId);
  if (!cfg || cfg.dialect === "redis") return;

  const sessions = getSessionsForConnection(connectionId);
  const refreshedScopes = new Set<string>();
  const tasks: Promise<void>[] = [];

  for (const session of sessions) {
    if (session.activeConnectionId() !== connectionId) continue;
    const activeDb = session.activeDatabase();
    const openedForConn =
      session
        .openedDatabases()
        .find((entry) => entry.connectionId === connectionId && entry.database === activeDb) ??
      session.openedDatabases().find((entry) => entry.connectionId === connectionId);
    const db =
      activeDb ??
      openedForConn?.database ??
      (cfg.dialect === "sqlite" ? "main" : cfg.database?.trim() || null);
    if (!db) continue;

    if (session.activeDatabase() !== db) {
      session.activeDatabase.set(db);
    }

    if (cfg.dialect === "postgres") {
      const requestedSchema = session.activeSchema() ?? openedForConn?.schema ?? null;
      const capturedSeq = openDbSessionSeq.get(session.windowId) ?? 0;
      tasks.push(
        (async () => {
          await ensureSchemasLoaded(connectionId, db);
          // Reject stale completion if the user switched database/connection during await.
          if (
            (openDbSessionSeq.get(session.windowId) ?? 0) !== capturedSeq ||
            session.activeConnectionId() !== connectionId ||
            session.activeDatabase() !== db
          ) {
            return;
          }
          const schemas = schemasByConnDb()[`${connectionId}::${db}`] ?? [];
          const targetSchema =
            requestedSchema && schemas.some((s) => s.name === requestedSchema)
              ? requestedSchema
              : schemas.some((s) => s.name === "public")
                ? "public"
                : schemas[0]?.name ?? requestedSchema ?? "public";
          session.activeSchema.set(targetSchema);
          const dedupeKey = `${connectionId}::${db}::${targetSchema}`;
          if (refreshedScopes.has(dedupeKey)) return;
          refreshedScopes.add(dedupeKey);
          await refreshAllObjects(connectionId, db, targetSchema);
        })(),
      );
    } else {
      session.activeSchema.set(null);
      const dedupeKey = `${connectionId}::${db}::`;
      if (refreshedScopes.has(dedupeKey)) continue;
      refreshedScopes.add(dedupeKey);
      tasks.push(refreshAllObjects(connectionId, db, null));
    }
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}

/**
 * Reconnects an existing connection in place without closing opened databases,
 * open workspace tabs, or unmounting active editors (keeping `connectedStatus`
 * live until reconnect fails), then refreshes database lists and active objects.
 */
export async function reconnectConnection(
  id: string,
  options?: { updateActive?: boolean },
): Promise<boolean> {
  const cfg = getConnectionById(id);
  if (!cfg) return false;

  connectingIds.update((m) => ({ ...m, [id]: true }));
  try {
    try {
      nativeApi.disconnect(id);
    } catch {
      // ignore
    }
    dropConnectionCaches(id);
    const ok = await connectToConnection(id, undefined, undefined, options);
    if (!ok) {
      connectedStatus.update((m) => {
        if (!(id in m)) return m;
        const copy = { ...m };
        delete copy[id];
        return copy;
      });
    }
    return ok;
  } finally {
    connectingIds.update((m) => {
      if (!(id in m)) return m;
      const copy = { ...m };
      delete copy[id];
      return copy;
    });
  }
}

export function disconnectConnection(id: string): void {
  try {
    nativeApi.disconnect(id);
  } catch {
    // ignore
  }
  connectedStatus.update((m) => {
    if (!(id in m)) return m;
    const copy = { ...m };
    delete copy[id];
    return copy;
  });
  removeConnectionFromAllSessions(id);
  if (activeConnectionId() === id) {
    const remaining = Object.keys(connectedStatus());
    if (remaining.length > 0) {
      const fallbackId = remaining[0];
      setActiveConnectionId(fallbackId);
      const dbs = databasesByConn()[fallbackId] ?? [];
      const cfg = getConnectionById(fallbackId);
      const nextDb = cfg?.database || dbs[0]?.name || null;
      activeDatabase.set(nextDb);
      activeSchema.set(null);
    } else {
      setActiveConnectionId(null);
      activeDatabase.set(null);
      activeSchema.set(null);
    }
  }
  dropConnectionCaches(id);
}

/** Per-session monotonic token so stale `openDatabaseInSession` awaits cannot overwrite newer selections. */
const openDbSessionSeq = new Map<string, number>();

/**
 * Opens a database inside a specific workspace session: appends it to that
 * window's opened-database list, switches active scope, and loads objects/queries.
 */
export async function openDatabaseInSession(
  session: WorkspaceSession,
  connectionId: string,
  database: string,
  schema?: string | null,
): Promise<void> {
  const reqSeq = (openDbSessionSeq.get(session.windowId) ?? 0) + 1;
  openDbSessionSeq.set(session.windowId, reqSeq);
  const isCurrent = () => openDbSessionSeq.get(session.windowId) === reqSeq;

  const cfg = getConnectionById(connectionId);
  switchActiveDatabaseInSession(session, openedDbKey(connectionId, database));
  session.activeConnectionId.set(connectionId);
  session.activeDatabase.set(database);
  if (!cfg) return;
  if (cfg.dialect === "redis") {
    session.activeSchema.set(null);
    addOpenedDatabaseToSession(session, { connectionId, database, schema: null });
    return;
  }
  if (cfg.dialect === "postgres") {
    await ensureSchemasLoaded(connectionId, database);
    if (!isCurrent()) return;
    const schemas = schemasByConnDb()[`${connectionId}::${database}`] ?? [];
    const targetSchema =
      schema && schemas.some((s) => s.name === schema)
        ? schema
        : schemas.some((s) => s.name === "public")
          ? "public"
          : schemas[0]?.name ?? null;
    session.activeSchema.set(targetSchema);
    addOpenedDatabaseToSession(session, { connectionId, database, schema: targetSchema });
    await ensureObjectsLoaded(connectionId, database, targetSchema);
    if (!isCurrent()) return;
    refreshSavedQueries(connectionId, database, targetSchema);
  } else {
    session.activeSchema.set(null);
    addOpenedDatabaseToSession(session, { connectionId, database, schema: null });
    await ensureObjectsLoaded(connectionId, database, null);
    if (!isCurrent()) return;
    refreshSavedQueries(connectionId, database, null);
  }
}

/**
 * Connects to a saved connection inside the given workspace session.
 * - If the connection specifies a default database (or is SQLite/Redis), opens only that database.
 * - Otherwise opens the Open Database picker so the user chooses which database to open.
 */
export async function openConnectionInSession(
  session: WorkspaceSession,
  connectionId: string,
  dbPassword?: string | null,
  sshSecret?: string | null,
): Promise<boolean> {
  const cfg = getConnectionById(connectionId);
  if (!cfg) return false;

  if (!connectedStatus()[connectionId]) {
    const ok = await connectToConnection(connectionId, dbPassword, sshSecret, {
      updateActive: session.isMain,
      onAfterAuth: async () => {
        await openConnectionInSession(session, connectionId);
      },
    });
    if (!ok) return false;
  } else if (!databasesByConn()[connectionId]?.length) {
    await refreshDatabases(connectionId, { preserveSelection: true });
  }

  selectConnectionInspector(cfg);

  const specifiedDb =
    cfg.dialect === "sqlite"
      ? cfg.database?.trim() || "main"
      : cfg.dialect === "redis"
        ? `db${cfg.redis?.db ?? 0}`
        : cfg.database?.trim() || "";

  if (specifiedDb) {
    await openDatabaseInSession(session, connectionId, specifiedDb);
  } else {
    session.activeConnectionId.set(connectionId);
    session.activeDatabase.set(null);
    session.activeSchema.set(null);
    session.openDatabasePickerOpen.set(true);
  }
  return true;
}

/**
 * Connects from the standalone Connection Manager (`Cmd+N`):
 * opens in a new independent workspace window when a workspace is already active,
 * or reuses the main workspace when idle.
 */
export async function connectAndOpenWorkspace(id: string): Promise<boolean> {
  const cfg = getConnectionById(id);
  if (!cfg) return false;
  if (!connectedStatus()[id]) {
    const ok = await connectToConnection(id, undefined, undefined, {
      updateActive: false,
      onAfterAuth: async () => {
        await connectAndOpenWorkspace(id);
      },
    });
    if (!ok) return false;
  }
  const { session, createdExtra } = allocateWorkspaceForConnectionManagerWithMeta();
  const ok = await openConnectionInSession(session, id);
  if (ok) {
    closeConnectionManager();
  } else if (createdExtra) {
    closeExtraWorkspaceSession(session.windowId);
  }
  return ok;
}

/** Switches the active connection and database in the focused workspace session. */
export async function selectDatabaseForConnection(
  connectionId: string,
  database: string,
  schema?: string | null,
): Promise<void> {
  await openDatabaseInSession(getFocusedWorkspaceSession(), connectionId, database, schema);
}

export async function refreshDatabases(
  connectionId: string,
  options?: { preserveSelection?: boolean; selectDefault?: boolean },
): Promise<void> {
  const cfg = getConnectionById(connectionId);
  if (!cfg) return;
  clearLoadedScopesForConnection(connectionId);
  const loadKey = `dbs:${connectionId}`;
  loadingScopes.update((m) => ({ ...m, [loadKey]: true }));
  const shouldSelectDefault =
    options?.selectDefault === true &&
    options?.preserveSelection !== true &&
    activeConnectionId() === connectionId;
  try {
    if (cfg.dialect === "redis") {
      const redisDbs = await nativeApi.redisListDbs(connectionId);
      redisDbsByConn.update((m) => ({ ...m, [connectionId]: redisDbs }));
      databasesByConn.update((m) => ({
        ...m,
        [connectionId]: redisDbs.map((d) => ({
          name: d.name,
          charset: `${d.keyCount} keys`,
          collation: null,
          sizeBytes: null,
        })),
      }));
      if (!shouldSelectDefault) return;
      const preferredIdx = cfg.redis?.db ?? 0;
      const defaultDb =
        redisDbs.find((d) => d.index === preferredIdx)?.name ?? redisDbs[0]?.name ?? "db0";
      activeDatabase.set(defaultDb);
      activeSchema.set(null);
      return;
    }
    const dbs = await nativeApi.listDatabases(connectionId);
    databasesByConn.update((m) => ({ ...m, [connectionId]: dbs }));
    if (!shouldSelectDefault) return;
    const defaultDb =
      cfg.database ||
      (cfg.dialect === "sqlite" ? "main" : dbs[0]?.name ?? null);
    if (defaultDb) {
      activeDatabase.set(defaultDb);
      if (cfg.dialect === "postgres") {
        const schemas = await nativeApi.listSchemas(connectionId, defaultDb);
        const scKey = `${connectionId}::${defaultDb}`;
        schemasByConnDb.update((m) => ({
          ...m,
          [scKey]: schemas,
        }));
        loadedSchemaScopes.add(scKey);
        const defaultSchema = schemas.find((s) => s.name === "public")?.name ?? schemas[0]?.name ?? "public";
        activeSchema.set(defaultSchema);
        await refreshAllObjects(connectionId, defaultDb, defaultSchema);
      } else {
        activeSchema.set(null);
        await refreshAllObjects(connectionId, defaultDb, null);
      }
    }
  } catch (err) {
    connectionError.set(err instanceof Error ? err.message : String(err));
  } finally {
    loadingScopes.update((m) => {
      const next = { ...m };
      delete next[loadKey];
      return next;
    });
  }
}

const inFlightSchemaLoads = new Map<string, Promise<void>>();

/** Lazily loads PostgreSQL schemas for a database on first expand, awaiting any in-flight load. */
export async function ensureSchemasLoaded(connectionId: string, database: string): Promise<void> {
  const scKey = `${connectionId}::${database}`;
  if (loadedSchemaScopes.has(scKey)) return;
  const existing = inFlightSchemaLoads.get(scKey);
  if (existing) {
    await existing;
    return;
  }
  const loadKey = `schemas:${scKey}`;
  const promise = (async () => {
    loadingScopes.update((m) => ({ ...m, [loadKey]: true }));
    try {
      const schemas = await nativeApi.listSchemas(connectionId, database);
      schemasByConnDb.update((m) => ({ ...m, [scKey]: schemas }));
      loadedSchemaScopes.add(scKey);
    } catch {
      // Keep previous schema list on transient error.
    } finally {
      inFlightSchemaLoads.delete(scKey);
      loadingScopes.update((m) => {
        const next = { ...m };
        delete next[loadKey];
        return next;
      });
    }
  })();
  inFlightSchemaLoads.set(scKey, promise);
  await promise;
}

/** Lazily loads objects for a database/schema on first expand; subsequent re-expands use cache. */
export async function ensureObjectsLoaded(
  connectionId: string,
  database: string | null,
  schema: string | null,
): Promise<void> {
  const loadKey = `objs:${connectionId}:${database ?? ""}:${schema ?? ""}`;
  if (loadedObjectScopes.has(loadKey) || loadingScopes()[loadKey]) return;
  await refreshAllObjects(connectionId, database, schema);
}

export async function refreshAllObjects(
  connectionId: string,
  database: string | null,
  schema: string | null,
): Promise<void> {
  const cfg = getConnectionById(connectionId);
  if (!cfg) return;
  const loadKey = `objs:${connectionId}:${database ?? ""}:${schema ?? ""}`;
  const connGen = getConnCacheGen(connectionId);
  const myRefreshGen = (scopeRefreshGen.get(loadKey) ?? 0) + 1;
  scopeRefreshGen.set(loadKey, myRefreshGen);
  loadingScopes.update((m) => ({ ...m, [loadKey]: true }));
  const scopeInspPrefix = `${connectionId}::${database ?? ""}::${schema ?? ""}::`;
  for (const key of inspectedObjectCache.keys()) {
    if (key.startsWith(scopeInspPrefix)) inspectedObjectCache.delete(key);
  }
  clearCompletionColumnsForPrefix(scopeInspPrefix);
  const kinds: ObjectKind[] =
    cfg.dialect === "sqlite"
      ? ["table", "view", "trigger"]
      : cfg.dialect === "postgres"
        ? ["table", "view", "function", "procedure", "trigger"]
        : ["table", "view", "function", "procedure", "trigger", "event"];

  try {
    const batchedUpdates: Record<string, ObjectSummary[]> = {};
    await Promise.all(
      kinds.map(async (kind) => {
        try {
          const list = await nativeApi.listObjects(connectionId, kind, database, schema);
          batchedUpdates[scopeKey(connectionId, database, schema, kind)] = list;
        } catch {
          // Some dialects/privileges restrict events or procedures; skip cleanly.
        }
      }),
    );
    // Discard stale results if the connection was dropped or a newer refresh superseded this batch.
    if (connGen !== getConnCacheGen(connectionId) || scopeRefreshGen.get(loadKey) !== myRefreshGen) {
      return;
    }
    if (Object.keys(batchedUpdates).length > 0) {
      objectsByScope.update((m) => ({ ...m, ...batchedUpdates }));
    }
    refreshSavedQueries(connectionId, database, schema);
    loadedObjectScopes.add(loadKey);
    syncQuickOpenEntries();
  } finally {
    if (scopeRefreshGen.get(loadKey) === myRefreshGen) {
      loadingScopes.update((m) => {
        const next = { ...m };
        delete next[loadKey];
        return next;
      });
    }
  }
}

export function selectConnectionInspector(cfg: ConnectionConfig): void {
  inspectorTarget.set({
    connectionId: cfg.id,
    dialect: cfg.dialect,
    database: cfg.database,
    kind: "connection",
    name: cfg.name,
    loading: false,
  });
}

export async function inspectObject(
  connectionId: string,
  database: string | null | undefined,
  schema: string | null | undefined,
  kind: ObjectKind,
  name: string,
  summary?: ObjectSummary,
  forceRefresh = false,
): Promise<void> {
  const cfg = getConnectionById(connectionId);
  if (!cfg) return;
  const cacheKey = `${connectionId}::${database ?? ""}::${schema ?? ""}::${kind}::${name}`;
  const cached = !forceRefresh ? getInspectedCache(cacheKey) : undefined;
  const hasMetadata = kind !== "table" || cached?.metadata != null;
  const needDdlNow = inspectorActiveTab() === "ddl";
  const connGen = getConnCacheGen(connectionId);
  const mySeq = ++inspectRequestSeq;
  const myKeySeq = (inspectKeySeq.get(cacheKey) ?? 0) + 1;
  inspectKeySeq.set(cacheKey, myKeySeq);

  if (cached && hasMetadata && (!needDdlNow || cached.ddlLoaded)) {
    inspectorTarget.set({
      connectionId,
      dialect: cfg.dialect,
      database: database ?? null,
      schema: schema ?? null,
      kind,
      name,
      summary,
      metadata: cached.metadata,
      ddl: cached.ddl,
      ddlLoaded: cached.ddlLoaded,
      ddlLoading: false,
      loading: false,
    });
    return;
  }

  inspectorTarget.set({
    connectionId,
    dialect: cfg.dialect,
    database: database ?? null,
    schema: schema ?? null,
    kind,
    name,
    summary,
    metadata: cached?.metadata ?? null,
    ddl: cached?.ddl ?? null,
    ddlLoaded: cached?.ddlLoaded ?? false,
    ddlLoading: needDdlNow && !cached?.ddlLoaded,
    loading: !hasMetadata,
  });

  try {
    const metadataPromise =
      cached && hasMetadata
        ? Promise.resolve(cached.metadata)
        : kind === "table"
          ? nativeApi.describeTable(connectionId, name, database, schema)
          : Promise.resolve(null);
    const fetchDdlNow = needDdlNow && !cached?.ddlLoaded;
    const ddlPromise = fetchDdlNow
      ? nativeApi.objectDdl(connectionId, kind, name, database, schema).then(
          (value) => ({ ok: true as const, value }),
          () => ({ ok: false as const, value: "" }),
        )
      : Promise.resolve({ ok: Boolean(cached?.ddlLoaded), value: cached?.ddl ?? null });
    const [metadata, ddlRes] = await Promise.all([metadataPromise, ddlPromise]);
    // Do not repopulate cache or inspector after disconnect/drop or a newer inspection for this key.
    if (connGen !== getConnCacheGen(connectionId) || inspectKeySeq.get(cacheKey) !== myKeySeq) {
      return;
    }
    // Preserve DDL if `ensureInspectorDdlLoaded` completed while `describeTable` was pending.
    const latest = getInspectedCache(cacheKey);
    const ddlLoaded = (fetchDdlNow && ddlRes.ok) || Boolean(latest?.ddlLoaded) || Boolean(cached?.ddlLoaded);
    const ddl = fetchDdlNow
      ? ddlRes.value
      : latest?.ddlLoaded
        ? latest.ddl
        : (cached?.ddl ?? null);
    setInspectedCache(cacheKey, { metadata, ddl, ddlLoaded });
    if (metadata && kind === "table") {
      setCachedTableColumns(
        completionTableKey(connectionId, database, schema, name),
        metadata.columns.map((c) => c.name),
      );
    }
    if (mySeq !== inspectRequestSeq) return;
    inspectorTarget.set({
      connectionId,
      dialect: cfg.dialect,
      database: database ?? null,
      schema: schema ?? null,
      kind,
      name,
      summary,
      metadata,
      ddl,
      ddlLoaded,
      ddlLoading: false,
      ddlFailed: fetchDdlNow && !ddlRes.ok && !ddlLoaded,
      loading: false,
    });
  } catch {
    if (connGen !== getConnCacheGen(connectionId) || mySeq !== inspectRequestSeq) return;
    inspectorTarget.update((cur) =>
      cur ? { ...cur, loading: false, ddlLoading: false, ddlFailed: true } : null,
    );
  }
}

/** Lazily loads the DDL string for the currently inspected object when the DDL tab becomes active. */
export async function ensureInspectorDdlLoaded(): Promise<void> {
  const cur = inspectorTarget();
  if (
    !cur ||
    cur.kind === "connection" ||
    cur.kind === "database" ||
    cur.ddlLoaded ||
    cur.ddlLoading ||
    cur.ddlFailed
  ) {
    return;
  }
  const cacheKey = `${cur.connectionId}::${cur.database ?? ""}::${cur.schema ?? ""}::${cur.kind}::${cur.name}`;
  const cached = getInspectedCache(cacheKey);
  if (cached?.ddlLoaded) {
    inspectorTarget.update((t) =>
      t &&
      t.connectionId === cur.connectionId &&
      t.kind === cur.kind &&
      t.name === cur.name
        ? { ...t, ddl: cached.ddl, ddlLoaded: true, ddlLoading: false, ddlFailed: false }
        : t,
    );
    return;
  }

  const connGen = getConnCacheGen(cur.connectionId);
  const mySeq = inspectRequestSeq;
  inspectorTarget.update((t) =>
    t && t.connectionId === cur.connectionId && t.name === cur.name
      ? { ...t, ddlLoading: true, ddlFailed: false }
      : t,
  );
  try {
    const ddl = await nativeApi.objectDdl(
      cur.connectionId,
      cur.kind,
      cur.name,
      cur.database,
      cur.schema,
    );
    if (connGen !== getConnCacheGen(cur.connectionId)) return;
    const existing = getInspectedCache(cacheKey);
    setInspectedCache(cacheKey, {
      metadata: existing?.metadata ?? cur.metadata ?? null,
      ddl,
      ddlLoaded: true,
    });
    if (mySeq !== inspectRequestSeq) return;
    inspectorTarget.update((t) =>
      t &&
      t.connectionId === cur.connectionId &&
      t.kind === cur.kind &&
      t.name === cur.name
        ? { ...t, ddl, ddlLoaded: true, ddlLoading: false, ddlFailed: false }
        : t,
    );
  } catch {
    if (connGen !== getConnCacheGen(cur.connectionId) || mySeq !== inspectRequestSeq) return;
    inspectorTarget.update((t) =>
      t ? { ...t, ddlLoading: false, ddlFailed: true } : null,
    );
  }
}

/** Switches the Navicat Objects home tab to the given connection/database/schema and category. */
export function openObjectListTab(
  connectionId: string,
  database?: string | null,
  schema?: string | null,
  kind: ObjectKind = "table",
): void {
  setActiveConnectionId(connectionId);
  if (database !== undefined) activeDatabase.set(database);
  if (schema !== undefined) activeSchema.set(schema);
  focusObjectsTab(kind);
}

export function openTableTab(
  connectionId: string,
  table: string,
  database?: string | null,
  schema?: string | null,
  options?: { preview?: boolean },
): void {
  openTabInSession(getFocusedWorkspaceSession(), {
    id: `table:${connectionId}:${database ?? ""}:${schema ?? ""}:${table}`,
    kind: "table",
    title: table,
    connectionId,
    database: database ?? undefined,
    schema: schema ?? undefined,
    objectName: table,
    objectKind: "table",
    preview: options?.preview ?? false,
  });
}

function designerTitle(objectKind: ObjectKind, objectName?: string | null): string {
  const isNew = !objectName;
  switch (objectKind) {
    case "view":
      return isNew ? t("designer.view_title_new") : t("designer.view_title_edit", { name: objectName });
    case "function":
      return isNew
        ? t("designer.function_title_new")
        : t("designer.function_title_edit", { name: objectName });
    case "procedure":
      return isNew
        ? t("designer.procedure_title_new")
        : t("designer.procedure_title_edit", { name: objectName });
    case "trigger":
      return isNew
        ? t("designer.trigger_title_new")
        : t("designer.trigger_title_edit", { name: objectName });
    case "event":
      return isNew
        ? t("designer.event_title_new")
        : t("designer.event_title_edit", { name: objectName });
    default:
      return isNew
        ? t("designer.table_title_new")
        : t("designer.table_title_edit", { name: objectName });
  }
}

export function openDesignerTab(
  connectionId: string,
  objectKind: ObjectKind,
  objectName?: string | null,
  database?: string | null,
  schema?: string | null,
  options?: { preview?: boolean },
): void {
  openTabInSession(getFocusedWorkspaceSession(), {
    id: `designer:${connectionId}:${database ?? ""}:${schema ?? ""}:${objectKind}:${objectName ?? "new-" + Date.now()}`,
    kind: objectKind === "table" ? "table-designer" : "object-designer",
    title: designerTitle(objectKind, objectName),
    connectionId,
    database: database ?? undefined,
    schema: schema ?? undefined,
    objectName: objectName ?? undefined,
    objectKind,
    preview: options?.preview ?? false,
  });
}

export function openMaintenanceTab(
  connectionId: string,
  table: string,
  database?: string | null,
  schema?: string | null,
): void {
  openTabInSession(getFocusedWorkspaceSession(), {
    id: `maint:${connectionId}:${database ?? ""}:${schema ?? ""}:${table}`,
    kind: "maintenance",
    title: t("maintenance.title", { name: table }),
    connectionId,
    database: database ?? undefined,
    schema: schema ?? undefined,
    objectName: table,
    objectKind: "table",
  });
}

export function formatNewQueryTabTitle(
  _connectionName?: string | null,
  _database?: string | null,
): string {
  return t("query.tab_title");
}

export function openRedisBrowserTab(connectionId: string, dbIndex = 0): void {
  const conn = getConnectionById(connectionId);
  const dbName = `db${dbIndex}`;
  const session = getFocusedWorkspaceSession();
  session.activeConnectionId.set(connectionId);
  session.activeDatabase.set(dbName);
  openTabInSession(session, {
    id: `redis-browser:${connectionId}:${dbIndex}`,
    kind: "redis-browser",
    title: `${conn?.name ?? "Redis"} · ${dbName}`,
    connectionId,
    database: dbName,
  });
}

export function openRedisConsoleTab(
  connectionId: string,
  dbIndex = 0,
  initialCommand?: string,
): void {
  const conn = getConnectionById(connectionId);
  const dbName = `db${dbIndex}`;
  openTabInSession(getFocusedWorkspaceSession(), {
    id: `redis-console:${connectionId}:${Date.now()}`,
    kind: "redis-console",
    title: `${t("redis.console")}@${dbName}${conn ? ` (${conn.name})` : ""}`,
    connectionId,
    database: dbName,
    initialSql: initialCommand,
  });
}

export function openRedisInfoTab(connectionId: string): void {
  const conn = getConnectionById(connectionId);
  openTabInSession(getFocusedWorkspaceSession(), {
    id: `redis-info:${connectionId}`,
    kind: "redis-info",
    title: `${t("redis.server_info")}${conn ? ` · ${conn.name}` : ""}`,
    connectionId,
  });
}

export function openRedisPubSubTab(connectionId: string): void {
  const conn = getConnectionById(connectionId);
  openTabInSession(getFocusedWorkspaceSession(), {
    id: `redis-pubsub:${connectionId}`,
    kind: "redis-pubsub",
    title: `${t("redis.pubsub")}${conn ? ` · ${conn.name}` : ""}`,
    connectionId,
  });
}

export function openRedisMonitorTab(connectionId: string): void {
  const conn = getConnectionById(connectionId);
  openTabInSession(getFocusedWorkspaceSession(), {
    id: `redis-monitor:${connectionId}`,
    kind: "redis-monitor",
    title: `${t("redis.monitor")}${conn ? ` · ${conn.name}` : ""}`,
    connectionId,
  });
}

let nextExtraQuerySeq = 1;

export function defaultQueryTabId(connectionId: string, database?: string | null): string {
  return `query-default:${connectionId || "_local"}:${database ?? ""}`;
}

export function openQueryTabForConnection(
  connectionId?: string | null,
  database?: string | null,
  initialSql?: string,
  schema?: string | null,
): void {
  const session = getFocusedWorkspaceSession();
  const sessionConnId = session.activeConnectionId();
  const cid = connectionId || sessionConnId || connections()[0]?.id || "";
  const conn = getConnectionById(cid);
  const sameActiveConn = cid !== "" && cid === sessionConnId;
  if (conn?.dialect === "redis") {
    const rawDb =
      database ??
      (sameActiveConn ? session.activeDatabase() : null) ??
      String(conn.redis?.db ?? 0);
    const parsedDb = Number.parseInt(String(rawDb).replace(/^db/i, ""), 10);
    openRedisConsoleTab(cid, Number.isFinite(parsedDb) && parsedDb >= 0 ? parsedDb : 0, initialSql);
    return;
  }
  const db =
    database ??
    (sameActiveConn ? session.activeDatabase() : null) ??
    conn?.database ??
    (conn?.dialect === "sqlite" ? "main" : undefined);
  // Only PostgreSQL has an independent schema namespace; never inherit a stale
  // PostgreSQL schema (e.g. "public") into SQLite/MySQL/MariaDB query tabs.
  const sc =
    conn?.dialect === "postgres"
      ? (schema ?? (sameActiveConn ? session.activeSchema() : null) ?? undefined)
      : undefined;
  const hasOpenDefaultForScope = Object.values(session.tabsById()).some(
    (tab) =>
      tab.kind === "query" &&
      !tab.savedQueryName &&
      Boolean(tab.isDefaultQuery) &&
      tab.connectionId === cid &&
      (tab.database ?? "") === (db ?? ""),
  );
  const shouldBeDefault = initialSql === undefined && !hasOpenDefaultForScope;
  const resolvedInitialSql = shouldBeDefault
    ? getDefaultQuerySql(cid, db)
    : (initialSql ?? "");
  const id = shouldBeDefault
    ? defaultQueryTabId(cid, db)
    : `query:${Date.now()}:${nextExtraQuerySeq++}`;

  openTabInSession(session, {
    id,
    kind: "query",
    title: formatNewQueryTabTitle(conn?.name, db),
    connectionId: cid,
    database: db,
    schema: sc,
    isDefaultQuery: shouldBeDefault,
    initialSql: resolvedInitialSql,
    dirty: false,
  });
}

/** Reopens the most recently closed non-default SQL tab from the session recovery stack. */
export function reopenLastClosedQueryTab(): boolean {
  const snap = popClosedQueryTab();
  if (!snap) return false;
  openTabInSession(getFocusedWorkspaceSession(), {
    id: `query:reopened:${Date.now()}:${nextExtraQuerySeq++}`,
    kind: "query",
    title: formatNewQueryTabTitle(),
    connectionId: snap.connectionId,
    database: snap.database,
    schema: snap.schema,
    isDefaultQuery: false,
    initialSql: snap.sql,
    dirty: false,
  });
  return true;
}

export function savedQueryTabId(
  connectionId: string,
  database: string,
  schema: string | null | undefined,
  name: string,
): string {
  return `saved-query:${queryScopeKey(connectionId, database, schema)}:${name}`;
}

/** Opens a saved `.sql` file from disk (or focuses its already-open query tab). */
export function openSavedQueryTab(
  connectionId: string,
  database: string,
  schema: string | null | undefined,
  name: string,
): void {
  const db = database || "default";
  const sc = schema && schema !== db ? schema : null;
  const tabId = savedQueryTabId(connectionId, db, sc, name);
  const session = getFocusedWorkspaceSession();
  const existing = session.tabsById()[tabId];
  if (existing) {
    openTabInSession(session, existing);
    return;
  }
  const sqlText = nativeApi.readSavedQuery(connectionId || "_local", db, name, sc);
  openTabInSession(session, {
    id: tabId,
    kind: "query",
    title: name,
    connectionId,
    database: db,
    schema: sc ?? undefined,
    savedQueryName: name,
    savedSql: sqlText,
    initialSql: sqlText,
    dirty: false,
  });
}

export function deleteSavedQueryFile(
  connectionId: string,
  database: string,
  schema: string | null | undefined,
  name: string,
): void {
  const db = database || "default";
  const sc = schema && schema !== db ? schema : null;
  nativeApi.deleteSavedQuery(connectionId || "_local", db, name, sc);
  const tabId = savedQueryTabId(connectionId, db, sc, name);
  if (tabsById()[tabId]) closeWorkspaceTab(tabId);
  refreshSavedQueries(connectionId, db, sc);
}

export function renameSavedQueryFile(
  connectionId: string,
  database: string,
  schema: string | null | undefined,
  oldName: string,
  newName: string,
): void {
  const db = database || "default";
  const sc = schema && schema !== db ? schema : null;
  const renamed = nativeApi.renameSavedQuery(connectionId || "_local", db, oldName, newName, sc);
  const oldTabId = savedQueryTabId(connectionId, db, sc, oldName);
  const existing = tabsById()[oldTabId];
  if (existing) {
    updateWorkspaceTab(oldTabId, { title: renamed.name, savedQueryName: renamed.name });
  }
  refreshSavedQueries(connectionId, db, sc);
}

export function duplicateSavedQueryFile(
  connectionId: string,
  database: string,
  schema: string | null | undefined,
  name: string,
): void {
  const db = database || "default";
  const sc = schema && schema !== db ? schema : null;
  nativeApi.duplicateSavedQuery(connectionId || "_local", db, name, sc);
  refreshSavedQueries(connectionId, db, sc);
}

export function openEditConnectionDialog(connectionId: string): void {
  openEditConnDialog(connectionId);
}

export { closeConnectionDialog, connectionDialogState };

function connectionIcon(dialect: Dialect): IconName {
  if (dialect === "postgres") return "postgres";
  if (dialect === "sqlite") return "sqlite";
  if (dialect === "redis") return "redis";
  return "mysql";
}

/** Synchronizes Cmd+P quick-open items with all loaded connections and objects. */
export function syncQuickOpenEntries(): void {
  const entries: QuickObjectEntry[] = [];
  const allConns = connections();
  for (const conn of allConns) {
    entries.push({
      id: `conn:${conn.id}`,
      label: `${conn.name} (${conn.dialect})`,
      group: t("shell.sidebar_title"),
      icon: connectionIcon(conn.dialect),
      keywords: [conn.dialect, conn.host, conn.database ?? ""],
      onOpen: () => {
        void connectToConnection(conn.id);
      },
    });
  }

  const scopes = objectsByScope();
  for (const [key, list] of Object.entries(scopes)) {
    const [connId, db, sc, kind] = key.split("::") as [string, string, string, ObjectKind];
    const conn = getConnectionById(connId);
    const category = OBJECT_CATEGORIES.find((c) => c.kind === kind);
    const group = category?.label() ?? kind;
    for (const item of list) {
      const name = item.name;
      // Blank labels were the empty quick-open rows. Keep surrounding spaces
      // so " sales " does not collapse onto "sales".
      if (!name.trim()) continue;
      const args = item.identityArgs?.trim() ?? "";
      const title = args ? `${name}(${args})` : name;
      entries.push({
        id: `obj:${key}:${name}:${args}`,
        label: `${title}${conn ? ` — ${conn.name}` : ""}`,
        group,
        icon: category?.icon ?? "table",
        keywords: [conn?.name ?? "", db, sc, kind, args],
        onOpen: () => {
          if (kind === "table" || kind === "view") {
            openTableTab(connId, item.name, db || null, sc || null);
          } else {
            openDesignerTab(connId, kind, item.name, db || null, sc || null);
          }
          void inspectObject(connId, db || null, sc || null, kind, item.name, item);
        },
      });
    }
  }

  quickOpenEntries.set(entries);
}
