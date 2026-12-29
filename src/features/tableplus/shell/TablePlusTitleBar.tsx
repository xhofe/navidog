import { platform, signal, Text, View } from "nsh";
import { TitleBar as WindowTitleBar } from "nsh/base";
import { t } from "nsh/i18n";
import {
  AppTooltip,
  Button,
  CodeEditor,
  Icon,
  IconButton,
  Popover,
  RefreshButton,
  Select,
  Separator,
  StatusPillSweep,
} from "../../../components";
import type { SafeMode } from "../../../lib/native";
import {
  SHORTCUTS,
  shortcutLabel,
  triggerActiveRefresh,
  triggerNewQuery,
} from "../../../lib/shortcuts";
import { getTabStagedChanges } from "../../../stores/activeChanges";
import {
  connectedStatus,
  connectingIds,
  connectionActivityByConn,
  disconnectConnection,
  getConnectionById,
  loadingScopes,
  openEditConnectionDialog,
  openQueryTabForConnection,
  openRedisBrowserTab,
  openRedisConsoleTab,
  openRedisInfoTab,
  openRedisMonitorTab,
  openRedisPubSubTab,
  reconnectConnection,
  refreshAllObjects,
  refreshDatabases,
  saveConnectionConfig,
} from "../../../stores/connections";
import { settings, updateSettings } from "../../../stores/settings";
import type { AppearanceMode } from "../../../theme/accents";
import { effectiveSafeMode } from "../../../stores/safeMode";
import {
  commandLoggerOpen,
  commandPaletteOpen,
  openSettings,
  quickOpenOpen,
} from "../../../stores/workspace";
import {
  isInspectorOpenInSession,
  isSidebarOpenInSession,
  mainWorkspaceSession,
  toggleInspectorInSession,
  toggleSidebarInSession,
  type WorkspaceSession,
} from "../../../stores/workspaceSessions";
import { parseRedisDbIndex } from "../../shared/redis/redisUtils";

/** Capsule corner and the inset of the controls inside it. Inner radius is outer minus inset. */
const CLUSTER_RADIUS = 16;
const CLUSTER_INSET = 2;

const PILL_TINTS: Record<string, { bg: string; border: string; activeBorder: string; accent: string }> = {
  red: {
    bg: "rgba(255, 59, 48, 0.16)",
    border: "rgba(255, 59, 48, 0.32)",
    activeBorder: "rgba(255, 59, 48, 0.58)",
    accent: "#FF3B30",
  },
  amber: {
    bg: "rgba(255, 149, 0, 0.16)",
    border: "rgba(255, 149, 0, 0.32)",
    activeBorder: "rgba(255, 149, 0, 0.58)",
    accent: "#FF9500",
  },
  green: {
    bg: "rgba(52, 199, 89, 0.16)",
    border: "rgba(52, 199, 89, 0.32)",
    activeBorder: "rgba(52, 199, 89, 0.58)",
    accent: "#34C759",
  },
  blue: {
    bg: "rgba(0, 122, 255, 0.15)",
    border: "rgba(0, 122, 255, 0.30)",
    activeBorder: "rgba(0, 122, 255, 0.56)",
    accent: "#007AFF",
  },
  purple: {
    bg: "rgba(175, 82, 222, 0.15)",
    border: "rgba(175, 82, 222, 0.30)",
    activeBorder: "rgba(175, 82, 222, 0.56)",
    accent: "#AF52DE",
  },
};

const CONNECTION_SWATCHES: Array<{ id: string; hex: string }> = [
  { id: "green", hex: "#A7E3A1" },
  { id: "", hex: "#9CA3AF" },
  { id: "blue", hex: "#9EC5FE" },
  { id: "amber", hex: "#FDE68A" },
  { id: "red", hex: "#FECACA" },
  { id: "purple", hex: "#DDD6FE" },
];

const SAFE_MODE_OPTIONS = [
  { value: "silent" as SafeMode, label: () => t("safe_mode.option_silent") },
  {
    value: "alert1" as SafeMode,
    label: () => t("safe_mode.option_alert1"),
    dot: { color: "#F59E0B", filled: true },
  },
  {
    value: "alert2" as SafeMode,
    label: () => t("safe_mode.option_alert2"),
    dot: { color: "#F59E0B", filled: false },
  },
  {
    value: "safe1" as SafeMode,
    label: () => t("safe_mode.option_safe1"),
    dot: { color: "#EF4444", filled: true },
  },
  {
    value: "safe2" as SafeMode,
    label: () => t("safe_mode.option_safe2"),
    dot: { color: "#EF4444", filled: false },
  },
];

function dialectLabel(dialect: string | undefined): string {
  switch (dialect) {
    case "mysql":
      return "MySQL";
    case "mariadb":
      return "MariaDB";
    case "postgres":
      return "PostgreSQL";
    case "sqlite":
      return "SQLite";
    case "redis":
      return "Redis";
    default:
      return "";
  }
}

/**
 * TablePlus-aligned macOS 48px titlebar:
 * `[Sidebar, Connection]` | `[Discard, Preview SQL, Commit]` | `[Safe Mode Lock, DB, SQL]` |
 * `[Tinted Connection/DB/Table Pill]` | `[Command Logger, Command Palette, Settings | Inspector]`.
 */
export function TitleBar(props: { session?: WorkspaceSession } = {}) {
  const session = props.session ?? mainWorkspaceSession;
  const isMac = platform.os === "macos";
  const previewPopoverOpen = signal(false);
  const safeModePopoverOpen = signal(false);
  const connInfoPopoverOpen = signal(false);
  const reconnecting = signal(false);
  const refreshing = signal(false);

  const activeConn = () => getConnectionById(session.activeConnectionId());
  const activeStatus = () => {
    const cid = session.activeConnectionId();
    return cid ? connectedStatus()[cid] : undefined;
  };
  const isLiveConn = () => Boolean(activeStatus());
  const isRedisActive = () => activeConn()?.dialect === "redis";
  const isActiveConnectionBusy = () => {
    const connectionId = session.activeConnectionId();
    if (!connectionId) return false;
    if (connectingIds()[connectionId]) return true;
    if ((connectionActivityByConn()[connectionId] ?? 0) > 0) return true;
    const scopes = loadingScopes();
    if (scopes[`dbs:${connectionId}`]) return true;
    const schemaPrefix = `schemas:${connectionId}:`;
    const objectPrefix = `objs:${connectionId}:`;
    for (const scopeKey of Object.keys(scopes)) {
      if (
        scopes[scopeKey] &&
        (scopeKey.startsWith(schemaPrefix) || scopeKey.startsWith(objectPrefix))
      ) {
        return true;
      }
    }
    return false;
  };
  const isStatusPillLoading = () => refreshing() || reconnecting() || isActiveConnectionBusy();
  const activeRedisDb = () => parseRedisDbIndex(session.activeDatabase(), activeConn()?.redis?.db ?? 0);
  const activeSafeMode = () => effectiveSafeMode(activeConn());
  const activeTab = () => {
    const id = session.activeTabId();
    return id ? session.tabsById()[id] : undefined;
  };
  const staged = () => getTabStagedChanges(session.activeTabId(), session.windowId);
  const hasStaged = () => Boolean(staged() && staged()!.count > 0);
  const stagedSqlText = () => {
    const cur = staged();
    if (!cur || cur.count === 0) return "";
    return cur.getPreviewSql().join(";\n");
  };

  const pillTint = () => {
    const c = activeConn();
    if (!c) return null;
    if (c.color && PILL_TINTS[c.color]) return PILL_TINTS[c.color];
    if (c.isProduction) return PILL_TINTS.red;
    if (c.readOnly) return PILL_TINTS.amber;
    return null;
  };

  const centerPillText = () => {
    const c = activeConn();
    if (!c) return null;
    const envTag = c.isProduction
      ? "PROD"
      : c.readOnly
        ? "READ-ONLY"
        : c.name.toUpperCase();
    const ver = activeStatus()?.version;
    const engine = ver ? `${dialectLabel(c.dialect)} ${ver}` : dialectLabel(c.dialect);
    const db = session.activeDatabase() ?? c.database ?? "";
    const tab = activeTab();
    const obj = tab?.objectName ?? (tab?.kind === "query" ? tab.title : "");
    const parts = [db, obj].filter(Boolean);
    return `${envTag} | ${engine}${parts.length > 0 ? ` : ${parts.join(" : ")}` : ""}`;
  };

  const setConnectionSafeMode = (mode: SafeMode) => {
    const c = activeConn();
    if (!c) return;
    saveConnectionConfig({ ...c, safeMode: mode });
    safeModePopoverOpen.set(false);
  };

  const setConnectionColor = (colorId: string) => {
    const c = activeConn();
    if (!c) return;
    saveConnectionConfig({ ...c, color: colorId || null });
  };

  const handleDisconnect = () => {
    const c = activeConn();
    if (!c) return;
    disconnectConnection(c.id);
    connInfoPopoverOpen.set(false);
  };

  const handleReconnect = async () => {
    const c = activeConn();
    if (!c || reconnecting()) return;
    reconnecting.set(true);
    try {
      await reconnectConnection(c.id, { updateActive: session.isMain });
      connInfoPopoverOpen.set(false);
    } finally {
      reconnecting.set(false);
    }
  };

  const handleEditConnection = () => {
    const c = activeConn();
    if (!c) return;
    connInfoPopoverOpen.set(false);
    openEditConnectionDialog(c.id);
  };

  const handleToolbarRefresh = async () => {
    refreshing.set(true);
    try {
      const tab = activeTab();
      if (tab?.kind === "table" || tab?.kind === "table-designer") {
        triggerActiveRefresh();
      }
      const conn = activeConn();
      const db = session.activeDatabase() ?? conn?.database ?? null;
      const tasks: Promise<void>[] = [];
      if (conn && isLiveConn()) {
        tasks.push(refreshDatabases(conn.id, { preserveSelection: Boolean(db) }));
        if (db && conn.dialect !== "redis") {
          const schema = conn.dialect === "postgres" ? session.activeSchema() ?? "public" : null;
          tasks.push(refreshAllObjects(conn.id, db, schema));
        }
      }
      if (tasks.length > 0) {
        await Promise.all(tasks);
      }
    } finally {
      refreshing.set(false);
    }
  };

  const cipherLabel = () => {
    const c = activeConn();
    if (!c) return "";
    if (!c.ssl?.enabled || c.ssl.mode === "disable") {
      return t("connection_info.insecure_no_cipher");
    }
    return `TLS (${c.ssl.mode})`;
  };

  const clusterStyle = {
    borderRadius: CLUSTER_RADIUS,
    borderCurve: "continuous" as const,
    ...(isMac ? { glassEffect: "regular" as const } : {}),
  };
  const innerStyle = {
    borderRadius: CLUSTER_RADIUS - CLUSTER_INSET,
    borderCurve: "continuous" as const,
  };

  return (
    <View
      macos={
        isMac
          ? { backdrop: { material: "titlebar", blending: "withinWindow", state: "followsWindowActiveState" } }
          : undefined
      }
      class={`shrink-0 border-b border-hairline ${isMac ? "bg-transparent" : "bg-surface-subtle"}`}
    >
      <WindowTitleBar class="min-h-12 flex-row items-center justify-between">
        {/* Leading toolbar clusters */}
        <View class={`h-8 shrink-0 flex-row items-center gap-2 ${isMac ? "pl-1" : "pl-3"}`}>
          {/* Capsule 1: Sidebar toggle + Open Connection */}
          <View
            class="h-8 flex-row items-center gap-0.5 border border-border/60 bg-secondary/70 p-0.5"
            style={clusterStyle}
          >
            <IconButton
              icon="sidebar-left"
              size="sm"
              active={isSidebarOpenInSession(session)}
              accessibilityLabel={t("menu.toggle_sidebar")}
              tooltip={`${t("menu.toggle_sidebar")} (${shortcutLabel(SHORTCUTS.toggleSidebar)})`}
              onPress={() => toggleSidebarInSession(session)}
              style={innerStyle}
            />
            <IconButton
              testID="titlebar-open-connection-btn"
              icon="plug"
              size="sm"
              accessibilityLabel={t("connection_manager.open_connection_title")}
              tooltip={t("connection_manager.open_connection_title")}
              onPress={() => session.openConnectionPickerOpen.set(true)}
              style={innerStyle}
            />
          </View>

          {/* Capsule 2: TablePlus Staged Changes [Discard | Preview SQL | Commit] */}
          <If when={!isRedisActive()}>
            <View
              testID="titlebar-staged-cluster"
              class="h-8 flex-row items-center gap-0.5 border border-border/60 bg-secondary/70 p-0.5"
              style={clusterStyle}
            >
              <IconButton
                testID="titlebar-discard-changes-btn"
                icon="x"
                size="sm"
                disabled={!hasStaged() || Boolean(staged()?.applying)}
                accessibilityLabel={t("grid.discard_changes")}
                tooltip={t("grid.discard_changes")}
                onPress={() => staged()?.discard()}
                style={innerStyle}
              />
              <Popover
                open={previewPopoverOpen()}
                onOpenChange={(open) => previewPopoverOpen.set(open)}
                align="start"
                class="w-[460px] p-0"
                trigger={
                  <IconButton
                    testID="titlebar-preview-changes-btn"
                    icon="eye"
                    size="sm"
                    disabled={!hasStaged()}
                    active={previewPopoverOpen()}
                    accessibilityLabel={t("common.preview_sql")}
                    tooltip={t("common.preview_sql")}
                    onPress={() => {}}
                    style={innerStyle}
                  />
                }
              >
                <View class="overflow-hidden" style={{ borderRadius: 10 }}>
                  <View class="h-60 border-b border-hairline">
                    <CodeEditor value={stagedSqlText()} language="sql" readOnly />
                  </View>
                  <View class="flex-row items-center justify-between bg-surface-subtle px-2.5 py-2">
                    <View class="flex-row items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="ghost"
                        icon="x"
                        label={t("common.discard")}
                        onPress={() => {
                          staged()?.discard();
                          previewPopoverOpen.set(false);
                        }}
                      />
                      <Button
                        size="xs"
                        variant="primary"
                        icon="arrow-up"
                        label={t("grid.commit_changes")}
                        onPress={() => {
                          previewPopoverOpen.set(false);
                          void staged()?.commit();
                        }}
                      />
                    </View>
                    <Button
                      size="xs"
                      variant="secondary"
                      label={t("command_logger.open_in_query")}
                      onPress={() => {
                        const cur = staged();
                        const sql = stagedSqlText();
                        if (cur && sql) {
                          openQueryTabForConnection(
                            cur.connectionId,
                            cur.database ?? undefined,
                            sql,
                          );
                        }
                        previewPopoverOpen.set(false);
                      }}
                    />
                  </View>
                </View>
              </Popover>
              <IconButton
                testID="titlebar-commit-changes-btn"
                icon="arrow-up"
                size="sm"
                disabled={!hasStaged() || Boolean(staged()?.applying)}
                accessibilityLabel={t("grid.commit_changes")}
                tooltip={t("grid.commit_changes")}
                onPress={() => void staged()?.commit()}
                style={innerStyle}
              />
            </View>
          </If>

          {/* Capsule 3: Safe Mode Lock + Database Picker + SQL */}
          <View
            class="h-8 flex-row items-center gap-0.5 border border-border/60 bg-secondary/70 p-0.5"
            style={clusterStyle}
          >
            <Popover
              open={safeModePopoverOpen()}
              onOpenChange={(open) => safeModePopoverOpen.set(open)}
              align="start"
              class="w-[460px] p-1.5"
              trigger={
                <IconButton
                  testID="titlebar-safe-mode-btn"
                  icon={
                    activeSafeMode() === "silent" && !activeConn()?.readOnly ? "unlock" : "lock"
                  }
                  size="sm"
                  disabled={!activeConn()}
                  active={activeSafeMode() !== "silent" || Boolean(activeConn()?.readOnly)}
                  accessibilityLabel={t("connection.safe_mode")}
                  tooltip={t("connection.safe_mode")}
                  onPress={() => {}}
                  style={innerStyle}
                />
              }
            >
              <View class="gap-0.5">
                <Each of={SAFE_MODE_OPTIONS} key={(opt) => opt.value}>
                  {(opt) => {
                    const selected = () => activeSafeMode() === opt().value;
                    return (
                      <View
                        testID={`safe-mode-option-${opt().value}`}
                        class={`cursor-pointer flex-row items-center gap-2 rounded-md px-2 py-1.5 ${
                          selected() ? "bg-accent" : "hover:bg-accent/60"
                        }`}
                        onPress={() => setConnectionSafeMode(opt().value)}
                      >
                        <View class="w-3.5 items-center">
                          <If when={selected()}>
                            <Icon name="check" size={12} tone="primary" />
                          </If>
                        </View>
                        <View class="w-4 items-center">
                          <If
                            when={opt().dot}
                            else={<Icon name="unlock" size={12} />}
                          >
                            {(dot) => (
                              <View
                                class="size-2.5 rounded-full"
                                style={
                                  dot().filled
                                    ? { backgroundColor: dot().color }
                                    : { borderWidth: 1.5, borderColor: dot().color }
                                }
                              />
                            )}
                          </If>
                        </View>
                        <Text class="flex-1 text-xs text-foreground">{opt().label()}</Text>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </Popover>
            <IconButton
              testID="titlebar-open-database-btn"
              icon="database"
              size="sm"
              disabled={!isLiveConn()}
              accessibilityLabel={t("connection_manager.open_database_title")}
              tooltip={t("connection_manager.open_database_title")}
              onPress={() => session.openDatabasePickerOpen.set(true)}
              style={innerStyle}
            />
            <Button
              testID="titlebar-new-query-btn"
              variant="ghost"
              size="sm"
              label={isRedisActive() ? t("redis.console") : "SQL"}
              tooltip={`${isRedisActive() ? t("redis.console") : t("menu.new_query")} (${shortcutLabel(SHORTCUTS.newQuery)})`}
              onPress={() => {
                const cid = session.activeConnectionId();
                if (cid && isRedisActive()) {
                  openRedisConsoleTab(cid, activeRedisDb());
                  return;
                }
                if (cid) {
                  openQueryTabForConnection(
                    cid,
                    session.activeDatabase() ?? undefined,
                  );
                  return;
                }
                triggerNewQuery();
              }}
              style={innerStyle}
            />
          </View>

          {/* Redis workspace tools pill */}
          <If when={isRedisActive() && isLiveConn()}>
            <View
              class="h-8 flex-row items-center gap-0.5 border border-border/60 bg-secondary/70 p-0.5"
              style={clusterStyle}
            >
              <Button
                variant="ghost"
                size="sm"
                icon="key"
                label={t("redis.keys")}
                onPress={() => {
                  const cid = session.activeConnectionId();
                  if (cid) openRedisBrowserTab(cid, activeRedisDb());
                }}
                style={innerStyle}
              />
              <Button
                variant="ghost"
                size="sm"
                icon="info"
                label={t("redis.server_info")}
                onPress={() => {
                  const cid = session.activeConnectionId();
                  if (cid) openRedisInfoTab(cid);
                }}
                style={innerStyle}
              />
              <Button
                variant="ghost"
                size="sm"
                icon="terminal"
                label={t("redis.pubsub")}
                onPress={() => {
                  const cid = session.activeConnectionId();
                  if (cid) openRedisPubSubTab(cid);
                }}
                style={innerStyle}
              />
              <Button
                variant="ghost"
                size="sm"
                icon="eye"
                label={t("redis.monitor")}
                onPress={() => {
                  const cid = session.activeConnectionId();
                  if (cid) openRedisMonitorTab(cid);
                }}
                style={innerStyle}
              />
            </View>
          </If>
        </View>

        {/* Center TablePlus tinted status pill + ConnectionInfo popover */}
        <If
          when={Boolean(activeConn())}
          else={
            <Button
              testID="titlebar-status-pill"
              variant="ghost"
              size="sm"
              onPress={() => quickOpenOpen.set(true)}
              accessibilityLabel={t("menu.quick_open")}
              tooltip={
                <AppTooltip
                  text={`${t("command.quick_open_placeholder")} (${shortcutLabel(SHORTCUTS.quickOpen)})`}
                />
              }
              class="mx-3 h-8 min-w-36 flex-1 justify-start border border-border/60 bg-secondary/70 px-3 hover:bg-accent/70"
              style={clusterStyle}
            >
              <Text class="flex-1 truncate font-mono text-[11.5px] text-muted-foreground">
                {t("command.quick_open_placeholder")}
              </Text>
            </Button>
          }
        >
          <View class="mx-3 min-w-36 flex-1">
            <Popover
              open={connInfoPopoverOpen()}
              onOpenChange={(open) => connInfoPopoverOpen.set(open)}
              align="center"
              class="w-[340px] p-3"
              trigger={
                <Button
                  testID="titlebar-status-pill"
                  variant="ghost"
                  size="sm"
                  onPress={() => {}}
                  accessibilityLabel={t("connection_info.title")}
                  tooltip={
                    <AppTooltip text={centerPillText() ?? t("connection_info.title")} />
                  }
                  class={`relative h-8 w-full justify-start overflow-hidden border bg-secondary/70 px-3 hover:bg-accent/70 ${
                    isStatusPillLoading() ? "border-primary/55" : "border-border/60"
                  }`}
                  style={{
                    ...clusterStyle,
                    ...(pillTint()
                      ? {
                          backgroundColor: pillTint()!.bg,
                          borderColor: isStatusPillLoading()
                            ? pillTint()!.activeBorder
                            : pillTint()!.border,
                        }
                      : {}),
                  }}
                >
                  <StatusPillSweep
                    testID="titlebar-status-sweep"
                    active={isStatusPillLoading()}
                    tintHex={pillTint()?.accent ?? null}
                    radius={CLUSTER_RADIUS - 1}
                  />
                  <Text class="flex-1 truncate font-mono text-[11.5px] font-medium text-foreground">
                    {centerPillText()}
                  </Text>
                </Button>
              }
            >
              <If when={activeConn()}>
                {(c) => (
                  <View testID="connection-info-popover" class="gap-3">
                    {/* Color bar & swatches */}
                    <View class="flex-row items-center gap-2">
                      <View
                        class="h-5 flex-1 rounded-full border border-border/70"
                        style={{
                          backgroundColor: pillTint()?.bg ?? "rgba(156, 163, 175, 0.2)",
                          borderColor: pillTint()?.border,
                        }}
                      />
                      <View class="flex-row items-center gap-1.5">
                        <Each of={CONNECTION_SWATCHES} key={(sw) => sw.id || "none"}>
                          {(sw) => {
                            const isPicked = () => (c().color ?? "") === sw().id;
                            return (
                              <View
                                testID={`conn-swatch-${sw().id || "none"}`}
                                class={`size-5 cursor-pointer rounded-[5px] border ${
                                  isPicked() ? "border-foreground" : "border-border/60"
                                }`}
                                style={{ backgroundColor: sw().hex }}
                                onPress={() => setConnectionColor(sw().id)}
                              />
                            );
                          }}
                        </Each>
                      </View>
                    </View>

                    {/* Server / Host card */}
                    <View
                      class="gap-1.5 border border-border/70 bg-card/80 px-3 py-2"
                      style={{ borderRadius: 8, borderCurve: "continuous" }}
                    >
                      <View class="flex-row items-center gap-2">
                        <Text class="w-14 text-right text-xs text-muted-foreground">
                          {t("connection_info.server")}
                        </Text>
                        <Text class="flex-1 truncate font-mono text-xs text-foreground">
                          {c().dialect === "sqlite"
                            ? (c().sqlitePath ?? ":memory:")
                            : c().host}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-2">
                        <Text class="w-14 text-right text-xs text-muted-foreground">
                          {t("connection_info.host")}
                        </Text>
                        <Text class="flex-1 truncate font-mono text-xs text-foreground">
                          {c().dialect === "sqlite"
                            ? t("connection_info.local_file")
                            : `${c().host}${c().port ? `:${c().port}` : ""}`}
                        </Text>
                      </View>
                    </View>

                    {/* Driver / DB / User / Cipher card */}
                    <View
                      class="gap-1.5 border border-border/70 bg-card/80 px-3 py-2"
                      style={{ borderRadius: 8, borderCurve: "continuous" }}
                    >
                      <View class="flex-row items-center gap-2">
                        <Text class="w-14 text-right text-xs text-muted-foreground">
                          {t("connection_info.driver")}
                        </Text>
                        <Text class="flex-1 truncate font-mono text-xs text-foreground">
                          {activeStatus()?.version
                            ? `${dialectLabel(c().dialect)} ${activeStatus()!.version}`
                            : dialectLabel(c().dialect)}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-2">
                        <Text class="w-14 text-right text-xs text-muted-foreground">
                          {t("connection_info.db")}
                        </Text>
                        <Text class="flex-1 truncate font-mono text-xs text-foreground">
                          {session.activeDatabase() ?? c().database ?? "—"}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-2">
                        <Text class="w-14 text-right text-xs text-muted-foreground">
                          {t("connection_info.user")}
                        </Text>
                        <Text class="flex-1 truncate font-mono text-xs text-foreground">
                          {c().username || "—"}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-2">
                        <Text class="w-14 text-right text-xs text-muted-foreground">
                          {t("connection_info.cipher")}
                        </Text>
                        <Text class="flex-1 truncate font-mono text-xs text-foreground">
                          {cipherLabel()}
                        </Text>
                      </View>
                    </View>

                    {/* Theme selector */}
                    <View class="flex-row items-center gap-2 px-1">
                      <Text class="w-16 text-right text-xs text-muted-foreground">
                        {t("connection_info.theme")}
                      </Text>
                      <View class="flex-1">
                        <Select
                          size="xs"
                          accessibilityLabel={t("connection_info.theme")}
                          value={settings().appearance}
                          onChange={(v: string | null) => {
                            if (v === "system" || v === "light" || v === "dark") {
                              updateSettings({ appearance: v as AppearanceMode });
                            }
                          }}
                          options={[
                            { value: "system", label: t("settings.appearance_system") },
                            { value: "light", label: t("settings.appearance_light") },
                            { value: "dark", label: t("settings.appearance_dark") },
                          ]}
                        />
                      </View>
                    </View>

                    {/* Action buttons: Disconnect | Reconnect | Edit */}
                    <View class="flex-row items-center justify-between gap-2 pt-0.5">
                      <Button
                        testID="conn-info-disconnect-btn"
                        size="xs"
                        variant="secondary"
                        label={t("connection_info.disconnect")}
                        disabled={!isLiveConn()}
                        onPress={handleDisconnect}
                      />
                      <View class="flex-row items-center gap-1.5">
                        <Button
                          testID="conn-info-reconnect-btn"
                          size="xs"
                          variant="secondary"
                          busy={reconnecting()}
                          label={t("connection_info.reconnect")}
                          onPress={() => void handleReconnect()}
                        />
                        <Button
                          testID="conn-info-edit-btn"
                          size="xs"
                          variant="secondary"
                          label={t("common.edit")}
                          onPress={handleEditConnection}
                        />
                      </View>
                    </View>
                  </View>
                )}
              </If>
            </Popover>
          </View>
        </If>

        {/* Trailing utility capsule */}
        <View
          testID="titlebar-trailing"
          class="mr-3 h-8 shrink-0 flex-row items-center gap-0.5 border border-border/60 bg-secondary/70 p-0.5"
          style={clusterStyle}
        >
          <RefreshButton
            testID="titlebar-refresh-btn"
            loading={isStatusPillLoading()}
            size="sm"
            disabled={!isLiveConn()}
            accessibilityLabel={t("common.refresh")}
            tooltip={`${t("common.refresh")} (${shortcutLabel(SHORTCUTS.runQuery)})`}
            onPress={() => void handleToolbarRefresh()}
          />
          <IconButton
            testID="titlebar-command-logger-btn"
            icon="terminal"
            size="sm"
            active={commandLoggerOpen()}
            accessibilityLabel={t("command_logger.title")}
            tooltip={`${t("command_logger.title")} (${shortcutLabel(SHORTCUTS.commandLogger)})`}
            onPress={() => commandLoggerOpen.update((v) => !v)}
            style={innerStyle}
          />
          <IconButton
            icon="command"
            size="sm"
            accessibilityLabel={t("menu.command_palette")}
            tooltip={`${t("menu.command_palette")} (${shortcutLabel(SHORTCUTS.commandPalette)})`}
            onPress={() => commandPaletteOpen.set(true)}
            style={innerStyle}
          />
          <IconButton
            icon="settings"
            size="sm"
            accessibilityLabel={t("menu.settings")}
            tooltip={`${t("menu.settings")} (${shortcutLabel(SHORTCUTS.settings)})`}
            onPress={() => openSettings("general")}
            style={innerStyle}
          />
          <Separator vertical class="mx-0.5" />
          <IconButton
            testID="titlebar-right-dock-toggle"
            icon="sidebar-right"
            size="sm"
            active={isInspectorOpenInSession(session)}
            accessibilityLabel={t("menu.toggle_inspector")}
            tooltip={`${t("menu.toggle_inspector")} (${shortcutLabel(SHORTCUTS.toggleInspector)})`}
            onPress={() => toggleInspectorInSession(session)}
            style={innerStyle}
          />
        </View>
      </WindowTitleBar>
    </View>
  );
}
