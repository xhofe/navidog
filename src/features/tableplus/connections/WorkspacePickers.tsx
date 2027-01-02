import { Clipboard, computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  ErrorBanner,
  Icon,
  ModalDialog,
  SearchInput,
  Spinner,
} from "../../../components";
import { showContextMenu } from "../../../lib/contextMenu";
import { createDebouncedSearch } from "../../../lib/debounce";
import type { ConnectionConfig, Dialect } from "../../../lib/native";
import {
  connectedStatus,
  connectingIds,
  connectionErrorById,
  connections,
  databasesByConn,
  getConnectionById,
  loadingScopes,
  openConnectionInSession,
  openDatabaseInSession,
  openRedisBrowserTab,
  redisDbsByConn,
  refreshDatabases,
} from "../../../stores/connections";
import { openNewConnectionDialog } from "../../../stores/workspace";
import { openedDbKey, type WorkspaceSession } from "../../../stores/workspaceSessions";
import { openCreateDatabaseDialog } from "../../shared/maintenance/MaintenanceView";
import { parseRedisDbIndex } from "../../shared/redis/redisUtils";

const DIALECT_BADGES: Record<Dialect, { abbr: string; bg: string }> = {
  postgres: { abbr: "Pg", bg: "#1D8CF8" },
  mysql: { abbr: "Ms", bg: "#F59E0B" },
  mariadb: { abbr: "Ma", bg: "#14B8A6" },
  sqlite: { abbr: "Sl", bg: "#8B5CF6" },
  redis: { abbr: "Re", bg: "#DC2626" },
};

function connSubtitle(conn: ConnectionConfig): string {
  if (conn.dialect === "sqlite") return conn.sqlitePath || conn.database || ":memory:";
  const hostPort = conn.port ? `${conn.host}:${conn.port}` : conn.host;
  if (conn.dialect === "redis") return `${hostPort} · db${conn.redis?.db ?? 0}`;
  return conn.database ? `${hostPort} : ${conn.database}` : hostPort;
}

/**
 * TablePlus-style "Open Connection" picker modal for adding/switching another
 * saved connection's database inside the current workspace window.
 */
export function OpenConnectionPickerModal(props: { session: WorkspaceSession }) {
  const { value: query, debounced: debouncedQuery, set: setQuery } = createDebouncedSearch(60);
  const selectedId = signal<string | null>(null);
  const busy = signal(false);
  const pickerError = signal<string | null>(null);

  let lastClickId: string | null = null;
  let lastClickAt = 0;

  const filtered = computed(() => {
    const q = debouncedQuery().trim().toLowerCase();
    const all = connections();
    if (!q) return all;
    return all.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.dialect.toLowerCase().includes(q) ||
        c.host.toLowerCase().includes(q) ||
        (c.database ?? "").toLowerCase().includes(q) ||
        (c.sqlitePath ?? "").toLowerCase().includes(q),
    );
  });

  effect(() => {
    if (!props.session.openConnectionPickerOpen()) return;
    setQuery("");
    pickerError.set(null);
    const list = connections();
    selectedId.set(list[0]?.id ?? null);
  });

  // Keep selection within filtered results so pressing Enter never opens a hidden connection.
  effect(() => {
    if (!props.session.openConnectionPickerOpen()) return;
    const visible = filtered();
    const cur = selectedId();
    if (visible.length === 0) {
      if (cur !== null) selectedId.set(null);
      return;
    }
    if (!cur || !visible.some((c) => c.id === cur)) {
      selectedId.set(visible[0].id);
    }
  });

  const close = () => {
    if (busy()) return;
    pickerError.set(null);
    props.session.openConnectionPickerOpen.set(false);
  };

  const handleOpen = async (id?: string | null) => {
    const visible = filtered();
    const candidate = id ?? selectedId();
    const targetId =
      candidate && visible.some((c) => c.id === candidate) ? candidate : null;
    if (!targetId || busy()) return;
    busy.set(true);
    pickerError.set(null);
    try {
      const ok = await openConnectionInSession(props.session, targetId, undefined, undefined, {
        onAfterAuth: () => {
          props.session.openConnectionPickerOpen.set(false);
        },
      });
      if (ok) {
        props.session.openConnectionPickerOpen.set(false);
      } else {
        const err = connectionErrorById()[targetId];
        if (err) pickerError.set(err);
      }
    } finally {
      busy.set(false);
    }
  };

  const handleRowPress = (id: string) => {
    const now = Date.now();
    selectedId.set(id);
    pickerError.set(null);
    if (lastClickId === id && now - lastClickAt < 380) {
      lastClickId = null;
      lastClickAt = 0;
      void handleOpen(id);
      return;
    }
    lastClickId = id;
    lastClickAt = now;
  };

  return (
    <ModalDialog
      testID="open-connection-picker"
      open={props.session.openConnectionPickerOpen()}
      onClose={close}
      title={t("connection_manager.open_connection_title")}
      size="sm"
      footer={
        <View class="w-full flex-row items-center justify-between">
          <Button variant="soft" label={t("common.cancel")} onPress={close} class="min-w-[68px]" />
          <View class="flex-row items-center gap-2">
            <Button
              variant="soft"
              label={t("connection_manager.new_ellipsis")}
              class="min-w-[68px]"
              onPress={() => {
                props.session.openConnectionPickerOpen.set(false);
                openNewConnectionDialog(props.session.windowId);
              }}
            />
            <Button
              testID="open-connection-picker-confirm"
              variant="primary"
              label={t("common.open")}
              class="min-w-[68px]"
              busy={busy()}
              disabled={!selectedId() || busy()}
              onPress={() => void handleOpen()}
            />
          </View>
        </View>
      }
    >
      <View class="gap-2.5">
        <SearchInput
          autoFocus
          value={query()}
          onChange={setQuery}
          onSubmit={() => void handleOpen()}
          placeholder={t("connection_manager.open_connection_search")}
          accessibilityLabel={t("connection_manager.open_connection_search")}
        />
        <If when={pickerError()}>
          {(err) => (
            <ErrorBanner
              message={err()}
              variant="inline"
              onDismiss={() => pickerError.set(null)}
            />
          )}
        </If>
        <Scroll class="h-[280px]" contentClass="gap-1">
          <If
            when={filtered().length > 0}
            else={
              <View class="flex-1 items-center justify-center py-10">
                <Text class="text-xs text-muted-foreground">{t("common.no_results")}</Text>
              </View>
            }
          >
            {filtered().map((conn) => {
              const badge = DIALECT_BADGES[conn.dialect] ?? DIALECT_BADGES.mysql;
              const isSelected = () => selectedId() === conn.id;
              const isLive = () => Boolean(connectedStatus()[conn.id]);
              const isConnecting = () => Boolean(connectingIds()[conn.id]);
              return (
                <BaseButton
                  testID={`open-conn-item-${conn.id}`}
                  onPress={() => handleRowPress(conn.id)}
                  class={`flex-row items-center gap-2.5 rounded-lg px-2.5 py-2 ${
                    isSelected() ? "bg-accent" : "hover:bg-accent/50"
                  }`}
                >
                  <View
                    class="size-7 shrink-0 items-center justify-center rounded-full"
                    style={{ backgroundColor: badge.bg }}
                  >
                    <Text class="text-[11px] font-bold text-white">{badge.abbr}</Text>
                  </View>
                  <View class="min-w-0 flex-1 gap-0.5">
                    <View class="flex-row items-center gap-1.5">
                      <Text class="truncate text-[12.5px] font-semibold text-foreground">
                        {conn.name}
                      </Text>
                      <If when={isLive()}>
                        <Badge label={t("connection_manager.connected_badge")} tone="success" />
                      </If>
                    </View>
                    <Text class="truncate text-[11px] text-muted-foreground">
                      {connSubtitle(conn)}
                    </Text>
                  </View>
                  <If when={isConnecting()}>
                    <Spinner size={12} tone="primary" />
                  </If>
                </BaseButton>
              );
            })}
          </If>
        </Scroll>
      </View>
    </ModalDialog>
  );
}

/**
 * TablePlus-style "Open Database" picker modal for opening another database
 * on the current connection inside the current workspace window.
 */
export function OpenDatabasePickerModal(props: { session: WorkspaceSession }) {
  const { value: query, debounced: debouncedQuery, set: setQuery } = createDebouncedSearch(60);
  const selectedDb = signal<string | null>(null);
  const busy = signal(false);

  let lastClickDb: string | null = null;
  let lastClickAt = 0;

  const activeConn = computed(() => getConnectionById(props.session.activeConnectionId()));

  const allDatabases = computed(() => {
    const conn = activeConn();
    if (!conn) return [] as Array<{ name: string; count?: number }>;
    if (conn.dialect === "redis") {
      const rDbs = redisDbsByConn()[conn.id] ?? [];
      if (rDbs.length > 0) return rDbs.map((d) => ({ name: d.name, count: d.keyCount }));
    }
    return (databasesByConn()[conn.id] ?? []).map((d): { name: string; count?: number } => ({
      name: d.name,
    }));
  });

  const filtered = computed(() => {
    const q = debouncedQuery().trim().toLowerCase();
    const list = allDatabases();
    if (!q) return list;
    return list.filter((d) => d.name.toLowerCase().includes(q));
  });

  const isLoading = () => {
    const cid = props.session.activeConnectionId();
    return Boolean(cid && loadingScopes()[`dbs:${cid}`]);
  };

  effect(() => {
    if (!props.session.openDatabasePickerOpen()) return;
    setQuery("");
    const cid = props.session.activeConnectionId();
    if (cid && connectedStatus()[cid] && (databasesByConn()[cid]?.length ?? 0) === 0) {
      void refreshDatabases(cid, { preserveSelection: true });
    }
    const list = allDatabases();
    selectedDb.set(props.session.activeDatabase() ?? list[0]?.name ?? null);
  });

  // Keep database selection within filtered results so Enter never opens a hidden database.
  effect(() => {
    if (!props.session.openDatabasePickerOpen()) return;
    const visible = filtered();
    const cur = selectedDb();
    if (visible.length === 0) {
      if (cur !== null) selectedDb.set(null);
      return;
    }
    if (!cur || !visible.some((d) => d.name === cur)) {
      selectedDb.set(visible[0].name);
    }
  });

  const close = () => {
    if (busy()) return;
    props.session.openDatabasePickerOpen.set(false);
  };

  const handleOpen = async (dbName?: string | null) => {
    const cid = props.session.activeConnectionId();
    const visible = filtered();
    const candidate = dbName ?? selectedDb();
    const target =
      candidate && visible.some((d) => d.name === candidate) ? candidate : null;
    if (!cid || !target || busy()) return;
    busy.set(true);
    try {
      await openDatabaseInSession(props.session, cid, target);
      if (activeConn()?.dialect === "redis") {
        openRedisBrowserTab(cid, parseRedisDbIndex(target));
      }
      props.session.openDatabasePickerOpen.set(false);
    } finally {
      busy.set(false);
    }
  };

  const handleRowPress = (name: string) => {
    const now = Date.now();
    selectedDb.set(name);
    if (lastClickDb === name && now - lastClickAt < 380) {
      lastClickDb = null;
      lastClickAt = 0;
      void handleOpen(name);
      return;
    }
    lastClickDb = name;
    lastClickAt = now;
  };

  const canCreateDb = () => {
    const c = activeConn();
    return Boolean(c && c.dialect !== "sqlite" && c.dialect !== "redis");
  };

  return (
    <ModalDialog
      testID="open-database-picker"
      open={props.session.openDatabasePickerOpen()}
      onClose={close}
      title={t("connection_manager.open_database_title")}
      size="sm"
      footer={
        <View class="w-full flex-row items-center justify-between">
          <Button variant="soft" label={t("common.cancel")} onPress={close} class="min-w-[68px]" />
          <View class="flex-row items-center gap-2">
            <If when={canCreateDb()}>
              <Button
                variant="soft"
                label={t("connection_manager.new_ellipsis")}
                class="min-w-[68px]"
                onPress={() => {
                  const cid = props.session.activeConnectionId();
                  props.session.openDatabasePickerOpen.set(false);
                  if (cid) openCreateDatabaseDialog(cid);
                }}
              />
            </If>
            <Button
              testID="open-database-picker-confirm"
              variant="primary"
              label={t("common.open")}
              class="min-w-[68px]"
              busy={busy()}
              disabled={!selectedDb() || busy()}
              onPress={() => void handleOpen()}
            />
          </View>
        </View>
      }
    >
      <View class="gap-2.5">
        <SearchInput
          autoFocus
          value={query()}
          onChange={setQuery}
          onSubmit={() => void handleOpen()}
          placeholder={t("connection_manager.open_database_search")}
          accessibilityLabel={t("connection_manager.open_database_search")}
        />
        <Scroll class="h-[280px]" contentClass="gap-0.5">
          <If when={isLoading()}>
            <View class="items-center justify-center py-6">
              <Spinner size={14} tone="primary" />
            </View>
          </If>
          <If
            when={!isLoading() && filtered().length > 0}
            else={
              <If when={!isLoading()}>
                <View class="flex-1 items-center justify-center py-10">
                  <Text class="text-xs text-muted-foreground">{t("common.no_results")}</Text>
                </View>
              </If>
            }
          >
            {filtered().map((db) => {
              const isSelected = () => selectedDb() === db.name;
              const cid = props.session.activeConnectionId() ?? "";
              const isOpened = () => {
                if (activeConn()?.dialect === "redis") {
                  return props.session.activeDatabase() === db.name;
                }
                return props.session
                  .openedDatabases()
                  .some((e) => e.key === openedDbKey(cid, db.name));
              };
              return (
                <BaseButton
                  testID={`open-db-item-${db.name}`}
                  onPress={() => handleRowPress(db.name)}
                  onContextMenu={(e) =>
                    showContextMenu(
                      [
                        {
                          label: t("ctx.copy_name"),
                          onSelect: () => void Clipboard.writeText(db.name),
                        },
                      ],
                      e.pagePosition,
                    )
                  }
                  class={`flex-row items-center gap-2 rounded-md px-2.5 py-1.5 ${
                    isSelected() ? "bg-accent" : "hover:bg-accent/50"
                  }`}
                >
                  <Icon name="database" size={14} tone="primary" />
                  <Text class="min-w-0 flex-1 truncate text-[12.5px] text-foreground">
                    {db.name}
                  </Text>
                  <If when={isOpened()}>
                    <Badge label={t("connection_manager.already_opened_badge")} tone="primary" />
                  </If>
                  <If when={db.count !== undefined}>
                    <Text class="font-mono text-[11px] text-muted-foreground">{db.count}</Text>
                  </If>
                </BaseButton>
              );
            })}
          </If>
        </Scroll>
      </View>
    </ModalDialog>
  );
}
