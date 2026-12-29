import { Clipboard, Text, View, platform, signal } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  CodeEditor,
  Field,
  Select,
  Switch,
} from "../../../components";
import type { CliStatus, McpHttpStatus, McpPolicy } from "../../../lib/native";
import { McpCliSection } from "./McpCliSection";
import { SettingsGroup, SettingsItem } from "./SettingsShared";

type ClientPreset = "claude" | "cursor" | "codex" | "http";

export interface McpAccessPanelProps {
  draft: McpPolicy;
  httpStatus: McpHttpStatus | null;
  cliStatus: CliStatus;
  appVersion: string;
  cliInstalling: boolean;
  cliInstallError: string | null;
  cliInstallNotice: string | null;
  busy: boolean;
  onUpdateDraft: (updater: (current: McpPolicy) => McpPolicy) => void;
  onToggleHttp: (enabled: boolean) => Promise<void>;
  onRotateToken: () => Promise<void>;
  onRedetectCli: () => void;
  onInstallCli: () => Promise<void>;
}

/** Quotes an executable path safely for POSIX shell or Windows PowerShell snippets. */
function quoteShellExecutable(command: string): string {
  if (!/[\s"'`$\\&|;<>()[\]{}*?!~]/.test(command)) {
    return command;
  }
  if (platform.os === "windows") {
    return `& '${command.replace(/'/g, "''")}'`;
  }
  return `'${command.replace(/'/g, `'\\''`)}'`;
}

function buildClientSnippet(
  preset: ClientPreset,
  cliCommand: string,
  endpoint: string,
  token: string,
): string {
  if (preset === "codex") {
    const cmd = quoteShellExecutable(cliCommand);
    return [
      `# 1. Install built-in Navidog CLI skill once`,
      `${cmd} agent setup`,
      ``,
      `# 2. Query or inspect schema from shell`,
      `${cmd} connections list --json`,
      `${cmd} context local --tables users,orders`,
    ].join("\n");
  }
  if (preset === "http") {
    return JSON.stringify(
      {
        mcpServers: {
          navidog: {
            type: "http",
            url: endpoint,
            headers: {
              Authorization: `Bearer ${token || "<TOKEN>"}`,
            },
          },
        },
      },
      null,
      2,
    );
  }
  // Claude Code (.mcp.json) & Cursor (.cursor/mcp.json) stdio configuration
  return JSON.stringify(
    {
      mcpServers: {
        navidog: {
          command: cliCommand,
          args: ["mcp"],
        },
      },
    },
    null,
    2,
  );
}

/** Sub-tab 1: stdio/HTTP client setup snippets, Desktop Streamable HTTP server, and query timeout. */
export function McpAccessPanel(props: McpAccessPanelProps) {
  const preset = signal<ClientPreset>("http");
  const revealToken = signal(false);
  const copiedKey = signal<string | null>(null);

  const copyWithFeedback = (key: string, text: string) => {
    void Clipboard.writeText(text);
    copiedKey.set(key);
    setTimeout(() => {
      if (copiedKey() === key) copiedKey.set(null);
    }, 1500);
  };

  const cliCommand = () => props.cliStatus.path || "navidog";
  const effectiveEndpoint = () =>
    props.httpStatus?.endpoint ||
    `http://${props.draft.http.bindHost || "127.0.0.1"}:${props.draft.http.port || 5277}${
      props.draft.http.path.startsWith("/") ? props.draft.http.path : `/${props.draft.http.path}`
    }`;
  const currentToken = () => props.httpStatus?.token ?? "";
  const maskedToken = () => {
    const token = currentToken();
    if (!token) return "";
    return revealToken() ? token : `${token.slice(0, 8)}••••••••••••••••`;
  };
  const snippet = () =>
    buildClientSnippet(preset(), cliCommand(), effectiveEndpoint(), maskedToken());
  const copySnippet = () =>
    buildClientSnippet(preset(), cliCommand(), effectiveEndpoint(), currentToken());
  const snippetLanguage = () => (preset() === "codex" ? "shell" : "json");

  return (
    <View class="min-w-0 gap-5">
      {/* Desktop Streamable HTTP Server (single immediate start/stop toggle) */}
      <SettingsGroup
        title={t("mcp.http_section_title")}
        footnote={t("mcp.http_section_footnote")}
      >
        <SettingsItem
          label={t("mcp.http_enable_label")}
          description={t("mcp.http_enable_desc")}
          first
        >
          <View class="flex-row items-center gap-2">
            <Badge
              label={
                props.httpStatus?.running ? t("mcp.http_running") : t("mcp.http_stopped")
              }
              tone={props.httpStatus?.running ? "success" : "neutral"}
            />
            <Switch
              accessibilityLabel={t("mcp.http_enable_label")}
              checked={props.httpStatus ? props.httpStatus.running : props.draft.http.enabled}
              disabled={props.busy}
              onChange={(enabled: boolean) => void props.onToggleHttp(enabled)}
            />
          </View>
        </SettingsItem>

        <View class="min-w-0 gap-3 border-t border-hairline px-3.5 py-3">
          <View class="flex-row flex-wrap gap-2.5">
            <Field
              label={t("mcp.http_bind_host")}
              value={props.draft.http.bindHost}
              onChange={(bindHost: string) =>
                props.onUpdateDraft((p) => ({ ...p, http: { ...p.http, bindHost } }))
              }
              placeholder="127.0.0.1"
              monospace
              class="min-w-[130px] flex-1"
            />
            <Field
              label={t("mcp.http_port")}
              value={String(props.draft.http.port)}
              onChange={(v: string) => {
                const port = Math.max(1, Math.min(65535, Number(v) || 5277));
                props.onUpdateDraft((p) => ({ ...p, http: { ...p.http, port } }));
              }}
              monospace
              class="w-24"
            />
            <Field
              label={t("mcp.http_path")}
              value={props.draft.http.path}
              onChange={(path: string) =>
                props.onUpdateDraft((p) => ({ ...p, http: { ...p.http, path } }))
              }
              placeholder="/mcp"
              monospace
              class="w-28"
            />
          </View>

          <Switch
            checked={props.draft.http.allowRemote}
            onChange={(allowRemote: boolean) =>
              props.onUpdateDraft((p) => ({ ...p, http: { ...p.http, allowRemote } }))
            }
            label={t("mcp.http_allow_remote")}
          />

          <If when={props.draft.http.allowRemote}>
            <View class="gap-2.5">
              <Field
                label={t("mcp.http_allowed_hosts")}
                value={props.draft.http.allowedHosts.join(", ")}
                onChange={(v: string) =>
                  props.onUpdateDraft((p) => ({
                    ...p,
                    http: {
                      ...p.http,
                      allowedHosts: v
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean),
                    },
                  }))
                }
                placeholder="192.168.1.10:5277"
                monospace
              />
              <Field
                label={t("mcp.http_allowed_origins")}
                value={props.draft.http.allowedOrigins.join(", ")}
                onChange={(v: string) =>
                  props.onUpdateDraft((p) => ({
                    ...p,
                    http: {
                      ...p.http,
                      allowedOrigins: v
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean),
                    },
                  }))
                }
                placeholder="https://mcp.example.com"
                monospace
              />
            </View>
          </If>

          <If when={Boolean(props.httpStatus?.lastError)}>
            <Text class="text-xs text-destructive">{props.httpStatus?.lastError}</Text>
          </If>

          {/* Endpoint & Bearer Token card (stacked so revealed tokens never overflow buttons) */}
          <View class="min-w-0 gap-2.5 overflow-hidden rounded-lg border border-hairline bg-surface-subtle/50 p-2.5">
            <View class="min-w-0 gap-1">
              <View class="flex-row flex-wrap items-center justify-between gap-1.5">
                <Text class="text-[11px] font-medium text-muted-foreground">
                  {t("mcp.endpoint_label")}
                </Text>
                <Button
                  size="xs"
                  variant="outline"
                  icon={copiedKey() === "endpoint" ? "check" : "copy"}
                  label={copiedKey() === "endpoint" ? t("mcp.copied") : t("common.copy")}
                  onPress={() => copyWithFeedback("endpoint", effectiveEndpoint())}
                />
              </View>
              <Text class="font-mono text-[11px] leading-4 text-foreground">
                {effectiveEndpoint()}
              </Text>
            </View>

            <View class="min-w-0 gap-1.5 border-t border-hairline pt-2.5">
              <View class="flex-row flex-wrap items-center justify-between gap-1.5">
                <Text class="text-[11px] font-medium text-muted-foreground">
                  {t("mcp.token_label")}
                </Text>
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <If when={Boolean(currentToken())}>
                    <Button
                      size="xs"
                      variant="ghost"
                      icon="eye"
                      label={revealToken() ? t("mcp.hide") : t("mcp.reveal")}
                      onPress={() => revealToken.set(!revealToken())}
                    />
                    <Button
                      size="xs"
                      variant="outline"
                      icon={copiedKey() === "token" ? "check" : "copy"}
                      label={copiedKey() === "token" ? t("mcp.copied") : t("mcp.copy_token")}
                      onPress={() => copyWithFeedback("token", currentToken())}
                    />
                  </If>
                  <Button
                    size="xs"
                    variant="outline"
                    icon="refresh"
                    label={t("mcp.rotate_token")}
                    disabled={props.busy}
                    onPress={() => void props.onRotateToken()}
                  />
                </View>
              </View>
              <View class="min-w-0 overflow-hidden">
                <Text
                  class={`font-mono text-[11px] leading-4 ${
                    currentToken() && revealToken()
                      ? "text-foreground"
                      : "truncate text-muted-foreground"
                  }`}
                >
                  {currentToken()
                    ? revealToken()
                      ? currentToken()
                      : `${currentToken().slice(0, 8)}••••••••••••••••`
                    : t("mcp.token_not_generated")}
                </Text>
              </View>
            </View>
          </View>
        </View>
      </SettingsGroup>

      {/* Client Config Generator & CLI Path */}
      <SettingsGroup
        title={t("mcp.client_setup_title")}
        footnote={t("mcp.client_setup_footnote")}
      >
        <McpCliSection
          cliStatus={props.cliStatus}
          appVersion={props.appVersion}
          cliInstalling={props.cliInstalling}
          cliInstallError={props.cliInstallError}
          cliInstallNotice={props.cliInstallNotice}
          copiedKey={copiedKey()}
          onCopy={copyWithFeedback}
          onRedetectCli={props.onRedetectCli}
          onInstallCli={props.onInstallCli}
        />

        <View class="min-w-0 gap-2.5 border-t border-hairline px-3.5 py-3">
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <View class="min-w-[180px] flex-1">
              <Select
                accessibilityLabel={t("mcp.client_preset_label")}
                value={preset()}
                onChange={(v: string | null) =>
                  preset.set((v ?? "http") as ClientPreset)
                }
                options={[
                  { value: "http", label: "Streamable HTTP (JSON)" },
                  { value: "claude", label: "Claude Code (.mcp.json)" },
                  { value: "cursor", label: "Cursor (.cursor/mcp.json)" },
                  { value: "codex", label: "Codex / Shell CLI" },
                ]}
              />
            </View>
            <View class="shrink-0">
              <Button
                size="xs"
                variant="outline"
                icon={copiedKey() === "snippet" ? "check" : "copy"}
                label={copiedKey() === "snippet" ? t("mcp.copied") : t("mcp.copy_config")}
                onPress={() => copyWithFeedback("snippet", copySnippet())}
              />
            </View>
          </View>

          <View
            class="h-44 min-w-0 overflow-hidden border border-hairline bg-background"
            style={{ borderRadius: 8, borderCurve: "continuous" }}
          >
            <CodeEditor
              testID="mcp-client-snippet"
              value={snippet()}
              language={snippetLanguage()}
              readOnly
              lineNumbers={false}
              folding={false}
              class="min-h-0"
            />
          </View>
        </View>
      </SettingsGroup>

      {/* Runtime Defaults */}
      <SettingsGroup title={t("mcp.runtime_defaults_title")}>
        <SettingsItem
          label={t("mcp.default_timeout_secs")}
          description={t("mcp.default_timeout_desc")}
          first
        >
          <View class="w-24">
            <Field
              label=""
              value={String(props.draft.defaultTimeoutSecs)}
              onChange={(v: string) => {
                const secs = Math.max(1, Math.min(3600, Number(v) || 30));
                props.onUpdateDraft((p) => ({ ...p, defaultTimeoutSecs: secs }));
              }}
              monospace
            />
          </View>
        </SettingsItem>
      </SettingsGroup>
    </View>
  );
}
