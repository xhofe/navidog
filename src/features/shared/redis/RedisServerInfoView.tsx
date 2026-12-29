import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  RefreshButton,
  SearchInput,
  Spinner,
  Tabs,
} from "../../../components";
import {
  nativeApi,
  type RedisServerInfo,
  type RedisSlowlogEntry,
} from "../../../lib/native";
import { getConnectionById } from "../../../stores/connections";

export interface RedisServerInfoViewProps {
  connectionId: string;
}

function formatUptime(secs?: number | null): string {
  if (!secs && secs !== 0) return "—";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return d > 0 ? `${d}d ${h}h ${m}m` : `${h}h ${m}m`;
}

/** Displays Redis server metrics, filterable INFO sections, and SLOWLOG entries. */
export function RedisServerInfoView(props: RedisServerInfoViewProps) {
  const subTab = signal<"info" | "slowlog">("info");
  const info = signal<RedisServerInfo | null>(null);
  const slowlog = signal<RedisSlowlogEntry[]>([]);
  const filter = signal("");
  const loading = signal(false);
  const error = signal<string | null>(null);
  const resetConfirmOpen = signal(false);

  const conn = computed(() => getConnectionById(props.connectionId));
  const readOnly = computed(() => Boolean(conn()?.readOnly));

  const loadAll = async () => {
    loading.set(true);
    error.set(null);
    try {
      const [infoRes, slowRes] = await Promise.all([
        nativeApi.redisServerInfo(props.connectionId),
        nativeApi.redisSlowlogGet(props.connectionId, 128).catch(() => []),
      ]);
      info.set(infoRes);
      slowlog.set(slowRes);
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      loading.set(false);
    }
  };

  let lastConn = "";
  effect(() => {
    if (props.connectionId === lastConn) return;
    lastConn = props.connectionId;
    void loadAll();
  });

  const filteredSections = computed(() => {
    const data = info();
    if (!data) return [] as Array<{ name: string; entries: Array<[string, string]> }>;
    const q = filter().trim().toLowerCase();
    return Object.entries(data.sections)
      .map(([name, map]) => {
        const entries = Object.entries(map).filter(
          ([k, v]) =>
            !q ||
            name.toLowerCase().includes(q) ||
            k.toLowerCase().includes(q) ||
            v.toLowerCase().includes(q),
        );
        return { name, entries };
      })
      .filter((s) => s.entries.length > 0);
  });

  const handleResetSlowlog = async () => {
    resetConfirmOpen.set(false);
    try {
      await nativeApi.redisSlowlogReset(props.connectionId);
      await loadAll();
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <View testID="redis-server-info" class="flex-1 bg-background">
      {/* Header bar */}
      <View class="flex-row items-center justify-between gap-2 border-b border-hairline bg-surface-subtle px-3 py-2">
        <Tabs
          value={subTab()}
          onChange={(v) => subTab.set(v as "info" | "slowlog")}
          items={[
            { id: "info", label: t("redis.server_info") },
            { id: "slowlog", label: `${t("redis.slowlog")} (${slowlog().length})` },
          ]}
        />
        <View class="flex-row items-center gap-2">
          <If when={subTab() === "info"}>
            <SearchInput
              value={filter()}
              onChange={(v) => filter.set(v)}
              placeholder={t("redis.filter_info")}
              class="w-56"
            />
          </If>
          <If when={subTab() === "slowlog" && !readOnly()}>
            <Button
              variant="outline"
              size="xs"
              icon="trash"
              label={t("redis.reset_slowlog")}
              onPress={() => resetConfirmOpen.set(true)}
            />
          </If>
          <RefreshButton
            loading={loading()}
            accessibilityLabel={t("common.refresh")}
            onPress={() => void loadAll()}
          />
        </View>
      </View>

      <If when={error()}>
        {(msg) => (
          <View class="px-4 pt-3">
            <ErrorBanner message={msg()} variant="box" />
          </View>
        )}
      </If>

      <If when={loading() && !info()}>
        <View class="flex-1 items-center justify-center gap-2">
          <Spinner size={18} />
          <Text class="text-xs text-muted-foreground">{t("app.loading")}</Text>
        </View>
      </If>

      <If when={subTab() === "info" ? info() : null}>
        {(data) => (
          <Scroll class="flex-1 p-4">
            <View class="gap-4">
              {/* Summary KPI cards */}
              <View class="flex-row flex-wrap gap-2.5">
                {[
                  {
                    label: t("redis.metric_version"),
                    value: data().version || "—",
                    sub: `${data().mode || "standalone"} · ${data().role || ""}`,
                  },
                  {
                    label: t("redis.metric_memory"),
                    value: data().usedMemoryHuman || "—",
                    sub: data().maxMemoryHuman ? `max ${data().maxMemoryHuman}` : "no limit",
                  },
                  {
                    label: t("redis.metric_clients"),
                    value: String(data().connectedClients ?? "—"),
                    sub: `uptime ${formatUptime(data().uptimeSecs)}`,
                  },
                  {
                    label: t("redis.metric_ops"),
                    value: `${data().opsPerSec ?? 0}/s`,
                    sub:
                      data().hitRatePercent !== null && data().hitRatePercent !== undefined
                        ? `hit ${data().hitRatePercent!.toFixed(1)}%`
                        : "hit —",
                  },
                  {
                    label: t("redis.metric_keys"),
                    value: String(data().totalKeys),
                    sub: t("redis.all_databases"),
                  },
                ].map((card) => (
                  <View class="min-w-36 flex-1 gap-0.5 rounded-[10px] border border-border bg-card px-3 py-2.5">
                    <Text class="text-[11px] font-medium text-muted-foreground">{card.label}</Text>
                    <Text class="font-mono text-base font-semibold text-foreground">{card.value}</Text>
                    <Text class="truncate text-[10px] text-muted-foreground">{card.sub}</Text>
                  </View>
                ))}
              </View>

              {/* Sectioned INFO tables */}
              {filteredSections().map((section) => (
                <View class="overflow-hidden rounded-[10px] border border-border bg-card">
                  <View class="border-b border-hairline bg-surface-subtle px-3 py-1.5">
                    <Text class="text-xs font-semibold text-foreground">{section.name}</Text>
                  </View>
                  {section.entries.map(([k, v]) => (
                    <View class="flex-row items-center gap-3 border-b border-hairline px-3 py-1.5">
                      <Text class="w-60 shrink-0 truncate font-mono text-xs text-muted-foreground">
                        {k}
                      </Text>
                      <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                        {v}
                      </Text>
                    </View>
                  ))}
                </View>
              ))}
            </View>
          </Scroll>
        )}
      </If>

      <If when={subTab() === "slowlog"}>
        <Scroll class="flex-1 p-4">
          <If
            when={slowlog().length > 0}
            else={<EmptyState title={t("redis.no_slowlog")} />}
          >
            <View class="overflow-hidden rounded-[10px] border border-border bg-card">
              {slowlog().map((entry) => (
                <View class="flex-row items-center gap-3 border-b border-hairline px-3 py-2">
                  <Badge label={`#${entry.id}`} tone="neutral" />
                  <Badge
                    label={`${(entry.durationMicros / 1000).toFixed(2)} ms`}
                    tone={entry.durationMicros >= 10_000 ? "danger" : "warning"}
                  />
                  <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                    {entry.command}
                  </Text>
                  <Text class="shrink-0 font-mono text-[11px] text-muted-foreground">
                    {new Date(entry.timestampSecs * 1000).toLocaleTimeString()}
                  </Text>
                </View>
              ))}
            </View>
          </If>
        </Scroll>
      </If>

      <ConfirmDialog
        open={resetConfirmOpen()}
        onClose={() => resetConfirmOpen.set(false)}
        title={t("redis.reset_slowlog")}
        body={t("redis.reset_slowlog_confirm")}
        confirmLabel={t("common.confirm")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={() => void handleResetSlowlog()}
      />
    </View>
  );
}
