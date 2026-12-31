import { t } from "nsh/i18n";
import {
  type ObjectKind,
  type SavedQueryFile,
  nativeApi,
} from "../../lib/native";
import {
  getDefaultQuerySql,
  popClosedQueryTab,
} from "../../features/shared/query/queryDraftStore";
import {
  closeConnectionDialog,
  closeWorkspaceTab,
  connectionDialogState,
  focusObjectsTab,
  openEditConnectionDialog as openEditConnDialog,
  tabsById,
  updateWorkspaceTab,
} from "../workspace";
import {
  getFocusedWorkspaceSession,
  openTabInSession,
} from "../workspaceSessions";
import {
  activeConnectionId,
  activeDatabase,
  activeSchema,
  connections,
  getConnectionById,
  queryScopeKey,
  refreshSavedQueries,
  setActiveConnectionId,
} from "./state";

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

