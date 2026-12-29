import {
  Image,
  Scroll,
  Text,
  View,
  cleanup,
  computed,
  platform,
  signal,
} from "nsh";
import { Button as BaseButton, TitleBar as WindowTitleBar } from "nsh/base";
import { Window, isAvailable as desktopAvailable, type MenuItem } from "nsh/desktop";
import { t } from "nsh/i18n";
import appIcon from "../../../../assets/icon.svg";
import {
  Badge,
  Button,
  ConfirmDialog,
  Field,
  Icon,
  IconButton,
  ModalDialog,
  SearchInput,
  Spinner,
  TextInput,
} from "../../../components";
import { showContextMenu } from "../../../lib/contextMenu";
import { createDebouncedSearch } from "../../../lib/debounce";
import type { ConnectionConfig, ConnectionGroup, Dialect } from "../../../lib/native";
import {
  connectAndOpenWorkspace,
  connectedStatus,
  connectingIds,
  connectionErrorById,
  connections,
  disconnectConnection,
  duplicateConnectionConfig,
  groupPathLabel,
  groups,
  isGroupDescendant,
  moveConnectionToGroup,
  moveGroupToGroup,
  openEditConnectionDialog,
  recentConnections,
  removeConnectionConfig,
  removeConnectionGroup,
  saveConnectionGroup,
} from "../../../stores/connections";
import { getAppVersionLabel } from "../../../stores/updater";
import {
  closeConnectionManager,
  connectionManagerOpen,
  markWindowFocused,
  openNewConnectionDialog,
} from "../../../stores/workspace";

type ManagerTab = "connections" | "recent";

interface PendingManagerConfirm {
  title: string;
  description: string;
  confirmLabel: string;
  run: () => void;
}

const DIALECT_BADGES: Record<Dialect, { abbr: string; bg: string }> = {
  postgres: { abbr: "Pg", bg: "#1D8CF8" },
  mysql: { abbr: "Ms", bg: "#F59E0B" },
  mariadb: { abbr: "Ma", bg: "#14B8A6" },
  sqlite: { abbr: "Sl", bg: "#8B5CF6" },
  redis: { abbr: "Re", bg: "#DC2626" },
};

function connectionSubtitle(conn: ConnectionConfig): string {
  if (conn.dialect === "sqlite") {
    return conn.sqlitePath || conn.database || ":memory:";
  }
  const hostPort = conn.port ? `${conn.host}:${conn.port}` : conn.host;
  if (conn.dialect === "redis") {
    const dbIdx = conn.redis?.db ?? 0;
    return `${hostPort} · db${dbIdx}`;
  }
  return conn.database ? `${hostPort} : ${conn.database}` : hostPort;
}

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return t("connection_manager.just_now");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("connection_manager.time_minutes_ago", { count: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return t("connection_manager.time_hours_ago", { count: diffHr });
  const diffDay = Math.floor(diffHr / 24);
  return t("connection_manager.time_days_ago", { count: diffDay });
}

/**
 * TablePlus-inspired standalone Connection Manager window (`Cmd/Ctrl+N`).
 * Left rail: view toggle (Connections / Recent) and brand mark & version.
 * Right pane: toolbar (+ New Connection, + New Group, search) and grouped/searchable connection list.
 */
export function ConnectionManagerWindow() {
  const activeTab = signal<ManagerTab>("connections");
  const { value: searchText, debounced: debouncedSearch, set: setSearch } =
    createDebouncedSearch(80);
  const selectedId = signal<string | null>(null);
  const collapsedGroups = signal<Record<string, boolean>>({});
  const groupModal = signal<{
    open: boolean;
    id: string;
    name: string;
    parentId?: string | null;
  }>({
    open: false,
    id: "",
    name: "",
    parentId: null,
  });
  const groupModalOpen = computed(() => groupModal().open);
  const pendingConfirm = signal<PendingManagerConfirm | null>(null);
  const confirmBusy = signal(false);

  let lastClickId: string | null = null;
  let lastClickAt = 0;

  const isMac = platform.os === "macos";
  const versionInfo = getAppVersionLabel();

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  const openGroupModal = (id: string, name: string, parentId?: string | null) => {
    groupModal.set({ open: true, id, name, parentId: parentId ?? null });
  };

  const toggleGroupCollapsed = (groupId: string) => {
    collapsedGroups.update((cur) => ({ ...cur, [groupId]: !cur[groupId] }));
  };

  const handleRowPress = (connId: string) => {
    const now = Date.now();
    selectedId.set(connId);
    if (lastClickId === connId && now - lastClickAt < 380) {
      lastClickId = null;
      lastClickAt = 0;
      void connectAndOpenWorkspace(connId);
      return;
    }
    lastClickId = connId;
    lastClickAt = now;
  };

  const showEmptyCanvasMenu = (pagePos: { x: number; y: number }) => {
    showContextMenu(
      [
        {
          label: t("connection_manager.new_submenu"),
          submenu: [
            {
              label: t("ctx.new_group"),
              onSelect: () => openGroupModal("", "", null),
            },
            {
              label: t("menu.new_connection"),
              onSelect: () => openNewConnectionDialog(),
            },
          ],
        },
      ],
      pagePos,
    );
  };

  const showGroupMenu = (grp: ConnectionGroup, pagePos: { x: number; y: number }) => {
    const allGroups = groups();
    const moveTargets: MenuItem[] = [];
    if (grp.parentId) {
      moveTargets.push({
        label: t("ctx.remove_from_group"),
        onSelect: () => moveGroupToGroup(grp.id, null),
      });
    }
    for (const candidate of allGroups) {
      if (candidate.id === grp.id) continue;
      if (candidate.id === grp.parentId) continue;
      if (isGroupDescendant(candidate.id, grp.id)) continue;
      moveTargets.push({
        label: groupPathLabel(candidate.id),
        onSelect: () => moveGroupToGroup(grp.id, candidate.id),
      });
    }

    showContextMenu(
      [
        {
          label: t("ctx.new_group"),
          onSelect: () => openGroupModal("", "", grp.id),
        },
        {
          label: t("navigator.action_rename"),
          onSelect: () => openGroupModal(grp.id, grp.name, grp.parentId ?? null),
        },
        moveTargets.length > 0
          ? { label: t("ctx.move_to_group"), submenu: moveTargets }
          : null,
        { type: "separator" },
        {
          label: t("common.delete"),
          onSelect: () =>
            pendingConfirm.set({
              title: t("common.delete"),
              description: t("objects.confirm_drop_body", {
                kind: t("connection.group"),
                name: grp.name,
              }),
              confirmLabel: t("common.delete"),
              run: () => removeConnectionGroup(grp.id),
            }),
        },
      ],
      pagePos,
    );
  };

  const showConnectionMenu = (conn: ConnectionConfig, pagePos: { x: number; y: number }) => {
    const isLive = Boolean(connectedStatus()[conn.id]);
    const allGroups = groups();
    const moveTargets: MenuItem[] = [];
    if (conn.groupId) {
      moveTargets.push({
        label: t("ctx.remove_from_group"),
        onSelect: () => moveConnectionToGroup(conn.id, null),
      });
    }
    for (const g of allGroups) {
      if (g.id === conn.groupId) continue;
      moveTargets.push({
        label: groupPathLabel(g.id),
        onSelect: () => moveConnectionToGroup(conn.id, g.id),
      });
    }

    showContextMenu(
      [
        {
          label: isLive
            ? t("connection_manager.open_in_workspace")
            : t("navigator.action_open_conn"),
          onSelect: () => void connectAndOpenWorkspace(conn.id),
        },
        isLive
          ? {
              label: t("navigator.action_close_conn"),
              onSelect: () => disconnectConnection(conn.id),
            }
          : null,
        { type: "separator" },
        {
          label: t("navigator.action_edit_conn"),
          onSelect: () => openEditConnectionDialog(conn.id),
        },
        {
          label: t("navigator.action_duplicate_conn"),
          onSelect: () => duplicateConnectionConfig(conn.id),
        },
        moveTargets.length > 0
          ? { label: t("ctx.move_to_group"), submenu: moveTargets }
          : null,
        { type: "separator" },
        {
          label: t("navigator.action_delete_conn"),
          onSelect: () =>
            pendingConfirm.set({
              title: t("navigator.action_delete_conn"),
              description: t("objects.confirm_drop_body", {
                kind: t("connection.name"),
                name: conn.name,
              }),
              confirmLabel: t("common.delete"),
              run: () => removeConnectionConfig(conn.id),
            }),
        },
      ],
      pagePos,
    );
  };

  const filteredConnections = computed(() => {
    const q = debouncedSearch().trim().toLowerCase();
    const list = connections();
    if (!q) return list;
    return list.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.dialect.toLowerCase().includes(q) ||
        c.host.toLowerCase().includes(q) ||
        (c.database ?? "").toLowerCase().includes(q) ||
        (c.sqlitePath ?? "").toLowerCase().includes(q),
    );
  });

  const filteredRecent = computed(() => {
    const q = debouncedSearch().trim().toLowerCase();
    const byId = new Map(connections().map((c) => [c.id, c]));
    const items: Array<{ conn: ConnectionConfig; lastConnectedAt: number }> = [];
    for (const entry of recentConnections()) {
      const conn = byId.get(entry.id);
      if (!conn) continue;
      if (
        q &&
        !conn.name.toLowerCase().includes(q) &&
        !conn.dialect.toLowerCase().includes(q) &&
        !conn.host.toLowerCase().includes(q) &&
        !(conn.database ?? "").toLowerCase().includes(q)
      ) {
        continue;
      }
      items.push({ conn, lastConnectedAt: entry.lastConnectedAt });
    }
    return items;
  });

  const renderConnectionRow = (
    conn: ConnectionConfig,
    opts?: { indent?: number; lastConnectedAt?: number },
  ) => {
    const badge = DIALECT_BADGES[conn.dialect] ?? DIALECT_BADGES.mysql;
    const isLive = () => Boolean(connectedStatus()[conn.id]);
    const isBusy = () => Boolean(connectingIds()[conn.id]);
    const isSelected = () => selectedId() === conn.id;
    const err = () => connectionErrorById()[conn.id];
    const indentPx = (opts?.indent ?? 0) * 18;

    return (
      <View style={{ paddingLeft: indentPx }}>
        <View
          testID={`conn-manager-item-${conn.id}`}
          onContextMenu={(e) => {
            selectedId.set(conn.id);
            showConnectionMenu(conn, e.pagePosition);
          }}
          class={`flex-row items-center gap-3 px-3 py-2 ${
            isSelected()
              ? "border border-border/80 bg-accent/80"
              : "border border-transparent hover:bg-accent/45"
          }`}
          style={{ borderRadius: 10, borderCurve: "continuous" }}
        >
          <BaseButton
            testID={`conn-manager-row-${conn.id}`}
            onPress={() => handleRowPress(conn.id)}
            class="min-w-0 flex-1 flex-row items-center gap-3"
          >
            <View
              class="size-8 shrink-0 items-center justify-center rounded-full"
              style={{ backgroundColor: badge.bg }}
            >
              <Text class="text-[11.5px] font-bold tracking-tight text-white">{badge.abbr}</Text>
            </View>

            <View class="min-w-0 flex-1 gap-0.5">
              <View class="flex-row items-center gap-2">
                <Text class="truncate text-[13px] font-semibold text-foreground">{conn.name}</Text>
                <If when={isLive()}>
                  <Badge label={t("connection_manager.connected_badge")} tone="success" />
                </If>
                <If when={opts?.lastConnectedAt}>
                  {(ts) => (
                    <Text class="ml-auto shrink-0 text-[11px] text-muted-foreground">
                      {formatRelativeTime(ts())}
                    </Text>
                  )}
                </If>
              </View>
              <Text class="truncate text-[11.5px] text-muted-foreground">
                {connectionSubtitle(conn)}
              </Text>
              <If when={err()}>
                {(msg) => <Text class="truncate text-[11px] text-destructive">{msg()}</Text>}
              </If>
            </View>
          </BaseButton>

          <If when={isBusy()}>
            <View class="shrink-0">
              <Spinner size={13} tone="primary" />
            </View>
          </If>
        </View>
      </View>
    );
  };

  const renderGroupBranch = (
    parentId: string | null,
    depth: number,
    connsByGroup: Map<string | null, ConnectionConfig[]>,
    childrenByParent: Map<string | null, ConnectionGroup[]>,
    forceExpand: boolean,
  ) => {
    const subGroups = childrenByParent.get(parentId) ?? [];
    const directConns = connsByGroup.get(parentId) ?? [];

    return (
      <View class="gap-1">
        {subGroups.map((grp) => {
          const isCollapsed = () => !forceExpand && Boolean(collapsedGroups()[grp.id]);
          const countInGroup = () => (connsByGroup.get(grp.id) ?? []).length;
          return (
            <View class="gap-1">
              <View style={{ paddingLeft: depth * 18 }}>
                <BaseButton
                  testID={`conn-manager-group-${grp.id}`}
                  onPress={() => toggleGroupCollapsed(grp.id)}
                  onContextMenu={(e) => showGroupMenu(grp, e.pagePosition)}
                  class="flex-row items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-accent/50"
                >
                  <Icon
                    name={isCollapsed() ? "chevron-right" : "chevron-down"}
                    size={12}
                    tone="muted-foreground"
                  />
                  <Icon
                    name={isCollapsed() ? "folder" : "folder-open"}
                    size={14}
                    tone="primary"
                  />
                  <Text class="flex-1 truncate text-[12.5px] font-semibold text-foreground">
                    {grp.name}
                  </Text>
                  <Text class="font-mono text-[11px] text-muted-foreground">
                    {countInGroup()}
                  </Text>
                </BaseButton>
              </View>
              <If when={!isCollapsed()}>
                {renderGroupBranch(grp.id, depth + 1, connsByGroup, childrenByParent, forceExpand)}
              </If>
            </View>
          );
        })}
        {directConns.map((conn) => renderConnectionRow(conn, { indent: depth }))}
      </View>
    );
  };

  const renderConnectionsList = () => {
    const list = filteredConnections();
    const allGroups = groups();
    const hasSearch = debouncedSearch().trim().length > 0;

    if (list.length === 0 && (hasSearch || allGroups.length === 0)) {
      return (
        <View class="flex-1 items-center justify-center gap-3 py-14">
          <Icon name="database" size={28} tone="muted-foreground" />
          <View class="items-center gap-1">
            <Text class="text-[13px] font-semibold text-foreground">
              {hasSearch ? t("common.no_results") : t("connection_manager.empty_title")}
            </Text>
            <Text class="text-center text-xs text-muted-foreground">
              {t("connection_manager.empty_hint")}
            </Text>
          </View>
          <View class="flex-row items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              icon="plus"
              label={t("connection_manager.new_connection")}
              onPress={openNewConnectionDialog}
            />
            <Button
              size="sm"
              variant="outline"
              icon="folder"
              label={t("connection_manager.new_group")}
              onPress={() => openGroupModal("", "", null)}
            />
          </View>
        </View>
      );
    }

    const validGroupIds = new Set(allGroups.map((g) => g.id));
    const connsByGroup = new Map<string | null, ConnectionConfig[]>();
    for (const conn of list) {
      const gid = conn.groupId && validGroupIds.has(conn.groupId) ? conn.groupId : null;
      const arr = connsByGroup.get(gid) ?? [];
      arr.push(conn);
      connsByGroup.set(gid, arr);
    }
    const childrenByParent = new Map<string | null, ConnectionGroup[]>();
    for (const grp of allGroups) {
      const pid = grp.parentId && validGroupIds.has(grp.parentId) ? grp.parentId : null;
      const arr = childrenByParent.get(pid) ?? [];
      arr.push(grp);
      childrenByParent.set(pid, arr);
    }

    return renderGroupBranch(null, 0, connsByGroup, childrenByParent, hasSearch);
  };

  const renderRecentList = () => {
    const items = filteredRecent();
    if (items.length === 0) {
      return (
        <View class="flex-1 items-center justify-center gap-3 py-14">
          <Icon name="clock" size={28} tone="muted-foreground" />
          <View class="items-center gap-1">
            <Text class="text-[13px] font-semibold text-foreground">
              {t("connection_manager.recent_empty_title")}
            </Text>
            <Text class="text-center text-xs text-muted-foreground">
              {t("connection_manager.recent_empty_hint")}
            </Text>
          </View>
        </View>
      );
    }
    return (
      <View class="gap-1">
        {items.map(({ conn, lastConnectedAt }) =>
          renderConnectionRow(conn, { lastConnectedAt }),
        )}
      </View>
    );
  };

  const ManagerContent = () => {
    const pillStyle = {
      borderRadius: 16,
      borderCurve: "continuous" as const,
      ...(isMac ? { glassEffect: "regular" as const } : {}),
    };
    const pillInnerStyle = {
      borderRadius: 14,
      borderCurve: "continuous" as const,
    };

    return (
      <View
        testID="connection-manager-window"
        class={`flex-1 flex-row ${isMac ? "bg-transparent" : "bg-background"}`}
      >
        <View
          macos={
            isMac
              ? {
                  backdrop: {
                    material: "sidebar",
                    blending: "behindWindow",
                    state: "followsWindowActiveState",
                  },
                }
              : undefined
          }
          class={`w-[240px] shrink-0 border-r border-hairline ${
            isMac ? "bg-transparent" : "bg-sidebar"
          }`}
        >
          <WindowTitleBar class="min-h-12 flex-row items-center">
            <View class={`h-8 flex-row items-center ${isMac ? "pl-1" : "pl-3"}`}>
              <View
                class="h-8 flex-row items-center gap-0.5 border border-border/60 bg-secondary/70 p-0.5"
                style={pillStyle}
              >
                <IconButton
                  testID="conn-manager-tab-connections"
                  icon="database"
                  size="sm"
                  active={activeTab() === "connections"}
                  accessibilityLabel={t("connection_manager.tab_connections")}
                  tooltip={t("connection_manager.tab_connections")}
                  onPress={() => activeTab.set("connections")}
                  style={pillInnerStyle}
                />
                <IconButton
                  testID="conn-manager-tab-recent"
                  icon="clock"
                  size="sm"
                  active={activeTab() === "recent"}
                  accessibilityLabel={t("connection_manager.tab_recent")}
                  tooltip={t("connection_manager.tab_recent")}
                  onPress={() => activeTab.set("recent")}
                  style={pillInnerStyle}
                />
              </View>
            </View>
          </WindowTitleBar>

          <View class="flex-1 items-center justify-center gap-3 px-5 pb-12">
            <Image
              src={appIcon}
              accessibilityLabel={t("app.name")}
              class="size-20"
              style={{ width: 80, height: 80, objectFit: "contain" }}
            />
            <View class="items-center gap-1">
              <Text class="text-[22px] font-bold tracking-tight text-foreground">
                {t("app.name")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("settings.version_label", {
                  version: versionInfo.version,
                  build: versionInfo.build,
                })}
              </Text>
            </View>
          </View>
        </View>

        <View
          class="min-w-0 flex-1 bg-background"
          onContextMenu={(e) => showEmptyCanvasMenu(e.pagePosition)}
        >
          <View
            desktop={{ windowDrag: true }}
            class="h-12 shrink-0 flex-row items-center gap-2 border-b border-hairline px-3.5"
          >
            <View
              class="h-8 shrink-0 flex-row items-center gap-0.5 border border-border/60 bg-secondary/70 p-0.5"
              style={pillStyle}
            >
              <IconButton
                testID="conn-manager-new-conn"
                icon="plus"
                size="sm"
                accessibilityLabel={t("connection_manager.new_connection")}
                tooltip={t("connection_manager.new_connection")}
                onPress={openNewConnectionDialog}
                style={pillInnerStyle}
              />
              <IconButton
                testID="conn-manager-new-group"
                icon="folder"
                size="sm"
                accessibilityLabel={t("connection_manager.new_group")}
                tooltip={t("connection_manager.new_group")}
                onPress={() => openGroupModal("", "", null)}
                style={pillInnerStyle}
              />
            </View>

            <View class="min-w-0 flex-1">
              <SearchInput
                value={searchText()}
                onChange={setSearch}
                placeholder={t("connection_manager.search_placeholder")}
                accessibilityLabel={t("connection_manager.search_placeholder")}
              />
            </View>

            {!desktopAvailable && (
              <IconButton
                icon="x"
                size="xs"
                accessibilityLabel={t("common.close")}
                onPress={closeConnectionManager}
              />
            )}
          </View>

          <Scroll class="flex-1" contentClass="flex-1 gap-1 p-3">
            <If when={activeTab() === "connections"} else={renderRecentList()}>
              {renderConnectionsList()}
            </If>
          </Scroll>
        </View>

        <ModalDialog
          open={groupModalOpen()}
          onClose={() => {
            if (!disposed) groupModal.update((m) => ({ ...m, open: false }));
          }}
          title={
            groupModal().id
              ? t("navigator.action_rename")
              : t("connection.new_group")
          }
          size="sm"
          footer={
            <>
              <Button
                label={t("common.cancel")}
                onPress={() => groupModal.update((m) => ({ ...m, open: false }))}
              />
              <Button
                variant="primary"
                label={t("common.save")}
                disabled={!groupModal().name.trim()}
                onPress={() => {
                  const m = groupModal();
                  saveConnectionGroup(m.name.trim(), m.id, m.parentId ?? null);
                  groupModal.update((cur) => ({ ...cur, open: false }));
                }}
              />
            </>
          }
        >
          <Field
            label={t("objects.col_name")}
            value={groupModal().name}
            onChange={(v) => groupModal.update((m) => ({ ...m, name: v }))}
            placeholder={t("connection.group_name_placeholder")}
            autoFocus
          />
        </ModalDialog>

        <ConfirmDialog
          open={pendingConfirm() !== null}
          onClose={() => {
            if (!confirmBusy()) pendingConfirm.set(null);
          }}
          title={pendingConfirm()?.title ?? ""}
          body={pendingConfirm()?.description ?? ""}
          confirmLabel={pendingConfirm()?.confirmLabel ?? t("common.delete")}
          cancelLabel={t("common.cancel")}
          destructive
          busy={confirmBusy()}
          onConfirm={() => {
            const action = pendingConfirm();
            if (!action) return;
            confirmBusy.set(true);
            try {
              action.run();
            } finally {
              confirmBusy.set(false);
              pendingConfirm.set(null);
            }
          }}
        />
      </View>
    );
  };

  if (desktopAvailable) {
    return (
      <Window
        id="connection-manager"
        kind="normal"
        open={connectionManagerOpen()}
        onOpenChange={({ open }) => {
          if (!open) closeConnectionManager();
        }}
        onFocusChange={({ focused }) => {
          if (focused) markWindowFocused("connection-manager");
        }}
        title={t("connection_manager.title")}
        defaultSize={{ width: 780, height: 520 }}
        minSize={{ width: 640, height: 420 }}
        defaultPosition="center"
        titleBar={
          isMac
            ? { style: "hidden", height: 48, controlsOffset: { x: 16, y: 17 } }
            : { style: "default" }
        }
        backdrop={isMac ? "sidebar" : "none"}
        closeOnEscape
      >
        <ManagerContent />
      </Window>
    );
  }

  return (
    <ModalDialog
      testID="connection-manager-modal"
      open={connectionManagerOpen()}
      onClose={closeConnectionManager}
      title={t("connection_manager.title")}
      size="lg"
    >
      <View class="h-[460px]">
        <ManagerContent />
      </View>
    </ModalDialog>
  );
}
