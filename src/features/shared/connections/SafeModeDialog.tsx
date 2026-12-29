import { effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, CodeEditor, Icon, ModalDialog, TextInput } from "../../../components";
import { activeSafeModePrompt, resolveSafeModePrompt } from "../../../stores/safeMode";

const CONNECTION_COLOR_HEX: Record<string, string> = {
  blue: "#007AFF",
  green: "#34C759",
  amber: "#FF9500",
  red: "#FF3B30",
  purple: "#AF52DE",
};

/**
 * TablePlus-style Safe Mode confirmation modal shown before DML, DDL, or destructive
 * operations on protected or production connections.
 */
export function SafeModeDialog() {
  const confirmInput = signal("");
  const prompt = () => activeSafeModePrompt();

  effect(() => {
    prompt();
    confirmInput.set("");
  });

  const isStrict = () => prompt()?.mode === "safe";
  const canConfirm = () => {
    const cur = prompt();
    if (!cur) return false;
    if (cur.mode !== "safe") return true;
    return confirmInput().trim() === cur.connectionName.trim();
  };

  const riskTone = () => {
    const level = prompt()?.riskLevel;
    if (level === "destructive") return "danger" as const;
    if (level === "ddl") return "warning" as const;
    if (level === "read-only") return "neutral" as const;
    return "primary" as const;
  };

  const riskLabel = () => {
    const level = prompt()?.riskLevel;
    if (level === "destructive") return t("safe_mode.risk_destructive");
    if (level === "ddl") return t("safe_mode.risk_ddl");
    if (level === "read-only") return t("safe_mode.risk_read");
    return t("safe_mode.risk_dml");
  };

  const accentBarHex = () => {
    const cur = prompt();
    if (!cur) return "#FF9500";
    if (cur.connectionColor && CONNECTION_COLOR_HEX[cur.connectionColor]) {
      return CONNECTION_COLOR_HEX[cur.connectionColor];
    }
    return cur.isProduction ? "#FF3B30" : "#FF9500";
  };

  return (
    <ModalDialog
      testID="safe-mode-dialog"
      open={prompt() !== null}
      onClose={() => resolveSafeModePrompt(false)}
      title={t("safe_mode.dialog_title")}
      description={prompt()?.actionLabel}
      size="lg"
      footer={
        <>
          <Button
            variant="ghost"
            label={t("common.cancel")}
            onPress={() => resolveSafeModePrompt(false)}
          />
          <Button
            testID="safe-mode-confirm-btn"
            variant={prompt()?.riskLevel === "destructive" ? "danger" : "primary"}
            icon="shield"
            label={t("safe_mode.confirm_execute")}
            disabled={!canConfirm()}
            onPress={() => resolveSafeModePrompt(true)}
          />
        </>
      }
    >
      <If when={prompt()}>
        {(req) => (
          <View class="gap-3">
            <View
              class="flex-row items-center justify-between gap-2 overflow-hidden border border-warning/30 bg-warning/10 px-3 py-2"
              style={{ borderRadius: 8, borderCurve: "continuous" }}
            >
              <View class="min-w-0 flex-1 flex-row items-center gap-2">
                <View
                  class="size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: accentBarHex() }}
                />
                <Icon name="shield" size={14} tone="warning" />
                <Text class="truncate text-xs font-semibold text-foreground">
                  {req().connectionName}
                </Text>
                <If when={req().isProduction}>
                  <Badge label={t("safe_mode.badge_production")} tone="danger" />
                </If>
              </View>
              <Badge label={riskLabel()} tone={riskTone()} />
            </View>

            <Text class="text-xs text-muted-foreground">
              {req().mode === "safe"
                ? t("safe_mode.strict_hint", { name: req().connectionName })
                : t("safe_mode.confirm_hint")}
            </Text>

            <View class="h-56 overflow-hidden rounded-md border border-border">
              <CodeEditor value={req().sqlPreview} language="sql" readOnly />
            </View>

            <If when={isStrict()}>
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-foreground">
                  {t("safe_mode.type_connection_name", { name: req().connectionName })}
                </Text>
                <TextInput
                  testID="safe-mode-strict-input"
                  value={confirmInput()}
                  onChange={(v: string) => confirmInput.set(v)}
                  placeholder={req().connectionName}
                  monospace
                  onSubmit={() => {
                    if (canConfirm()) resolveSafeModePrompt(true);
                  }}
                />
              </View>
            </If>
          </View>
        )}
      </If>
    </ModalDialog>
  );
}
