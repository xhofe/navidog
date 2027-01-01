import {
  type ConnectionConfig,
  type ObjectKind,
  type ObjectSummary,
  nativeApi,
} from "../../lib/native";
import { OBJECT_CATEGORIES } from "../../features/shared/navigator/navigatorTypes";
import { openInspector } from "../workspace";
import {
  activeConnectionId,
  activeDatabase,
  activeSchema,
  clearCompletionColumnsForPrefix,
  clearLoadedScopesForConnection,
  completionTableKey,
  connectionError,
  databasesByConn,
  getConnCacheGen,
  getConnectionById,
  getInspectedCache,
  inspectKeySeq,
  inspectedObjectCache,
  inspectorActiveTab,
  inspectorTarget,
  loadedObjectScopes,
  loadedSchemaScopes,
  loadingScopes,
  getInspectRequestSeq,
  nextInspectRequestSeq,
  objectsByScope,
  redisDbsByConn,
  refreshSavedQueries,
  schemasByConnDb,
  scopeKey,
  scopeRefreshGen,
  setCachedTableColumns,
  setInspectedCache,
  triggerQuickOpenSync,
} from "./state";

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
    triggerQuickOpenSync();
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
  const mySeq = nextInspectRequestSeq();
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
    if (mySeq !== getInspectRequestSeq()) return;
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
    if (connGen !== getConnCacheGen(connectionId) || mySeq !== getInspectRequestSeq()) return;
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
  const mySeq = getInspectRequestSeq();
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
    if (mySeq !== getInspectRequestSeq()) return;
    inspectorTarget.update((t) =>
      t &&
      t.connectionId === cur.connectionId &&
      t.kind === cur.kind &&
      t.name === cur.name
        ? { ...t, ddl, ddlLoaded: true, ddlLoading: false, ddlFailed: false }
        : t,
    );
  } catch {
    if (connGen !== getConnCacheGen(cur.connectionId) || mySeq !== getInspectRequestSeq()) return;
    inspectorTarget.update((t) =>
      t ? { ...t, ddlLoading: false, ddlFailed: true } : null,
    );
  }
}

/** Switches the Navicat Objects home tab to the given connection/database/schema and category. */
