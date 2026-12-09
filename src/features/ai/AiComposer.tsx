import { effect, Scroll, signal, Text, View, type InputRef } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import { Button, Icon, Popover, Select, TextInput } from "../../components";
import { type AiApprovalMode, type AiMode } from "../../lib/native";
import {
  addAiMention,
  aiApprovalMode,
  aiDraftPrompt,
  aiMentions,
  aiMode,
  aiProfiles,
  aiStreaming,
  getActiveAiModelKey,
  getActiveAiProfile,
  getActiveAiTargetScope,
  getAiModelChoices,
  pruneMismatchedCatalogMentions,
  removeAiMention,
  sendAiPrompt,
  setActiveAiModelSelection,
  setAiApprovalMode,
  setAiMode,
  stopAiTurn,
  type AiDraftMention,
} from "../../stores/ai";
import { getConnectionById, objectsByScope, scopeKey } from "../../stores/connections";
import { getActiveQueryBridge, openSettings } from "../../stores/workspace";

export interface AiComposerProps {
  disabled?: boolean;
}

/** Multi-line prompt composer with `@` schema/query mentions, Ask/Agent toggle, and model switcher. */
export function AiComposer(props: AiComposerProps) {
  const mentionOpen = signal(false);
  const mentionFilter = signal("");
  let promptInputRef: InputRef | null = null;
  let mentionSearchRef: InputRef | null = null;
  let lastCatalogScopeKey = "";

  // Drop stale table/view mention chips whenever the active target database scope changes.
  effect(() => {
    const scope = getActiveAiTargetScope();
    const key = `${scope.realConnectionId ?? ""}|${scope.database ?? ""}|${scope.schema ?? ""}`;
    if (key === lastCatalogScopeKey) return;
    lastCatalogScopeKey = key;
    pruneMismatchedCatalogMentions(scope);
  });

  const availableMentions = (): AiDraftMention[] => {
    const out: AiDraftMention[] = [];
    const scope = getActiveAiTargetScope();
    const bridge = getActiveQueryBridge();
    if (bridge && bridge.getSql().trim().length > 0) {
      const bridgeScope = bridge.getConnectionScope();
      const bridgeConnId = bridgeScope.connectionId || null;
      const bridgeConn = bridgeConnId ? getConnectionById(bridgeConnId) : undefined;
      const bridgeDb = bridgeScope.database || bridgeConn?.database || null;
      const bridgeSchema = bridgeScope.schema || null;
      if (
        bridgeConnId === scope.realConnectionId &&
        bridgeDb === scope.database &&
        bridgeSchema === scope.schema &&
        bridgeConn?.aiPolicy !== "disabled"
      ) {
        out.push({
          kind: "query",
          label: t("ai.mention_current_query"),
          sql: bridge.getSql(),
          sourceConnectionId: bridgeConnId,
          sourceDatabase: bridgeDb,
          sourceSchema: bridgeSchema,
        });
      }
    }
    if (scope.realConnectionId) {
      const tableBucket =
        objectsByScope()[scopeKey(scope.realConnectionId, scope.database, scope.schema, "table")] ?? [];
      const viewBucket =
        objectsByScope()[scopeKey(scope.realConnectionId, scope.database, scope.schema, "view")] ?? [];
      for (const item of tableBucket) {
        out.push({
          kind: "table",
          label: item.name,
          schema: item.schema ?? scope.schema ?? null,
          sourceConnectionId: scope.realConnectionId,
          sourceDatabase: scope.database,
          sourceSchema: scope.schema,
        });
      }
      for (const item of viewBucket) {
        out.push({
          kind: "view",
          label: item.name,
          schema: item.schema ?? scope.schema ?? null,
          sourceConnectionId: scope.realConnectionId,
          sourceDatabase: scope.database,
          sourceSchema: scope.schema,
        });
      }
    }
    const q = mentionFilter().trim().toLowerCase();
    if (!q) return out.slice(0, 40);
    return out.filter((m) => m.label.toLowerCase().includes(q)).slice(0, 40);
  };

  const handlePromptChange = (val: string) => {
    const prev = aiDraftPrompt();
    aiDraftPrompt.set(val);
    if (val.length > prev.length && val.endsWith("@") && !mentionOpen()) {
      mentionFilter.set("");
      mentionOpen.set(true);
    }
  };

  const pickMention = (item: AiDraftMention) => {
    addAiMention(item);
    // Strip trailing `@` trigger if the user typed it to open the picker.
    if (aiDraftPrompt().endsWith("@")) {
      aiDraftPrompt.update((cur) => cur.slice(0, -1));
    }
    mentionOpen.set(false);
    setTimeout(() => promptInputRef?.focus(), 0);
  };

  const approvalOptions: Array<{ value: AiApprovalMode; label: string }> = [
    { value: "approve-all", label: t("ai.approval_mode_all") },
    { value: "read-auto", label: t("ai.approval_mode_read_auto") },
    { value: "auto-approve", label: t("ai.approval_mode_auto") },
    { value: "full-access", label: t("ai.approval_mode_full") },
  ];

  const modelOptions = () =>
    getAiModelChoices().map((c) => ({
      value: c.value,
      label: c.label,
    }));

  const activeProfile = () => getActiveAiProfile();
  const canSend = () =>
    !props.disabled &&
    !aiStreaming() &&
    Boolean(activeProfile()) &&
    aiDraftPrompt().trim().length > 0;

  return (
    <View class="gap-1.5 border-t border-hairline px-2.5 py-2">
      {/* Attached `@` mention chips */}
      <If when={aiMentions().length > 0}>
        <View class="flex-row flex-wrap items-center gap-1">
          {aiMentions().map((m) => (
            <View
              class="flex-row items-center gap-1 rounded-md border border-primary/25 bg-primary/10 px-1.5 py-0.5"
              style={{ borderCurve: "continuous" }}
            >
              <Icon
                name={m.kind === "query" ? "terminal" : m.kind === "view" ? "eye" : "table"}
                size={10}
                tone="primary"
              />
              <Text class="text-[10.5px] font-medium text-primary">@{m.label}</Text>
              <BaseButton
                onPress={() => removeAiMention(m.kind, m.label)}
                class="ml-0.5"
                accessibilityLabel={t("common.delete")}
              >
                <Icon name="x" size={10} tone="primary" />
              </BaseButton>
            </View>
          ))}
        </View>
      </If>

      {/* Full Access warning pill */}
      <If when={aiMode() === "agent" && aiApprovalMode() === "full-access"}>
        <View
          class="flex-row items-center gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1"
          style={{ borderCurve: "continuous" }}
        >
          <Icon name="alert-triangle" size={11} tone="destructive" />
          <Text class="flex-1 text-[10.5px] font-medium text-destructive">
            {t("ai.full_access_warning")}
          </Text>
        </View>
      </If>

      {/* Prompt input: Return sends, Shift+Return inserts a newline */}
      <TextInput
        ref={(node) => {
          promptInputRef = node;
        }}
        testID="ai-prompt-input"
        value={aiDraftPrompt()}
        onChange={handlePromptChange}
        multiline
        submitBehavior="submit"
        onSubmit={() => {
          if (canSend()) void sendAiPrompt();
        }}
        disabled={Boolean(props.disabled)}
        placeholder={
          props.disabled
            ? t("ai.disabled_placeholder")
            : t("ai.prompt_placeholder")
        }
        glass
        class="min-h-[60px] max-h-32"
      />

      {/* Controls row 1: @ mention + Ask/Agent + Approval tier */}
      <View class="flex-row items-center justify-between gap-1.5">
        <View class="flex-row items-center gap-1">
          <Popover
            open={mentionOpen()}
            onOpenChange={(o) => {
              mentionOpen.set(o);
              if (o) mentionFilter.set("");
            }}
            onOpen={() => {
              mentionSearchRef?.focus();
            }}
            placement="top"
            align="start"
            class="w-60 p-2"
            trigger={
              <Button
                testID="ai-mention-btn"
                glass
                size="xs"
                variant="outline"
                label="@"
                disabled={Boolean(props.disabled)}
              />
            }
          >
            <View class="gap-1.5">
              <TextInput
                ref={(node) => {
                  mentionSearchRef = node;
                }}
                testID="ai-mention-search-input"
                size="xs"
                autoFocus
                value={mentionFilter()}
                onChange={(v) => mentionFilter.set(v)}
                onSubmit={() => {
                  const first = availableMentions()[0];
                  if (first) pickMention(first);
                }}
                placeholder={t("ai.mention_search")}
              />
              <Scroll class="max-h-48">
                <View class="gap-0.5">
                  <If
                    when={availableMentions().length > 0}
                    else={
                      <Text class="px-2 py-2 text-center text-[11px] text-muted-foreground">
                        {t("ai.mention_empty")}
                      </Text>
                    }
                  >
                    {availableMentions().map((item) => (
                      <BaseButton
                        onPress={() => pickMention(item)}
                        class="flex-row items-center gap-1.5 rounded-md px-2 py-1.5 hover:bg-accent"
                      >
                        <Icon
                          name={
                            item.kind === "query"
                              ? "terminal"
                              : item.kind === "view"
                                ? "eye"
                                : "table"
                          }
                          size={11}
                          tone="muted-foreground"
                        />
                        <Text class="flex-1 truncate text-xs text-foreground">
                          {item.label}
                        </Text>
                      </BaseButton>
                    ))}
                  </If>
                </View>
              </Scroll>
            </View>
          </Popover>

          {/* Ask / Agent mode toggle */}
          <View
            class="flex-row items-center border border-border/50 bg-foreground/10 p-0.5"
            style={{ borderRadius: 8, borderCurve: "continuous" }}
          >
            {(["ask", "agent"] as AiMode[]).map((m) => (
              <BaseButton
                testID={`ai-mode-${m}`}
                onPress={() => setAiMode(m)}
                class={`px-2 py-0.5 ${
                  aiMode() === m ? "bg-foreground/16" : "hover:bg-foreground/10"
                }`}
                style={{ borderRadius: 6, borderCurve: "continuous" }}
              >
                <Text
                  class={`text-[11px] ${
                    aiMode() === m
                      ? "font-semibold text-foreground"
                      : "font-medium text-muted-foreground"
                  }`}
                >
                  {m === "ask" ? t("ai.mode_ask") : t("ai.mode_agent")}
                </Text>
              </BaseButton>
            ))}
          </View>
        </View>

        <If when={aiMode() === "agent"}>
          <View class="w-28">
            <Select
              glass
              size="xs"
              accessibilityLabel={t("ai.approval_mode_label")}
              value={aiApprovalMode()}
              onChange={(v) => {
                if (v) setAiApprovalMode(v as AiApprovalMode);
              }}
              options={approvalOptions}
            />
          </View>
        </If>
      </View>

      {/* Controls row 2: Model selector + Send / Stop */}
      <View class="min-w-0 flex-row items-center justify-between gap-1.5 overflow-hidden">
        <View class="min-w-0 flex-1 overflow-hidden">
          <If
            when={aiProfiles().length > 0}
            else={
              <Button
                glass
                size="xs"
                variant="outline"
                icon="settings"
                label={t("ai.configure_provider")}
                onPress={() => openSettings("ai")}
              />
            }
          >
            <Select
              glass
              size="xs"
              searchable
              accessibilityLabel={t("ai.profile_label")}
              value={getActiveAiModelKey()}
              onChange={(v) => {
                if (v) setActiveAiModelSelection(v);
              }}
              options={modelOptions()}
              class="w-full min-w-0"
            />
          </If>
        </View>

        <View class="shrink-0">
          <If
            when={aiStreaming()}
            else={
              <Button
                testID="ai-send-btn"
                size="xs"
                variant="primary"
                icon="arrow-up"
                label={t("ai.send")}
                disabled={!canSend()}
                onPress={() => void sendAiPrompt()}
              />
            }
          >
            <Button
              testID="ai-stop-btn"
              size="xs"
              variant="danger"
              icon="square"
              label={t("ai.stop")}
              onPress={stopAiTurn}
            />
          </If>
        </View>
      </View>
    </View>
  );
}
