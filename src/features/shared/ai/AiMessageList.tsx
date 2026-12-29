import { Clipboard, effect, Scroll, signal, Text, View } from "nsh";
import {
  Button as BaseButton,
  TextView,
  type TextViewClasses,
  type TextViewCodeBlock,
} from "nsh/base";
import { t } from "nsh/i18n";
import { AutoScrollView, Badge, Button, ErrorBanner, Icon, IconButton, Spinner } from "../../../components";
import {
  type AiChatMessage,
  type AiReasoningStep,
  type AiToolCallRecord,
} from "../../../lib/native";
import {
  groupAssistantSegments,
  type AssistantThinkingStep,
} from "../../../lib/aiSegments";
import { textSelectionHold } from "../../../lib/gridCopy";
import {
  activeAiConversation,
  aiCanRetry,
  aiError,
  aiPendingApproval,
  aiStepLimit,
  aiStreamSteps,
  aiStreaming,
  aiThinkingActive,
  applyAiSqlToQuery,
  continueAiAfterStepLimit,
  getActiveAiProfile,
  respondToAiApproval,
  retryLastAiTurn,
  runAiSqlInNewTab,
} from "../../../stores/ai";
import { openSettings } from "../../../stores/workspace";
import { AiApprovalCard } from "./AiApprovalCard";

/** Compact sidebar typography overrides for TextView (scales default 15pt/27pt reading styles down to 12px). */
const AI_MARKDOWN_CLASSES: TextViewClasses = {
  root: "min-w-0 text-xs leading-relaxed text-foreground",
  paragraph: "text-xs leading-relaxed text-foreground my-1",
  heading: "font-semibold text-foreground mt-2.5 mb-1 first:mt-0",
  heading1: "text-sm leading-5",
  heading2: "text-[13px] leading-5",
  heading3: "text-xs leading-4",
  heading4: "text-xs leading-4",
  heading5: "text-xs leading-4",
  heading6: "text-xs leading-4 text-muted-foreground",
  code: "font-mono text-[11px] leading-4 bg-muted/80 px-1 py-0.5 rounded",
};

function isSqlLanguage(lang?: string): boolean {
  if (!lang) return false;
  const lc = lang.toLowerCase();
  return (
    lc === "sql" ||
    lc === "mysql" ||
    lc === "postgres" ||
    lc === "postgresql" ||
    lc === "pgsql" ||
    lc === "sqlite" ||
    lc === "mariadb"
  );
}

function CodeBlockCard(props: { block: TextViewCodeBlock }) {
  const copied = signal(false);
  const onTextSelection = textSelectionHold();
  const sqlBlock = () => isSqlLanguage(props.block.language);

  const handleCopy = () => {
    void Clipboard.writeText(props.block.code);
    copied.set(true);
    setTimeout(() => copied.set(false), 1400);
  };

  return (
    <View
      class="my-1.5 w-full min-w-0 overflow-hidden rounded-lg border border-border/60 bg-foreground/8"
      style={{ borderCurve: "continuous" }}
    >
      <View class="flex-row items-center justify-between gap-2 border-b border-hairline bg-foreground/6 px-2.5 py-1">
        <Text class="font-mono text-[10.5px] uppercase text-muted-foreground">
          {props.block.language || "code"}
        </Text>
        <View class="shrink-0 flex-row items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            icon={copied() ? "check" : "copy"}
            label={copied() ? t("common.copied") : t("common.copy")}
            onPress={handleCopy}
          />
          <If when={sqlBlock()}>
            <Button
              size="xs"
              variant="ghost"
              icon="file-code"
              label={t("ai.code_apply")}
              onPress={() => applyAiSqlToQuery(props.block.code)}
            />
            <Button
              size="xs"
              variant="ghost"
              icon="play"
              label={t("ai.code_run_tab")}
              onPress={() => runAiSqlInNewTab(props.block.code)}
            />
          </If>
        </View>
      </View>

      {/* Normalize SQL dialect aliases to `sql` so TextView uses the same built-in Allsum palette as CodeEditor. */}
      <TextView
        document={{
          blocks: [
            {
              type: "codeBlock",
              language: sqlBlock() ? "sql" : props.block.language,
              code: props.block.code,
            },
          ],
        }}
        selectable
        onSelectionChange={(e) => onTextSelection(e.text)}
        codeBlockLanguageLabel={false}
        classes={{
          root: "m-0 p-0",
          codeBlock: "m-0 rounded-none border-0 bg-transparent p-0",
          codeBlockCode: "font-mono text-[11.5px] leading-relaxed p-2.5",
        }}
      />
    </View>
  );
}

/**
 * Collapsible timeline combining consecutive reasoning segments and tool calls in chronological order.
 * Auto-expands when thinking begins (`active: false -> true`) and auto-collapses once thinking finishes (`true -> false`).
 */
function ThinkingProcessBlock(props: { steps: AssistantThinkingStep[]; active?: boolean }) {
  const open = signal(Boolean(props.active));
  let prevActive = Boolean(props.active);

  effect(() => {
    const cur = Boolean(props.active);
    if (cur !== prevActive) {
      prevActive = cur;
      open.set(cur);
    }
  });

  const toolCount = () => props.steps.filter((s) => s.type === "toolCall").length;
  const headerLabel = () => {
    if (props.active) return t("ai.thinking_streaming");
    const count = toolCount();
    return count > 0
      ? t("ai.thinking_with_tools", { count })
      : t("ai.thinking_label");
  };

  return (
    <View
      testID="ai-thinking-block"
      class="w-full min-w-0 overflow-hidden rounded-md border border-hairline bg-foreground/8"
      style={{ borderCurve: "continuous" }}
    >
      <BaseButton
        onPress={() => open.update((v) => !v)}
        class="flex-row items-center gap-1.5 px-2 py-1"
      >
        <Icon
          name={open() ? "chevron-down" : "chevron-right"}
          size={11}
          tone="muted-foreground"
        />
        <Text class="min-w-0 flex-1 truncate text-left text-[11px] font-medium text-muted-foreground">
          {headerLabel()}
        </Text>
        <If when={Boolean(props.active)}>
          <Spinner size={10} tone="muted-foreground" />
        </If>
      </BaseButton>
      <If when={open()}>
        <View class="min-w-0 gap-1.5 overflow-hidden border-t border-hairline p-2">
          <Each
            of={props.steps}
            key={(step, i) => (step.type === "toolCall" ? `tc:${step.call.id}` : `r:${i}`)}
          >
            {(step) => (
              <If
                when={step().type === "reasoning"}
                else={
                  <ToolCallRow
                    call={(step() as { type: "toolCall"; call: AiToolCallRecord }).call}
                  />
                }
              >
                <Text class="select-text text-[11px] leading-relaxed text-muted-foreground">
                  {step().type === "reasoning"
                    ? (step() as { type: "reasoning"; text: string }).text
                    : ""}
                </Text>
              </If>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function ToolCallRow(props: { call: AiToolCallRecord }) {
  const expanded = signal(false);
  const isRunning = () => props.call.output === undefined && props.call.error === undefined;
  const sqlArg = () =>
    typeof props.call.arguments?.sql === "string"
      ? props.call.arguments.sql
      : typeof props.call.arguments?.table === "string"
        ? props.call.arguments.table
        : null;

  return (
    <View
      class="w-full min-w-0 overflow-hidden rounded-md border border-hairline bg-foreground/8"
      style={{ borderCurve: "continuous" }}
    >
      <BaseButton
        onPress={() => expanded.update((v) => !v)}
        class="min-w-0 flex-row items-center justify-between gap-2 px-2 py-1"
      >
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5 overflow-hidden">
          <If
            when={isRunning()}
            else={
              <Icon
                name={props.call.error ? "alert-triangle" : "check-circle"}
                size={11}
                tone={props.call.error ? "destructive" : "success"}
              />
            }
          >
            <Spinner size={11} tone="primary" />
          </If>
          <Text class="shrink-0 font-mono text-[11px] font-medium text-foreground">
            {props.call.name}
          </Text>
          <If when={Boolean(sqlArg())}>
            <Text class="min-w-0 flex-1 truncate font-mono text-[10.5px] text-muted-foreground">
              {sqlArg()!.replace(/\s+/g, " ").slice(0, 60)}
            </Text>
          </If>
        </View>
        <Icon
          name={expanded() ? "chevron-down" : "chevron-right"}
          size={11}
          tone="muted-foreground"
        />
      </BaseButton>

      <If when={expanded()}>
        <View class="min-w-0 gap-1.5 overflow-hidden border-t border-hairline p-2">
          <If when={Object.keys(props.call.arguments ?? {}).length > 0}>
            <Scroll class="max-h-28 min-w-0 overflow-hidden rounded bg-foreground/8 p-1.5">
              <Text class="select-text font-mono text-[10.5px] text-muted-foreground">
                {JSON.stringify(props.call.arguments, null, 2)}
              </Text>
            </Scroll>
          </If>
          <If when={Boolean(props.call.error)}>
            <Scroll class="max-h-28 min-w-0 overflow-hidden rounded bg-destructive/8 p-1.5">
              <Text class="select-text font-mono text-[11px] text-destructive">
                {props.call.error}
              </Text>
            </Scroll>
          </If>
          <If when={Boolean(props.call.output)}>
            <Scroll class="max-h-40 min-w-0 overflow-hidden rounded bg-foreground/8 p-1.5">
              <Text class="select-text font-mono text-[10.5px] text-foreground">
                {props.call.output!.slice(0, 2400)}
              </Text>
            </Scroll>
          </If>
        </View>
      </If>
    </View>
  );
}

function AssistantMarkdown(props: { markdown: string; streaming: boolean; caret: boolean }) {
  const onTextSelection = textSelectionHold();
  return (
    <TextView
      markdown={props.markdown}
      options={{ streaming: props.streaming }}
      selectable
      links="open"
      classes={AI_MARKDOWN_CLASSES}
      onSelectionChange={(e) => onTextSelection(e.text)}
      streamingCaret={
        props.caret ? <View class="ml-0.5 h-3 w-1.5 rounded-sm bg-primary/80" /> : undefined
      }
      renderCodeBlock={(block) => <CodeBlockCard block={block} />}
    />
  );
}

/** Renders grouped thinking panels and visible Markdown blocks in exact chronological order. */
function AssistantSegments(props: {
  steps: AiReasoningStep[];
  fallbackContent?: string;
  streaming?: boolean;
  thinkingActive?: boolean;
  approvalPending?: boolean;
}) {
  const segments = () => groupAssistantSegments(props.steps, props.fallbackContent);

  return (
    <Each of={segments()} key={(seg, idx) => `${idx}:${seg.kind}`}>
      {(seg, idx) => {
        const isLast = () => idx() === segments().length - 1;
        return (
          <If
            when={seg().kind === "thinking"}
            else={
              <AssistantMarkdown
                markdown={seg().kind === "text" ? (seg() as { kind: "text"; text: string }).text : ""}
                streaming={Boolean(props.streaming && isLast())}
                caret={Boolean(props.streaming && isLast() && !props.approvalPending)}
              />
            }
          >
            <ThinkingProcessBlock
              steps={
                seg().kind === "thinking"
                  ? (seg() as { kind: "thinking"; steps: AssistantThinkingStep[] }).steps
                  : []
              }
              active={Boolean(props.streaming && isLast() && props.thinkingActive)}
            />
          </If>
        );
      }}
    </Each>
  );
}

function MessageBubble(props: { message: AiChatMessage }) {
  const isUser = () => props.message.role === "user";

  return (
    <View class={`min-w-0 gap-1.5 ${isUser() ? "items-end" : "items-start"}`}>
      <If when={isUser()}>
        <View
          class="max-w-[92%] min-w-0 gap-1 overflow-hidden rounded-xl bg-primary/14 px-3 py-2"
          style={{ borderCurve: "continuous" }}
        >
          <If when={props.message.mentions.length > 0}>
            <View class="flex-row flex-wrap gap-1">
              {props.message.mentions.map((m) => (
                <Badge label={`@${m}`} tone="primary" />
              ))}
            </View>
          </If>
          <Text class="select-text text-xs leading-relaxed text-foreground">
            {props.message.content}
          </Text>
        </View>
      </If>

      <If when={!isUser()}>
        <View class="w-full min-w-0 gap-1.5 overflow-hidden">
          <AssistantSegments
            steps={props.message.steps}
            fallbackContent={props.message.content}
          />
        </View>
      </If>
    </View>
  );
}

export interface AiMessageListProps {
  onQuickPrompt: (prompt: string) => void;
}

/** Scrollable conversation transcript + live streaming assistant bubble + approval/step banners. */
export function AiMessageList(props: AiMessageListProps) {
  const messages = () => activeAiConversation()?.messages ?? [];
  const hasProfile = () => Boolean(getActiveAiProfile());
  const hasLiveSegments = () => groupAssistantSegments(aiStreamSteps()).length > 0;

  const quickPrompts = () => [
    t("ai.quick_summarize_schema"),
    t("ai.quick_write_query"),
    t("ai.quick_find_slow"),
  ];

  return (
    <AutoScrollView
      testID="ai-message-scroll"
      class="min-w-0 flex-1"
      contentClass="px-3 py-2.5"
      glass
      resetKey={activeAiConversation()?.id ?? null}
    >
      <View class="min-w-0 gap-3">
        <If when={messages().length === 0 && !aiStreaming()}>
          <View class="items-center gap-3 py-6">
            <View
              class="size-9 items-center justify-center rounded-xl bg-primary/14"
              style={{ borderCurve: "continuous" }}
            >
              <Icon name="sparkles" size={18} tone="primary" />
            </View>
            <View class="items-center gap-1 px-2">
              <Text class="text-xs font-semibold text-foreground">
                {t("ai.empty_title")}
              </Text>
              <Text class="text-center text-[11.5px] leading-relaxed text-muted-foreground">
                {t("ai.empty_desc")}
              </Text>
            </View>

            <If when={!hasProfile()}>
              <Button
                testID="ai-configure-btn"
                size="sm"
                variant="primary"
                icon="settings"
                label={t("ai.configure_provider")}
                onPress={() => openSettings("ai")}
              />
            </If>

            <If when={hasProfile()}>
              <View class="w-full gap-1.5 pt-1">
                {quickPrompts().map((qp) => (
                  <BaseButton
                    onPress={() => props.onQuickPrompt(qp)}
                    class="flex-row items-center gap-2 rounded-lg border border-hairline bg-foreground/8 px-2.5 py-2 hover:bg-foreground/14"
                    style={{ borderCurve: "continuous" }}
                  >
                    <Icon name="sparkles" size={12} tone="primary" />
                    <Text class="flex-1 text-left text-[11.5px] text-foreground">
                      {qp}
                    </Text>
                  </BaseButton>
                ))}
              </View>
            </If>
          </View>
        </If>

        <Each of={messages()} key={(msg) => msg.id}>
          {(msg) => <MessageBubble message={msg()} />}
        </Each>

        {/* Live streaming turn */}
        <If when={aiStreaming()}>
          <View class="w-full min-w-0 gap-1.5 overflow-hidden">
            <If
              when={hasLiveSegments()}
              else={
                <If when={!aiPendingApproval()}>
                  <View class="flex-row items-center gap-1.5 py-1">
                    <Spinner size={12} tone="primary" />
                    <Text class="text-[11.5px] text-muted-foreground">
                      {t("ai.generating")}
                    </Text>
                  </View>
                </If>
              }
            >
              <AssistantSegments
                steps={aiStreamSteps()}
                streaming
                thinkingActive={aiThinkingActive()}
                approvalPending={Boolean(aiPendingApproval())}
              />
            </If>

            <If when={aiPendingApproval()}>
              {(pending) => (
                <AiApprovalCard
                  approval={pending()}
                  onApprove={() => respondToAiApproval(true)}
                  onReject={() => respondToAiApproval(false)}
                />
              )}
            </If>
          </View>
        </If>

        {/* Step limit reached banner */}
        <If when={aiStepLimit() && !aiStreaming()}>
          <View
            class="flex-row items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-2"
            style={{ borderCurve: "continuous" }}
          >
            <Text class="flex-1 text-[11.5px] text-foreground">
              {t("ai.step_limit_reached", { steps: aiStepLimit()!.stepsUsed })}
            </Text>
            <Button
              size="xs"
              variant="primary"
              label={t("ai.continue")}
              onPress={() => void continueAiAfterStepLimit()}
            />
          </View>
        </If>

        {/* Error banner with retry */}
        <If when={aiError() && !aiStreaming()}>
          <View class="gap-1.5">
            <ErrorBanner message={aiError()!} />
            <View class="flex-row items-center justify-end gap-1.5">
              <If when={!hasProfile()}>
                <Button
                  size="xs"
                  variant="outline"
                  label={t("ai.open_settings")}
                  onPress={() => openSettings("ai")}
                />
              </If>
              <If when={aiCanRetry()}>
                <Button
                  size="xs"
                  variant="outline"
                  icon="refresh"
                  label={t("ai.retry")}
                  onPress={() => void retryLastAiTurn()}
                />
              </If>
              <IconButton
                icon="x"
                size="xs"
                accessibilityLabel={t("common.close")}
                onPress={() => aiError.set(null)}
              />
            </View>
          </View>
        </If>
      </View>
    </AutoScrollView>
  );
}
