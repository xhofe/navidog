import { Text, View, signal } from "nsh";
import { t } from "nsh/i18n";
import { Button, Switch } from "../../../components";
import { nativeApi } from "../../../lib/native";
import { loggingError, settings, updateSettings } from "../../../stores/settings";
import { SettingsGroup, SettingsItem } from "./SettingsShared";

/** Settings -> General diagnostics card: live Debug Logging toggle + Open Log Folder action. */
export function DiagnosticsSettingsGroup() {
  const logDir = (() => {
    try {
      return nativeApi.getLogDir();
    } catch {
      return "";
    }
  })();
  const openDirError = signal<string | null>(null);

  const handleOpenLogDir = () => {
    openDirError.set(null);
    try {
      nativeApi.openLogDir();
    } catch (err) {
      openDirError.set(
        t("settings.open_log_folder_failed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  };

  const combinedError = () => openDirError() ?? loggingError();

  return (
    <SettingsGroup title={t("settings.diagnostics")}>
      <SettingsItem
        label={t("settings.debug_logging")}
        description={t("settings.debug_logging_desc")}
        first
      >
        <Switch
          testID="settings-debug-logging-switch"
          accessibilityLabel={t("settings.debug_logging")}
          checked={settings().debugLogging}
          onChange={(debugLogging: boolean) => updateSettings({ debugLogging })}
        />
      </SettingsItem>

      <SettingsItem
        label={t("settings.log_folder")}
        description={logDir || undefined}
      >
        <Button
          testID="open-log-dir-btn"
          size="xs"
          variant="outline"
          icon="folder-open"
          label={t("settings.open_log_folder")}
          onPress={handleOpenLogDir}
        />
      </SettingsItem>

      <If when={Boolean(combinedError())}>
        <View class="border-t border-hairline px-3.5 py-2">
          <Text class="text-xs text-destructive">{combinedError()}</Text>
        </View>
      </If>
    </SettingsGroup>
  );
}
