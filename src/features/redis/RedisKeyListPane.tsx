import { Scroll, Text, View } from "nsh";
import type { TreeEntry } from "nsh/base";
import { t } from "nsh/i18n";
import { Badge, Button, Checkbox, EmptyState, Icon, NavTree } from "../../components";
import type { RedisKeyEntry } from "../../lib/native";
import {
  buildKeyPrefixTree,
  formatTtl,
  shortTypeLabel,
  typeBadgeTone,
  type RedisKeyTreeMeta,
} from "./redisUtils";

export interface RedisKeyListPaneProps {
  keys: RedisKeyEntry[];
  viewMode: "tree" | "flat";
  keySeparator: string;
  selectedKey: string | null;
  checkedKeys: Record<string, boolean>;
  treeExpanded: string[];
  readOnly: boolean;
  scanning: boolean;
  finished: boolean;
  onSelectKey: (key: string) => void;
  onToggleChecked: (key: string, checked: boolean) => void;
  onTreeExpandedChange: (expanded: string[]) => void;
  onLoadMore: () => void;
}

/** Left pane of RedisBrowserView rendering either a namespace Prefix Tree or a Flat List. */
export function RedisKeyListPane(props: RedisKeyListPaneProps) {
  const treeMetaMap = new Map<string, RedisKeyTreeMeta>();
  const treeItems = () => buildKeyPrefixTree(props.keys, props.keySeparator, treeMetaMap);

  return (
    <View class="flex-1 border-r border-hairline bg-surface-subtle/40">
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
                return (
                  <View
                    class={`flex-row items-center gap-2 border-b border-hairline px-2.5 py-1.5 ${
                      isSel() ? "bg-primary/12" : "hover:bg-accent/50"
                    }`}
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
                        <Text class="shrink-0 font-mono text-[10px] text-muted-foreground">
                          {formatTtl(entry.ttl)}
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
              const indent = entry.depth * 14;
              return (
                <View
                  class="flex-1 flex-row items-center gap-1.5 py-1 pr-2"
                  style={{ paddingLeft: indent + 6 }}
                >
                  <If
                    when={meta?.isFolder}
                    else={
                      <Badge
                        label={shortTypeLabel(meta?.entry?.keyType ?? "")}
                        tone={typeBadgeTone(meta?.entry?.keyType ?? "")}
                      />
                    }
                  >
                    <Icon name="folder" size={12} tone="muted-foreground" />
                  </If>
                  <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                    {entry.label}
                  </Text>
                  <If
                    when={meta?.isFolder}
                    else={
                      <Text class="shrink-0 font-mono text-[10px] text-muted-foreground">
                        {formatTtl(meta?.entry?.ttl ?? -1)}
                      </Text>
                    }
                  >
                    <Badge label={String(meta?.keyCount ?? 0)} tone="neutral" />
                  </If>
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
