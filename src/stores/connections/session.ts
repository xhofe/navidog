import { batch } from "nsh";
import { t } from "nsh/i18n";
import { nativeApi } from "../../lib/native";
import {
  closeConnectionManager,
  resolveActiveParentWindowId,
  statusInfo,
} from "../workspace";
import {
  addOpenedDatabaseToSession,
  allocateWorkspaceForConnectionManagerWithMeta,
  closeExtraWorkspaceSession,
  extraWorkspaceSessions,
  getFocusedWorkspaceSession,
  mainWorkspaceSession,
  openedDbKey,
  registerSessionConnectionBridge,
  removeConnectionFromAllSessions,
  switchActiveDatabaseInSession,
  type WorkspaceSession,
} from "../workspaceSessions";
import {
  ensureObjectsLoaded,
  ensureSchemasLoaded,
  refreshAllObjects,
  refreshDatabases,
  selectConnectionInspector,
} from "./catalog";
import {
  activeConnectionId,
  activeDatabase,
  activeSchema,
  classifyAuthError,
  connectedStatus,
  connectingIds,
  connectionError,
  connectionErrorById,
  databasesByConn,
  dropConnectionCaches,
  ensureSavedQueriesLoaded,
  getConnectionById,
  isVaultLockedError,
  loadedObjectScopes,
  loadedSchemaScopes,
  masterUnlockPrompt,
  nextPasswordPromptAttemptId,
  passwordPrompt,
  recordRecentConnection,
  refreshSqlHistory,
  refreshVaultStatus,
  schemasByConnDb,
  setActiveConnectionId,
  vaultStatus,
} from "./state";

export async function connectToConnection(
  id: string,
  dbPassword?: string | null,
  sshSecret?: string | null,
  options?: { updateActive?: boolean; onAfterAuth?: () => Promise<void> | void },
): Promise<boolean> {
  const cfg = getConnectionById(id);
  if (!cfg) return false;

  // If master-password vault is locked and this connection uses saved DB or SSH credentials,
  // prompt once for the single Master Password instead of failing silently.
  refreshVaultStatus();
  const hasSavedDbPwd = cfg.dialect !== "sqlite" && nativeApi.hasSavedPassword(id);
  const hasSavedSshSec = cfg.ssh.enabled && nativeApi.hasSavedSshSecret(id);
  const needsSavedDb =
    cfg.dialect !== "sqlite" && dbPassword === undefined && cfg.savePassword && hasSavedDbPwd;
  const needsSavedSsh =
    cfg.ssh.enabled && sshSecret === undefined && cfg.ssh.saveSecret && hasSavedSshSec;
  if (vaultStatus().locked && (needsSavedDb || needsSavedSsh)) {
    masterUnlockPrompt.set({
      error: null,
      parentWindowId: resolveActiveParentWindowId(),
      onUnlocked: async () => {
        const ok = await connectToConnection(id, dbPassword, sshSecret, options);
        if (ok && options?.onAfterAuth) {
          await options.onAfterAuth();
        }
      },
    });
    return false;
  }

  // Ask credentials interactively upfront if user opted out of saving them.
  const askDbPassword =
    cfg.dialect !== "sqlite" && !cfg.savePassword && dbPassword === undefined && !hasSavedDbPwd;
  const askSshSecret =
    cfg.ssh.enabled &&
    cfg.ssh.authMethod === "password" &&
    !cfg.ssh.saveSecret &&
    sshSecret === undefined &&
    !hasSavedSshSec;
  if (askDbPassword || askSshSecret) {
    passwordPrompt.set({
      attemptId: nextPasswordPromptAttemptId(),
      connectionId: id,
      connectionName: cfg.name,
      needsDbPassword: askDbPassword,
      needsSshSecret: askSshSecret,
      presetDbPassword: dbPassword,
      presetSshSecret: sshSecret,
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
    if (isVaultLockedError(err)) {
      refreshVaultStatus();
      if (passwordPrompt()?.connectionId === id) {
        passwordPrompt.set(null);
      }
      masterUnlockPrompt.set({
        error: null,
        parentWindowId: resolveActiveParentWindowId(),
        onUnlocked: async () => {
          const ok = await connectToConnection(id, dbPassword, sshSecret, options);
          if (ok && options?.onAfterAuth) {
            await options.onAfterAuth();
          }
        },
      });
      return false;
    }

    const authNeed = classifyAuthError(err, cfg);
    const activePrompt = passwordPrompt();
    if (activePrompt?.connectionId === id) {
      // If SSH succeeded and the DB now requests a password (or vice versa), expand/switch the prompt
      // while preserving the already-accepted secret.
      const shownDb = activePrompt.needsDbPassword !== false;
      const shownSsh = activePrompt.needsSshSecret;
      if (authNeed && ((authNeed.needsDbPassword && !shownDb) || (authNeed.needsSshSecret && !shownSsh))) {
        passwordPrompt.set({
          ...activePrompt,
          needsDbPassword: authNeed.needsDbPassword,
          needsSshSecret: authNeed.needsSshSecret,
          presetDbPassword: dbPassword ?? activePrompt.presetDbPassword,
          presetSshSecret: sshSecret ?? activePrompt.presetSshSecret,
          error: null,
        });
      } else {
        passwordPrompt.update((p) => (p ? { ...p, error: msg } : null));
      }
      return false;
    }

    if (authNeed) {
      const hadAttemptedSecret =
        (authNeed.needsDbPassword && (Boolean(dbPassword) || hasSavedDbPwd)) ||
        (authNeed.needsSshSecret && (Boolean(sshSecret) || hasSavedSshSec));
      passwordPrompt.set({
        attemptId: nextPasswordPromptAttemptId(),
        connectionId: id,
        connectionName: cfg.name,
        needsDbPassword: authNeed.needsDbPassword,
        needsSshSecret: authNeed.needsSshSecret,
        presetDbPassword: dbPassword,
        presetSshSecret: sshSecret,
        error: hadAttemptedSecret ? msg : null,
        parentWindowId: resolveActiveParentWindowId(),
        updateActive: options?.updateActive,
        onConnected: options?.onAfterAuth,
      });
      return false;
    }

    connectionError.set(msg);
    connectionErrorById.update((m) => ({ ...m, [id]: msg }));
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
  } else if (statusInfo().connectionId === id) {
    const nextId = activeConnectionId();
    const nextStatus = nextId ? connectedStatus()[nextId] : undefined;
    const nextCfg = nextId ? getConnectionById(nextId) : undefined;
    statusInfo.set({
      connectionId: nextId ?? undefined,
      connected: Boolean(nextStatus),
      connectionLabel: nextCfg
        ? nextStatus
          ? `${nextCfg.name} · ${nextStatus.version}`
          : nextCfg.name
        : undefined,
    });
  }
  dropConnectionCaches(id);
}

registerSessionConnectionBridge({
  disconnectIfConnected(connectionId) {
    if (connectedStatus()[connectionId]) {
      disconnectConnection(connectionId);
    }
  },
  getDialect(connectionId) {
    return getConnectionById(connectionId)?.dialect;
  },
});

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
  const targetKey = openedDbKey(connectionId, database, cfg?.dialect);
  if (!cfg) {
    batch(() => {
      switchActiveDatabaseInSession(session, targetKey);
      session.activeConnectionId.set(connectionId);
      session.activeDatabase.set(database);
    });
    return;
  }
  if (cfg.dialect === "redis") {
    batch(() => {
      switchActiveDatabaseInSession(session, targetKey);
      session.activeConnectionId.set(connectionId);
      session.activeDatabase.set(database);
      session.activeSchema.set(null);
      addOpenedDatabaseToSession(session, {
        connectionId,
        database,
        schema: null,
        dialect: "redis",
      });
    });
    return;
  }
  if (cfg.dialect === "postgres") {
    const scKey = `${connectionId}::${database}`;
    const resolveTargetSchema = () => {
      const schemas = schemasByConnDb()[scKey] ?? [];
      return schema && schemas.some((s) => s.name === schema)
        ? schema
        : schemas.some((s) => s.name === "public")
          ? "public"
          : schemas[0]?.name ?? null;
    };
    if (loadedSchemaScopes.has(scKey)) {
      const targetSchema = resolveTargetSchema();
      batch(() => {
        switchActiveDatabaseInSession(session, targetKey);
        session.activeConnectionId.set(connectionId);
        session.activeDatabase.set(database);
        session.activeSchema.set(targetSchema);
        addOpenedDatabaseToSession(session, {
          connectionId,
          database,
          schema: targetSchema,
          dialect: cfg.dialect,
        });
      });
      const objKey = `objs:${connectionId}:${database}:${targetSchema ?? ""}`;
      if (!loadedObjectScopes.has(objKey)) {
        await ensureObjectsLoaded(connectionId, database, targetSchema);
        if (!isCurrent()) return;
      }
      ensureSavedQueriesLoaded(connectionId, database, targetSchema);
      return;
    }

    batch(() => {
      switchActiveDatabaseInSession(session, targetKey);
      session.activeConnectionId.set(connectionId);
      session.activeDatabase.set(database);
    });
    await ensureSchemasLoaded(connectionId, database);
    if (!isCurrent()) return;
    const targetSchema = resolveTargetSchema();
    batch(() => {
      session.activeSchema.set(targetSchema);
      addOpenedDatabaseToSession(session, {
        connectionId,
        database,
        schema: targetSchema,
        dialect: cfg.dialect,
      });
    });
    const objKey = `objs:${connectionId}:${database}:${targetSchema ?? ""}`;
    if (!loadedObjectScopes.has(objKey)) {
      await ensureObjectsLoaded(connectionId, database, targetSchema);
      if (!isCurrent()) return;
    }
    ensureSavedQueriesLoaded(connectionId, database, targetSchema);
  } else {
    batch(() => {
      switchActiveDatabaseInSession(session, targetKey);
      session.activeConnectionId.set(connectionId);
      session.activeDatabase.set(database);
      session.activeSchema.set(null);
      addOpenedDatabaseToSession(session, {
        connectionId,
        database,
        schema: null,
        dialect: cfg.dialect,
      });
    });
    const objKey = `objs:${connectionId}:${database}:`;
    if (!loadedObjectScopes.has(objKey)) {
      await ensureObjectsLoaded(connectionId, database, null);
      if (!isCurrent()) return;
    }
    ensureSavedQueriesLoaded(connectionId, database, null);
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
  options?: { onAfterAuth?: () => Promise<void> | void },
): Promise<boolean> {
  const cfg = getConnectionById(connectionId);
  if (!cfg) return false;

  if (!connectedStatus()[connectionId]) {
    const ok = await connectToConnection(connectionId, dbPassword, sshSecret, {
      updateActive: session.isMain,
      onAfterAuth: async () => {
        const opened = await openConnectionInSession(session, connectionId);
        if (opened) {
          await options?.onAfterAuth?.();
        }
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

