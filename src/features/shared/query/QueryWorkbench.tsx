import { writeFile } from "fs/promises";
import { cleanup, Clipboard, effect, keymap, signal, View } from "nsh";
import type { EditorCompletionItem, EditorCompletionKind, EditorRef } from "nsh/base";
import { FileDialog, isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import {
  Button,
  CodeEditor,
  ErrorBanner,
  Field,
  ModalDialog,
  ResizablePanel,
  ResizablePanelGroup,
  type CopyFormat,
} from "../../../components";
import { showContextMenu } from "../../../lib/contextMenu";
import {
  nativeApi,
  type CompletionItem,
  type Dialect,
  type QueryResultSet,
} from "../../../lib/native";
import { registerTabActionHandlers, SHORTCUTS } from "../../../lib/shortcuts";
import {
  activeConnectionId,
  activeDatabase,
  activeSchema,
  clearCompletionColumnsForPrefix,
  completionTableKey,
  connectedStatus,
  connections,
  connectToConnection,
  databasesByConn,
  formatNewQueryTabTitle,
  getCachedTableColumns,
  beginConnectionActivity,
  objectsByScope,
  refreshSavedQueries,
  refreshSqlHistory,
  scopeKey,
  setCachedTableColumns,
  snippets,
  sqlHistory,
} from "../../../stores/connections";
import { settings, updateSettings } from "../../../stores/settings";
import { guardWriteAction, type WriteRiskLevel } from "../../../stores/safeMode";
import { triggerEditorAiAction } from "../../../stores/ai";
import {
  activeTabId,
  openSettings,
  registerQueryBridge,
  statusInfo,
  toggleAiPanel,
  unregisterQueryBridge,
  updateWorkspaceTab,
  type WorkspaceTab,
} from "../../../stores/workspace";
import { getFocusedWorkspaceSession } from "../../../stores/workspaceSessions";
import { QueryBottomPane, type BoundQueryResult, type QueryMessage } from "./QueryBottomPane";
import { QueryEditorBar } from "./QueryEditorBar";
import { saveDefaultQuerySql } from "./queryDraftStore";
import {
  applyQueryRowLimit,
  beautifySql,
  computeCursorLocation,
  extractSelectionText,
  uglifySql,
} from "./querySqlHelpers";

type MessageLine = QueryMessage;

function mapCompletionKind(kind: CompletionItem["kind"]): EditorCompletionKind {
  switch (kind) {
    case "table":
      return "struct";
    case "column":
      return "field";
    case "function":
      return "function";
    default:
      return "keyword";
  }
}

const SCHEMA_MUTATING_LEAD_KW = new Set([
  "CREATE",
  "ALTER",
  "DROP",
  "RENAME",
  "TRUNCATE",
  "COMMENT",
  "DO",
  "CALL",
  "ROLLBACK",
  "ABORT",
]);

function stripLeadingSqlComments(sql: string): string {
  let s = sql.trimStart();
  while (s.length > 0) {
    if (s.startsWith("--") || s.startsWith("#")) {
      const nl = s.indexOf("\n");
      s = nl === -1 ? "" : s.slice(nl + 1).trimStart();
    } else if (s.startsWith("/*")) {
      let depth = 1;
      let i = 2;
      while (i < s.length && depth > 0) {
        if (s[i] === "/" && s[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (s[i] === "*" && s[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      s = depth === 0 ? s.slice(i).trimStart() : "";
    } else {
      break;
    }
  }
  return s;
}

function sqlMayMutateSchema(dialect: Dialect, sql: string): boolean {
  const stmts = nativeApi.splitStatements(dialect, sql);
  for (const stmt of stmts) {
    const rest = stripLeadingSqlComments(stmt.text);
    const match = /^[A-Za-z_]+/.exec(rest);
    if (match && SCHEMA_MUTATING_LEAD_KW.has(match[0].toUpperCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Full SQL Query Workbench with syntax-highlighted Editor, context-aware completion,
 * multi-result DataGrid tabs, EXPLAIN viewer, explicit transactions, SQL history, and snippets.
 */
export function QueryWorkbench(props: { tab: WorkspaceTab }) {
  let editorRef: EditorRef | undefined;
  let cancelToken = 0;
  let closed = false;
  let nextMsgId = 1;

  const initialConnId =
    props.tab.connectionId || activeConnectionId() || connections()[0]?.id || "";
  const initialConn = connections().find((c) => c.id === initialConnId);
  const selectedConnId = signal(initialConnId);
  const selectedDatabase = signal(
    props.tab.database ??
      (initialConnId === activeConnectionId() ? activeDatabase() : null) ??
      initialConn?.database ??
      (initialConn?.dialect === "sqlite" ? "main" : ""),
  );
  const selectedSchema = signal(
    initialConn?.dialect === "postgres"
      ? (props.tab.schema ?? (initialConnId === activeConnectionId() ? activeSchema() : null) ?? "")
      : "",
  );
  const sql = signal(props.tab.initialSql ?? "");
  const autoCommit = signal(settings().autoCommit);
  const inTransaction = signal(false);
  const running = signal(false);
  const txBusy = signal(false);

  const results = signal<BoundQueryResult[]>([]);
  const explainResult = signal<QueryResultSet | null>(null);
  const messages = signal<MessageLine[]>([]);
  const bottomTab = signal("messages");
  const lastElapsedMs = signal<number | null>(null);
  const pinnedResult = signal(false);
  const searchOpen = signal(false);

  // Live editor caret coordinates for the TablePlus status readout
  const cursorPos = signal({ line: 1, column: 1, location: 0 });
  let latestSelectedText = "";
  const isDefaultScratchpad = () => Boolean(props.tab.isDefaultQuery && !savedName());

  // Debounce persisting full draft SQL into `tabsById` so typing never triggers
  // per-keystroke full-workspace JSON serialization or sibling tab re-renders.
  let sqlPersistTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPersistedSql = props.tab.initialSql ?? "";
  const flushDraftSqlPersist = () => {
    if (sqlPersistTimer) {
      clearTimeout(sqlPersistTimer);
      sqlPersistTimer = null;
    }
    const cur = sql();
    if (isDefaultScratchpad()) {
      const dbKey = selectedDatabase() || currentConn()?.database || null;
      saveDefaultQuerySql(selectedConnId(), dbKey, cur, true);
    }
    if (cur !== lastPersistedSql) {
      lastPersistedSql = cur;
      updateWorkspaceTab(props.tab.id, { initialSql: cur });
    }
  };
  const scheduleDraftSqlPersist = () => {
    if (isDefaultScratchpad()) {
      const dbKey = selectedDatabase() || currentConn()?.database || null;
      saveDefaultQuerySql(selectedConnId(), dbKey, sql());
    }
    if (sqlPersistTimer) clearTimeout(sqlPersistTimer);
    sqlPersistTimer = setTimeout(() => {
      sqlPersistTimer = null;
      flushDraftSqlPersist();
    }, 800);
  };

  const disposeRawResultSets = (list: QueryResultSet[]) => {
    for (const r of list) {
      if (r.datasetId != null) nativeApi.disposeDataset(r.datasetId);
    }
  };

  const disposeBoundResults = (list: BoundQueryResult[]) => {
    for (const item of list) {
      if (item.result.datasetId != null) nativeApi.disposeDataset(item.result.datasetId);
    }
  };

  cleanup(() => {
    closed = true;
    cancelToken++;
    flushDraftSqlPersist();
    disposeBoundResults(results());
    const exp = explainResult();
    if (exp?.datasetId != null) nativeApi.disposeDataset(exp.datasetId);
  });

  // Saved `.sql` file tracking (aligned with GPUI `QueryStore`)
  const savedName = signal<string | null>(props.tab.savedQueryName ?? null);
  let savedBaseline = props.tab.savedQueryName ? (props.tab.savedSql ?? props.tab.initialSql ?? "") : "";
  if (props.tab.savedQueryName && props.tab.savedSql === undefined) {
    try {
      const db = props.tab.database || "default";
      const schema = props.tab.schema && props.tab.schema !== db ? props.tab.schema : null;
      savedBaseline = nativeApi.readSavedQuery(
        props.tab.connectionId || "_local",
        db,
        props.tab.savedQueryName,
        schema,
      );
      updateWorkspaceTab(props.tab.id, {
        savedSql: savedBaseline,
        dirty: (props.tab.initialSql ?? "") !== savedBaseline,
      });
    } catch {
      // Missing file: keep the restored draft as the baseline.
    }
  }
  const lastSavedSql = signal(savedBaseline);
  const saveDialogOpen = signal(false);
  const saveDialogName = signal("");
  const saveDialogError = signal<string | null>(null);
  const saveDialogSqlOverride = signal<string | null>(null);
  const saveDialogKeepTabUnchanged = signal(false);

  // Save Snippet dialog
  const snippetDialogOpen = signal(false);
  const snippetTitle = signal("");
  const snippetTags = signal("");

  // Track in-flight describe calls for this workbench without reactive churn.
  const inflightTables = new Set<string>();
  const completionRefreshNonce = signal(0);

  const currentConn = () => connections().find((c) => c.id === selectedConnId());
  const currentDialect = (): Dialect => currentConn()?.dialect ?? "sqlite";
  const effectiveQuerySchema = (): string | null => {
    if (currentDialect() !== "postgres") return null;
    const sc = selectedSchema().trim();
    if (sc) return sc;
    return selectedConnId() === activeConnectionId() ? activeSchema() : null;
  };

  const availableDatabases = () => {
    const connId = selectedConnId();
    if (!connId) return [];
    return (databasesByConn()[connId] ?? []).map((d) => d.name);
  };

  const refreshHistory = () => {
    refreshSqlHistory(100);
  };

  // Load shared history once if not yet populated
  if (sqlHistory().length === 0) {
    refreshHistory();
  }

  // Warm shared bounded table-column cache only while this query tab is active
  effect(() => {
    void completionRefreshNonce();
    if (activeTabId() !== props.tab.id) return;
    const connId = selectedConnId();
    const db = selectedDatabase() || currentConn()?.database || null;
    const schema = currentDialect() === "postgres" ? effectiveQuerySchema() : null;
    if (!connId || !connectedStatus()[connId]) return;

    const tableSummaries = objectsByScope()[scopeKey(connId, db, schema, "table")] ?? [];
    const viewSummaries = objectsByScope()[scopeKey(connId, db, schema, "view")] ?? [];
    const allNames = [...tableSummaries, ...viewSummaries].map((o) => o.name);
    if (allNames.length === 0) return;

    // Lazily populate column lists for up to 24 uncached tables in the active scope
    void Promise.all(
      allNames.slice(0, 24).map(async (tbl) => {
        const cacheKey = completionTableKey(connId, db, schema, tbl);
        if (getCachedTableColumns(cacheKey) || inflightTables.has(cacheKey)) return;
        inflightTables.add(cacheKey);
        try {
          const meta = await nativeApi.describeTable(connId, tbl, db, schema);
          setCachedTableColumns(
            cacheKey,
            meta.columns.map((c) => c.name),
          );
        } catch {
          // Ignore transient describe errors
        } finally {
          inflightTables.delete(cacheKey);
        }
      }),
    );
  });

  const buildCompletionCatalog = (): Record<string, string[]> => {
    const connId = selectedConnId();
    const db = selectedDatabase() || currentConn()?.database || null;
    const schema = currentDialect() === "postgres" ? effectiveQuerySchema() : null;
    if (!connId) return {};
    const tableSummaries = objectsByScope()[scopeKey(connId, db, schema, "table")] ?? [];
    const viewSummaries = objectsByScope()[scopeKey(connId, db, schema, "view")] ?? [];
    const tables: Record<string, string[]> = {};
    for (const o of tableSummaries) {
      tables[o.name] = getCachedTableColumns(completionTableKey(connId, db, schema, o.name)) ?? [];
    }
    for (const o of viewSummaries) {
      tables[o.name] = getCachedTableColumns(completionTableKey(connId, db, schema, o.name)) ?? [];
    }
    return tables;
  };

  const pushMessage = (kind: MessageLine["kind"], text: string) => {
    messages.update((list) => [...list, { id: nextMsgId++, kind, text }]);
  };

  const ensureActiveConnection = async (): Promise<string | null> => {
    const connId = selectedConnId();
    if (!connId) {
      pushMessage("error", t("app.no_connection"));
      bottomTab.set("messages");
      return null;
    }
    if (!connectedStatus()[connId]) {
      const ok = await connectToConnection(connId);
      if (!ok) return null;
    }
    return connId;
  };

  const resolveStatementToRun = async (runAll: boolean): Promise<string> => {
    const full = sql();
    if (runAll) return full.trim();

    if (editorRef) {
      const selected = (await editorRef.selectedText()).trim();
      if (selected.length > 0) return selected;

      const sels = await editorRef.selections();
      const primary = sels[sels.length - 1];
      if (primary) {
        const offset = await editorRef.positionToOffset(primary.head);
        const stmt = nativeApi.statementAtOffset(currentDialect(), full, offset);
        if (stmt && stmt.text.trim().length > 0) return stmt.text.trim();
      }
    }
    return full.trim();
  };

  const runSql = async (
    runAll: boolean,
    autoRunTarget?: { sql: string; connectionId: string; database: string | null },
  ) => {
    if (autoRunTarget && selectedConnId() !== autoRunTarget.connectionId) return;
    const connId = await ensureActiveConnection();
    if (!connId || closed) return;
    if (autoRunTarget) {
      const currentDb = selectedDatabase() || currentConn()?.database || null;
      if (
        selectedConnId() !== autoRunTarget.connectionId ||
        connId !== autoRunTarget.connectionId ||
        currentDb !== autoRunTarget.database
      ) {
        return;
      }
    }
    const text = autoRunTarget ? autoRunTarget.sql : await resolveStatementToRun(runAll);
    if (!text || closed) return;

    const execConn = connections().find((c) => c.id === connId) ?? currentConn();
    const runDb = autoRunTarget
      ? autoRunTarget.database
      : selectedDatabase() || execConn?.database || null;
    const runDialect = execConn?.dialect ?? currentDialect();
    const runSchema = runDialect === "postgres" ? effectiveQuerySchema() : null;

    if (execConn) {
      const risk = nativeApi.classifySqlRisk(runDialect, text);
      const allowed = await guardWriteAction({
        connection: execConn,
        actionLabel:
          risk.level === "read-only"
            ? t("safe_mode.action_query_read")
            : t("safe_mode.action_query_run"),
        sqlStatements: [text],
        riskLevel: risk.level as WriteRiskLevel,
        onBlocked: (msg) => {
          messages.update((prev) => [
            ...prev,
            { id: Date.now(), kind: "error", text: msg },
          ]);
          bottomTab.set("messages");
        },
      });
      if (!allowed || closed) return;
    }

    const effectiveSql = applyQueryRowLimit(runDialect, text, settings().queryRowLimit);
    const mayMutateSchema = sqlMayMutateSchema(runDialect, text);
    const myToken = ++cancelToken;
    running.set(true);
    const finishActivity = beginConnectionActivity(connId);
    try {
      const exec = await nativeApi.executeSql(connId, effectiveSql, runDb);
      if (closed || myToken !== cancelToken) {
        disposeRawResultSets(exec.results);
        return;
      }

      const prevResults = results();
      const nextBound = exec.results.map((result) => ({
        result,
        connectionId: connId,
        database: runDb,
        schema: runSchema,
        dialect: runDialect,
      }));
      const startOffset = pinnedResult() ? prevResults.length : 0;
      if (pinnedResult()) {
        results.set([...prevResults, ...nextBound]);
      } else {
        results.set(nextBound);
        disposeBoundResults(prevResults);
      }
      lastElapsedMs.set(exec.totalElapsedMs);
      const nextMsgs: MessageLine[] = [];
      let totalRows = 0;
      exec.results.forEach((res, idx) => {
        if (res.columns.length > 0) {
          totalRows += res.rowCount;
          nextMsgs.push({
            id: nextMsgId++,
            kind: "success",
            text: `[#${idx + 1}] ${t("query.query_returned", {
              count: res.rowCount,
              ms: res.elapsedMs,
            })}`,
          });
        } else {
          nextMsgs.push({
            id: nextMsgId++,
            kind: "success",
            text: `[#${idx + 1}] ${t("query.affected_rows", {
              count: res.affectedRows,
              ms: res.elapsedMs,
            })}`,
          });
        }
      });
      messages.set(nextMsgs);
      const firstGridIdx = exec.results.findIndex((r) => r.columns.length > 0);
      bottomTab.set(firstGridIdx >= 0 ? `result-${startOffset + firstGridIdx}` : "messages");
      if (activeConnectionId() === connId) {
        statusInfo.update((prev) => ({
          ...prev,
          rowCount: totalRows,
          elapsedMs: exec.totalElapsedMs,
          message: `${exec.results.length} statement(s) OK`,
        }));
      }
      refreshHistory();
    } catch (err) {
      if (myToken !== cancelToken) return;
      const msg = err instanceof Error ? err.message : String(err);
      messages.update((list) => [
        ...list,
        {
          id: nextMsgId++,
          kind: "error",
          text: msg,
          failedSql: text,
          failedConnId: connId,
          failedDb: runDb,
          failedSchema: runSchema,
        },
      ]);
      bottomTab.set("messages");
      refreshHistory();
    } finally {
      finishActivity();
      if (mayMutateSchema) {
        clearCompletionColumnsForPrefix(`${connId}::`);
        if (!closed) completionRefreshNonce.update((n) => n + 1);
      }
      if (myToken === cancelToken) running.set(false);
    }
  };

  const runExplain = async () => {
    const connId = await ensureActiveConnection();
    if (!connId || closed) return;
    const text = await resolveStatementToRun(false);
    if (!text || closed) return;

    const myToken = ++cancelToken;
    running.set(true);
    const finishActivity = beginConnectionActivity(connId);
    try {
      const res = await nativeApi.explainSql(
        connId,
        text,
        selectedDatabase() || currentConn()?.database || null,
      );
      if (closed || myToken !== cancelToken) {
        if (res.datasetId != null) nativeApi.disposeDataset(res.datasetId);
        return;
      }
      const prevExplain = explainResult();
      explainResult.set(res);
      if (prevExplain?.datasetId != null) nativeApi.disposeDataset(prevExplain.datasetId);
      bottomTab.set("explain");
      pushMessage("info", `EXPLAIN completed in ${res.elapsedMs} ms`);
    } catch (err) {
      if (myToken !== cancelToken) return;
      pushMessage("error", err instanceof Error ? err.message : String(err));
      bottomTab.set("messages");
    } finally {
      finishActivity();
      if (myToken === cancelToken) running.set(false);
    }
  };

  const cancelRunning = () => {
    cancelToken++;
    running.set(false);
    pushMessage("info", t("query.query_cancelled"));
  };

  const formatCurrentSql = () => {
    const cur = settings();
    const formatted = beautifySql(currentDialect(), sql(), {
      indentWith: cur.sqlIndentWith,
      indentWidth: cur.sqlIndentWidth,
      indentType: cur.sqlIndentType,
    });
    sql.set(formatted);
    editorRef?.setValue(formatted);
    scheduleDraftSqlPersist();
  };

  const uglifyCurrentSql = () => {
    const minified = uglifySql(sql(), currentDialect());
    sql.set(minified);
    editorRef?.setValue(minified);
    scheduleDraftSqlPersist();
  };

  const saveSqlAsFile = async () => {
    const content = sql();
    if (!desktopAvailable) {
      triggerSave(true);
      return;
    }
    try {
      const baseName = (savedName() || props.tab.title || "query")
        .replace(/\.sql$/i, "")
        .replace(/[^\w.-]+/g, "_");
      const targetPath = await FileDialog.saveFile({
        fileName: `${baseName}.sql`,
        filters: [{ name: "SQL", extensions: ["sql"] }],
        title: t("query.save_sql_as"),
        buttonLabel: t("common.save"),
      });
      if (!targetPath) return;
      await writeFile(targetPath, content);
      statusInfo.update((prev) => ({ ...prev, message: targetPath }));
    } catch (err) {
      pushMessage("error", err instanceof Error ? err.message : String(err));
      bottomTab.set("messages");
    }
  };

  const exportActiveResult = async (format: CopyFormat) => {
    const activeExplain = bottomTab() === "explain" ? explainResult() : null;
    const activeIdx = activeResultIndex();
    const activeEntry =
      activeIdx !== null
        ? results()[activeIdx]
        : results().find((entry) => entry.result.columns.length > 0);
    const target = activeExplain ?? activeEntry?.result ?? null;
    if (!target || target.datasetId == null || target.columns.length === 0) {
      return;
    }
    let liveRowCount = target.rowCount;
    try {
      liveRowCount = nativeApi.datasetStats(target.datasetId).rowCount;
    } catch {
      // Fallback to initial metadata rowCount if dataset stats are unavailable.
    }
    if (liveRowCount === 0) return;
    const rowIndices: number[] = [];
    for (let r = 0; r < liveRowCount; r++) rowIndices.push(r);
    const colIndices: number[] = [];
    for (let c = 0; c < target.columns.length; c++) colIndices.push(c);
    const table = target.editableTable ?? (activeExplain ? "explain_plan" : "query_result");
    const exportFormat = format === "tsv" ? "tsv_export" : format;
    const content = nativeApi.formatDatasetSelection(
      target.datasetId,
      exportFormat,
      rowIndices,
      colIndices,
      activeEntry?.dialect ?? currentDialect(),
      table,
    );
    if (!desktopAvailable) {
      await Clipboard.writeText(content);
      return;
    }
    const meta: Record<CopyFormat, { ext: string; name: string }> = {
      csv: { ext: "csv", name: "CSV" },
      json: { ext: "json", name: "JSON" },
      insert: { ext: "sql", name: "SQL" },
      tsv: { ext: "tsv", name: "TSV" },
    };
    const { ext, name } = meta[format];
    try {
      const targetPath = await FileDialog.saveFile({
        fileName: `${table}.${ext}`,
        filters: [{ name, extensions: [ext] }],
        title: t("grid.export"),
        buttonLabel: t("grid.export"),
      });
      if (!targetPath) return;
      await writeFile(targetPath, content);
    } catch (err) {
      pushMessage("error", err instanceof Error ? err.message : String(err));
      bottomTab.set("messages");
    }
  };

  const handleSelectConnection = (nextCid: string) => {
    selectedConnId.set(nextCid);
    const found = connections().find((c) => c.id === nextCid);
    const nextDb =
      found?.database ??
      (found?.dialect === "sqlite"
        ? "main"
        : (databasesByConn()[nextCid]?.[0]?.name ?? ""));
    const nextSchema =
      found?.dialect === "postgres"
        ? (nextCid === activeConnectionId() ? (activeSchema() ?? "public") : "public")
        : "";
    selectedDatabase.set(nextDb);
    selectedSchema.set(nextSchema);
    if (!savedName()) {
      updateWorkspaceTab(props.tab.id, {
        title: formatNewQueryTabTitle(found?.name, nextDb || null),
        connectionId: nextCid,
        database: nextDb || undefined,
        schema: nextSchema || undefined,
      });
    }
  };

  const handleSelectDatabase = (nextDb: string) => {
    selectedDatabase.set(nextDb);
    if (currentDialect() !== "postgres") {
      selectedSchema.set("");
    }
    if (!savedName()) {
      updateWorkspaceTab(props.tab.id, {
        title: formatNewQueryTabTitle(currentConn()?.name, nextDb || null),
        database: nextDb || undefined,
        schema: currentDialect() === "postgres" ? (selectedSchema() || undefined) : undefined,
      });
    }
  };

  const handleTx = async (action: "begin" | "commit" | "rollback") => {
    const connId = await ensureActiveConnection();
    if (!connId) return;
    txBusy.set(true);
    try {
      if (action === "begin") {
        await nativeApi.beginTx(connId);
        inTransaction.set(true);
        pushMessage("info", "BEGIN TRANSACTION");
      } else if (action === "commit") {
        await nativeApi.commitTx(connId);
        inTransaction.set(false);
        pushMessage("success", "COMMIT");
      } else {
        await nativeApi.rollbackTx(connId);
        inTransaction.set(false);
        pushMessage("info", "ROLLBACK");
      }
    } catch (err) {
      pushMessage("error", err instanceof Error ? err.message : String(err));
      bottomTab.set("messages");
    } finally {
      txBusy.set(false);
    }
  };

  const saveQueryWithName = (nameInput: string) => {
    const trimmed = nameInput.trim();
    if (!trimmed) {
      saveDialogError.set(t("query.save_name_placeholder"));
      return;
    }
    const connId = selectedConnId() || "_local";
    const db = selectedDatabase() || currentConn()?.database || "default";
    const sc = effectiveQuerySchema();
    const schemaArg = sc && sc !== db ? sc : null;
    const keepTabUnchanged = saveDialogKeepTabUnchanged();
    const content = saveDialogSqlOverride() ?? sql();
    try {
      const saved = nativeApi.saveSavedQuery(connId, db, trimmed, content, schemaArg);
      if (!keepTabUnchanged) {
        savedName.set(saved.name);
        lastSavedSql.set(content);
        lastPersistedSql = content;
        if (sqlPersistTimer) {
          clearTimeout(sqlPersistTimer);
          sqlPersistTimer = null;
        }
        updateWorkspaceTab(props.tab.id, {
          title: saved.name,
          savedQueryName: saved.name,
          isDefaultQuery: false,
          connectionId: selectedConnId(),
          database: db,
          schema: schemaArg ?? undefined,
          initialSql: content,
          savedSql: content,
          dirty: false,
        });
      }
      refreshSavedQueries(connId, db, schemaArg);
      saveDialogOpen.set(false);
      saveDialogError.set(null);
      saveDialogSqlOverride.set(null);
      saveDialogKeepTabUnchanged.set(false);
      const okMsg = keepTabUnchanged
        ? t("query.added_to_queries_ok", { name: saved.name })
        : t("query.saved_ok", { name: saved.name });
      statusInfo.update((prev) => ({ ...prev, message: okMsg }));
      pushMessage("success", okMsg);
    } catch (err) {
      saveDialogError.set(err instanceof Error ? err.message : String(err));
    }
  };

  const openAddToQueriesDialog = (customSql?: string) => {
    saveDialogSqlOverride.set(customSql !== undefined ? customSql : null);
    // Saving a highlighted selection keeps the current tab unchanged; saving the whole query converts this tab into the saved query.
    saveDialogKeepTabUnchanged.set(customSql !== undefined);
    saveDialogName.set("");
    saveDialogError.set(null);
    saveDialogOpen.set(true);
  };

  const triggerSave = (forcePrompt = false) => {
    const existing = savedName();
    if (existing && !forcePrompt) {
      saveDialogSqlOverride.set(null);
      saveDialogKeepTabUnchanged.set(false);
      saveQueryWithName(existing);
      return;
    }
    if (!existing) {
      openAddToQueriesDialog();
      return;
    }
    saveDialogSqlOverride.set(null);
    saveDialogKeepTabUnchanged.set(false);
    saveDialogName.set(existing);
    saveDialogError.set(null);
    saveDialogOpen.set(true);
  };

  const saveCurrentSnippet = () => {
    const title = snippetTitle().trim();
    const body = sql().trim();
    if (!title || !body) return;
    const saved = nativeApi.saveSnippet({
      id: "",
      title,
      dialect: currentDialect(),
      tags: snippetTags()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      body,
    });
    snippets.update((list) => [...list.filter((s) => s.id !== saved.id), saved]);
    snippetTitle.set("");
    snippetTags.set("");
    snippetDialogOpen.set(false);
    bottomTab.set("snippets");
  };

  const removeSnippet = (id: string) => {
    nativeApi.deleteSnippet(id);
    snippets.update((list) => list.filter((s) => s.id !== id));
  };

  const insertIntoEditor = (text: string) => {
    if (editorRef) {
      editorRef.insert(text);
      void editorRef.value().then((v) => sql.set(v));
    } else {
      sql.update((prev) => (prev ? `${prev}\n${text}` : text));
    }
  };

  /** Safe Apply from AI code blocks: writes if empty, otherwise appends after a blank line without overwriting. */
  const applySqlFromAi = (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    const current = sql();
    const next = current.trim().length === 0 ? clean : `${current.trimEnd()}\n\n${clean}`;
    sql.set(next);
    editorRef?.setValue(next);
    updateWorkspaceTab(props.tab.id, {
      dirty: savedName() ? next !== lastSavedSql() : false,
    });
    scheduleDraftSqlPersist();
  };

  const askAiForEditor = async (
    kind: "explain" | "optimize" | "fix",
    errorSnapshot?: MessageLine,
  ) => {
    let targetSql = errorSnapshot?.failedSql ?? sql();
    if (editorRef && kind !== "fix") {
      try {
        const sel = (await editorRef.selectedText()).trim();
        if (sel) targetSql = sel;
      } catch {
        // Fallback to full SQL buffer.
      }
    }
    const latestErr =
      errorSnapshot?.text ??
      [...messages()].reverse().find((m) => m.kind === "error")?.text ??
      null;
    triggerEditorAiAction(kind, {
      sql: targetSql,
      error: latestErr,
      connectionId:
        errorSnapshot?.failedConnId !== undefined
          ? errorSnapshot.failedConnId
          : selectedConnId() || null,
      database:
        errorSnapshot?.failedDb !== undefined
          ? errorSnapshot.failedDb
          : selectedDatabase() || null,
      schema:
        errorSnapshot?.failedSchema !== undefined
          ? errorSnapshot.failedSchema
          : effectiveQuerySchema(),
    });
  };

  registerQueryBridge({
    tabId: props.tab.id,
    getSql: () => sql(),
    getSelectedSql: () => sql(),
    getLastError: () =>
      [...messages()].reverse().find((m) => m.kind === "error")?.text ?? null,
    getConnectionScope: () => ({
      connectionId: selectedConnId(),
      database: selectedDatabase() || undefined,
      schema: effectiveQuerySchema() ?? undefined,
    }),
    applySql: applySqlFromAi,
    flushDraft: flushDraftSqlPersist,
  });

  cleanup(() => {
    unregisterQueryBridge(props.tab.id);
  });

  // Auto-run once if opened via AI code block "Run in New Tab" and verified read-only.
  const capturedAutoRunSql = props.tab.initialSql?.trim() ?? "";
  const capturedAutoRunConnId = selectedConnId();
  const capturedAutoRunDb = selectedDatabase() || currentConn()?.database || null;
  if (props.tab.autoRunReadOnly && capturedAutoRunSql.length > 0 && capturedAutoRunConnId) {
    updateWorkspaceTab(props.tab.id, { autoRunReadOnly: false });
    try {
      if (nativeApi.classifySqlRisk(currentDialect(), capturedAutoRunSql).level === "read-only") {
        setTimeout(() => {
          if (!closed) {
            void runSql(false, {
              sql: capturedAutoRunSql,
              connectionId: capturedAutoRunConnId,
              database: capturedAutoRunDb,
            });
          }
        }, 40);
      }
    } catch {
      // Do not auto-run if classification fails.
    }
  }

  // Register global keyboard handlers (Cmd+R / Cmd+Shift+R / Cmd+S) scoped strictly to this query tab
  effect(() =>
    registerTabActionHandlers(props.tab.id, {
      onRunQuery: () => void runSql(settings().queryDefaultRunMode === "all"),
      onRunAll: () => void runSql(true),
      onSaveOrApply: () => triggerSave(false),
    }),
  );

  // Editor-focused TablePlus query shortcuts (Cmd+Enter, Cmd+Shift+Enter, Cmd+I, Cmd+Shift+I, Cmd+Shift+S)
  const editorFocused = signal(false);
  effect(() => {
    const focused = getFocusedWorkspaceSession();
    if (
      focused.activeTabId() !== props.tab.id ||
      !(props.tab.id in focused.tabsById()) ||
      !editorFocused()
    ) {
      return;
    }
    const unbind = keymap.bind(
      {
        [SHORTCUTS.runQueryAlt]: () => {
          void runSql(settings().queryDefaultRunMode === "all");
        },
        "mod+shift+enter": () => {
          void runSql(settings().queryDefaultRunMode !== "all");
        },
        "mod+i": () => {
          formatCurrentSql();
        },
        "mod+shift+i": () => {
          uglifyCurrentSql();
        },
        "mod+shift+s": () => {
          void saveSqlAsFile();
        },
      },
      { when: "always", overFocused: true },
    );
    return unbind;
  });

  const activeResultIndex = (): number | null => {
    const id = bottomTab();
    if (!id.startsWith("result-")) return null;
    const idx = Number(id.slice("result-".length));
    return Number.isInteger(idx) && idx >= 0 && idx < results().length ? idx : null;
  };

  return (
    <View class="flex-1 bg-background" testID="query-workbench">
      {/* TablePlus-aligned vertical split: SQL Editor (+ bottom action bar) | Results (+ bottom bar) */}
      <ResizablePanelGroup
        axis="vertical"
        class="flex-1"
        handleClass="bg-border group-hover:bg-primary/60 group-active:bg-primary"
      >
        <ResizablePanel size={280} minSize={120} class="flex-1 bg-background">
          <View class="flex-1 bg-background">
            <CodeEditor
              ref={(r) => {
                editorRef = r;
              }}
              value={sql()}
              language="sql"
              fontSize={settings().editorFontSize || 12}
              placeholder="SELECT * FROM ..."
              completion
              completionTriggerCharacters={["."]}
              onFocus={() => editorFocused.set(true)}
              onBlur={() => {
                editorFocused.set(false);
                flushDraftSqlPersist();
              }}
              onSelectionChange={({ selections }) => {
                const primary = selections[selections.length - 1];
                if (!primary) {
                  latestSelectedText = "";
                  return;
                }
                latestSelectedText = extractSelectionText(
                  sql(),
                  primary.anchor.line,
                  primary.anchor.column,
                  primary.head.line,
                  primary.head.column,
                );
                const next = computeCursorLocation(sql(), primary.head.line, primary.head.column);
                const prev = cursorPos();
                if (
                  prev.line !== next.line ||
                  prev.column !== next.column ||
                  prev.location !== next.location
                ) {
                  cursorPos.set(next);
                }
              }}
              onChange={({ value }) => {
                sql.set(value);
                const isDirty = savedName() ? value !== lastSavedSql() : false;
                updateWorkspaceTab(props.tab.id, { dirty: isDirty });
                scheduleDraftSqlPersist();
              }}
              onContextMenu={(ev) => {
                const selectedSnapshot = latestSelectedText.trim();
                showContextMenu(
                  [
                    {
                      label: t("query.run_current"),
                      shortcut: "mod+enter",
                      disabled: running(),
                      onSelect: () => void runSql(false),
                    },
                    {
                      label: t("query.run_all"),
                      shortcut: "mod+shift+enter",
                      disabled: running(),
                      onSelect: () => void runSql(true),
                    },
                    {
                      label: t("query.explain"),
                      disabled: running(),
                      onSelect: () => void runExplain(),
                    },
                    { type: "separator" },
                    selectedSnapshot.length > 0
                      ? {
                          label: t("query.save_selection_to_queries"),
                          onSelect: () => openAddToQueriesDialog(selectedSnapshot),
                        }
                      : {
                          label: t("query.add_to_queries"),
                          disabled: sql().trim().length === 0,
                          onSelect: () => openAddToQueriesDialog(),
                        },
                    { type: "separator" },
                    {
                      label: t("query.beautify"),
                      shortcut: "mod+i",
                      onSelect: formatCurrentSql,
                    },
                    {
                      label: t("query.uglify"),
                      shortcut: "mod+shift+i",
                      onSelect: uglifyCurrentSql,
                    },
                    {
                      label: t("query.new_snippet"),
                      onSelect: () => snippetDialogOpen.set(true),
                    },
                    { type: "separator" },
                    {
                      label: t("ai.explain_sql"),
                      disabled: sql().trim().length === 0,
                      onSelect: () => void askAiForEditor("explain"),
                    },
                    {
                      label: t("ai.optimize_sql"),
                      disabled: sql().trim().length === 0,
                      onSelect: () => void askAiForEditor("optimize"),
                    },
                    { type: "separator" },
                    {
                      label: t("common.copy"),
                      onSelect: () => {
                        if (editorRef) {
                          void editorRef.selectedText().then((sel) => {
                            void Clipboard.writeText(sel || sql());
                          });
                        } else {
                          void Clipboard.writeText(sql());
                        }
                      },
                    },
                    {
                      label: t("common.paste"),
                      onSelect: () => {
                        void Clipboard.readText().then((txt) => {
                          if (txt) insertIntoEditor(txt);
                        });
                      },
                    },
                  ],
                  { x: ev.x, y: ev.y },
                );
              }}
              onCompletionRequest={(req) => {
                if (!editorRef) return;
                try {
                  const rawItems = nativeApi.completeSql(
                    currentDialect(),
                    sql(),
                    req.offset,
                    buildCompletionCatalog(),
                  );
                  const mapped: EditorCompletionItem[] = rawItems.map((item) => ({
                    label: item.label,
                    insertText: item.insertText,
                    kind: mapCompletionKind(item.kind),
                    detail: item.detail ?? null,
                  }));
                  editorRef.presentCompletions(req.id, mapped, false);
                } catch {
                  editorRef.presentCompletions(req.id, [], false);
                }
              }}
            />

            <QueryEditorBar
              cursorLine={cursorPos().line}
              cursorColumn={cursorPos().column}
              cursorLocation={cursorPos().location}
              running={running()}
              hasSql={sql().trim().length > 0}
              rowLimit={settings().queryRowLimit}
              onChangeRowLimit={(limit) => updateSettings({ queryRowLimit: limit })}
              indentWith={settings().sqlIndentWith}
              indentWidth={settings().sqlIndentWidth}
              indentType={settings().sqlIndentType}
              onChangeIndentWith={(val) => updateSettings({ sqlIndentWith: val })}
              onChangeIndentWidth={(val) => updateSettings({ sqlIndentWidth: val })}
              onChangeIndentType={(val) => updateSettings({ sqlIndentType: val })}
              defaultRunMode={settings().queryDefaultRunMode}
              onChangeDefaultRunMode={(mode) => updateSettings({ queryDefaultRunMode: mode })}
              autoCommit={autoCommit()}
              inTransaction={inTransaction()}
              txBusy={txBusy()}
              onToggleAutoCommit={(checked) => {
                autoCommit.set(checked);
                if (!checked && !inTransaction()) {
                  void handleTx("begin");
                }
              }}
              onTxAction={(action) => void handleTx(action)}
              connectionOptions={connections().map((c) => ({ id: c.id, name: c.name }))}
              selectedConnectionId={selectedConnId()}
              onSelectConnection={handleSelectConnection}
              databaseOptions={availableDatabases()}
              selectedDatabase={selectedDatabase()}
              onSelectDatabase={handleSelectDatabase}
              onBeautify={formatCurrentSql}
              onUglify={uglifyCurrentSql}
              onRunCurrent={() => void runSql(false)}
              onRunAll={() => void runSql(true)}
              onCancelRun={cancelRunning}
              onExplain={() => void runExplain()}
              onAddToQueries={() => openAddToQueriesDialog()}
              onSaveSqlAs={() => void saveSqlAsFile()}
              onOpenShortcutsSettings={() => openSettings("general")}
              onOpenHistory={() => {
                refreshHistory();
                bottomTab.set("history");
              }}
              onOpenSnippets={() => bottomTab.set("snippets")}
              onAiAction={(kind) => void askAiForEditor(kind)}
              onOpenAiPanel={() => toggleAiPanel()}
            />
          </View>
        </ResizablePanel>

        <ResizablePanel minSize={140} class="flex-1 bg-background">
          <QueryBottomPane
            bottomTab={bottomTab()}
            onSelectBottomTab={(id) => {
              bottomTab.set(id);
              if (id === "history") refreshHistory();
            }}
            running={running()}
            activeResultIndex={activeResultIndex()}
            results={results()}
            dialect={currentDialect()}
            onRefreshResultStatement={async (entry, idx) => {
              const origDatasetId = entry.result.datasetId;
              if (!entry.connectionId || closed) return;
              const exec = await nativeApi.executeSql(
                entry.connectionId,
                entry.result.statement,
                entry.database,
              );
              const refreshed = exec.results[0];
              const currentSlot = results()[idx];
              if (
                closed ||
                !refreshed ||
                !currentSlot ||
                currentSlot.result.datasetId !== origDatasetId
              ) {
                disposeRawResultSets(exec.results);
                return;
              }
              const nextEntry: BoundQueryResult = {
                result: refreshed,
                connectionId: entry.connectionId,
                database: entry.database,
                schema: entry.schema,
                dialect: entry.dialect,
              };
              results.update((list) => list.map((item, i) => (i === idx ? nextEntry : item)));
              if (origDatasetId != null) nativeApi.disposeDataset(origDatasetId);
              disposeRawResultSets(exec.results.slice(1));
            }}
            messages={messages()}
            explainResult={explainResult()}
            lastElapsedMs={lastElapsedMs()}
            pinnedResult={pinnedResult()}
            onTogglePinResult={() => pinnedResult.update((v) => !v)}
            searchOpen={searchOpen()}
            onToggleSearch={() => searchOpen.update((v) => !v)}
            onCloseSearch={() => searchOpen.set(false)}
            onExportResult={(fmt) => void exportActiveResult(fmt)}
            history={sqlHistory()}
            onClearHistory={() => {
              nativeApi.clearHistory();
              sqlHistory.set([]);
            }}
            snippets={snippets()}
            onInsertSql={insertIntoEditor}
            onRemoveSnippet={removeSnippet}
            onOpenNewSnippet={() => snippetDialogOpen.set(true)}
            snippetDialogOpen={snippetDialogOpen()}
            onCloseSnippetDialog={() => snippetDialogOpen.set(false)}
            snippetTitle={snippetTitle()}
            onSnippetTitleChange={(v) => snippetTitle.set(v)}
            snippetTags={snippetTags()}
            onSnippetTagsChange={(v) => snippetTags.set(v)}
            canSaveSnippet={Boolean(snippetTitle().trim() && sql().trim())}
            onSaveSnippet={saveCurrentSnippet}
            onFixErrorWithAi={(errMsg) => {
              if (!errMsg.failedSql || !errMsg.failedConnId) return;
              void askAiForEditor("fix", errMsg);
            }}
          />
        </ResizablePanel>
      </ResizablePanelGroup>

      {/* Save local `.sql` query dialog */}
      <ModalDialog
        open={saveDialogOpen()}
        onClose={() => {
          saveDialogOpen.set(false);
          saveDialogSqlOverride.set(null);
          saveDialogKeepTabUnchanged.set(false);
        }}
        title={saveDialogKeepTabUnchanged() ? t("query.add_to_queries") : t("query.save_query")}
        size="sm"
        footer={
          <View class="flex-row items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              label={t("common.cancel")}
              onPress={() => {
                saveDialogOpen.set(false);
                saveDialogSqlOverride.set(null);
                saveDialogKeepTabUnchanged.set(false);
              }}
            />
            <Button
              size="sm"
              variant="primary"
              label={t("common.save")}
              disabled={!saveDialogName().trim()}
              onPress={() => saveQueryWithName(saveDialogName())}
            />
          </View>
        }
      >
        <View class="gap-2">
          <Field
            label={t("query.save_name_label")}
            value={saveDialogName()}
            placeholder={t("query.save_name_placeholder")}
            onChange={(v) => {
              saveDialogName.set(v);
              saveDialogError.set(null);
            }}
            autoFocus
          />
          <If when={saveDialogError()}>
            {(err) => <ErrorBanner message={err()} variant="inline" />}
          </If>
        </View>
      </ModalDialog>
    </View>
  );
}
