import { computed, effect, keymap, signal, Text, View } from "nsh";
import type { EditorCompletionItem, EditorRef } from "nsh/base";
import { t } from "nsh/i18n";
import {
  AutoScrollView,
  Badge,
  Button,
  CodeEditor,
  ConfirmDialog,
  ErrorBanner,
  Select,
} from "../../../components";
import { nativeApi, type RedisCommandResult } from "../../../lib/native";
import { getConnectionById, redisDbsByConn } from "../../../stores/connections";
import { completeRedisCommand, syntaxHintForInput } from "./redisCommands";

export interface RedisConsoleViewProps {
  connectionId: string;
  initialDb?: number;
  initialCommand?: string;
}

const QUICK_COMMANDS = ["PING", "DBSIZE", "SCAN 0 COUNT 20", "INFO server", "CLIENT LIST"] as const;

/** Delegates confirmation risk checks to the shared native Redis command classifier. */
function isDestructiveRedisScript(script: string): boolean {
  try {
    return nativeApi.classifySqlRisk("redis", script).level === "destructive";
  } catch {
    return true;
  }
}

/** Interactive Redis command console supporting history, batch execution, and safety confirmation. */
export function RedisConsoleView(props: RedisConsoleViewProps) {
  const activeDb = signal(props.initialDb ?? 0);
  const input = signal(props.initialCommand ?? "");
  const running = signal(false);
  const error = signal<string | null>(null);
  const transcript = signal<Array<RedisCommandResult & { id: number }>>([]);
  let nextTranscriptId = 0;
  const history = signal<string[]>([]);
  const historyIdx = signal<number>(-1);
  const pendingDestructive = signal<string | null>(null);

  const conn = computed(() => getConnectionById(props.connectionId));
  const readOnly = computed(() => Boolean(conn()?.readOnly));
  const dbs = computed(() => redisDbsByConn()[props.connectionId] ?? []);
  const activeSyntaxHint = computed(() => syntaxHintForInput(input()));
  const editorFocused = signal(false);
  let editorRef: EditorRef | null = null;

  effect(() => {
    if (!editorFocused()) return;
    return keymap.bind(
      "mod+enter",
      () => handleRun(),
      { when: "always", overFocused: true },
    );
  });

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
      const stamped = results.map((r) => ({ ...r, id: ++nextTranscriptId }));
      transcript.update((prev) => [...prev, ...stamped].slice(-200));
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
    if (!readOnly() && isDestructiveRedisScript(script)) {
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
      <AutoScrollView
        testID="redis-console-scroll"
        class="min-h-0 flex-1"
        contentClass="px-4 py-3"
      >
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
            <Each of={transcript()} key={(item) => String(item.id)}>
              {(item) => (
                <View class="gap-1 rounded-[8px] border border-border bg-card p-3">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="min-w-0 flex-1 font-mono text-xs font-semibold text-primary">
                      {`db${activeDb()}> ${item().command}`}
                    </Text>
                    <View class="flex-row items-center gap-1.5">
                      <Badge
                        label={item().risk}
                        tone={
                          item().risk === "destructive"
                            ? "danger"
                            : item().risk === "write" || item().risk === "admin"
                              ? "warning"
                              : "neutral"
                        }
                      />
                      <Badge label={`${item().elapsedMs} ms`} tone="neutral" />
                    </View>
                  </View>
                  <Text
                    class={`font-mono text-xs ${
                      item().isError ? "text-destructive" : "text-foreground"
                    }`}
                  >
                    {item().output}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </AutoScrollView>

      {/* Command input bar with native auto-completion and syntax hint */}
      <View class="gap-1.5 border-t border-hairline bg-surface-subtle p-3">
        <If when={activeSyntaxHint()}>
          {(hint) => (
            <View class="flex-row items-center gap-2 px-1">
              <Badge label={hint().group.toUpperCase()} tone="primary" />
              <Text class="font-mono text-[11px] font-medium text-foreground">
                {hint().syntax}
              </Text>
              <Text class="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
                {`— ${hint().summary}`}
              </Text>
            </View>
          )}
        </If>
        <View class="flex-row items-end gap-2">
          <View class="h-16 min-w-0 flex-1 overflow-hidden rounded-[8px] border border-border bg-card">
            <CodeEditor
              ref={(node) => {
                editorRef = node;
              }}
              value={input()}
              language="plaintext"
              lineNumbers={false}
              completion
              placeholder={t("redis.console_placeholder")}
              onFocus={() => editorFocused.set(true)}
              onBlur={() => editorFocused.set(false)}
              onChange={(ev) => input.set(ev.value)}
              onCompletionRequest={(req) => {
                if (!editorRef) return;
                const matches = completeRedisCommand(input(), req.offset);
                const mapped: EditorCompletionItem[] = matches.map((m) => ({
                  label: m.label,
                  insertText: m.insertText,
                  kind: "keyword",
                  detail: m.detail,
                }));
                editorRef.presentCompletions(req.id, mapped, false);
              }}
              class="flex-1"
            />
          </View>
          <Button
            variant="primary"
            size="md"
            icon="play"
            busy={running()}
            label={t("query.run")}
            onPress={handleRun}
          />
        </View>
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
