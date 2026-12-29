import { Text, View, platform } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, CopyErrorButton } from "../../../components";
import type { CliStatus } from "../../../lib/native";
import { SettingsItem } from "./SettingsShared";

export interface McpCliSectionProps {
  cliStatus: CliStatus;
  appVersion: string;
  cliInstalling: boolean;
  cliInstallError: string | null;
  cliInstallNotice: string | null;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
  onRedetectCli: () => void;
  onInstallCli: () => Promise<void>;
}

/** Extracts the parent directory of an executable path across POSIX and Windows separators. */
export function parentDirectory(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, "");
  const sepIdx = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  if (sepIdx < 0) return "";
  if (sepIdx === 0) return "/";
  const dir = normalized.slice(0, sepIdx);
  // Preserve drive root trailing backslash (e.g. `C:\navidog.exe` -> `C:\`)
  if (/^[A-Za-z]:$/.test(dir)) {
    return `${dir}\\`;
  }
  return dir;
}

/** Builds a shell-injection-safe PATH export command for the current shell session. */
export function buildSafePathCommand(dir: string, os: string = platform.os): string {
  if (os === "windows") {
    const escaped = dir.replace(/'/g, "''");
    return `$env:Path += ';' + '${escaped}'`;
  }
  const escaped = dir.replace(/'/g, `'\\''`);
  return `export PATH='${escaped}':"$PATH"`;
}

/** CLI binary detection, same-version GitHub installer, version badge, and safe PATH hint. */
export function McpCliSection(props: McpCliSectionProps) {
  const cliVersionMatches = () =>
    Boolean(props.cliStatus.version && props.cliStatus.version === props.appVersion);

  const installButtonLabel = () => {
    if (props.cliInstalling) return t("mcp.cli_installing");
    if (!props.cliStatus.path) return t("mcp.cli_install");
    if (props.cliStatus.version && props.cliStatus.version !== props.appVersion) {
      return t("mcp.cli_update_to_match", { version: props.appVersion });
    }
    return t("mcp.cli_reinstall");
  };

  // Prefer the directory of the actually detected CLI binary (e.g. ~/.cargo/bin)
  // over the default installDir so adding it to PATH always resolves `navidog`.
  const detectedDir = () => {
    const path = props.cliStatus.path;
    if (path) {
      const dir = parentDirectory(path);
      if (dir) return dir;
    }
    return props.cliStatus.installDir;
  };

  const pathExportCommand = () => buildSafePathCommand(detectedDir());

  return (
    <View>
      <SettingsItem
        label={t("mcp.cli_binary_path")}
        description={props.cliStatus.path ?? t("mcp.cli_not_detected")}
        first
      >
        <View class="flex-row flex-wrap items-center gap-1.5">
          <If when={Boolean(props.cliStatus.version)}>
            <Badge
              label={t("mcp.cli_version_badge", { version: props.cliStatus.version ?? "" })}
              tone={cliVersionMatches() ? "success" : "warning"}
            />
          </If>
          <Button
            testID="mcp-install-cli-btn"
            size="xs"
            variant={props.cliStatus.path && cliVersionMatches() ? "outline" : "primary"}
            icon="download"
            busy={props.cliInstalling}
            disabled={props.cliInstalling}
            label={installButtonLabel()}
            onPress={() => void props.onInstallCli()}
          />
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            disabled={props.cliInstalling}
            label={t("common.refresh")}
            onPress={props.onRedetectCli}
          />
        </View>
      </SettingsItem>

      <If
        when={Boolean(
          props.cliStatus.path &&
            props.cliStatus.version &&
            props.cliStatus.version !== props.appVersion,
        )}
      >
        <View class="border-t border-hairline px-3.5 py-2">
          <Text class="text-[11px] text-warning">
            {t("mcp.cli_version_mismatch_hint", {
              installed: props.cliStatus.version ?? "",
              app: props.appVersion,
            })}
          </Text>
        </View>
      </If>

      <If when={Boolean(props.cliInstallNotice)}>
        <View class="border-t border-hairline bg-primary/6 px-3.5 py-2">
          <Text class="text-[11px] text-primary">{props.cliInstallNotice}</Text>
        </View>
      </If>

      <If when={Boolean(props.cliInstallError)}>
        <View class="flex-row items-start justify-between gap-2 border-t border-hairline bg-destructive/6 px-3.5 py-2">
          <Text class="min-w-0 flex-1 text-[11px] text-destructive">
            {props.cliInstallError}
          </Text>
          <CopyErrorButton text={props.cliInstallError ?? ""} />
        </View>
      </If>

      <If when={Boolean(props.cliStatus.path && !props.cliStatus.inPath && detectedDir())}>
        <View class="gap-1.5 border-t border-hairline bg-surface-subtle/50 px-3.5 py-2.5">
          <View class="flex-row flex-wrap items-center justify-between gap-1.5">
            <Text class="min-w-0 flex-1 text-[11px] text-muted-foreground">
              {t("mcp.cli_not_in_path_hint", { dir: detectedDir() })}
            </Text>
            <Button
              size="xs"
              variant="outline"
              icon={props.copiedKey === "path" ? "check" : "copy"}
              label={
                props.copiedKey === "path" ? t("mcp.copied") : t("mcp.cli_copy_path_cmd")
              }
              onPress={() => props.onCopy("path", pathExportCommand())}
            />
          </View>
          <Text class="font-mono text-[11px] text-foreground">{pathExportCommand()}</Text>
        </View>
      </If>
    </View>
  );
}
