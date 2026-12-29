import { cleanup, Clipboard, computed, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  AutoScrollView,
  Badge,
  Button,
  EmptyState,
  ErrorBanner,
  SearchInput,
} from "../../../components";
import { nativeApi, type RedisMonitorEvent } from "../../../lib/native";

export interface RedisMonitorViewProps {
  connectionId: string;
}

interface MonitorRow {
  id: number;
  timestampMs: number;
  line: string;
}

const MAX_LINES = 1000;

/** Live Redis MONITOR stream viewer with pause, client-side keyword filter, and overhead warning. */
export function RedisMonitorView(props: RedisMonitorViewProps) {
  const streamId = signal<string | null>(null);
  const paused = signal(false);
  const filter = signal("");
  const error = signal<string | null>(null);
  const lines = signal<MonitorRow[]>([]);
  let seq = 0;

  const stopMonitor = async () => {
    const id = streamId();
    if (!id) return;
    streamId.set(null);
    try {
      await nativeApi.redisStopMonitor(id);
    } catch {
      // Ignore if already closed.
    }
  };

  cleanup(() => {
    void stopMonitor();
  });

  const startMonitor = async () => {
    await stopMonitor();
    error.set(null);
    paused.set(false);
    const id = `monitor:${props.connectionId}:${Date.now()}`;
    streamId.set(id);
    try {
      await nativeApi.redisStartMonitor(
        id,
        props.connectionId,
        (ev: RedisMonitorEvent) => {
          if (ev.kind === "line") {
            if (paused()) return;
            seq += 1;
            const row: MonitorRow = {
              id: seq,
              timestampMs: ev.timestamp_ms,
              line: ev.line,
            };
            lines.update((prev) => [...prev.slice(-(MAX_LINES - 1)), row]);
          } else if (ev.kind === "error") {
            error.set(ev.message);
          } else if (ev.kind === "closed") {
            streamId.set(null);
          }
        },
      );
    } catch (err) {
      streamId.set(null);
      error.set(err instanceof Error ? err.message : String(err));
    }
  };

  const visibleLines = computed(() => {
    const q = filter().trim().toLowerCase();
    if (!q) return lines();
    return lines().filter((r) => r.line.toLowerCase().includes(q));
  });

  return (
    <View testID="redis-monitor" class="flex-1 bg-background">
      {/* Toolbar */}
      <View class="flex-row flex-wrap items-center justify-between gap-2 border-b border-hairline bg-surface-subtle px-3 py-2">
        <View class="flex-row items-center gap-2">
          <If
            when={streamId()}
            else={
              <Button
                variant="primary"
                size="xs"
                icon="play"
                label={t("redis.start_monitor")}
                onPress={() => void startMonitor()}
              />
            }
          >
            <>
              <Button
                variant="danger"
                size="xs"
                icon="square"
                label={t("redis.stop_monitor")}
                onPress={() => void stopMonitor()}
              />
              <Button
                variant="outline"
                size="xs"
                label={paused() ? t("redis.resume") : t("redis.pause")}
                onPress={() => paused.set(!paused())}
              />
            </>
          </If>
          <SearchInput
            value={filter()}
            onChange={(v) => filter.set(v)}
            placeholder={t("redis.monitor_filter")}
            class="w-60"
          />
          <Badge
            label={streamId() ? (paused() ? t("redis.paused") : t("redis.live")) : t("redis.idle")}
            tone={streamId() ? (paused() ? "warning" : "success") : "neutral"}
          />
          <Badge label={`${visibleLines().length}`} tone="neutral" />
        </View>

        <View class="flex-row items-center gap-1.5">
          <Button
            variant="ghost"
            size="xs"
            icon="copy"
            label={t("common.copy")}
            disabled={visibleLines().length === 0}
            onPress={() =>
              void Clipboard.writeText(visibleLines().map((r) => r.line).join("\n"))
            }
          />
          <Button
            variant="ghost"
            size="xs"
            icon="trash"
            label={t("redis.clear")}
            onPress={() => lines.set([])}
          />
        </View>
      </View>

      {/* Performance warning */}
      <View class="border-b border-warning/30 bg-warning/10 px-3 py-1.5">
        <Text class="text-xs text-warning">{t("redis.monitor_warning")}</Text>
      </View>

      <If when={error()}>
        {(msg) => (
          <View class="px-3 pt-2">
            <ErrorBanner message={msg()} variant="box" />
          </View>
        )}
      </If>

      <AutoScrollView
        testID="redis-monitor-scroll"
        class="min-h-0 flex-1"
        contentClass="px-4 py-2"
      >
        <If
          when={visibleLines().length > 0}
          else={<EmptyState title={t("redis.monitor_empty_title")} description={t("redis.monitor_empty_desc")} />}
        >
          <View class="gap-1">
            <Each of={visibleLines()} key={(row) => String(row.id)}>
              {(row) => <Text class="font-mono text-[11px] text-foreground">{row().line}</Text>}
            </Each>
          </View>
        </If>
      </AutoScrollView>
    </View>
  );
}
