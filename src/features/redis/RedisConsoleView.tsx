import { computed, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  ConfirmDialog,
  ErrorBanner,
  Select,
  TextInput,
} from "../../components";
import { nativeApi, type RedisCommandResult } from "../../lib/native";
import { getConnectionById, redisDbsByConn } from "../../stores/connections";

export interface RedisConsoleViewProps {
  connectionId: string;
  initialDb?: number;
  initialCommand?: string;
}

const QUICK_COMMANDS = ["PING", "DBSIZE", "SCAN 0 COUNT 20", "INFO server", "CLIENT LIST"] as const;

const DESTRUCTIVE_KEYWORDS = new Set([
  "FLUSHDB",
  "FLUSHALL",
  "SHUTDOWN",
  "SWAPDB",
  "DEBUG",
  "EVAL",
  "EVALSHA",
  "SCRIPT",
  "RESTORE",
  "MIGRATE",
  "FAILOVER",
]);

function looksDestructive(script: string): boolean {
  for (const line of script.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("--")) continue;
    const cmd = trimmed.split(/\s+/)[0]?.toUpperCase() ?? "";
    if (DESTRUCTIVE_KEYWORDS.has(cmd)) return true;
  }
  return false;
}

/** Interactive Redis command console supporting history, batch execution, and safety confirmation. */
export function RedisConsoleView(props: RedisConsoleViewProps) {
  const activeDb = signal(props.initialDb ?? 0);
  const input = signal(props.initialCommand ?? "");
  const running = signal(false);
  const error = signal<string | null>(null);
  const transcript = signal<RedisCommandResult[]>([]);
  const history = signal<string[]>([]);
  const historyIdx = signal<number>(-1);
  const pendingDestructive = signal<string | null>(null);

  const conn = computed(() => getConnectionById(props.connectionId));
  const readOnly = computed(() => Boolean(conn()?.readOnly));
  const dbs = computed(() => redisDbsByConn()[props.connectionId] ?? []);

  const executeRaw = async (script: string) => {
    const trimmed = script.trim();
    if (!trimmed) return;
    running.set(true);
    error.set(null);
    try {
      const results = await nativeApi.redisExecuteCommands(
        props.connectionId,
        activeDb(),
        trimmed,
      );
      transcript.update((prev) => [...prev, ...results].slice(-200));
      history.update((prev) => [trimmed, ...prev.filter((h) => h !== trimmed)].slice(0, 100));
      historyIdx.set(-1);
      input.set("");
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      running.set(false);
    }
  };

  const handleRun = () => {
    const script = input().trim();
    if (!script || running()) return;
    if (!readOnly() && looksDestructive(script)) {
      pendingDestructive.set(script);
      return;
    }
    void executeRaw(script);
  };

  const recallHistory = (dir: -1 | 1) => {
    const list = history();
    if (list.length === 0) return;
    const next = Math.max(-1, Math.min(list.length - 1, historyIdx() + dir));
    historyIdx.set(next);
    input.set(next === -1 ? "" : (list[next] ?? ""));
  };

  return (
    <View testID="redis-console" class="flex-1 bg-background">
      {/* Toolbar */}
      <View class="flex-row flex-wrap items-center justify-between gap-2 border-b border-hairline bg-surface-subtle px-3 py-2">
        <View class="flex-row items-center gap-2">
          <View class="w-36">
            <Select
              accessibilityLabel={t("redis.select_db")}
              value={String(activeDb())}
              onChange={(v) => activeDb.set(Number(v ?? 0))}
              options={
                dbs().length > 0
                  ? dbs().map((d) => ({
                      value: String(d.index),
                      label: `${d.name} (${d.keyCount})`,
                    }))
                  : [{ value: String(activeDb()), label: `db${activeDb()}` }]
              }
            />
          </View>
          <If when={readOnly()}>
            <Badge label={t("redis.read_only_badge")} tone="warning" />
          </If>
          <View class="flex-row items-center gap-1">
            {QUICK_COMMANDS.map((cmd) => (
              <Button
                variant="ghost"
                size="xs"
                label={cmd}
                onPress={() => {
                  input.set(cmd);
                  void executeRaw(cmd);
                }}
              />
            ))}
          </View>
        </View>

        <View class="flex-row items-center gap-1.5">
          <Button
            variant="ghost"
            size="xs"
            icon="arrow-up"
            label={t("redis.prev_cmd")}
            disabled={history().length === 0}
            onPress={() => recallHistory(1)}
          />
          <Button
            variant="ghost"
            size="xs"
            icon="arrow-down"
            label={t("redis.next_cmd")}
            disabled={historyIdx() < 0}
            onPress={() => recallHistory(-1)}
          />
          <Button
            variant="ghost"
            size="xs"
            icon="trash"
            label={t("redis.clear")}
            onPress={() => transcript.set([])}
          />
        </View>
      </View>

      <If when={error()}>
        {(msg) => (
          <View class="px-3 pt-2">
            <ErrorBanner message={msg()} variant="box" />
          </View>
        )}
      </If>

      {/* Output transcript */}
      <Scroll class="min-h-0 flex-1 px-4 py-3">
        <If
          when={transcript().length > 0}
          else={
            <View class="py-10">
              <Text class="font-mono text-xs text-muted-foreground">
                {t("redis.console_empty_hint")}
              </Text>
            </View>
          }
        >
          <View class="gap-3">
            {transcript().map((item) => (
              <View class="gap-1 rounded-[8px] border border-border bg-card p-3">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="min-w-0 flex-1 font-mono text-xs font-semibold text-primary">
                    {`db${activeDb()}> ${item.command}`}
                  </Text>
                  <View class="flex-row items-center gap-1.5">
                    <Badge
                      label={item.risk}
                      tone={
                        item.risk === "destructive"
                          ? "danger"
                          : item.risk === "write" || item.risk === "admin"
                            ? "warning"
                            : "neutral"
                      }
                    />
                    <Badge label={`${item.elapsedMs} ms`} tone="neutral" />
                  </View>
                </View>
                <Text
                  class={`font-mono text-xs ${
                    item.isError ? "text-destructive" : "text-foreground"
                  }`}
                >
                  {item.output}
                </Text>
              </View>
            ))}
          </View>
        </If>
      </Scroll>

      {/* Command input bar */}
      <View class="flex-row items-end gap-2 border-t border-hairline bg-surface-subtle p-3">
        <TextInput
          value={input()}
          onChange={(v) => input.set(v)}
          placeholder={t("redis.console_placeholder")}
          monospace
          multiline
          onSubmit={handleRun}
          class="min-h-14 flex-1"
        />
        <Button
          variant="primary"
          size="md"
          icon="play"
          busy={running()}
          label={t("query.run")}
          onPress={handleRun}
        />
      </View>

      <ConfirmDialog
        open={Boolean(pendingDestructive())}
        onClose={() => pendingDestructive.set(null)}
        title={t("redis.confirm_destructive_title")}
        body={t("redis.confirm_destructive_body", {
          cmd: pendingDestructive() ?? "",
        })}
        confirmLabel={t("query.run")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={() => {
          const cmd = pendingDestructive();
          pendingDestructive.set(null);
          if (cmd) void executeRaw(cmd);
        }}
      />
    </View>
  );
}
