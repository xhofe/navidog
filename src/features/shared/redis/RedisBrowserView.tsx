import { cleanup, Clipboard, computed, effect, signal, Text, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Field,
  IconButton,
  ModalDialog,
  RefreshButton,
  ResizablePanel,
  ResizablePanelGroup,
  SearchInput,
  Select,
  Spinner,
  TextInput,
} from "../../../components";
import { createDebouncedSearch } from "../../../lib/debounce";
import {
  nativeApi,
  type RedisKeyDetail,
  type RedisKeyEntry,
} from "../../../lib/native";
import {
  getConnectionById,
  openRedisConsoleTab,
  openRedisInfoTab,
  openRedisMonitorTab,
  openRedisPubSubTab,
  redisDbInvalidation,
  redisDbsByConn,
  refreshDatabases,
} from "../../../stores/connections";
import { RedisCollectionEditor } from "./RedisCollectionEditor";
import { RedisKeyListPane } from "./RedisKeyListPane";
import { RedisNewKeyDialog } from "./RedisNewKeyDialog";
import { RedisStringEditor } from "./RedisStringEditor";
import {
  buildKeyPrefixTree,
  buildScanMatchPattern,
  collectFolderIds,
  escapeRedisGlob,
  filterAndSortKeys,
  formatBytes,
  formatTtl,
  liveRemainingTtl,
  typeBadgeTone,
  type RedisKeySort,
  type RedisKeyTreeMeta,
  type RedisQueryMode,
  type RedisTtlFilter,
} from "./redisUtils";

export interface RedisBrowserViewProps {
  connectionId: string;
  initialDb?: number;
}

const TYPE_FILTERS = ["all", "string", "hash", "list", "set", "zset", "stream"] as const;

/** Split-pane Redis Key Browser with prefix tree / flat list, SCAN pagination, and 6-type editors. */
export function RedisBrowserView(props: RedisBrowserViewProps) {
  const activeDb = signal(props.initialDb ?? 0);
  const {
    value: keyword,
    debounced: debouncedKeyword,
    set: setKeywordDebounced,
  } = createDebouncedSearch(100);
  const queryMode = signal<RedisQueryMode>("contains");
  const typeFilter = signal<string>("all");
  const ttlFilter = signal<RedisTtlFilter>("all");
  const keySort = signal<RedisKeySort>("name-asc");
  const viewMode = signal<"tree" | "flat">("tree");
  const keys = signal<RedisKeyEntry[]>([]);
  const keysFetchedAtMs = signal(Date.now());
  const detailFetchedAtMs = signal(Date.now());
  const nowMs = signal(Date.now());
  const cursor = signal("0");
  const finished = signal(true);
  const dbSize = signal<number | null>(null);
  const scanning = signal(false);
  const scanError = signal<string | null>(null);
  let lastScannedKeyword = "";

  // Zedis-style zero-RPC live TTL countdown: ticks once per second only while any visible key has TTL > 0.
  const ttlTickHandle = setInterval(() => {
    const hasExpiringKey =
      untracked(() => keys()).some((k) => k.ttl > 0) ||
      (untracked(() => keyDetail())?.ttl ?? -1) > 0;
    if (hasExpiringKey) {
      nowMs.set(Date.now());
    }
  }, 1000);
  cleanup(() => clearInterval(ttlTickHandle));

  const selectedKey = signal<string | null>(null);
  const keyDetail = signal<RedisKeyDetail | null>(null);
  const detailLoading = signal(false);
  const detailError = signal<string | null>(null);
  const checkedKeys = signal<Record<string, boolean>>({});
  const treeExpanded = signal<string[]>([]);

  const newKeyOpen = signal(false);
  const newKeyPrefix = signal("");
  const ttlDraft = signal("");
  const renameOpen = signal(false);
  const renameTargetKey = signal<string | null>(null);
  const renameDraft = signal("");
  const deleteConfirmKeys = signal<string[] | null>(null);
  const mutating = signal(false);

  const conn = computed(() => getConnectionById(props.connectionId));
  const readOnly = computed(() => Boolean(conn()?.readOnly));
  const keySeparator = computed(() => conn()?.redis?.keySeparator || ":");
  const dbs = computed(() => redisDbsByConn()[props.connectionId] ?? []);
  const checkedList = computed(() =>
    Object.entries(checkedKeys())
      .filter(([, v]) => v)
      .map(([k]) => k),
  );

  const filteredResult = computed(() =>
    filterAndSortKeys(keys(), {
      keyword: debouncedKeyword(),
      mode: queryMode(),
      ttlFilter: ttlFilter(),
      sort: keySort(),
    }),
  );
  const visibleKeys = computed(() => filteredResult().items);
  const regexError = computed(() => filteredResult().regexError);

  const searchPlaceholder = computed(() => {
    switch (queryMode()) {
      case "prefix":
        return t("redis.placeholder_prefix");
      case "exact":
        return t("redis.placeholder_exact");
      case "regex":
        return t("redis.placeholder_regex");
      default:
        return t("redis.placeholder_contains");
    }
  });

  // Sync db only when parent prop changes (untracked read of activeDb prevents reverting local DB selection).
  let lastInitialDb = props.initialDb ?? 0;
  effect(() => {
    const nextDb = props.initialDb ?? 0;
    if (nextDb === lastInitialDb) return;
    lastInitialDb = nextDb;
    if (nextDb !== untracked(() => activeDb())) {
      activeDb.set(nextDb);
    }
  });

  const runScan = async (reset: boolean) => {
    scanning.set(true);
    scanError.set(null);
    const kw = keyword().trim();
    const mode = queryMode();
    try {
      // Exact mode: instant O(1) direct lookup without scanning the whole keyspace.
      if (reset && mode === "exact" && kw) {
        lastScannedKeyword = kw;
        try {
          const detail = await nativeApi.redisGetKeyDetail(props.connectionId, activeDb(), kw);
          const tf = typeFilter();
          if (tf !== "all" && detail.keyType.toLowerCase() !== tf) {
            keys.set([]);
            selectedKey.set(null);
            keyDetail.set(null);
          } else {
            const now = Date.now();
            keysFetchedAtMs.set(now);
            detailFetchedAtMs.set(now);
            nowMs.set(now);
            keys.set([{ key: detail.key, keyType: detail.keyType, ttl: detail.ttl }]);
            selectedKey.set(detail.key);
            keyDetail.set(detail);
            ttlDraft.set(String(detail.ttl));
            detailError.set(null);
          }
          cursor.set("0");
          finished.set(true);
          checkedKeys.set({});
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/not exist|not found|none/i.test(msg)) {
            keys.set([]);
            selectedKey.set(null);
            keyDetail.set(null);
            cursor.set("0");
            finished.set(true);
          } else {
            scanError.set(msg);
          }
        }
        return;
      }

      const matchPattern = buildScanMatchPattern(kw, mode);
      if (reset) lastScannedKeyword = kw;
      const page = await nativeApi.redisScanKeys(
        props.connectionId,
        activeDb(),
        reset ? "0" : cursor(),
        matchPattern,
        typeFilter() === "all" ? null : typeFilter(),
        200,
      );
      const now = Date.now();
      if (reset) {
        keysFetchedAtMs.set(now);
      }
      nowMs.set(now);
      keys.set(reset ? page.keys : [...keys(), ...page.keys]);
      cursor.set(page.cursor);
      finished.set(page.finished);
      if (page.dbSize !== null && page.dbSize !== undefined) {
        dbSize.set(page.dbSize);
      }
      if (reset) {
        checkedKeys.set({});
        // Auto-expand matching folders when filtering with a non-empty keyword
        // so search hits are never hidden inside collapsed namespaces.
        if (kw && kw !== "*") {
          const tmpMeta = new Map<string, RedisKeyTreeMeta>();
          const items = buildKeyPrefixTree(page.keys, keySeparator(), tmpMeta);
          treeExpanded.set(collectFolderIds(items));
        }
      }
    } catch (err) {
      scanError.set(err instanceof Error ? err.message : String(err));
    } finally {
      scanning.set(false);
    }
  };

  const handleKeywordChange = (next: string) => {
    setKeywordDebounced(next);
    // Clearing a previously filtered search immediately restores the full keyspace.
    if (next.trim() === "" && lastScannedKeyword !== "") {
      void runScan(true);
    }
  };

  let detailReqSeq = 0;
  const loadDetail = async (key: string) => {
    const reqSeq = ++detailReqSeq;
    const reqConn = props.connectionId;
    const reqDb = activeDb();
    selectedKey.set(key);
    detailLoading.set(true);
    detailError.set(null);
    const isCurrent = () =>
      reqSeq === detailReqSeq &&
      props.connectionId === reqConn &&
      activeDb() === reqDb;
    try {
      const detail = await nativeApi.redisGetKeyDetail(reqConn, reqDb, key);
      if (!isCurrent()) return;
      const now = Date.now();
      detailFetchedAtMs.set(now);
      nowMs.set(now);
      keyDetail.set(detail);
      ttlDraft.set(String(detail.ttl));
      // Keep the left key list's TTL/type in sync with the freshly fetched key detail.
      keys.update((list) =>
        list.map((e) =>
          e.key === detail.key ? { ...e, ttl: detail.ttl, keyType: detail.keyType } : e,
        ),
      );
      keysFetchedAtMs.set(now);
    } catch (err) {
      if (!isCurrent()) return;
      detailError.set(err instanceof Error ? err.message : String(err));
      keyDetail.set(null);
    } finally {
      if (isCurrent()) {
        detailLoading.set(false);
      }
    }
  };

  // Trigger fresh scan when connectionId, activeDb, or typeFilter changes.
  let lastScope = "";
  effect(() => {
    const scope = `${props.connectionId}:${activeDb()}:${typeFilter()}`;
    if (scope === lastScope) return;
    lastScope = scope;
    detailReqSeq += 1;
    selectedKey.set(null);
    keyDetail.set(null);
    detailLoading.set(false);
    void runScan(true);
  });

  // Reload open browser when its DB is flushed externally (e.g. from Navigator context menu).
  let lastInvalidationSeq = 0;
  effect(() => {
    const inv = redisDbInvalidation();
    if (!inv || inv.seq === lastInvalidationSeq) return;
    if (inv.connectionId === props.connectionId && inv.db === untracked(() => activeDb())) {
      lastInvalidationSeq = inv.seq;
      detailReqSeq += 1;
      selectedKey.set(null);
      keyDetail.set(null);
      detailLoading.set(false);
      void runScan(true);
    }
  });

  // Auto-expand matching folders when narrowing keys locally by keyword or TTL.
  let lastExpandedFilter = "";
  effect(() => {
    const kw = debouncedKeyword().trim();
    const mode = queryMode();
    const ttl = ttlFilter();
    const filterKey = `${kw}|${mode}|${ttl}`;
    if (filterKey === lastExpandedFilter) return;
    lastExpandedFilter = filterKey;
    if (!kw && ttl === "all") return;
    const items = visibleKeys();
    if (items.length === 0) return;
    const tmpMeta = new Map<string, RedisKeyTreeMeta>();
    const tree = buildKeyPrefixTree(items, keySeparator(), tmpMeta);
    treeExpanded.set(collectFolderIds(tree));
  });

  const handleSaveTtl = async () => {
    const k = selectedKey();
    if (!k || readOnly()) return;
    const secs = Number.parseInt(ttlDraft().trim(), 10);
    if (!Number.isFinite(secs)) return;
    mutating.set(true);
    try {
      await nativeApi.redisSetTtl(props.connectionId, activeDb(), k, secs);
      const now = Date.now();
      keysFetchedAtMs.set(now);
      nowMs.set(now);
      keys.update((list) =>
        list.map((e) => (e.key === k ? { ...e, ttl: secs >= 0 ? secs : -1 } : e)),
      );
      await loadDetail(k);
    } catch (err) {
      detailError.set(err instanceof Error ? err.message : String(err));
    } finally {
      mutating.set(false);
    }
  };

  const handlePersistKey = async (key: string) => {
    if (readOnly()) return;
    mutating.set(true);
    try {
      await nativeApi.redisSetTtl(props.connectionId, activeDb(), key, -1);
      const now = Date.now();
      keysFetchedAtMs.set(now);
      nowMs.set(now);
      keys.update((list) => list.map((e) => (e.key === key ? { ...e, ttl: -1 } : e)));
      if (selectedKey() === key) {
        await loadDetail(key);
      }
    } catch (err) {
      detailError.set(err instanceof Error ? err.message : String(err));
    } finally {
      mutating.set(false);
    }
  };

  const handleRename = async () => {
    const oldKey = renameTargetKey() ?? selectedKey();
    const nextKey = renameDraft().trim();
    if (!oldKey || !nextKey || oldKey === nextKey) {
      renameOpen.set(false);
      renameTargetKey.set(null);
      return;
    }
    mutating.set(true);
    try {
      await nativeApi.redisRenameKey(props.connectionId, activeDb(), oldKey, nextKey);
      renameOpen.set(false);
      renameTargetKey.set(null);
      await runScan(true);
      await loadDetail(nextKey);
    } catch (err) {
      detailError.set(err instanceof Error ? err.message : String(err));
    } finally {
      mutating.set(false);
    }
  };

  const handleConfirmDelete = async () => {
    const targets = deleteConfirmKeys();
    if (!targets || targets.length === 0) return;
    mutating.set(true);
    try {
      await nativeApi.redisDeleteKeys(props.connectionId, activeDb(), targets);
      if (selectedKey() && targets.includes(selectedKey()!)) {
        selectedKey.set(null);
        keyDetail.set(null);
      }
      deleteConfirmKeys.set(null);
      await runScan(true);
      void refreshDatabases(props.connectionId);
    } catch (err) {
      scanError.set(err instanceof Error ? err.message : String(err));
    } finally {
      mutating.set(false);
    }
  };

  return (
    <View testID="redis-browser" class="flex-1 bg-background">
      {/* Top toolbar */}
      <View class="flex-row flex-wrap items-center justify-between gap-2 border-b border-hairline bg-surface-subtle px-3 py-2">
        <View class="flex-row flex-wrap items-center gap-2">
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
          <View class="w-28">
            <Select
              accessibilityLabel={t("redis.query_mode")}
              value={queryMode()}
              onChange={(v) => {
                const next = (v ?? "contains") as RedisQueryMode;
                queryMode.set(next);
                if (keyword().trim()) {
                  void runScan(true);
                }
              }}
              options={[
                { value: "contains", label: t("redis.mode_contains") },
                { value: "prefix", label: t("redis.mode_prefix") },
                { value: "exact", label: t("redis.mode_exact") },
                { value: "regex", label: t("redis.mode_regex") },
              ]}
            />
          </View>
          <SearchInput
            value={keyword()}
            onChange={handleKeywordChange}
            onSubmit={() => void runScan(true)}
            placeholder={searchPlaceholder()}
            class="w-56"
          />
          <RefreshButton
            loading={scanning()}
            accessibilityLabel={t("common.refresh")}
            onPress={() => {
              void runScan(true);
              void refreshDatabases(props.connectionId);
            }}
          />
          <If when={!readOnly()}>
            <Button
              variant="primary"
              size="xs"
              icon="plus"
              label={t("redis.new_key")}
              onPress={() => {
                newKeyPrefix.set("");
                newKeyOpen.set(true);
              }}
            />
          </If>
          <If when={readOnly()}>
            <Badge label={t("redis.read_only_badge")} tone="warning" />
          </If>
        </View>

        <View class="flex-row items-center gap-1">
          <Button
            variant="ghost"
            size="xs"
            icon="terminal"
            label={t("redis.console")}
            onPress={() => openRedisConsoleTab(props.connectionId, activeDb())}
          />
          <Button
            variant="ghost"
            size="xs"
            icon="info"
            label={t("redis.server_info")}
            onPress={() => openRedisInfoTab(props.connectionId)}
          />
          <Button
            variant="ghost"
            size="xs"
            icon="globe"
            label={t("redis.pubsub")}
            onPress={() => openRedisPubSubTab(props.connectionId)}
          />
          <Button
            variant="ghost"
            size="xs"
            icon="eye"
            label={t("redis.monitor")}
            onPress={() => openRedisMonitorTab(props.connectionId)}
          />
        </View>
      </View>

      {/* Type filter bar + Tree/Flat toggle */}
      <View class="flex-row items-center justify-between gap-2 border-b border-hairline px-3 py-1.5">
        <View class="flex-row flex-wrap items-center gap-1">
          {TYPE_FILTERS.map((tf) => (
            <Button
              variant={typeFilter() === tf ? "secondary" : "ghost"}
              size="xs"
              label={tf === "all" ? t("common.all") : tf.toUpperCase()}
              onPress={() => typeFilter.set(tf)}
            />
          ))}
        </View>
        <View class="flex-row items-center gap-2">
          <If when={checkedList().length > 0 && !readOnly()}>
            <Button
              variant="danger"
              size="xs"
              icon="trash"
              label={t("redis.delete_selected", { count: checkedList().length })}
              onPress={() => deleteConfirmKeys.set(checkedList())}
            />
          </If>
          <View class="w-28">
            <Select
              accessibilityLabel={t("redis.ttl_filter")}
              value={ttlFilter()}
              onChange={(v) => ttlFilter.set((v ?? "all") as RedisTtlFilter)}
              options={[
                { value: "all", label: t("redis.ttl_all") },
                { value: "expiring", label: t("redis.ttl_expiring") },
                { value: "persistent", label: t("redis.ttl_persistent") },
                { value: "under5m", label: t("redis.ttl_under_5m") },
                { value: "under1h", label: t("redis.ttl_under_1h") },
              ]}
            />
          </View>
          <View class="w-28">
            <Select
              accessibilityLabel={t("redis.sort_keys")}
              value={keySort()}
              onChange={(v) => keySort.set((v ?? "name-asc") as RedisKeySort)}
              options={[
                { value: "name-asc", label: t("redis.sort_name_asc") },
                { value: "name-desc", label: t("redis.sort_name_desc") },
                { value: "ttl-asc", label: t("redis.sort_ttl_asc") },
              ]}
            />
          </View>
          <Badge
            label={
              visibleKeys().length !== keys().length
                ? `${visibleKeys().length} / ${keys().length}`
                : dbSize() !== null
                  ? `${keys().length} / ${dbSize()}`
                  : `${keys().length}`
            }
            tone="neutral"
          />
          <IconButton
            icon={viewMode() === "tree" ? "list" : "layers"}
            size="xs"
            accessibilityLabel={t("redis.toggle_tree_flat")}
            tooltip={viewMode() === "tree" ? t("redis.flat_view") : t("redis.tree_view")}
            onPress={() => viewMode.set(viewMode() === "tree" ? "flat" : "tree")}
          />
        </View>
      </View>

      <If when={scanError() || regexError()}>
        {(msg) => (
          <View class="px-3 pt-2">
            <ErrorBanner message={msg()} variant="box" />
          </View>
        )}
      </If>

      {/* Split Key List + Value Editor */}
      <ResizablePanelGroup axis="horizontal" class="min-h-0 flex-1">
        <ResizablePanel size={300} minSize={200}>
          <RedisKeyListPane
            keys={visibleKeys()}
            keysFetchedAtMs={keysFetchedAtMs()}
            nowMs={nowMs()}
            viewMode={viewMode()}
            keySeparator={keySeparator()}
            selectedKey={selectedKey()}
            checkedKeys={checkedKeys()}
            treeExpanded={treeExpanded()}
            readOnly={readOnly()}
            scanning={scanning()}
            finished={finished()}
            onSelectKey={(key) => void loadDetail(key)}
            onRefreshKey={(key) => void loadDetail(key)}
            onRenameKey={(key) => {
              renameTargetKey.set(key);
              renameDraft.set(key);
              renameOpen.set(true);
            }}
            onPersistKey={(key) => void handlePersistKey(key)}
            onDeleteKeys={(targets) => deleteConfirmKeys.set(targets)}
            onFilterPrefix={(rawPrefix) => {
              queryMode.set("prefix");
              setKeywordDebounced(escapeRedisGlob(rawPrefix));
              void runScan(true);
            }}
            onNewKeyWithPrefix={(prefix) => {
              newKeyPrefix.set(prefix);
              newKeyOpen.set(true);
            }}
            onRefreshScan={() => {
              void runScan(true);
              void refreshDatabases(props.connectionId);
            }}
            onToggleViewMode={() => viewMode.set(viewMode() === "tree" ? "flat" : "tree")}
            onToggleChecked={(key, checked) =>
              checkedKeys.update((m) => ({ ...m, [key]: checked }))
            }
            onTreeExpandedChange={(next) => treeExpanded.set(next)}
            onLoadMore={() => void runScan(false)}
          />
        </ResizablePanel>

        <ResizablePanel minSize={300} class="flex-1">
          <View class="flex-1 p-3">
            <If when={detailLoading()}>
              <View class="flex-1 items-center justify-center gap-2">
                <Spinner size={18} />
                <Text class="text-xs text-muted-foreground">{t("app.loading")}</Text>
              </View>
            </If>

            <If when={!detailLoading() ? detailError() : null}>
              {(msg) => <ErrorBanner message={msg()} variant="box" />}
            </If>

            <If when={!detailLoading() && !keyDetail() && !detailError()}>
              <EmptyState
                showMark
                title={t("redis.select_key_title")}
                description={t("redis.select_key_desc")}
              />
            </If>

            <If when={!detailLoading() ? keyDetail() : null}>
              {(detail) => (
                <View class="flex-1 gap-3">
                  {/* Key metadata header */}
                  <View class="flex-row flex-wrap items-center justify-between gap-2 rounded-[9px] border border-border bg-surface-subtle px-3 py-2">
                    <View class="min-w-0 flex-1 flex-row items-center gap-2">
                      <Badge
                        label={detail().keyType.toUpperCase()}
                        tone={typeBadgeTone(detail().keyType)}
                      />
                      <Text class="min-w-0 flex-1 truncate font-mono text-[13px] font-semibold text-foreground">
                        {detail().key}
                      </Text>
                      <If when={detail().encoding}>
                        {(enc) => <Badge label={enc()} tone="neutral" />}
                      </If>
                      <If when={detail().memoryBytes !== null && detail().memoryBytes !== undefined}>
                        <Badge label={formatBytes(detail().memoryBytes)} tone="neutral" />
                      </If>
                    </View>

                    <View class="flex-row items-center gap-1.5">
                      <Badge
                        label={`TTL ${formatTtl(liveRemainingTtl(detail().ttl, detailFetchedAtMs(), nowMs()))}`}
                        tone={
                          detail().ttl < 0
                            ? "neutral"
                            : liveRemainingTtl(detail().ttl, detailFetchedAtMs(), nowMs()) === 0
                              ? "danger"
                              : liveRemainingTtl(detail().ttl, detailFetchedAtMs(), nowMs()) <= 60
                                ? "warning"
                                : "primary"
                        }
                      />
                      <TextInput
                        value={ttlDraft()}
                        onChange={(v) => ttlDraft.set(v)}
                        size="xs"
                        monospace
                        disabled={readOnly()}
                        class="w-20"
                      />
                      <If when={!readOnly()}>
                        <>
                          <Button
                            variant="outline"
                            size="xs"
                            busy={mutating()}
                            label={t("redis.apply_ttl")}
                            onPress={() => void handleSaveTtl()}
                          />
                          <IconButton
                            icon="edit"
                            size="xs"
                            accessibilityLabel={t("common.rename")}
                            tooltip={t("common.rename")}
                            onPress={() => {
                              renameTargetKey.set(detail().key);
                              renameDraft.set(detail().key);
                              renameOpen.set(true);
                            }}
                          />
                        </>
                      </If>
                      <IconButton
                        icon="copy"
                        size="xs"
                        accessibilityLabel={t("ctx.copy_name")}
                        tooltip={t("ctx.copy_name")}
                        onPress={() => void Clipboard.writeText(detail().key)}
                      />
                      <IconButton
                        icon="refresh"
                        size="xs"
                        accessibilityLabel={t("common.refresh")}
                        tooltip={t("common.refresh")}
                        onPress={() => void loadDetail(detail().key)}
                      />
                      <If when={!readOnly()}>
                        <IconButton
                          icon="trash"
                          size="xs"
                          accessibilityLabel={t("common.delete")}
                          tooltip={t("common.delete")}
                          onPress={() => deleteConfirmKeys.set([detail().key])}
                        />
                      </If>
                    </View>
                  </View>

                  {/* Type-specific editor */}
                  <If when={detail().stringValue}>
                    {(payload) => (
                      <RedisStringEditor
                        connectionId={props.connectionId}
                        db={activeDb()}
                        keyName={detail().key}
                        payload={payload()}
                        readOnly={readOnly()}
                        onSaved={() => void loadDetail(detail().key)}
                      />
                    )}
                  </If>

                  <If
                    when={
                      !detail().stringValue &&
                      !detail().unsupportedNotice
                    }
                  >
                    <RedisCollectionEditor
                      connectionId={props.connectionId}
                      db={activeDb()}
                      detail={detail()}
                      readOnly={readOnly()}
                      onMutated={() => void loadDetail(detail().key)}
                    />
                  </If>

                  <If when={detail().unsupportedNotice}>
                    {(notice) => (
                      <EmptyState
                        title={detail().keyType}
                        description={notice()}
                        action={
                          <Button
                            variant="outline"
                            size="sm"
                            icon="terminal"
                            label={t("redis.open_console")}
                            onPress={() => openRedisConsoleTab(props.connectionId, activeDb())}
                          />
                        }
                      />
                    )}
                  </If>
                </View>
              )}
            </If>
          </View>
        </ResizablePanel>
      </ResizablePanelGroup>

      <RedisNewKeyDialog
        open={newKeyOpen()}
        connectionId={props.connectionId}
        db={activeDb()}
        initialPrefix={newKeyPrefix()}
        onClose={() => newKeyOpen.set(false)}
        onCreated={(k) => {
          void runScan(true).then(() => loadDetail(k));
          void refreshDatabases(props.connectionId);
        }}
      />

      <ModalDialog
        open={renameOpen()}
        onClose={() => renameOpen.set(false)}
        title={t("redis.rename_key")}
        size="sm"
        footer={
          <View class="flex-1 flex-row justify-end gap-2">
            <Button variant="outline" size="sm" label={t("common.cancel")} onPress={() => renameOpen.set(false)} />
            <Button variant="primary" size="sm" busy={mutating()} label={t("common.save")} onPress={() => void handleRename()} />
          </View>
        }
      >
        <Field
          label={t("redis.new_key_name")}
          value={renameDraft()}
          onChange={(v) => renameDraft.set(v)}
          monospace
        />
      </ModalDialog>

      <ConfirmDialog
        open={Boolean(deleteConfirmKeys())}
        onClose={() => deleteConfirmKeys.set(null)}
        title={t("redis.confirm_delete_title")}
        body={t("redis.confirm_delete_body", {
          count: deleteConfirmKeys()?.length ?? 0,
        })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        busy={mutating()}
        onConfirm={() => void handleConfirmDelete()}
      />
    </View>
  );
}
