import { batch, Clipboard, computed, effect, platform, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, type TreeEntry } from "nsh/base";
import { isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import {
  AppTooltip,
  Badge,
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuItem,
  ErrorBanner,
  Field,
  Icon,
  IconButton,
  LoadingIndicator,
  ModalDialog,
  NavTree,
  Popover,
  SearchInput,
} from "../../../components";
import { settings, updateSettings } from "../../../stores/settings";
import { showContextMenu } from "../../../lib/contextMenu";
import { createDebouncedSearch } from "../../../lib/debounce";
import { setDetailsContext } from "../../../stores/detailsContext";
import {
  connectingIds,
  connectedStatus,
  connections,
  databasesByConn,
  ensureObjectsLoaded,
  getConnectionById,
  inspectObject,
  loadingScopes,
  objectsByScope,
  openDatabaseInSession,
  openDesignerTab,
  openQueryTabForConnection,
  openRedisBrowserTab,
  openSavedQueryTab,
  openTableTab,
  queryScopeKey,
  redisDbsByConn,
  refreshAllObjects,
  refreshDatabases,
  refreshSavedQueries,
  refreshSqlHistory,
  renameSavedQueryFile,
  savedQueriesByScope,
  scopeKey,
  selectConnectionInspector,
  sqlHistory,
} from "../../../stores/connections";
import { openConnectionManager } from "../../../stores/workspace";
import {
  mainWorkspaceSession,
  openedDbKey,
  openTabInSession,
  requestCloseOtherOpenedDatabasesInSession,
  requestMoveOpenedDatabaseToNewWindow,
  requestRemoveOpenedDatabaseFromSession,
  switchActiveDatabaseInSession,
  type WorkspaceSession,
} from "../../../stores/workspaceSessions";
import { openCreateDatabaseDialog, openCreateSchemaDialog } from "../../shared/maintenance/MaintenanceView";
import { parseRedisDbIndex } from "../../shared/redis/redisUtils";
import { showNavigatorContextMenu } from "../../shared/navigator/navigatorContextMenu";
import { buildActiveDatabaseItemsTree } from "../../shared/navigator/navigatorTreeBuilder";
import { iconForNode, type NodeMeta, type PendingConfirmAction } from "../../shared/navigator/navigatorTypes";

type SidebarTab = "items" | "queries" | "history";

/** Allows long snake_case/kebab-case names in the left rail to wrap cleanly at separators without ellipsis. */
function formatRailLabel(label: string): string {
  return label.replace(/([_\-/:])/g, "$1\u200b");
}

/** Formats a left-rail item label from the multi-select database/connection display flags. */
export function buildDbRailItemLabel(
  database: string,
  connectionName: string | undefined,
  showDatabaseName: boolean,
  showConnectionName: boolean,
  isRedis = false,
): string {
  if (isRedis) {
    if (!showDatabaseName && !showConnectionName) return "";
    return connectionName || database;
  }
  const parts: string[] = [];
  if (showDatabaseName && database) parts.push(database);
  if (showConnectionName) {
    const name = connectionName || database;
    if (name) parts.push(name);
  }
  return parts.join(":");
}

/**
 * TablePlus-inspired workspace left sidebar:
 * - Far-left narrow rail showing databases opened in this workspace (hidden when <= 1 database is open)
 * - Main panel with Items / Queries / History tabs, scoped search, active DB object tree, and footer actions
 */
export function NavigatorTree(props: { session?: WorkspaceSession } = {}) {
  const session = props.session ?? mainWorkspaceSession;
  const activeTab = signal<SidebarTab>("items");
  const { value: filter, debounced: debouncedFilter, set: setFilterDebounced } =
    createDebouncedSearch(100);
  const expanded = signal<string[]>([]);
  const selected = signal<string | null>(null);
  const renameQueryModal = signal<{
    open: boolean;
    connectionId: string;
    database: string;
    schema?: string;
    oldName: string;
    newName: string;
    error: string | null;
  }>({
    open: false,
    connectionId: "",
    database: "",
    oldName: "",
    newName: "",
    error: null,
  });
  const renameQueryOpen = computed(() => renameQueryModal().open);
  const addMenuOpen = signal(false);
  const pendingConfirm = signal<PendingConfirmAction | null>(null);
  const confirmBusy = signal(false);

  const isMac = platform.os === "macos";

  const currentConn = computed(() => {
    const cid = session.activeConnectionId();
    if (cid && (connectedStatus()[cid] || connectingIds()[cid])) {
      const found = getConnectionById(cid);
      if (found) return found;
    }
    const firstOpened = session.openedDatabases()[0];
    if (
      firstOpened &&
      (connectedStatus()[firstOpened.connectionId] || connectingIds()[firstOpened.connectionId])
    ) {
      return getConnectionById(firstOpened.connectionId) ?? null;
    }
    return null;
  });

  const currentDatabases = computed(() => {
    const conn = currentConn();
    if (!conn) return [] as Array<{ name: string; count?: number }>;
    if (conn.dialect === "redis") {
      const rDbs = redisDbsByConn()[conn.id] ?? [];
      if (rDbs.length > 0) {
        return rDbs.map((d) => ({ name: d.name, count: d.keyCount }));
      }
    }
    const dbs = databasesByConn()[conn.id] ?? [];
    return dbs.map((d): { name: string; count?: number } => ({ name: d.name }));
  });

  const currentDb = computed(() => {
    const conn = currentConn();
    if (!conn) return null;
    const cur = session.activeDatabase();
    if (cur) return cur;
    const openedForConn = session.openedDatabases().find((e) => e.connectionId === conn.id);
    if (openedForConn) return openedForConn.database;
    return conn.dialect === "sqlite" ? "main" : null;
  });

  const autoExpandedScopes = new Set<string>();
  effect(() => {
    const conn = currentConn();
    const db = currentDb();
    if (!conn || !db || conn.dialect === "redis") return;
    const key = `${conn.id}::${db}`;
    if (autoExpandedScopes.has(key)) return;
    autoExpandedScopes.add(key);

    const toAdd: string[] = [];
    if (conn.dialect === "postgres") {
      const sc = session.activeSchema() || "public";
      toAdd.push(`sc:${conn.id}:${db}:${sc}`);
      toAdd.push(`cat:${conn.id}:${db}:${sc}:table`);
    } else {
      toAdd.push(`cat:${conn.id}:${db}::table`);
    }
    expanded.update((prev) => Array.from(new Set([...prev, ...toAdd])));
  });

  effect(() => {
    if (activeTab() === "history") {
      refreshSqlHistory();
    }
  });

  const metaMap = new Map<string, NodeMeta>();
  const treeItems = () => {
    const conn = currentConn();
    const db = currentDb();
    if (!conn || !db || conn.dialect === "redis") return [];
    return buildActiveDatabaseItemsTree(conn.id, db, debouncedFilter(), metaMap, new Set(expanded()));
  };

  const handleExpand = (id: string) => {
    const meta = metaMap.get(id);
    if (!meta) return;
    if (meta.type === "schema" && meta.connectionId && meta.database && meta.schema) {
      session.activeConnectionId.set(meta.connectionId);
      session.activeDatabase.set(meta.database);
      session.activeSchema.set(meta.schema);
      void ensureObjectsLoaded(meta.connectionId, meta.database, meta.schema);
    }
  };

  const handleSelect = (id: string) => {
    selected.set(id);
    const meta = metaMap.get(id);
    if (!meta || !meta.connectionId) return;
    session.activeConnectionId.set(meta.connectionId);
    if (meta.database) session.activeDatabase.set(meta.database);
    if (meta.schema) session.activeSchema.set(meta.schema);

    if (meta.type === "schema") {
      return;
    } else if (meta.type === "category" && meta.kind) {
      return;
    } else if (meta.type === "object" && meta.kind) {
      setDetailsContext(null);
      const list =
        objectsByScope()[scopeKey(meta.connectionId, meta.database, meta.schema, meta.kind)] ?? [];
      const summary = list.find((o) => o.name === meta.name);
      void inspectObject(meta.connectionId, meta.database, meta.schema, meta.kind, meta.name, summary);
    }
  };

  const handleAction = (id: string) => {
    const meta = metaMap.get(id);
    if (!meta || !meta.connectionId) return;
    if (meta.type === "object" && meta.kind) {
      if (meta.kind === "table" || meta.kind === "view") {
        openTableTab(meta.connectionId, meta.name, meta.database, meta.schema, { preview: false });
      } else {
        openDesignerTab(meta.connectionId, meta.kind, meta.name, meta.database, meta.schema, {
          preview: false,
        });
      }
    }
  };

  const handleItemPress = (id: string, clicks: number) => {
    if (clicks >= 2) return;
    const meta = metaMap.get(id);
    if (!meta || !meta.connectionId) return;
    if (meta.type === "object" && meta.kind) {
      if (meta.kind === "table" || meta.kind === "view") {
        openTableTab(meta.connectionId, meta.name, meta.database, meta.schema, { preview: true });
      } else {
        openDesignerTab(meta.connectionId, meta.kind, meta.name, meta.database, meta.schema, {
          preview: true,
        });
      }
    }
  };

  const isNodeLoading = (meta: NodeMeta | undefined): boolean => {
    if (!meta?.connectionId) return false;
    if (meta.type === "schema") {
      const sc = meta.schema ?? meta.database ?? "";
      return (
        Boolean(loadingScopes()[`objs:${meta.connectionId}:${meta.database ?? ""}:${sc}`]) ||
        Boolean(loadingScopes()[`schemas:${meta.connectionId}::${meta.database ?? ""}`])
      );
    }
    return false;
  };

  const openMenu = (meta: NodeMeta | undefined, pos: { x: number; y: number }) =>
    showNavigatorContextMenu(meta, pos, {
      onOpenGroupModal: () => openConnectionManager(),
      onOpenRenameQueryModal: (connectionId, database, schema, oldName) =>
        renameQueryModal.set({
          open: true,
          connectionId,
          database,
          schema,
          oldName,
          newName: oldName,
          error: null,
        }),
      onRequestConfirm: (action) => pendingConfirm.set(action),
    });

  const openRailItemMenu = (
    entryKey: string,
    pos: { x: number; y: number },
  ) => {
    const entry = session.openedDatabases().find((item) => item.key === entryKey);
    const entryConn = entry ? getConnectionById(entry.connectionId) : undefined;
    const copyName = entry
      ? entryConn?.dialect === "redis"
        ? entryConn.name || entry.database
        : entry.database
      : "";
    const hasOthers = session.openedDatabases().length > 1;
    showContextMenu(
      [
        copyName
          ? {
              label: t("ctx.copy_name"),
              onSelect: () => void Clipboard.writeText(copyName),
            }
          : null,
        copyName ? { type: "separator" } : null,
        {
          label: t("connection_manager.close_connection"),
          onSelect: () => requestRemoveOpenedDatabaseFromSession(session, entryKey),
        },
        {
          label: t("connection_manager.close_other_connections"),
          disabled: !hasOthers,
          onSelect: () => requestCloseOtherOpenedDatabasesInSession(session, entryKey),
        },
        desktopAvailable
          ? {
              label: t("connection_manager.move_db_to_new_window"),
              onSelect: () => {
                requestMoveOpenedDatabaseToNewWindow(session, entryKey);
              },
            }
          : null,
        { type: "separator" },
        {
          label: t("connection_manager.open_connection_title"),
          onSelect: () => session.openConnectionPickerOpen.set(true),
        },
        {
          label: t("connection_manager.open_database_title"),
          onSelect: () => session.openDatabasePickerOpen.set(true),
        },
      ],
      pos,
    );
  };

  const openAddItemMenu = (pos: { x: number; y: number }) => {
    const conn = currentConn();
    const db = currentDb();
    if (!conn) return;
    const sc = conn.dialect === "postgres" ? session.activeSchema() ?? "public" : null;
    showContextMenu(
      [
        {
          label: t("navigator.action_new_query"),
          onSelect: () => openQueryTabForConnection(conn.id, db),
        },
        conn.dialect !== "redis" && db
          ? {
              label: t("navigator.action_new_table"),
              onSelect: () => openDesignerTab(conn.id, "table", "", db, sc),
            }
          : null,
        conn.dialect !== "sqlite" && conn.dialect !== "redis"
          ? {
              label: t("navigator.action_new_database"),
              onSelect: () => openCreateDatabaseDialog(conn.id),
            }
          : null,
        conn.dialect === "postgres" && db
          ? {
              label: t("navigator.action_new_schema"),
              onSelect: () => openCreateSchemaDialog(conn.id, db),
            }
          : null,
      ],
      pos,
    );
  };

  const currentQueries = computed(() => {
    const conn = currentConn();
    const db = currentDb();
    if (!conn || !db) return [];
    const sc = conn.dialect === "postgres" ? session.activeSchema() ?? "public" : null;
    const list = savedQueriesByScope()[queryScopeKey(conn.id, db, sc)] ?? [];
    const q = debouncedFilter().trim().toLowerCase();
    if (!q) return list;
    return list.filter((item) => item.name.toLowerCase().includes(q));
  });

  const filteredHistory = computed(() => {
    const conn = currentConn();
    const q = debouncedFilter().trim().toLowerCase();
    return sqlHistory().filter((entry) => {
      if (conn && entry.connectionId && entry.connectionId !== conn.id) return false;
      if (!q) return true;
      return entry.sql.toLowerCase().includes(q);
    });
  });

  const searchPlaceholder = () => {
    const tab = activeTab();
    if (tab === "queries") return t("navigator.search_queries_placeholder");
    if (tab === "history") return t("navigator.search_history_placeholder");
    return t("navigator.search_items_placeholder");
  };

  const handleRefresh = () => {
    const conn = currentConn();
    const db = currentDb();
    if (!conn) return;
    if (activeTab() === "history") {
      refreshSqlHistory();
      return;
    }
    if (activeTab() === "queries" && db) {
      const sc = conn.dialect === "postgres" ? session.activeSchema() ?? "public" : null;
      refreshSavedQueries(conn.id, db, sc);
      return;
    }
    void refreshDatabases(conn.id, { preserveSelection: Boolean(db) });
    if (db && conn.dialect !== "redis") {
      const sc = conn.dialect === "postgres" ? session.activeSchema() ?? "public" : null;
      void refreshAllObjects(conn.id, db, sc);
    }
  };

  const renderNoActiveConnection = () => (
    <View testID="navigator" class="flex-1 items-center justify-center gap-3 px-4 py-8">
      <Icon name="database" size={24} tone="muted-foreground" />
      <View class="items-center gap-1">
        <Text class="text-center text-xs font-semibold text-foreground">
          {t("navigator.no_active_connection_title")}
        </Text>
        <Text class="text-center text-[11px] leading-4 text-muted-foreground">
          {t("navigator.no_active_connection_hint")}
        </Text>
      </View>
      <Button
        testID="navigator-open-connections-btn"
        size="xs"
        variant="primary"
        icon="link"
        label={t("navigator.open_connections_cta")}
        onPress={openConnectionManager}
      />
    </View>
  );

  const renderQueriesPane = () => {
    const conn = currentConn();
    const db = currentDb();
    const list = currentQueries();
    if (!conn || !db || list.length === 0) {
      return (
        <View class="flex-1 items-center justify-center gap-2 px-4 py-10">
          <Icon name="file-code" size={20} tone="muted-foreground" />
          <Text class="text-xs font-medium text-foreground">{t("navigator.no_queries_title")}</Text>
          <Text class="text-center text-[11px] text-muted-foreground">
            {t("navigator.no_queries_hint")}
          </Text>
        </View>
      );
    }
    const sc = conn.dialect === "postgres" ? session.activeSchema() ?? "public" : undefined;
    return (
      <Scroll class="flex-1" contentClass="gap-0.5 p-1.5">
        {list.map((qf) => (
          <BaseButton
            onPress={() => openSavedQueryTab(conn.id, db, sc, qf.name)}
            onContextMenu={(e) =>
              openMenu(
                {
                  type: "saved-query",
                  connectionId: conn.id,
                  database: db,
                  schema: sc,
                  name: qf.name,
                },
                e.pagePosition,
              )
            }
            class="flex-row items-center gap-2 rounded-md px-2 py-1.5 hover:bg-foreground/8"
          >
            <Icon name="file-code" size={13} tone="primary" />
            <Text class="min-w-0 flex-1 truncate text-xs text-foreground">{qf.name}</Text>
          </BaseButton>
        ))}
      </Scroll>
    );
  };

  const renderHistoryPane = () => {
    const conn = currentConn();
    const db = currentDb();
    const list = filteredHistory();
    if (list.length === 0) {
      return (
        <View class="flex-1 items-center justify-center gap-2 px-4 py-10">
          <Icon name="clock" size={20} tone="muted-foreground" />
          <Text class="text-xs font-medium text-foreground">{t("navigator.no_history_title")}</Text>
          <Text class="text-center text-[11px] text-muted-foreground">
            {t("navigator.no_history_hint")}
          </Text>
        </View>
      );
    }
    return (
      <Scroll class="flex-1" contentClass="gap-1 p-1.5">
        {list.map((entry) => (
          <BaseButton
            onPress={() => {
              if (!conn) return;
              const targetDb = entry.database ?? db ?? undefined;
              const openHistTab = () =>
                openTabInSession(session, {
                  id: `query-hist-${Date.now()}`,
                  kind: "query",
                  title: t("query.tab_title"),
                  connectionId: conn.id,
                  database: targetDb,
                  initialSql: entry.sql,
                  isDefaultQuery: false,
                  dirty: false,
                });
              if (targetDb && targetDb !== db) {
                void openDatabaseInSession(session, conn.id, targetDb).then(openHistTab);
              } else {
                openHistTab();
              }
            }}
            class="gap-1 rounded-md border border-transparent px-2 py-1.5 hover:border-hairline hover:bg-foreground/8"
          >
            <Text class="line-clamp-2 font-mono text-[11px] text-foreground">
              {entry.sql.replace(/\s+/g, " ").trim()}
            </Text>
            <View class="flex-row items-center justify-between">
              <Text class="text-[10px] text-muted-foreground">{entry.database ?? ""}</Text>
              <Text class="font-mono text-[10px] text-muted-foreground">{entry.elapsedMs}ms</Text>
            </View>
          </BaseButton>
        ))}
      </Scroll>
    );
  };

  const renderRedisItemsPane = () => {
    const conn = currentConn();
    const db = currentDb();
    if (!conn) return null;
    const dbs = currentDatabases();
    return (
      <Scroll class="flex-1" contentClass="gap-0.5 p-1.5">
        {dbs.map((item) => {
          const active = () => item.name === db;
          return (
            <BaseButton
              onPress={() => {
                void openDatabaseInSession(session, conn.id, item.name).then(() => {
                  openRedisBrowserTab(conn.id, parseRedisDbIndex(item.name));
                });
              }}
              onContextMenu={(e) =>
                openMenu(
                  {
                    type: "database",
                    connectionId: conn.id,
                    database: item.name,
                    name: item.name,
                  },
                  e.pagePosition,
                )
              }
              class={`flex-row items-center justify-between rounded-md px-2 py-1.5 ${
                active() ? "bg-foreground/14" : "hover:bg-foreground/8"
              }`}
            >
              <View class="flex-row items-center gap-2">
                <Icon name="database" size={13} tone={active() ? "primary" : "muted-foreground"} />
                <Text class="text-xs text-foreground">{item.name}</Text>
              </View>
              <If when={item.count !== undefined}>
                <Text class="font-mono text-[10px] text-muted-foreground">{item.count}</Text>
              </If>
            </BaseButton>
          );
        })}
      </Scroll>
    );
  };

  return (
    <If when={currentConn()} else={renderNoActiveConnection()}>
      {(conn) => (
        <View testID="navigator" class="flex-1 flex-row border-r border-hairline bg-transparent">
          {/* Far-left narrow rail: only shown when >= 2 databases are opened in this workspace */}
          <If when={session.openedDatabases().length > 1}>
            <View
              testID="navigator-db-rail"
              class="w-[100px] shrink-0 border-r border-hairline bg-foreground/[0.03]"
            >
              <Scroll class="flex-1" contentClass="items-center gap-1.5 px-1.5 py-2">
                {session.openedDatabases().map((opened) => {
                  const entryConn = getConnectionById(opened.connectionId);
                  const isRedisEntry = entryConn?.dialect === "redis";
                  const isSelectedDb = () => {
                    const activeConn = currentConn();
                    return (
                      openedDbKey(
                        session.activeConnectionId() ?? "",
                        currentDb() ?? "",
                        activeConn?.dialect,
                      ) === opened.key
                    );
                  };
                  const railLabel = () =>
                    buildDbRailItemLabel(
                      opened.database,
                      entryConn?.name,
                      settings().dbRailShowDatabaseName,
                      settings().dbRailShowConnectionName,
                      isRedisEntry,
                    );
                  const tipLabel = isRedisEntry
                    ? entryConn?.name ?? "Redis"
                    : entryConn
                      ? `${opened.database} · ${entryConn.name}`
                      : opened.database;
                  return (
                    <BaseButton
                      testID={`navigator-db-rail-${opened.key}`}
                      tooltip={<AppTooltip text={tipLabel} />}
                      onPress={() => {
                        const ownsActiveScope =
                          session.activeDbKey === opened.key &&
                          session.activeConnectionId() === opened.connectionId &&
                          (isRedisEntry || session.activeDatabase() === opened.database);
                        if (ownsActiveScope) return;
                        if (entryConn) selectConnectionInspector(entryConn);
                        if (isRedisEntry) {
                          batch(() => {
                            switchActiveDatabaseInSession(session, opened.key);
                            session.activeConnectionId.set(opened.connectionId);
                            session.activeDatabase.set(opened.database);
                            session.activeSchema.set(null);
                          });
                        } else {
                          void openDatabaseInSession(
                            session,
                            opened.connectionId,
                            opened.database,
                            opened.schema,
                          );
                        }
                      }}
                      onContextMenu={(e) => openRailItemMenu(opened.key, e.pagePosition)}
                      class={`w-full items-center gap-1 rounded-lg px-1.5 py-2 ${
                        isSelectedDb() ? "bg-foreground/14" : "hover:bg-foreground/8"
                      }`}
                    >
                      <Icon
                        name="database"
                        size={16}
                        tone={isSelectedDb() ? "primary" : "muted-foreground"}
                      />
                      <If when={railLabel().length > 0}>
                        <Text
                          class={`w-full text-center text-[10.5px] leading-[13px] ${
                            isSelectedDb() ? "font-semibold text-foreground" : "text-muted-foreground"
                          }`}
                        >
                          {formatRailLabel(railLabel())}
                        </Text>
                      </If>
                    </BaseButton>
                  );
                })}
              </Scroll>
              <View class="h-9 shrink-0 items-center justify-center border-t border-hairline px-1">
                <DropdownMenu
                  placement="top"
                  align="start"
                  trigger={
                    <IconButton
                      testID="navigator-db-rail-display-btn"
                      icon="sliders"
                      size="xs"
                      iconSize={13}
                      accessibilityLabel={t("navigator.rail_display_options")}
                      tooltip={t("navigator.rail_display_options")}
                      onPress={() => {}}
                    />
                  }
                >
                  <DropdownMenuItem
                    label={t("navigator.rail_show_database_name")}
                    checked={settings().dbRailShowDatabaseName}
                    onSelect={() =>
                      updateSettings({
                        dbRailShowDatabaseName: !settings().dbRailShowDatabaseName,
                      })
                    }
                  />
                  <DropdownMenuItem
                    label={t("navigator.rail_show_connection_name")}
                    checked={settings().dbRailShowConnectionName}
                    onSelect={() =>
                      updateSettings({
                        dbRailShowConnectionName: !settings().dbRailShowConnectionName,
                      })
                    }
                  />
                </DropdownMenu>
              </View>
            </View>
          </If>

          {/* Right main sidebar: Items / Queries / History */}
          <View class="min-w-0 flex-1 bg-transparent">
            <View class="h-[34px] shrink-0 flex-row items-center gap-1 border-b border-hairline px-2">
              {(
                [
                  { id: "items", label: () => t("navigator.tab_items") },
                  { id: "queries", label: () => t("navigator.tab_queries") },
                  { id: "history", label: () => t("navigator.tab_history") },
                ] as Array<{ id: SidebarTab; label: () => string }>
              ).map((seg) => {
                const selectedSeg = () => activeTab() === seg.id;
                return (
                  <BaseButton
                    testID={`navigator-tab-${seg.id}`}
                    onPress={() => activeTab.set(seg.id)}
                      class={`h-[26px] flex-1 items-center justify-center rounded-[6px] transition-colors duration-120 ${
                      selectedSeg()
                        ? isMac
                          ? "bg-foreground/10"
                          : "bg-accent"
                        : "hover:bg-foreground/6"
                    }`}
                  >
                    <Text
                      class={`text-[11.5px] ${
                        selectedSeg()
                          ? "font-semibold text-foreground"
                          : "font-medium text-muted-foreground"
                      }`}
                    >
                      {seg.label()}
                    </Text>
                  </BaseButton>
                );
              })}
            </View>

            <View class="flex-row items-center gap-1.5 px-2 pt-1.5 pb-1">
              <SearchInput
                glass
                value={filter()}
                onChange={(v) => setFilterDebounced(v)}
                placeholder={searchPlaceholder()}
                accessibilityLabel={searchPlaceholder()}
                class="h-[26px] min-w-0 flex-1"
              />
            </View>

            <View class="flex-1">
              <If when={activeTab() === "items"}>
                <If
                  when={conn().dialect === "redis"}
                  else={
                    <NavTree
                      items={treeItems()}
                      selected={selected()}
                      onSelectedChange={(e) => {
                        if (e.selected) handleSelect(e.selected);
                      }}
                      expanded={expanded()}
                      onExpandedChange={(e) => expanded.set(e.expanded)}
                      onExpand={(e) => handleExpand(e.id)}
                      onItemPress={(e) => handleItemPress(e.id, e.clicks)}
                      onAction={(e) => handleAction(e.id)}
                      accessibilityLabel={t("shell.sidebar_title")}
                      renderItem={(entry: TreeEntry) => {
                        const meta = metaMap.get(entry.id);
                        const isCat = meta?.type === "category";
                        const indent = entry.depth * 12;
                        const busy = () => isNodeLoading(meta);
                        return (
                          <View
                            testID={entry.id}
                            class="h-[25px] w-full flex-row items-center gap-1.5 px-1.5"
                            style={{ paddingLeft: indent + 6 }}
                            tooltip={<AppTooltip text={entry.label} />}
                            onContextMenu={(e) => {
                              selected.set(entry.id);
                              openMenu(metaMap.get(entry.id) ?? meta, e.pagePosition);
                            }}
                          >
                            <If when={entry.folder}>
                              <Icon
                                name="chevron-right"
                                size={11}
                                tone="muted-foreground"
                                class="transition-transform duration-120 group-aria-expanded:rotate-90"
                              />
                            </If>
                            <If when={!entry.folder}>
                              <View class="w-2.5" />
                            </If>
                            <If when={!isCat}>
                              <Icon
                                name={iconForNode(meta)}
                                size={13}
                                tone="primary"
                              />
                            </If>
                            <Text
                              class={`min-w-0 flex-1 truncate ${
                                isCat
                                  ? "text-[11.5px] font-semibold text-foreground/80"
                                  : "text-[12px] text-foreground"
                              }`}
                            >
                              {entry.label}
                            </Text>
                            <If when={busy()}>
                              <LoadingIndicator size={11} />
                            </If>
                            <If when={meta?.count !== undefined && meta.count > 0}>
                              <Text
                                class="font-mono text-[10px] text-muted-foreground/55"
                                style={{ fontVariant: ["tabular-nums"] }}
                              >
                                {meta?.count}
                              </Text>
                            </If>
                          </View>
                        );
                      }}
                    />
                  }
                >
                  {renderRedisItemsPane()}
                </If>
              </If>
              <If when={activeTab() === "queries"}>{renderQueriesPane()}</If>
              <If when={activeTab() === "history"}>{renderHistoryPane()}</If>
            </View>

            <View class="h-9 shrink-0 flex-row items-center justify-between border-t border-hairline px-2">
              <View class="flex-row items-center gap-0.5">
                <IconButton
                  testID="navigator-add-item"
                  icon="plus"
                  size="xs"
                  iconSize={12}
                  accessibilityLabel={t("navigator.action_new_table")}
                  tooltip={t("navigator.action_new_table")}
                  onPress={() => {
                    const c = conn();
                    const db = currentDb();
                    if (activeTab() === "queries" || c.dialect === "redis") {
                      openQueryTabForConnection(c.id, db);
                    } else if (db) {
                      const sc = c.dialect === "postgres" ? session.activeSchema() ?? "public" : null;
                      openDesignerTab(c.id, "table", "", db, sc);
                    }
                  }}
                />
                <Popover
                  open={addMenuOpen()}
                  onOpenChange={(open) => addMenuOpen.set(open)}
                  placement="top"
                  align="start"
                  class="w-48 p-1"
                  trigger={
                    <IconButton
                      testID="navigator-add-menu-btn"
                      icon="chevron-down"
                      size="xs"
                      iconSize={12}
                      accessibilityLabel={t("navigator.add_new_item")}
                      tooltip={t("navigator.add_new_item")}
                      onPress={() => {}}
                    />
                  }
                >
                  <View class="gap-0.5">
                    <If when={conn().dialect !== "redis" && Boolean(currentDb())}>
                      <View
                        class="cursor-pointer rounded-md px-2.5 py-1.5 hover:bg-accent"
                        onPress={() => {
                          const c = conn();
                          const db = currentDb();
                          if (!db) return;
                          const sc = c.dialect === "postgres" ? session.activeSchema() ?? "public" : null;
                          openDesignerTab(c.id, "table", "", db, sc);
                          addMenuOpen.set(false);
                        }}
                      >
                        <Text class="text-xs text-foreground">{t("navigator.action_new_table")}</Text>
                      </View>
                      <View
                        class="cursor-pointer rounded-md px-2.5 py-1.5 hover:bg-accent"
                        onPress={() => {
                          const c = conn();
                          const db = currentDb();
                          if (!db) return;
                          const sc = c.dialect === "postgres" ? session.activeSchema() ?? "public" : null;
                          openDesignerTab(c.id, "view", "", db, sc);
                          addMenuOpen.set(false);
                        }}
                      >
                        <Text class="text-xs text-foreground">{t("navigator.action_new_view")}</Text>
                      </View>
                      <View
                        class="cursor-pointer rounded-md px-2.5 py-1.5 hover:bg-accent"
                        onPress={() => {
                          const c = conn();
                          const db = currentDb();
                          if (!db) return;
                          const sc = c.dialect === "postgres" ? session.activeSchema() ?? "public" : null;
                          openDesignerTab(c.id, "function", "", db, sc);
                          addMenuOpen.set(false);
                        }}
                      >
                        <Text class="text-xs text-foreground">
                          {t("navigator.action_new_function")}
                        </Text>
                      </View>
                    </If>
                    <View class="my-0.5 h-px bg-hairline" />
                    <View
                      class="cursor-pointer rounded-md px-2.5 py-1.5 hover:bg-accent"
                      onPress={() => {
                        openQueryTabForConnection(conn().id, currentDb());
                        addMenuOpen.set(false);
                      }}
                    >
                      <Text class="text-xs text-foreground">{t("navigator.action_new_query")}</Text>
                    </View>
                    <If when={conn().dialect !== "sqlite" && conn().dialect !== "redis"}>
                      <View
                        class="cursor-pointer rounded-md px-2.5 py-1.5 hover:bg-accent"
                        onPress={() => {
                          openCreateDatabaseDialog(conn().id);
                          addMenuOpen.set(false);
                        }}
                      >
                        <Text class="text-xs text-foreground">
                          {t("navigator.action_new_database")}
                        </Text>
                      </View>
                    </If>
                  </View>
                </Popover>
              </View>
            </View>
          </View>

          <ModalDialog
            open={renameQueryOpen()}
            onClose={() => renameQueryModal.update((m) => ({ ...m, open: false }))}
            title={t("navigator.action_rename")}
            size="sm"
            footer={
              <View class="flex-row justify-end gap-2">
                <Button
                  label={t("common.cancel")}
                  onPress={() => renameQueryModal.update((m) => ({ ...m, open: false }))}
                />
                <Button
                  variant="primary"
                  label={t("common.save")}
                  disabled={!renameQueryModal().newName.trim()}
                  onPress={() => {
                    const m = renameQueryModal();
                    try {
                      renameSavedQueryFile(
                        m.connectionId,
                        m.database,
                        m.schema,
                        m.oldName,
                        m.newName.trim(),
                      );
                      renameQueryModal.update((prev) => ({ ...prev, open: false, error: null }));
                    } catch (err) {
                      renameQueryModal.update((prev) => ({
                        ...prev,
                        error: err instanceof Error ? err.message : String(err),
                      }));
                    }
                  }}
                />
              </View>
            }
          >
            <View class="gap-2">
              <Field
                label={t("query.save_name_label")}
                value={renameQueryModal().newName}
                onChange={(newName) =>
                  renameQueryModal.update((m) => ({ ...m, newName, error: null }))
                }
                autoFocus
              />
              <If when={renameQueryModal().error}>
                {(err) => <ErrorBanner message={err()} variant="inline" />}
              </If>
            </View>
          </ModalDialog>

          <ConfirmDialog
            open={pendingConfirm() !== null}
            onClose={() => pendingConfirm.set(null)}
            onConfirm={() => {
              const act = pendingConfirm();
              if (!act) return;
              confirmBusy.set(true);
              void Promise.resolve()
                .then(() => act.run())
                .finally(() => {
                  confirmBusy.set(false);
                  pendingConfirm.set(null);
                });
            }}
            title={pendingConfirm()?.title ?? ""}
            body={pendingConfirm()?.body ?? ""}
            confirmLabel={pendingConfirm()?.confirmLabel ?? t("common.delete")}
            cancelLabel={t("common.cancel")}
            destructive
            busy={confirmBusy()}
          />
        </View>
      )}
    </If>
  );
}
