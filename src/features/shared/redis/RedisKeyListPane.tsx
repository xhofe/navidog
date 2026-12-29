import { Clipboard, computed, Scroll, Text, View } from "nsh";
import type { TreeEntry } from "nsh/base";
import { t } from "nsh/i18n";
import {
  AppTooltip,
  Badge,
  Button,
  Checkbox,
  EmptyState,
  Icon,
  IconButton,
  NavTree,
} from "../../../components";
import { showContextMenu } from "../../../lib/contextMenu";
import type { RedisKeyEntry } from "../../../lib/native";
import {
  buildKeyPrefixTree,
  collectFolderIds,
  formatTtl,
  liveRemainingTtl,
  shortTypeLabel,
  typeBadgeTone,
  type RedisKeyTreeMeta,
} from "./redisUtils";

export interface RedisKeyListPaneProps {
  keys: RedisKeyEntry[];
  keysFetchedAtMs: number;
  nowMs: number;
  viewMode: "tree" | "flat";
  keySeparator: string;
  selectedKey: string | null;
  checkedKeys: Record<string, boolean>;
  treeExpanded: string[];
  readOnly: boolean;
  scanning: boolean;
  finished: boolean;
  onSelectKey: (key: string) => void;
  onRefreshKey: (key: string) => void;
  onRenameKey: (key: string) => void;
  onPersistKey: (key: string) => void;
  onDeleteKeys: (keys: string[]) => void;
  onFilterPrefix: (rawPrefix: string) => void;
  onNewKeyWithPrefix: (prefix: string) => void;
  onRefreshScan: () => void;
  onToggleViewMode: () => void;
  onToggleChecked: (key: string, checked: boolean) => void;
  onTreeExpandedChange: (expanded: string[]) => void;
  onLoadMore: () => void;
}

/** Reactive folder glyph that flips between closed muted folder and tinted open folder. */
function RedisFolderGlyph(props: { nodeId: string; getExpanded: () => string[] }) {
  const isOpen = () => props.getExpanded().includes(props.nodeId);
  return (
    <Icon
      name={isOpen() ? "folder-open" : "folder"}
      size={13}
      tone={isOpen() ? "primary" : "muted-foreground"}
    />
  );
}

/** Reactive type pill that stays up to date across `NavTree` row recycling. */
function RedisLeafTypeBadge(props: {
  fullKey: string;
  getKeyMap: () => Map<string, RedisKeyEntry>;
}) {
  const keyType = () => props.getKeyMap().get(props.fullKey)?.keyType ?? "";
  return <Badge label={shortTypeLabel(keyType())} tone={typeBadgeTone(keyType())} />;
}

/** Reactive trailing TTL countdown (for keys) or key count badge (for folders). */
function RedisTreeTrailing(props: {
  nodeId: string;
  isFolder: boolean;
  fullKey?: string;
  getKeyMap: () => Map<string, RedisKeyEntry>;
  getFolderCounts: () => Map<string, number>;
  getFetchedAtMs: () => number;
  getNowMs: () => number;
}) {
  if (props.isFolder) {
    const count = () => props.getFolderCounts().get(props.nodeId) ?? 0;
    return <Badge label={String(count())} tone="neutral" />;
  }
  const remTtl = () => {
    const entry = props.fullKey ? props.getKeyMap().get(props.fullKey) : undefined;
    return liveRemainingTtl(entry?.ttl ?? -1, props.getFetchedAtMs(), props.getNowMs());
  };
  const ttlClass = () => {
    const ttl = remTtl();
    if (ttl === 0) return "text-destructive font-medium";
    if (ttl > 0 && ttl <= 60) return "text-warning";
    return "text-muted-foreground";
  };
  return (
    <Text
      class={`shrink-0 font-mono text-[10px] ${ttlClass()}`}
      style={{ fontVariant: ["tabular-nums"] }}
    >
      {formatTtl(remTtl())}
    </Text>
  );
}

/** Left pane of RedisBrowserView rendering a Zedis-style Prefix Tree or Flat List with context menus. */
export function RedisKeyListPane(props: RedisKeyListPaneProps) {
  const treeMetaMap = new Map<string, RedisKeyTreeMeta>();
  const treeItems = () => buildKeyPrefixTree(props.keys, props.keySeparator, treeMetaMap);

  // Reactive lookup maps so recycled `NavTree` rows immediately reflect refreshed TTLs, types, and counts.
  const keyEntryMap = computed(() => {
    const m = new Map<string, RedisKeyEntry>();
    for (const k of props.keys) {
      m.set(k.key, k);
    }
    return m;
  });

  const folderCountMap = computed(() => {
    const counts = new Map<string, number>();
    const sep = props.keySeparator || ":";
    for (const entry of props.keys) {
      const parts = entry.key.split(sep);
      if (parts.length <= 1) continue;
      let prefix = "";
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i] || "(empty)";
        prefix = prefix ? `${prefix}${sep}${seg}` : seg;
        const id = `dir:${prefix}`;
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    return counts;
  });

  const toggleFolder = (folderId: string) => {
    const cur = props.treeExpanded;
    if (cur.includes(folderId)) {
      props.onTreeExpandedChange(cur.filter((id) => id !== folderId));
    } else {
      props.onTreeExpandedChange([...cur, folderId]);
    }
  };

  const expandAll = () => {
    props.onTreeExpandedChange(collectFolderIds(treeItems()));
  };

  const collapseAll = () => {
    props.onTreeExpandedChange([]);
  };

  const openEmptyContextMenu = (pagePos: { x: number; y: number }) => {
    showContextMenu(
      [
        !props.readOnly
          ? {
              label: t("redis.new_key"),
              onSelect: () => props.onNewKeyWithPrefix(""),
            }
          : null,
        { label: t("common.refresh"), onSelect: props.onRefreshScan },
        props.viewMode === "tree" ? { type: "separator" as const } : null,
        props.viewMode === "tree"
          ? { label: t("redis.expand_all"), onSelect: expandAll }
          : null,
        props.viewMode === "tree"
          ? { label: t("redis.collapse_all"), onSelect: collapseAll }
          : null,
        { type: "separator" },
        {
          label: props.viewMode === "tree" ? t("redis.flat_view") : t("redis.tree_view"),
          onSelect: props.onToggleViewMode,
        },
      ],
      pagePos,
    );
  };

  const openKeyContextMenu = (entry: RedisKeyEntry, pagePos: { x: number; y: number }) => {
    const latest = keyEntryMap().get(entry.key) ?? entry;
    const hasTtl = latest.ttl >= 0;
    showContextMenu(
      [
        { label: t("common.open"), onSelect: () => props.onSelectKey(latest.key) },
        { label: t("common.refresh"), onSelect: () => props.onRefreshKey(latest.key) },
        { type: "separator" },
        {
          label: t("redis.copy_key_name"),
          onSelect: () => void Clipboard.writeText(latest.key),
        },
        !props.readOnly
          ? { label: t("redis.rename_key"), onSelect: () => props.onRenameKey(latest.key) }
          : null,
        !props.readOnly && hasTtl
          ? {
              label: t("redis.persist_ttl"),
              onSelect: () => props.onPersistKey(latest.key),
            }
          : null,
        !props.readOnly ? { type: "separator" as const } : null,
        !props.readOnly
          ? {
              label: t("common.delete"),
              destructive: true,
              onSelect: () => props.onDeleteKeys([latest.key]),
            }
          : null,
      ],
      pagePos,
    );
  };

  const openFolderContextMenu = (
    folderId: string,
    meta: RedisKeyTreeMeta,
    pagePos: { x: number; y: number },
  ) => {
    const isOpen = props.treeExpanded.includes(folderId);
    const prefix = meta.prefix ?? "";
    const sep = props.keySeparator || ":";
    const prefixWithSep = prefix ? `${prefix}${sep}` : "";
    const descendantKeys = meta.descendantKeys ?? [];
    const subtreeIds = meta.subtreeFolderIds ?? [folderId];

    showContextMenu(
      [
        {
          label: isOpen ? t("redis.collapse_folder") : t("redis.expand_folder"),
          onSelect: () => toggleFolder(folderId),
        },
        {
          label: t("redis.expand_subtree"),
          onSelect: () =>
            props.onTreeExpandedChange(
              Array.from(new Set([...props.treeExpanded, ...subtreeIds])),
            ),
        },
        {
          label: t("redis.collapse_all"),
          onSelect: collapseAll,
        },
        { type: "separator" },
        prefix
          ? {
              label: t("redis.filter_by_prefix", { prefix: `${prefixWithSep}*` }),
              onSelect: () => props.onFilterPrefix(prefixWithSep),
            }
          : null,
        !props.readOnly && prefix
          ? {
              label: t("redis.new_key_under_prefix"),
              onSelect: () => props.onNewKeyWithPrefix(prefixWithSep),
            }
          : null,
        prefix
          ? {
              label: t("redis.copy_prefix"),
              onSelect: () => void Clipboard.writeText(prefix),
            }
          : null,
        !props.readOnly && descendantKeys.length > 0 ? { type: "separator" as const } : null,
        !props.readOnly && descendantKeys.length > 0
          ? {
              label: t("redis.delete_folder_keys", { count: descendantKeys.length }),
              destructive: true,
              onSelect: () => props.onDeleteKeys(descendantKeys),
            }
          : null,
      ],
      pagePos,
    );
  };

  return (
    <View
      class="flex-1 border-r border-hairline bg-surface-subtle/40"
      onContextMenu={(e) => openEmptyContextMenu(e.pagePosition)}
    >
      {/* Compact Zedis-style tree action strip */}
      <If when={props.viewMode === "tree" && props.keys.length > 0}>
        <View class="h-7 flex-row items-center justify-between border-b border-hairline px-2.5">
          <Text class="text-[10.5px] font-medium text-muted-foreground">
            {t("redis.tree_view")}
          </Text>
          <View class="flex-row items-center gap-0.5">
            <IconButton
              icon="chevrons-up-down"
              iconSize={12}
              size="xs"
              accessibilityLabel={t("redis.expand_all")}
              tooltip={t("redis.expand_all")}
              onPress={expandAll}
            />
            <IconButton
              icon="chevrons-down-up"
              iconSize={12}
              size="xs"
              accessibilityLabel={t("redis.collapse_all")}
              tooltip={t("redis.collapse_all")}
              onPress={collapseAll}
            />
          </View>
        </View>
      </If>

      <If
        when={props.keys.length > 0}
        else={
          <EmptyState
            title={props.scanning ? t("app.loading") : t("redis.no_keys_title")}
            description={t("redis.no_keys_desc")}
          />
        }
      >
        <If
          when={props.viewMode === "tree"}
          else={
            <Scroll class="flex-1">
              {props.keys.map((entry) => {
                const isSel = () => props.selectedKey === entry.key;
                const remTtl = () =>
                  liveRemainingTtl(entry.ttl, props.keysFetchedAtMs, props.nowMs);
                const ttlCls = () => {
                  const ttl = remTtl();
                  if (ttl === 0) return "text-destructive font-medium";
                  if (ttl > 0 && ttl <= 60) return "text-warning";
                  return "text-muted-foreground";
                };
                return (
                  <View
                    class={`flex-row items-center gap-2 border-b border-hairline px-2.5 py-1.5 ${
                      isSel() ? "bg-primary/12" : "hover:bg-accent/50"
                    }`}
                    tooltip={<AppTooltip text={entry.key} mono />}
                    onContextMenu={(e) => {
                      openKeyContextMenu(entry, e.pagePosition);
                    }}
                  >
                    <If when={!props.readOnly}>
                      <Checkbox
                        checked={Boolean(props.checkedKeys[entry.key])}
                        onChange={(v) => props.onToggleChecked(entry.key, v)}
                      />
                    </If>
                    <Button
                      variant="ghost"
                      size="xs"
                      onPress={() => props.onSelectKey(entry.key)}
                      class="min-w-0 flex-1 justify-start px-1"
                    >
                      <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                        <Badge
                          label={shortTypeLabel(entry.keyType)}
                          tone={typeBadgeTone(entry.keyType)}
                        />
                        <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                          {entry.key}
                        </Text>
                        <Text
                          class={`shrink-0 font-mono text-[10px] ${ttlCls()}`}
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {formatTtl(remTtl())}
                        </Text>
                      </View>
                    </Button>
                  </View>
                );
              })}
            </Scroll>
          }
        >
          <NavTree
            items={treeItems()}
            expanded={props.treeExpanded}
            onExpandedChange={(e) => props.onTreeExpandedChange(e.expanded)}
            selected={props.selectedKey ? `key:${props.selectedKey}` : null}
            onSelectedChange={(e) => {
              const meta = treeMetaMap.get(e.selected);
              if (meta && !meta.isFolder && meta.fullKey) {
                props.onSelectKey(meta.fullKey);
              }
            }}
            accessibilityLabel={t("redis.keys_tree")}
            renderItem={(entry: TreeEntry) => {
              const meta = treeMetaMap.get(entry.id);
              const isFolder = Boolean(meta?.isFolder ?? entry.folder);
              const fullKey = meta?.fullKey ?? (entry.id.startsWith("key:") ? entry.id.slice(4) : entry.label);
              const indent = entry.depth * 14;
              const tooltipText = isFolder
                ? `${meta?.prefix ?? entry.label}${props.keySeparator || ":"}*`
                : fullKey;
              return (
                <View
                  testID={`redis-tree-${entry.id}`}
                  class="h-[27px] w-full flex-row items-center gap-1.5 px-1.5"
                  style={{ paddingLeft: indent + 6 }}
                  tooltip={<AppTooltip text={tooltipText} mono />}
                  onContextMenu={(e) => {
                    const latestMeta = treeMetaMap.get(entry.id) ?? meta;
                    if (!latestMeta) return;
                    if (latestMeta.isFolder) {
                      openFolderContextMenu(entry.id, latestMeta, e.pagePosition);
                    } else if (latestMeta.entry) {
                      openKeyContextMenu(latestMeta.entry, e.pagePosition);
                    }
                  }}
                >
                  {/* Disclosure chevron matching NavigatorTree, with smooth 90deg rotation */}
                  <If when={entry.folder}>
                    <Icon
                      name="chevron-right"
                      size={12}
                      tone="muted-foreground"
                      class="transition-transform duration-120 group-aria-expanded:rotate-90"
                    />
                  </If>
                  <If when={!entry.folder}>
                    <View class="w-3 shrink-0" />
                  </If>

                  {/* Open/closed folder icon or reactive type pill */}
                  <If
                    when={isFolder}
                    else={
                      <RedisLeafTypeBadge
                        fullKey={fullKey}
                        getKeyMap={() => keyEntryMap()}
                      />
                    }
                  >
                    <RedisFolderGlyph
                      nodeId={entry.id}
                      getExpanded={() => props.treeExpanded}
                    />
                  </If>

                  <Text
                    class={`min-w-0 flex-1 truncate font-mono text-xs ${
                      isFolder ? "font-medium text-foreground" : "text-foreground"
                    }`}
                  >
                    {entry.label}
                  </Text>

                  <RedisTreeTrailing
                    nodeId={entry.id}
                    isFolder={isFolder}
                    fullKey={fullKey}
                    getKeyMap={() => keyEntryMap()}
                    getFolderCounts={() => folderCountMap()}
                    getFetchedAtMs={() => props.keysFetchedAtMs}
                    getNowMs={() => props.nowMs}
                  />
                </View>
              );
            }}
          />
        </If>
      </If>

      <If when={!props.finished}>
        <View class="border-t border-hairline p-2">
          <Button
            variant="outline"
            size="xs"
            busy={props.scanning}
            label={t("redis.load_more_keys")}
            onPress={props.onLoadMore}
            class="w-full"
          />
        </View>
      </If>
    </View>
  );
}
