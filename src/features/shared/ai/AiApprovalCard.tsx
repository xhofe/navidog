import { Scroll, Text, View } from "nsh";
import { TextView } from "nsh/base";
import { t } from "nsh/i18n";
import { Badge, Button, Icon } from "../../../components";
import { textSelectionHold } from "../../../lib/gridCopy";
import { type PendingAiApproval } from "../../../stores/ai";
import { getConnectionById } from "../../../stores/connections";

function riskTone(level: PendingAiApproval["riskLevel"]): "primary" | "warning" | "danger" {
  switch (level) {
    case "read-only":
      return "primary";
    case "dml-write":
    case "ddl":
      return "warning";
    case "destructive":
      return "danger";
  }
}

function riskLabel(level: PendingAiApproval["riskLevel"]): string {
  switch (level) {
    case "read-only":
      return t("ai.risk_read_only");
    case "dml-write":
      return t("ai.risk_dml_write");
    case "ddl":
      return t("ai.risk_ddl");
    case "destructive":
      return t("ai.risk_destructive");
  }
}

export interface AiApprovalCardProps {
  approval: PendingAiApproval;
  onApprove: () => void;
  onReject: () => void;
}

/** Inline approval card pausing Agent SQL execution for explicit one-time user consent. */
export function AiApprovalCard(props: AiApprovalCardProps) {
  const onTextSelection = textSelectionHold();
  const conn = () => getConnectionById(props.approval.connectionId);
  const isDestructive = () => props.approval.riskLevel === "destructive";

  return (
    <View
      testID="ai-approval-card"
      class={`gap-2 rounded-lg border p-2.5 ${
        isDestructive()
          ? "border-destructive/50 bg-destructive/10"
          : "border-warning/40 bg-warning/10"
      }`}
      style={{ borderCurve: "continuous" }}
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <Icon
            name={isDestructive() ? "alert-triangle" : "shield"}
            size={13}
            tone={isDestructive() ? "destructive" : "warning"}
          />
          <Text class="text-xs font-semibold text-foreground">
            {t("ai.approval_title")}
          </Text>
        </View>
        <Badge label={riskLabel(props.approval.riskLevel)} tone={riskTone(props.approval.riskLevel)} />
      </View>

      <Text class="text-[11px] text-muted-foreground">
        {conn()?.name ?? props.approval.connectionId}
        {props.approval.database ? ` / ${props.approval.database}` : ""} · {props.approval.riskReason}
      </Text>

      <View
        class="max-h-36 overflow-hidden rounded-md border border-border/70 bg-background/90"
        style={{ borderCurve: "continuous" }}
      >
        <Scroll class="min-w-0">
          <TextView
            document={{
              blocks: [
                {
                  type: "codeBlock",
                  language: "sql",
                  code: props.approval.sql,
                  wrap: true,
                },
              ],
            }}
            selectable
            onSelectionChange={(e) => onTextSelection(e.text)}
            codeBlockLanguageLabel={false}
            codeBlockScrollbar={false}
            classes={{
              root: "m-0 p-0",
              codeBlock: "m-0 rounded-none border-0 bg-transparent p-0",
              codeBlockCode: "font-mono text-[11px] leading-relaxed p-2",
            }}
          />
        </Scroll>
      </View>

      <View class="flex-row items-center justify-end gap-1.5 pt-0.5">
        <Button
          testID="ai-approval-reject"
          size="xs"
          variant="outline"
          label={t("ai.approval_reject")}
          onPress={props.onReject}
        />
        <Button
          testID="ai-approval-allow"
          size="xs"
          variant={isDestructive() ? "danger" : "primary"}
          label={t("ai.approval_allow_once")}
          onPress={props.onApprove}
        />
      </View>
    </View>
  );
}
