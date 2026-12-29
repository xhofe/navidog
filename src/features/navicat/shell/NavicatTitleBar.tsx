import { platform, Text, View } from "nsh";
import { TitleBar as WindowTitleBar } from "nsh/base";
import { t } from "nsh/i18n";
import { AppTooltip, Button, IconButton, Separator, type IconName } from "../../../components";
import { SHORTCUTS, shortcutLabel, triggerNewQuery } from "../../../lib/shortcuts";
import {
  activeConnectionId,
  activeDatabase,
  getConnectionById,
  openRedisBrowserTab,
  openRedisConsoleTab,
  openRedisInfoTab,
  openRedisMonitorTab,
  openRedisPubSubTab,
} from "../../../stores/connections";
import { parseRedisDbIndex } from "../../shared/redis/redisUtils";
import {
  activeObjectCategory,
  activeTabId,
  commandLoggerOpen,
  commandPaletteOpen,
  focusObjectsTab,
  isInspectorOpen,
  isSidebarOpen,
  OBJECTS_HOME_TAB_ID,
  openNewConnectionDialog,
  openSettings,
  quickOpenOpen,
  toggleInspector,
  toggleSidebar,
  type ObjectCategoryKind,
} from "../../../stores/workspace";

const TOOLBAR_CATEGORIES: Array<{
  kind: ObjectCategoryKind;
  icon: IconName;
  label: () => string;
}> = [
  { kind: "table", icon: "table", label: () => t("navigator.cat_tables") },
  { kind: "view", icon: "eye", label: () => t("navigator.cat_views") },
  { kind: "function", icon: "code", label: () => t("navigator.cat_functions") },
  { kind: "trigger", icon: "zap", label: () => t("navigator.cat_triggers") },
];

/** Capsule corner and the inset of the controls inside it. Inner radius is outer minus inset. */
const CLUSTER_RADIUS = 16;
const CLUSTER_INSET = 2;

/**
 * Unified macOS 48px toolbar with titlebar vibrancy and Liquid Glass pill clusters
 * (translucent fallback elsewhere). Inner controls share the capsule's corner center.
 */
export function NavicatTitleBar() {
  const isMac = platform.os === "macos";
  const activeConn = () => getConnectionById(activeConnectionId());
  const isRedisActive = () => activeConn()?.dialect === "redis";
  const activeRedisDb = () => parseRedisDbIndex(activeDatabase(), activeConn()?.redis?.db ?? 0);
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
        {/* Leading toolbar cluster: never put pl-/pr-/px-/p- on WindowTitleBar itself or it overwrites OS window-control insets */}
        <View class={`h-8 shrink-0 flex-row items-center gap-2 ${isMac ? "pl-1" : "pl-3"}`}>

        {/* Primary actions pill */}
        <View
          class="h-8 flex-row items-center gap-0.5 border border-border/60 bg-secondary/70 p-0.5"
          style={clusterStyle}
        >
          <IconButton
            icon="sidebar-left"
            size="sm"
            active={isSidebarOpen()}
            accessibilityLabel={t("menu.toggle_sidebar")}
            tooltip={`${t("menu.toggle_sidebar")} (${shortcutLabel(SHORTCUTS.toggleSidebar)})`}
            onPress={toggleSidebar}
            style={innerStyle}
          />
          <Separator vertical class="mx-0.5" />
          <Button
            variant="ghost"
            size="sm"
            icon="plus"
            label={t("app.new_connection_cta")}
            onPress={openNewConnectionDialog}
            style={innerStyle}
          />
          <Button
            variant="ghost"
            size="sm"
            icon="terminal"
            label={t("menu.new_query")}
            onPress={triggerNewQuery}
            style={innerStyle}
          />
        </View>

        {/* Context-aware segmented pill: SQL object categories vs Redis tools */}
        <If
          when={isRedisActive()}
          else={
            <View
              class="h-8 flex-row items-center gap-0.5 border border-border/60 bg-secondary/70 p-0.5"
              style={clusterStyle}
            >
              {TOOLBAR_CATEGORIES.map((cat) => {
                const isSelected = () =>
                  activeTabId() === OBJECTS_HOME_TAB_ID && activeObjectCategory() === cat.kind;
                return (
                  <Button
                    variant={isSelected() ? "secondary" : "ghost"}
                    size="sm"
                    icon={cat.icon}
                    label={cat.label()}
                    onPress={() => focusObjectsTab(cat.kind)}
                    class={isSelected() ? "border-border/70 bg-foreground/12 shadow-xs" : ""}
                    style={innerStyle}
                  />
                );
              })}
            </View>
          }
        >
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
                const cid = activeConnectionId();
                if (cid) openRedisBrowserTab(cid, activeRedisDb());
              }}
              style={innerStyle}
            />
            <Button
              variant="ghost"
              size="sm"
              icon="terminal"
              label={t("redis.console")}
              onPress={() => {
                const cid = activeConnectionId();
                if (cid) openRedisConsoleTab(cid, activeRedisDb());
              }}
              style={innerStyle}
            />
            <Button
              variant="ghost"
              size="sm"
              icon="info"
              label={t("redis.info_short")}
              onPress={() => {
                const cid = activeConnectionId();
                if (cid) openRedisInfoTab(cid);
              }}
              style={innerStyle}
            />
            <Button
              variant="ghost"
              size="sm"
              icon="globe"
              label={t("redis.pubsub")}
              onPress={() => {
                const cid = activeConnectionId();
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
                const cid = activeConnectionId();
                if (cid) openRedisMonitorTab(cid);
              }}
              style={innerStyle}
            />
          </View>
        </If>
      </View>

      {/* Center Spotlight-style quick jump capsule */}
      <Button
        variant="ghost"
        size="sm"
        icon="search"
        onPress={() => quickOpenOpen.set(true)}
        accessibilityLabel={t("menu.quick_open")}
        tooltip={
          <AppTooltip
            text={`${t("command.quick_open_placeholder")} (${shortcutLabel(SHORTCUTS.quickOpen)})`}
          />
        }
        class="mx-3 h-8 max-w-72 min-w-24 flex-1 justify-between border border-border/60 bg-secondary/70 px-3 hover:bg-accent/70"
        style={clusterStyle}
      >
        <Text class="flex-1 truncate text-xs text-muted-foreground">
          {t("command.quick_open_placeholder")}
        </Text>
        <View class="rounded-full bg-muted px-1.5 py-0.5">
          <Text class="font-mono text-[10px] text-muted-foreground">
            {shortcutLabel(SHORTCUTS.quickOpen)}
          </Text>
        </View>
      </Button>

      {/* Trailing utility capsule: Command Palette, Settings | Inspector toggle */}
      <View
        testID="titlebar-trailing"
        class="mr-3 h-8 shrink-0 flex-row items-center gap-0.5 border border-border/60 bg-secondary/70 p-0.5"
        style={clusterStyle}
      >
        <IconButton
          testID="navicat-titlebar-command-logger"
          icon="file-text"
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
          active={isInspectorOpen()}
          accessibilityLabel={t("menu.toggle_inspector")}
          tooltip={`${t("menu.toggle_inspector")} (${shortcutLabel(SHORTCUTS.toggleInspector)})`}
          onPress={toggleInspector}
          style={innerStyle}
        />
      </View>
    </WindowTitleBar>
    </View>
  );
}
