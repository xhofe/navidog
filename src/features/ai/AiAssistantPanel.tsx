import { effect, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import { Badge, Button, Icon, IconButton, Popover } from "../../components";
import {
  AI_GLOBAL_CONNECTION_ID,
  activeAiConversation,
  aiConversations,
  clearAiConversationsForCurrentScope,
  deleteAiConversationItem,
  hydrateAiState,
  refreshAiConversations,
  selectAiConversation,
  sendAiPrompt,
  startNewAiChat,
} from "../../stores/ai";
import {
  activeConnectionId,
  activeDatabase,
  activeSchema,
  getConnectionById,
} from "../../stores/connections";
import {
  aiPanelSize,
  openEditConnectionDialog,
  openSettings,
  toggleAiPanelExpanded,
} from "../../stores/workspace";
import { AiComposer } from "./AiComposer";
import { AiMessageList } from "./AiMessageList";

/** Translucent right-sidebar AI Assistant panel scoped to the active database connection. */
export function AiAssistantPanel() {
  hydrateAiState();

  const historyOpen = signal(false);
  let lastScopedConnId = "";

  // Reload per-connection conversation list whenever the active connection changes (guarded against loops).
  effect(() => {
    const scope = activeConnectionId() || AI_GLOBAL_CONNECTION_ID;
    if (scope === lastScopedConnId) return;
    lastScopedConnId = scope;
    refreshAiConversations(scope);
  });

  const conn = () => {
    const cid = activeConnectionId();
    return cid ? getConnectionById(cid) : undefined;
  };
  const aiPolicy = () => conn()?.aiPolicy ?? "full";
  const isDisabledForConn = () => Boolean(conn() && aiPolicy() === "disabled");

  return (
    <View testID="ai-assistant-panel" class="flex-1 bg-transparent">
      {/* Compact AI header bar */}
      <View class="flex-row items-center justify-between gap-1 border-b border-hairline px-2.5 py-1.5">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <Popover
            open={historyOpen()}
            onOpenChange={(o) => historyOpen.set(o)}
            align="start"
            class="w-64 p-2"
            trigger={
              <Button
                testID="ai-history-btn"
                size="xs"
                variant="ghost"
                icon="clock"
                label={activeAiConversation()?.title ?? t("ai.new_chat")}
                onPress={() => historyOpen.update((v) => !v)}
                class="max-w-[160px]"
              />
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
                      clearAiConversationsForCurrentScope();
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
                            class="min-w-0 flex-1"
                          >
                            <Text class="truncate text-xs text-foreground">
                              {item.title}
                            </Text>
                            <Text class="text-[10px] text-muted-foreground">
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

        <View class="flex-row items-center gap-0.5">
          <IconButton
            testID="ai-new-chat-btn"
            icon="plus"
            size="xs"
            tooltip={t("ai.new_chat")}
            accessibilityLabel={t("ai.new_chat")}
            onPress={startNewAiChat}
          />
          <IconButton
            testID="ai-expand-btn"
            icon={aiPanelSize() >= 480 ? "chevron-right" : "chevron-left"}
            size="xs"
            tooltip={aiPanelSize() >= 480 ? t("ai.collapse_width") : t("ai.expand_width")}
            accessibilityLabel={t("ai.expand_width")}
            onPress={toggleAiPanelExpanded}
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
      <View class="flex-row items-center justify-between gap-2 border-b border-hairline bg-surface-subtle/60 px-2.5 py-1">
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <Icon
            name={conn() ? "database" : "globe"}
            size={11}
            tone={conn() ? "primary" : "muted-foreground"}
          />
          <Text class="truncate text-[11px] text-muted-foreground">
            {conn()
              ? `${conn()!.name}${activeDatabase() ? ` / ${activeDatabase()}` : ""}${
                  activeSchema() && activeSchema() !== activeDatabase() ? `.${activeSchema()}` : ""
                }`
              : t("ai.scope_general_hint")}
          </Text>
        </View>
        <If when={conn() && aiPolicy() === "metadata-only"}>
          <Badge label={t("ai.policy_metadata_only")} tone="warning" />
        </If>
        <If when={conn() && aiPolicy() === "disabled"}>
          <Badge label={t("ai.policy_disabled")} tone="destructive" />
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
