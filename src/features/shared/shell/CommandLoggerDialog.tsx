import { cleanup, Clipboard, effect, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  CodeEditor,
  Icon,
  ModalDialog,
  RefreshButton,
  SearchInput,
  Switch,
} from "../../../components";
import { nativeApi, type CommandLogEntry } from "../../../lib/native";
import { activeConnectionId, openQueryTabForConnection } from "../../../stores/connections";
import { commandLoggerOpen } from "../../../stores/workspace";

function formatTimestamp(ms: number): string {
  const date = new Date(ms);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const pad3 = (n: number) => String(n).padStart(3, "0");
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}.${pad3(date.getMilliseconds())}`;
}

function sourceTone(source: string): "neutral" | "primary" | "warning" | "danger" | "success" {
  switch (source) {
    case "table-edit":
    case "schema":
    case "ddl":
      return "warning";
    case "query":
      return "primary";
    case "tx":
      return "success";
    default:
      return "neutral";
  }
}

/**
 * TablePlus-style real-time SQL Command Logger showing every SQL statement sent
 * across table browsing, edits, queries, schema changes, and maintenance.
 */
export function CommandLoggerDialog() {
  const entries = signal<CommandLogEntry[]>([]);
  const selectedId = signal<number | null>(null);
  const searchQuery = signal("");
  const currentConnOnly = signal(false);
  const errorsOnly = signal(false);
  const loading = signal(false);
  const copied = signal(false);

  const reload = () => {
    loading.set(true);
    try {
      const cid = currentConnOnly() ? activeConnectionId() : null;
      const list = nativeApi.listCommandLogs(400, cid);
      entries.set(list);
      const curSel = selectedId();
      if (list.length > 0 && (curSel === null || !list.some((item) => item.id === curSel))) {
        selectedId.set(list[0].id);
      } else if (list.length === 0) {
        selectedId.set(null);
      }
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    if (!commandLoggerOpen()) return;
    currentConnOnly();
    activeConnectionId();
    reload();
    const timer = setInterval(() => {
      if (commandLoggerOpen()) reload();
    }, 1500);
    cleanup(() => clearInterval(timer));
  });

  const filteredEntries = () => {
    const q = searchQuery().trim().toLowerCase();
    const onlyErr = errorsOnly();
    return entries().filter((item) => {
      if (onlyErr && !item.error) return false;
      if (!q) return true;
      return (
        item.sql.toLowerCase().includes(q) ||
        item.connectionName.toLowerCase().includes(q) ||
        (item.database?.toLowerCase().includes(q) ?? false) ||
        item.source.toLowerCase().includes(q) ||
        (item.error?.toLowerCase().includes(q) ?? false)
      );
    });
  };

  const selectedEntry = () => {
    const list = filteredEntries();
    const id = selectedId();
    return list.find((item) => item.id === id) ?? list[0] ?? null;
  };

  const handleCopySql = () => {
    const entry = selectedEntry();
    if (!entry) return;
    Clipboard.writeText(entry.sql);
    copied.set(true);
    setTimeout(() => copied.set(false), 1200);
  };

  const handleOpenInQuery = () => {
    const entry = selectedEntry();
    if (!entry) return;
    openQueryTabForConnection(entry.connectionId, entry.database ?? undefined, entry.sql);
    commandLoggerOpen.set(false);
  };

  const handleClear = () => {
    nativeApi.clearCommandLogs();
    entries.set([]);
    selectedId.set(null);
  };

  return (
    <ModalDialog
      testID="command-logger-dialog"
      open={commandLoggerOpen()}
      onClose={() => commandLoggerOpen.set(false)}
      title={t("command_logger.title")}
      description={t("command_logger.subtitle")}
      size="xl"
    >
      <View class="h-[520px] gap-2.5">
        <View class="flex-row items-center justify-between gap-2">
          <SearchInput
            value={searchQuery()}
            onChange={(v: string) => searchQuery.set(v)}
            placeholder={t("command_logger.search_placeholder")}
            class="flex-1"
          />
          <Switch
            checked={currentConnOnly()}
            onChange={(v: boolean) => currentConnOnly.set(v)}
            label={t("command_logger.current_connection_only")}
          />
          <Switch
            checked={errorsOnly()}
            onChange={(v: boolean) => errorsOnly.set(v)}
            label={t("command_logger.errors_only")}
          />
          <RefreshButton
            loading={loading()}
            size="xs"
            accessibilityLabel={t("common.refresh")}
            tooltip={t("common.refresh")}
            onPress={reload}
          />
          <Button
            size="xs"
            variant="ghost"
            icon="trash"
            label={t("command_logger.clear")}
            disabled={entries().length === 0}
            onPress={handleClear}
          />
        </View>

        <View class="min-h-0 flex-1 overflow-hidden rounded-md border border-border bg-background">
          <If
            when={filteredEntries().length > 0}
            else={
              <View class="flex-1 items-center justify-center gap-2 p-6">
                <Icon name="terminal" size={24} />
                <Text class="text-xs text-muted-foreground">{t("command_logger.empty")}</Text>
              </View>
            }
          >
            <Scroll class="flex-1">
              <View>
                <Each of={filteredEntries()} key={(item) => String(item.id)}>
                  {(item) => {
                    const isSelected = () => selectedEntry()?.id === item().id;
                    const oneLineSql = () => item().sql.replace(/\s+/g, " ").trim();
                    return (
                      <View
                        class={`cursor-pointer gap-1 border-b border-hairline px-3 py-2 ${
                          isSelected() ? "bg-accent" : "hover:bg-accent/40"
                        }`}
                        onPress={() => selectedId.set(item().id)}
                      >
                        <View class="flex-row items-center justify-between gap-2">
                          <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                            <Text
                              class="shrink-0 font-mono text-[10.5px] text-muted-foreground"
                              style={{ fontVariant: ["tabular-nums"] }}
                            >
                              {formatTimestamp(item().timestampMs)}
                            </Text>
                            <Badge label={item().source} tone={sourceTone(item().source)} />
                            <Text class="truncate text-[11px] font-medium text-foreground">
                              {item().connectionName}
                              {item().database ? ` / ${item().database}` : ""}
                            </Text>
                          </View>
                          <View class="shrink-0 flex-row items-center gap-1.5">
                            <If when={item().error}>
                              <Badge label={t("command_logger.status_error")} tone="danger" />
                            </If>
                            <If when={!item().error && item().rowsAffected != null}>
                              <Text
                                class="font-mono text-[10.5px] text-muted-foreground"
                                style={{ fontVariant: ["tabular-nums"] }}
                              >
                                {t("command_logger.rows", { count: item().rowsAffected ?? 0 })}
                              </Text>
                            </If>
                            <Text
                              class="font-mono text-[10.5px] text-muted-foreground"
                              style={{ fontVariant: ["tabular-nums"] }}
                            >
                              {item().elapsedMs}ms
                            </Text>
                          </View>
                        </View>
                        <Text class="truncate font-mono text-[11.5px] text-foreground/90">
                          {oneLineSql()}
                        </Text>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </If>
        </View>

        <If when={selectedEntry()}>
          {(entry) => (
            <View class="h-44 gap-1.5">
              <View class="flex-row items-center justify-between">
                <Text class="text-[11px] font-medium text-muted-foreground">
                  {t("command_logger.sql_detail")}
                </Text>
                <View class="flex-row items-center gap-1">
                  <Button
                    size="xs"
                    variant="ghost"
                    icon={copied() ? "check" : "copy"}
                    label={copied() ? t("common.copied") : t("command_logger.copy_sql")}
                    onPress={handleCopySql}
                  />
                  <Button
                    size="xs"
                    variant="secondary"
                    icon="play"
                    label={t("command_logger.open_in_query")}
                    onPress={handleOpenInQuery}
                  />
                </View>
              </View>
              <If when={entry().error}>
                {(err) => (
                  <View class="rounded border border-destructive/30 bg-destructive/10 px-2.5 py-1">
                    <Text class="font-mono text-[11px] text-destructive">{err()}</Text>
                  </View>
                )}
              </If>
              <View class="min-h-0 flex-1 overflow-hidden rounded-md border border-border">
                <CodeEditor value={entry().sql} language="sql" readOnly />
              </View>
            </View>
          )}
        </If>
      </View>
    </ModalDialog>
  );
}
