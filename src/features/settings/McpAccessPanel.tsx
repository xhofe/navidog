import { Clipboard, Text, View, signal } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, Field, Select, Switch } from "../../components";
import type { McpHttpStatus, McpPolicy } from "../../lib/native";
import { SettingsGroup, SettingsItem } from "./SettingsShared";

type ClientPreset = "claude" | "cursor" | "codex" | "http";

export interface McpAccessPanelProps {
  draft: McpPolicy;
  httpStatus: McpHttpStatus | null;
  cliPath: string | null;
  busy: boolean;
  onUpdateDraft: (updater: (current: McpPolicy) => McpPolicy) => void;
  onRotateToken: () => Promise<void>;
  onQuickToggleHttp: (start: boolean) => Promise<void>;
  onRedetectCli: () => void;
}

function buildClientSnippet(
  preset: ClientPreset,
  cliCommand: string,
  endpoint: string,
  token: string,
): string {
  if (preset === "codex") {
    return [
      `# 1. Install built-in Navidog CLI skill once`,
      `${cliCommand} agent setup`,
      ``,
      `# 2. Query or inspect schema from shell`,
      `${cliCommand} connections list --json`,
      `${cliCommand} context local --tables users,orders`,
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
  const preset = signal<ClientPreset>("claude");
  const revealToken = signal(false);
  const copiedKey = signal<string | null>(null);

  const copyWithFeedback = (key: string, text: string) => {
    void Clipboard.writeText(text);
    copiedKey.set(key);
    setTimeout(() => {
      if (copiedKey() === key) copiedKey.set(null);
    }, 1500);
  };

  const cliCommand = () => props.cliPath || "navidog";
  const effectiveEndpoint = () =>
    props.httpStatus?.endpoint ||
    `http://${props.draft.http.bindHost || "127.0.0.1"}:${props.draft.http.port || 5225}${
      props.draft.http.path.startsWith("/") ? props.draft.http.path : `/${props.draft.http.path}`
    }`;
  const currentToken = () => props.httpStatus?.token ?? "";
  const snippet = () =>
    buildClientSnippet(preset(), cliCommand(), effectiveEndpoint(), currentToken());

  return (
    <View class="gap-5">
      {/* Desktop Streamable HTTP Server */}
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
              checked={props.draft.http.enabled}
              onChange={(enabled: boolean) =>
                props.onUpdateDraft((p) => ({ ...p, http: { ...p.http, enabled } }))
              }
            />
          </View>
        </SettingsItem>

        <View class="gap-3 border-t border-hairline px-3.5 py-3">
          <View class="flex-row gap-2.5">
            <Field
              label={t("mcp.http_bind_host")}
              value={props.draft.http.bindHost}
              onChange={(bindHost: string) =>
                props.onUpdateDraft((p) => ({ ...p, http: { ...p.http, bindHost } }))
              }
              placeholder="127.0.0.1"
              monospace
              class="flex-1"
            />
            <Field
              label={t("mcp.http_port")}
              value={String(props.draft.http.port)}
              onChange={(v: string) => {
                const port = Math.max(1, Math.min(65535, Number(v) || 5225));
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
                placeholder="192.168.1.10:5225"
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

          {/* Live endpoint & Bearer token actions */}
          <View class="gap-2 rounded-lg border border-hairline bg-surface-subtle/50 p-2.5">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="truncate font-mono text-[11px] text-foreground">
                {effectiveEndpoint()}
              </Text>
              <View class="flex-row items-center gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  icon={copiedKey() === "endpoint" ? "check" : "copy"}
                  label={t("common.copy")}
                  onPress={() => copyWithFeedback("endpoint", effectiveEndpoint())}
                />
                <Button
                  size="xs"
                  variant={props.httpStatus?.running ? "outline" : "primary"}
                  icon={props.httpStatus?.running ? "square" : "play"}
                  label={props.httpStatus?.running ? t("mcp.http_stop") : t("mcp.http_start")}
                  disabled={props.busy}
                  onPress={() => void props.onQuickToggleHttp(!props.httpStatus?.running)}
                />
              </View>
            </View>

            <View class="flex-row items-center justify-between gap-2 border-t border-hairline pt-2">
              <Text class="truncate font-mono text-[11px] text-muted-foreground">
                {currentToken()
                  ? revealToken()
                    ? currentToken()
                    : `${currentToken().slice(0, 8)}••••••••••••••••`
                  : t("mcp.token_not_generated")}
              </Text>
              <View class="flex-row items-center gap-1.5">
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
                    label={t("mcp.copy_token")}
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
          </View>
        </View>
      </SettingsGroup>

      {/* Client Config Generator & CLI Path */}
      <SettingsGroup
        title={t("mcp.client_setup_title")}
        footnote={t("mcp.client_setup_footnote")}
      >
        <SettingsItem
          label={t("mcp.cli_binary_path")}
          description={props.cliPath ?? t("mcp.cli_not_detected")}
          first
        >
          <Button
            size="xs"
            variant="outline"
            icon="refresh"
            label={t("common.refresh")}
            onPress={props.onRedetectCli}
          />
        </SettingsItem>

        <View class="gap-2.5 border-t border-hairline px-3.5 py-3">
          <View class="flex-row items-center justify-between gap-2">
            <View class="w-56">
              <Select
                accessibilityLabel={t("mcp.client_preset_label")}
                value={preset()}
                onChange={(v: string | null) =>
                  preset.set((v ?? "claude") as ClientPreset)
                }
                options={[
                  { value: "claude", label: "Claude Code (.mcp.json)" },
                  { value: "cursor", label: "Cursor (.cursor/mcp.json)" },
                  { value: "codex", label: "Codex / Shell CLI" },
                  { value: "http", label: "Streamable HTTP (JSON)" },
                ]}
              />
            </View>
            <Button
              size="xs"
              variant="outline"
              icon={copiedKey() === "snippet" ? "check" : "copy"}
              label={copiedKey() === "snippet" ? t("mcp.copied") : t("mcp.copy_config")}
              onPress={() => copyWithFeedback("snippet", snippet())}
            />
          </View>

          <View
            class="border border-hairline bg-surface-subtle/60 p-3"
            style={{ borderRadius: 8, borderCurve: "continuous" }}
          >
            <Text class="font-mono text-[11px] leading-4 text-foreground">{snippet()}</Text>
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
