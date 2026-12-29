import { effect, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  ErrorBanner,
  IconButton,
  SearchInput,
  TextInput,
} from "../../../components";
import {
  nativeApi,
  type RedisHashEntry,
  type RedisKeyDetail,
  type RedisListItem,
  type RedisZSetEntry,
} from "../../../lib/native";
import { RedisStreamEditor } from "./RedisStreamEditor";

export interface RedisCollectionEditorProps {
  connectionId: string;
  db: number;
  detail: RedisKeyDetail;
  readOnly: boolean;
  onMutated: () => void;
}

/** Paginated CRUD editor for Redis Hash, List, Set, Sorted Set, and Stream keys. */
export function RedisCollectionEditor(props: RedisCollectionEditorProps) {
  const error = signal<string | null>(null);
  const busy = signal(false);

  // Hash state
  const hashEntries = signal<RedisHashEntry[]>([]);
  const hashCursor = signal("0");
  const hashFinished = signal(true);
  const hashFilter = signal("*");
  const newHashField = signal("");
  const newHashValue = signal("");

  // List state
  const listItems = signal<RedisListItem[]>([]);
  const listHasMore = signal(false);
  const newListValue = signal("");

  // Set state
  const setMembers = signal<string[]>([]);
  const setCursor = signal("0");
  const setFinished = signal(true);
  const setFilter = signal("*");
  const newSetMember = signal("");

  // ZSet state
  const zsetEntries = signal<RedisZSetEntry[]>([]);
  const zsetHasMore = signal(false);
  const zsetDesc = signal(false);
  const newZSetMember = signal("");
  const newZSetScore = signal("0");

  effect(() => {
    const d = props.detail;
    error.set(null);
    if (d.hashPage) {
      hashEntries.set(d.hashPage.entries);
      hashCursor.set(d.hashPage.cursor);
      hashFinished.set(d.hashPage.finished);
    }
    if (d.listPage) {
      listItems.set(d.listPage.items);
      listHasMore.set(d.listPage.hasMore);
    }
    if (d.setPage) {
      setMembers.set(d.setPage.members);
      setCursor.set(d.setPage.cursor);
      setFinished.set(d.setPage.finished);
    }
    if (d.zsetPage) {
      zsetEntries.set(d.zsetPage.entries);
      zsetHasMore.set(d.zsetPage.hasMore);
      zsetDesc.set(false);
    }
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

  const keyType = () => props.detail.keyType.toLowerCase();
  const keyName = () => props.detail.key;

  // --- Hash ---
  const loadHash = (reset: boolean) =>
    runOp(async () => {
      const page = await nativeApi.redisHashScan(
        props.connectionId,
        props.db,
        keyName(),
        reset ? "0" : hashCursor(),
        hashFilter() || "*",
        100,
      );
      hashEntries.set(reset ? page.entries : [...hashEntries(), ...page.entries]);
      hashCursor.set(page.cursor);
      hashFinished.set(page.finished);
    });

  // --- List ---
  const loadMoreList = () =>
    runOp(async () => {
      const page = await nativeApi.redisListRange(
        props.connectionId,
        props.db,
        keyName(),
        listItems().length,
        100,
      );
      listItems.set([...listItems(), ...page.items]);
      listHasMore.set(page.hasMore);
    });

  // --- Set ---
  const loadSet = (reset: boolean) =>
    runOp(async () => {
      const page = await nativeApi.redisSetScan(
        props.connectionId,
        props.db,
        keyName(),
        reset ? "0" : setCursor(),
        setFilter() || "*",
        100,
      );
      setMembers.set(reset ? page.members : [...setMembers(), ...page.members]);
      setCursor.set(page.cursor);
      setFinished.set(page.finished);
    });

  // --- ZSet ---
  const loadZSet = (reset: boolean, desc = zsetDesc()) =>
    runOp(async () => {
      const page = await nativeApi.redisZSetRange(
        props.connectionId,
        props.db,
        keyName(),
        reset ? 0 : zsetEntries().length,
        100,
        desc,
      );
      zsetEntries.set(reset ? page.entries : [...zsetEntries(), ...page.entries]);
      zsetHasMore.set(page.hasMore);
    });

  return (
    <View class="flex-1 gap-2">
      <If when={error()}>
        {(msg) => <ErrorBanner message={msg()} variant="box" />}
      </If>

      {/* HASH */}
      <If when={keyType() === "hash"}>
        <View class="flex-1 gap-2">
          <View class="flex-row items-center gap-2">
            <SearchInput
              value={hashFilter()}
              onChange={(v) => hashFilter.set(v)}
              onSubmit={() => void loadHash(true)}
              placeholder={t("redis.filter_pattern")}
              class="flex-1"
            />
            <Button variant="outline" size="xs" label={t("common.search")} onPress={() => void loadHash(true)} />
            <Badge label={`${hashEntries().length} / ${props.detail.length}`} tone="neutral" />
          </View>

          <If when={!props.readOnly}>
            <View class="flex-row items-center gap-2 rounded-[8px] border border-border bg-surface-subtle p-2">
              <TextInput
                value={newHashField()}
                onChange={(v) => newHashField.set(v)}
                placeholder={t("redis.field")}
                monospace
                size="xs"
                class="w-44"
              />
              <TextInput
                value={newHashValue()}
                onChange={(v) => newHashValue.set(v)}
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
                label={t("redis.set_field")}
                onPress={() => {
                  const f = newHashField().trim();
                  if (!f) return;
                  void runOp(async () => {
                    await nativeApi.redisHashSet(props.connectionId, props.db, keyName(), f, newHashValue());
                    newHashField.set("");
                    newHashValue.set("");
                    props.onMutated();
                  });
                }}
              />
            </View>
          </If>

          <Scroll class="flex-1 rounded-[8px] border border-border bg-card">
            {hashEntries().map((entry) => (
              <View class="flex-row items-center gap-2 border-b border-hairline px-3 py-1.5 hover:bg-accent/40">
                <Text class="w-48 shrink-0 truncate font-mono text-xs font-medium text-foreground">
                  {entry.field}
                </Text>
                <Text class="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                  {entry.value}
                </Text>
                <If when={!props.readOnly}>
                  <View class="flex-row items-center gap-1">
                    <IconButton
                      icon="edit"
                      size="xs"
                      accessibilityLabel={t("common.edit")}
                      onPress={() => {
                        newHashField.set(entry.field);
                        newHashValue.set(entry.value);
                      }}
                    />
                    <IconButton
                      icon="trash"
                      size="xs"
                      accessibilityLabel={t("common.delete")}
                      onPress={() =>
                        void runOp(async () => {
                          await nativeApi.redisHashDel(props.connectionId, props.db, keyName(), [entry.field]);
                          props.onMutated();
                        })
                      }
                    />
                  </View>
                </If>
              </View>
            ))}
            <If when={!hashFinished()}>
              <View class="items-center p-2">
                <Button variant="outline" size="xs" busy={busy()} label={t("redis.load_more")} onPress={() => void loadHash(false)} />
              </View>
            </If>
          </Scroll>
        </View>
      </If>

      {/* LIST */}
      <If when={keyType() === "list"}>
        <View class="flex-1 gap-2">
          <If when={!props.readOnly}>
            <View class="flex-row items-center gap-2 rounded-[8px] border border-border bg-surface-subtle p-2">
              <TextInput
                value={newListValue()}
                onChange={(v) => newListValue.set(v)}
                placeholder={t("redis.value")}
                monospace
                size="xs"
                class="flex-1"
              />
              <Button
                variant="outline"
                size="xs"
                label="LPUSH"
                busy={busy()}
                onPress={() =>
                  void runOp(async () => {
                    await nativeApi.redisListPush(props.connectionId, props.db, keyName(), newListValue(), true);
                    newListValue.set("");
                    props.onMutated();
                  })
                }
              />
              <Button
                variant="primary"
                size="xs"
                label="RPUSH"
                busy={busy()}
                onPress={() =>
                  void runOp(async () => {
                    await nativeApi.redisListPush(props.connectionId, props.db, keyName(), newListValue(), false);
                    newListValue.set("");
                    props.onMutated();
                  })
                }
              />
            </View>
          </If>

          <Scroll class="flex-1 rounded-[8px] border border-border bg-card">
            {listItems().map((item) => (
              <View class="flex-row items-center gap-2 border-b border-hairline px-3 py-1.5 hover:bg-accent/40">
                <Badge label={`#${item.index}`} tone="neutral" />
                <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                  {item.value}
                </Text>
                <If when={!props.readOnly}>
                  <IconButton
                    icon="trash"
                    size="xs"
                    accessibilityLabel={t("common.delete")}
                    onPress={() =>
                      void runOp(async () => {
                        await nativeApi.redisListRem(props.connectionId, props.db, keyName(), item.value, 1);
                        props.onMutated();
                      })
                    }
                  />
                </If>
              </View>
            ))}
            <If when={listHasMore()}>
              <View class="items-center p-2">
                <Button variant="outline" size="xs" busy={busy()} label={t("redis.load_more")} onPress={() => void loadMoreList()} />
              </View>
            </If>
          </Scroll>
        </View>
      </If>

      {/* SET */}
      <If when={keyType() === "set"}>
        <View class="flex-1 gap-2">
          <View class="flex-row items-center gap-2">
            <SearchInput
              value={setFilter()}
              onChange={(v) => setFilter.set(v)}
              onSubmit={() => void loadSet(true)}
              placeholder={t("redis.filter_pattern")}
              class="flex-1"
            />
            <Button variant="outline" size="xs" label={t("common.search")} onPress={() => void loadSet(true)} />
            <Badge label={`${setMembers().length} / ${props.detail.length}`} tone="neutral" />
          </View>
          <If when={!props.readOnly}>
            <View class="flex-row items-center gap-2 rounded-[8px] border border-border bg-surface-subtle p-2">
              <TextInput
                value={newSetMember()}
                onChange={(v) => newSetMember.set(v)}
                placeholder={t("redis.member")}
                monospace
                size="xs"
                class="flex-1"
              />
              <Button
                variant="primary"
                size="xs"
                icon="plus"
                busy={busy()}
                label="SADD"
                onPress={() => {
                  const m = newSetMember();
                  if (!m) return;
                  void runOp(async () => {
                    await nativeApi.redisSetAdd(props.connectionId, props.db, keyName(), [m]);
                    newSetMember.set("");
                    props.onMutated();
                  });
                }}
              />
            </View>
          </If>
          <Scroll class="flex-1 rounded-[8px] border border-border bg-card">
            {setMembers().map((member) => (
              <View class="flex-row items-center gap-2 border-b border-hairline px-3 py-1.5 hover:bg-accent/40">
                <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{member}</Text>
                <If when={!props.readOnly}>
                  <IconButton
                    icon="trash"
                    size="xs"
                    accessibilityLabel={t("common.delete")}
                    onPress={() =>
                      void runOp(async () => {
                        await nativeApi.redisSetRem(props.connectionId, props.db, keyName(), [member]);
                        props.onMutated();
                      })
                    }
                  />
                </If>
              </View>
            ))}
            <If when={!setFinished()}>
              <View class="items-center p-2">
                <Button variant="outline" size="xs" busy={busy()} label={t("redis.load_more")} onPress={() => void loadSet(false)} />
              </View>
            </If>
          </Scroll>
        </View>
      </If>

      {/* ZSET */}
      <If when={keyType() === "zset"}>
        <View class="flex-1 gap-2">
          <View class="flex-row items-center justify-between gap-2">
            <Button
              variant="outline"
              size="xs"
              icon={zsetDesc() ? "arrow-down" : "arrow-up"}
              label={zsetDesc() ? t("redis.sort_score_desc") : t("redis.sort_score_asc")}
              onPress={() => {
                const next = !zsetDesc();
                zsetDesc.set(next);
                void loadZSet(true, next);
              }}
            />
            <Badge label={`${zsetEntries().length} / ${props.detail.length}`} tone="neutral" />
          </View>
          <If when={!props.readOnly}>
            <View class="flex-row items-center gap-2 rounded-[8px] border border-border bg-surface-subtle p-2">
              <TextInput
                value={newZSetScore()}
                onChange={(v) => newZSetScore.set(v)}
                placeholder={t("redis.score")}
                monospace
                size="xs"
                class="w-28"
              />
              <TextInput
                value={newZSetMember()}
                onChange={(v) => newZSetMember.set(v)}
                placeholder={t("redis.member")}
                monospace
                size="xs"
                class="flex-1"
              />
              <Button
                variant="primary"
                size="xs"
                icon="plus"
                busy={busy()}
                label="ZADD"
                onPress={() => {
                  const m = newZSetMember();
                  const score = Number(newZSetScore());
                  if (!m || !Number.isFinite(score)) return;
                  void runOp(async () => {
                    await nativeApi.redisZSetAdd(props.connectionId, props.db, keyName(), m, score);
                    newZSetMember.set("");
                    props.onMutated();
                  });
                }}
              />
            </View>
          </If>
          <Scroll class="flex-1 rounded-[8px] border border-border bg-card">
            {zsetEntries().map((entry) => (
              <View class="flex-row items-center gap-2 border-b border-hairline px-3 py-1.5 hover:bg-accent/40">
                <Badge label={String(entry.score)} tone="pk" />
                <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{entry.member}</Text>
                <If when={!props.readOnly}>
                  <View class="flex-row items-center gap-1">
                    <IconButton
                      icon="edit"
                      size="xs"
                      accessibilityLabel={t("common.edit")}
                      onPress={() => {
                        newZSetMember.set(entry.member);
                        newZSetScore.set(String(entry.score));
                      }}
                    />
                    <IconButton
                      icon="trash"
                      size="xs"
                      accessibilityLabel={t("common.delete")}
                      onPress={() =>
                        void runOp(async () => {
                          await nativeApi.redisZSetRem(props.connectionId, props.db, keyName(), [entry.member]);
                          props.onMutated();
                        })
                      }
                    />
                  </View>
                </If>
              </View>
            ))}
            <If when={zsetHasMore()}>
              <View class="items-center p-2">
                <Button variant="outline" size="xs" busy={busy()} label={t("redis.load_more")} onPress={() => void loadZSet(false)} />
              </View>
            </If>
          </Scroll>
        </View>
      </If>

      {/* STREAM */}
      <If when={keyType() === "stream" ? props.detail.streamPage : null}>
        {(streamPage) => (
          <RedisStreamEditor
            connectionId={props.connectionId}
            db={props.db}
            keyName={keyName()}
            initialPage={streamPage()}
            readOnly={props.readOnly}
            onMutated={props.onMutated}
          />
        )}
      </If>
    </View>
  );
}
