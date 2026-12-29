import { computed, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Icon,
  IconButton,
  RefreshButton,
} from "../../../components";
import { nativeApi } from "../../../lib/native";
import {
  connectedStatus,
  getConnectionById,
  invalidateRedisDb,
  loadingScopes,
  openRedisBrowserTab,
  openRedisConsoleTab,
  openRedisInfoTab,
  openRedisMonitorTab,
  openRedisPubSubTab,
  redisDbsByConn,
  refreshDatabases,
} from "../../../stores/connections";
import { formatTtl } from "./redisUtils";

export interface RedisDatabasesHomeViewProps {
  connectionId: string;
}

/** Pinned home tab view for Redis connections: lists logical databases (`db0..dbN`) and quick tools. */
export function RedisDatabasesHomeView(props: RedisDatabasesHomeViewProps) {
  const flushTarget = signal<{ index: number; name: string } | null>(null);
  const flushing = signal(false);
  const error = signal<string | null>(null);

  const conn = computed(() => getConnectionById(props.connectionId));
  const status = computed(() => connectedStatus()[props.connectionId]);
  const readOnly = computed(() => Boolean(conn()?.readOnly));
  const dbs = computed(() => redisDbsByConn()[props.connectionId] ?? []);
  const loading = computed(() => Boolean(loadingScopes()[`dbs:${props.connectionId}`]));
  const totalKeys = computed(() => dbs().reduce((sum, d) => sum + d.keyCount, 0));

  const handleConfirmFlush = async () => {
    const target = flushTarget();
    if (!target) return;
    flushing.set(true);
    error.set(null);
    try {
      await nativeApi.redisFlushDb(props.connectionId, target.index);
      invalidateRedisDb(props.connectionId, target.index);
      flushTarget.set(null);
      await refreshDatabases(props.connectionId);
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      flushing.set(false);
    }
  };

  return (
    <View testID="redis-databases-home" class="flex-1 bg-background">
      {/* Header bar */}
      <View class="flex-row flex-wrap items-center justify-between gap-2 border-b border-hairline bg-surface-subtle px-4 py-2.5">
        <View class="flex-row items-center gap-2.5">
          <View
            class="size-8 items-center justify-center bg-[#DC382D]/15"
            style={{ borderRadius: 8, borderCurve: "continuous" }}
          >
            <Icon name="redis" size={16} color="#DC382D" />
          </View>
          <View class="gap-0.5">
            <View class="flex-row items-center gap-2">
              <Text class="text-[13px] font-semibold text-foreground">
                {conn()?.name ?? "Redis"}
              </Text>
              <Badge
                label={(conn()?.redis?.mode ?? "standalone").toUpperCase()}
                tone="neutral"
              />
              <If when={status()?.version}>
                {(ver) => <Badge label={`v${ver()}`} tone="primary" />}
              </If>
              <If when={readOnly()}>
                <Badge label={t("redis.read_only_badge")} tone="warning" />
              </If>
            </View>
            <Text class="text-[11px] text-muted-foreground">
              {t("redis.databases_summary", {
                dbs: dbs().length,
                keys: totalKeys().toLocaleString(),
              })}
            </Text>
          </View>
        </View>

        <View class="flex-row items-center gap-1.5">
          <Button
            variant="outline"
            size="xs"
            icon="terminal"
            label={t("redis.console")}
            onPress={() => openRedisConsoleTab(props.connectionId, conn()?.redis?.db ?? 0)}
          />
          <Button
            variant="outline"
            size="xs"
            icon="info"
            label={t("redis.server_info")}
            onPress={() => openRedisInfoTab(props.connectionId)}
          />
          <Button
            variant="outline"
            size="xs"
            icon="globe"
            label={t("redis.pubsub")}
            onPress={() => openRedisPubSubTab(props.connectionId)}
          />
          <Button
            variant="outline"
            size="xs"
            icon="eye"
            label={t("redis.monitor")}
            onPress={() => openRedisMonitorTab(props.connectionId)}
          />
          <RefreshButton
            loading={loading()}
            accessibilityLabel={t("common.refresh")}
            onPress={() => void refreshDatabases(props.connectionId)}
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

      {/* Logical databases table */}
      <Scroll class="min-h-0 flex-1 p-4">
        <If
          when={dbs().length > 0}
          else={
            <EmptyState
              showMark
              title={loading() ? t("app.loading") : t("redis.no_databases_title")}
              description={t("redis.no_databases_desc")}
            />
          }
        >
          <View class="overflow-hidden rounded-[10px] border border-border bg-card">
            <View class="flex-row items-center gap-3 border-b border-hairline bg-surface-subtle px-4 py-2">
              <Text class="w-28 text-[11px] font-semibold text-muted-foreground">
                {t("connection.database")}
              </Text>
              <Text class="w-28 text-[11px] font-semibold text-muted-foreground">
                {t("redis.keys")}
              </Text>
              <Text class="w-28 text-[11px] font-semibold text-muted-foreground">
                {t("redis.col_expires")}
              </Text>
              <Text class="min-w-0 flex-1 text-[11px] font-semibold text-muted-foreground">
                {t("redis.col_avg_ttl")}
              </Text>
              <Text class="text-[11px] font-semibold text-muted-foreground">
                {t("redis.col_actions")}
              </Text>
            </View>

            {dbs().map((db) => (
              <View class="flex-row items-center gap-3 border-b border-hairline px-4 py-2.5 hover:bg-accent/40">
                <View class="w-28 flex-row items-center gap-2">
                  <Icon name="database" size={13} tone={db.keyCount > 0 ? "primary" : "muted-foreground"} />
                  <Text class="font-mono text-xs font-semibold text-foreground">{db.name}</Text>
                </View>
                <View class="w-28 flex-row items-center">
                  <Badge
                    label={db.keyCount.toLocaleString()}
                    tone={db.keyCount > 0 ? "primary" : "neutral"}
                  />
                </View>
                <Text
                  class="w-28 font-mono text-xs text-muted-foreground"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {db.expires.toLocaleString()}
                </Text>
                <Text
                  class="min-w-0 flex-1 font-mono text-xs text-muted-foreground"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {db.avgTtlMs && db.avgTtlMs > 0
                    ? formatTtl(Math.round(db.avgTtlMs / 1000))
                    : "—"}
                </Text>
                <View class="flex-row items-center gap-1.5">
                  <Button
                    variant="secondary"
                    size="xs"
                    icon="key"
                    label={t("redis.open_keys")}
                    onPress={() => openRedisBrowserTab(props.connectionId, db.index)}
                  />
                  <IconButton
                    icon="terminal"
                    size="xs"
                    accessibilityLabel={t("redis.console")}
                    tooltip={t("redis.console")}
                    onPress={() => openRedisConsoleTab(props.connectionId, db.index)}
                  />
                  <If when={!readOnly()}>
                    <IconButton
                      icon="trash"
                      size="xs"
                      accessibilityLabel={t("redis.flush_db")}
                      tooltip={t("redis.flush_db")}
                      onPress={() => flushTarget.set({ index: db.index, name: db.name })}
                    />
                  </If>
                </View>
              </View>
            ))}
          </View>
        </If>
      </Scroll>

      <ConfirmDialog
        open={Boolean(flushTarget())}
        onClose={() => flushTarget.set(null)}
        title={t("redis.flush_db")}
        body={t("redis.flush_db_confirm", { db: flushTarget()?.name ?? "" })}
        confirmLabel={t("redis.flush_db")}
        cancelLabel={t("common.cancel")}
        destructive
        busy={flushing()}
        onConfirm={() => void handleConfirmFlush()}
      />
    </View>
  );
}
