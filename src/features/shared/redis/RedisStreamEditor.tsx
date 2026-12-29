import { effect, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, EmptyState, ErrorBanner, IconButton, Tabs, TextInput } from "../../../components";
import {
  nativeApi,
  type RedisStreamEntry,
  type RedisStreamGroupInfo,
  type RedisStreamPage,
} from "../../../lib/native";

export interface RedisStreamEditorProps {
  connectionId: string;
  db: number;
  keyName: string;
  initialPage: RedisStreamPage;
  readOnly: boolean;
  onMutated: () => void;
}

/** Stream entries and consumer-groups viewer/editor (`XRANGE`, `XREVRANGE`, `XADD`, `XDEL`, `XINFO GROUPS`). */
export function RedisStreamEditor(props: RedisStreamEditorProps) {
  const entries = signal<RedisStreamEntry[]>([]);
  const nextCursor = signal<string | null>(null);
  const hasMore = signal(false);
  const reverse = signal(true);
  const subTab = signal<"entries" | "groups">("entries");
  const groups = signal<RedisStreamGroupInfo[]>([]);
  const newField = signal("");
  const newValue = signal("");
  const busy = signal(false);
  const error = signal<string | null>(null);

  effect(() => {
    const p = props.initialPage;
    entries.set(p.entries);
    nextCursor.set(p.nextCursor ?? null);
    hasMore.set(p.hasMore);
    reverse.set(true);
    subTab.set("entries");
    groups.set([]);
    error.set(null);
  });

  const runOp = async (fn: () => Promise<void>) => {
    busy.set(true);
    error.set(null);
    try {
      await fn();
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const loadEntries = (reset: boolean, rev = reverse()) =>
    runOp(async () => {
      const page = await nativeApi.redisStreamRange(
        props.connectionId,
        props.db,
        props.keyName,
        reset ? null : nextCursor(),
        100,
        rev,
      );
      entries.set(reset ? page.entries : [...entries(), ...page.entries]);
      nextCursor.set(page.nextCursor ?? null);
      hasMore.set(page.hasMore);
    });

  const loadGroups = () =>
    runOp(async () => {
      const res = await nativeApi.redisStreamGroups(props.connectionId, props.db, props.keyName);
      groups.set(res);
    });

  return (
    <View class="flex-1 gap-2">
      <If when={error()}>
        {(msg) => <ErrorBanner message={msg()} variant="box" />}
      </If>

      <View class="flex-row items-center justify-between gap-2">
        <Tabs
          value={subTab()}
          onChange={(v) => {
            const next = v as "entries" | "groups";
            subTab.set(next);
            if (next === "groups") void loadGroups();
          }}
          items={[
            { id: "entries", label: t("redis.stream_entries") },
            { id: "groups", label: t("redis.stream_groups") },
          ]}
        />
        <If when={subTab() === "entries"}>
          <Button
            variant="outline"
            size="xs"
            icon={reverse() ? "arrow-down" : "arrow-up"}
            label={reverse() ? t("redis.newest_first") : t("redis.oldest_first")}
            onPress={() => {
              const next = !reverse();
              reverse.set(next);
              void loadEntries(true, next);
            }}
          />
        </If>
      </View>

      <If when={subTab() === "entries"}>
        <View class="flex-1 gap-2">
          <If when={!props.readOnly}>
            <View class="flex-row items-center gap-2 rounded-[8px] border border-border bg-surface-subtle p-2">
              <TextInput
                value={newField()}
                onChange={(v) => newField.set(v)}
                placeholder={t("redis.field")}
                monospace
                size="xs"
                class="w-40"
              />
              <TextInput
                value={newValue()}
                onChange={(v) => newValue.set(v)}
                placeholder={t("redis.value")}
                monospace
                size="xs"
                class="flex-1"
              />
              <Button
                variant="primary"
                size="xs"
                icon="plus"
                busy={busy()}
                label="XADD"
                onPress={() => {
                  const f = newField().trim();
                  if (!f) return;
                  void runOp(async () => {
                    await nativeApi.redisStreamAdd(props.connectionId, props.db, props.keyName, [
                      { field: f, value: newValue() },
                    ]);
                    newField.set("");
                    newValue.set("");
                    props.onMutated();
                  });
                }}
              />
            </View>
          </If>

          <Scroll class="flex-1 rounded-[8px] border border-border bg-card">
            {entries().map((entry) => (
              <View class="gap-1 border-b border-hairline px-3 py-2 hover:bg-accent/40">
                <View class="flex-row items-center justify-between">
                  <Badge label={entry.id} tone="primary" />
                  <If when={!props.readOnly}>
                    <IconButton
                      icon="trash"
                      size="xs"
                      accessibilityLabel={t("common.delete")}
                      onPress={() =>
                        void runOp(async () => {
                          await nativeApi.redisStreamDel(props.connectionId, props.db, props.keyName, [entry.id]);
                          props.onMutated();
                        })
                      }
                    />
                  </If>
                </View>
                <View class="flex-row flex-wrap gap-2">
                  {entry.fields.map((kv) => (
                    <Text class="font-mono text-xs text-foreground">
                      {`${kv.field}=${kv.value}`}
                    </Text>
                  ))}
                </View>
              </View>
            ))}
            <If when={hasMore()}>
              <View class="items-center p-2">
                <Button
                  variant="outline"
                  size="xs"
                  busy={busy()}
                  label={t("redis.load_more")}
                  onPress={() => void loadEntries(false)}
                />
              </View>
            </If>
          </Scroll>
        </View>
      </If>

      <If when={subTab() === "groups"}>
        <Scroll class="flex-1 rounded-[8px] border border-border bg-card">
          <If
            when={groups().length > 0}
            else={<EmptyState title={t("redis.no_stream_groups")} />}
          >
            {groups().map((grp) => (
              <View class="flex-row items-center justify-between border-b border-hairline px-3 py-2">
                <Text class="font-mono text-xs font-medium text-foreground">{grp.name}</Text>
                <View class="flex-row items-center gap-2">
                  <Badge label={`consumers: ${grp.consumers}`} tone="neutral" />
                  <Badge
                    label={`pending: ${grp.pending}`}
                    tone={grp.pending > 0 ? "warning" : "success"}
                  />
                  <Badge label={grp.lastDeliveredId} tone="primary" />
                </View>
              </View>
            ))}
          </If>
        </Scroll>
      </If>
    </View>
  );
}
