import { effect, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import { Badge, Button, Icon, IconButton, Popover } from "../../components";
import {
  activeAiConversation,
  aiConversations,
  clearAiConversationsForCurrentScope,
  deleteAiConversationItem,
  getEffectiveAiScope,
  hydrateAiState,
  refreshAiConversations,
  selectAiConversation,
  sendAiPrompt,
  startNewAiChat,
} from "../../stores/ai";
import { getConnectionById } from "../../stores/connections";
import {
  openEditConnectionDialog,
  openSettings,
} from "../../stores/workspace";
import { AiComposer } from "./AiComposer";
import { AiMessageList } from "./AiMessageList";

/** Translucent right-sidebar AI Assistant panel scoped to the active database connection. */
export function AiAssistantPanel() {
  hydrateAiState();

  const historyOpen = signal(false);
  let lastScopedConnId = "";

  // Reload per-connection conversation list whenever the effective scope connection changes.
  effect(() => {
    const scope = getEffectiveAiScope().connectionId;
    if (scope === lastScopedConnId) return;
    lastScopedConnId = scope;
    refreshAiConversations(scope);
  });

  const scope = () => {
    const conv = activeAiConversation();
    if (conv) {
      const realConnId = conv.connectionId === "__global__" ? null : conv.connectionId;
      return {
        connectionId: conv.connectionId,
        realConnectionId: realConnId,
        database: conv.database ?? null,
        schema: conv.schema ?? null,
      };
    }
    return getEffectiveAiScope();
  };
  const conn = () => {
    const cid = scope().realConnectionId;
    return cid ? getConnectionById(cid) : undefined;
  };
  const aiPolicy = () => conn()?.aiPolicy ?? "full";
  const isDisabledForConn = () => Boolean(conn() && aiPolicy() === "disabled");

  return (
    <View testID="ai-assistant-panel" class="min-w-0 flex-1 bg-transparent">
      {/* Compact AI header bar */}
      <View class="min-w-0 flex-row items-center justify-between gap-1.5 overflow-hidden border-b border-hairline px-2.5 py-1.5">
        <View class="min-w-0 flex-1 overflow-hidden">
          <Popover
            open={historyOpen()}
            onOpenChange={(o) => {
              historyOpen.set(o);
              if (o) refreshAiConversations(getEffectiveAiScope().connectionId);
            }}
            align="start"
            class="w-64 p-2"
            trigger={
              <BaseButton
                testID="ai-history-btn"
                accessibilityLabel={t("ai.history_title")}
                class="max-w-full min-w-0 flex-row items-center gap-1.5 overflow-hidden rounded-[6px] px-1.5 py-1 hover:bg-accent active:bg-accent"
                style={{ borderCurve: "continuous" }}
              >
                <Icon name="clock" size={12} tone="muted-foreground" />
                <Text
                  class="min-w-0 flex-1 truncate text-left text-[11.5px] font-medium text-foreground"
                >
                  {activeAiConversation()?.title ?? t("ai.new_chat")}
                </Text>
                <Icon name="chevron-down" size={10} tone="muted-foreground" />
              </BaseButton>
            }
          >
            <View class="gap-1.5">
              <View class="flex-row items-center justify-between px-1">
                <Text class="text-[11px] font-semibold text-foreground">
                  {t("ai.history_title")}
                </Text>
                <If when={aiConversations().length > 0}>
                  <Button
                    size="xs"
                    variant="ghost"
                    label={t("common.clear")}
                    onPress={() => {
                      void clearAiConversationsForCurrentScope();
                      historyOpen.set(false);
                    }}
                  />
                </If>
              </View>
              <Scroll class="max-h-56">
                <View class="gap-0.5">
                  <If
                    when={aiConversations().length > 0}
                    else={
                      <Text class="py-3 text-center text-[11px] text-muted-foreground">
                        {t("ai.history_empty")}
                      </Text>
                    }
                  >
                    {aiConversations().map((item) => {
                      const active = () => activeAiConversation()?.id === item.id;
                      return (
                        <View
                          class={`flex-row items-center gap-1 rounded-md px-1.5 py-1 ${
                            active() ? "bg-primary/14" : "hover:bg-accent"
                          }`}
                        >
                          <BaseButton
                            onPress={() => {
                              selectAiConversation(item.id);
                              historyOpen.set(false);
                            }}
                            class="min-w-0 flex-1 overflow-hidden"
                          >
                            <Text class="truncate text-xs text-foreground">
                              {item.title}
                            </Text>
                            <Text class="truncate text-[10px] text-muted-foreground">
                              {item.database ?? t("ai.scope_general")} · {item.messageCount}
                            </Text>
                          </BaseButton>
                          <IconButton
                            icon="trash"
                            size="xs"
                            accessibilityLabel={t("common.delete")}
                            onPress={() => deleteAiConversationItem(item.id)}
                          />
                        </View>
                      );
                    })}
                  </If>
                </View>
              </Scroll>
            </View>
          </Popover>
        </View>

        <View class="shrink-0 flex-row items-center gap-0.5">
          <IconButton
            testID="ai-new-chat-btn"
            icon="plus"
            size="xs"
            tooltip={t("ai.new_chat")}
            accessibilityLabel={t("ai.new_chat")}
            onPress={startNewAiChat}
          />
          <IconButton
            testID="ai-settings-btn"
            icon="settings"
            size="xs"
            tooltip={t("ai.open_settings")}
            accessibilityLabel={t("ai.open_settings")}
            onPress={() => openSettings("ai")}
          />
        </View>
      </View>

      {/* Active scope / connection policy strip */}
      <View class="min-w-0 flex-row items-center justify-between gap-2 overflow-hidden border-b border-hairline bg-surface-subtle/60 px-2.5 py-1">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5 overflow-hidden">
          <Icon
            name={conn() ? "database" : "globe"}
            size={11}
            tone={conn() ? "primary" : "muted-foreground"}
          />
          <Text class="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
            {conn()
              ? `${conn()!.name}${scope().database ? ` / ${scope().database}` : ""}${
                  scope().schema && scope().schema !== scope().database ? `.${scope().schema}` : ""
                }`
              : t("ai.scope_general_hint")}
          </Text>
        </View>
        <If when={conn() && aiPolicy() === "metadata-only"}>
          <Badge label={t("ai.policy_metadata_only")} tone="warning" />
        </If>
        <If when={conn() && aiPolicy() === "disabled"}>
          <Badge label={t("ai.policy_disabled")} tone="danger" />
        </If>
      </View>

      {/* Disabled connection notice */}
      <If when={isDisabledForConn()}>
        <View class="m-3 gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3">
          <Text class="text-xs font-medium text-destructive">
            {t("ai.connection_disabled_title")}
          </Text>
          <Text class="text-[11.5px] leading-relaxed text-muted-foreground">
            {t("ai.connection_disabled_desc")}
          </Text>
          <View class="flex-row justify-end">
            <Button
              size="xs"
              variant="outline"
              label={t("ai.edit_connection_policy")}
              onPress={() => {
                if (conn()) openEditConnectionDialog(conn()!.id);
              }}
            />
          </View>
        </View>
      </If>

      <If when={!isDisabledForConn()}>
        <AiMessageList onQuickPrompt={(q) => void sendAiPrompt(q)} />
        <AiComposer disabled={isDisabledForConn()} />
      </If>
    </View>
  );
}
