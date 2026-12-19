import { Text, View, signal } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, ErrorBanner } from "../../components";
import {
  nativeApi,
  type McpHttpStatus,
  type McpPolicy,
  type McpToolDescriptor,
} from "../../lib/native";
import { McpAccessPanel } from "./McpAccessPanel";
import { McpCapabilitiesPanel } from "./McpCapabilitiesPanel";
import { McpPermissionsPanel } from "./McpPermissionsPanel";

type McpSubTab = "access" | "capabilities" | "permissions";

function clonePolicy(p: McpPolicy): McpPolicy {
  const rules: McpPolicy["connectionRules"] = {};
  for (const [k, rule] of Object.entries(p.connectionRules ?? {})) {
    if (!rule) continue;
    rules[k] = {
      permission: rule.permission ?? null,
      databaseAccess: rule.databaseAccess,
      selectedDatabases: [...(rule.selectedDatabases ?? [])],
      databasePermissions: { ...(rule.databasePermissions ?? {}) },
    };
  }
  return {
    globalPermission: p.globalPermission,
    connectionAccess: p.connectionAccess,
    selectedConnectionIds: [...(p.selectedConnectionIds ?? [])],
    connectionRules: rules,
    disabledTools: [...(p.disabledTools ?? [])],
    toolAllowlist: p.toolAllowlist ? [...p.toolAllowlist] : null,
    defaultTimeoutSecs: p.defaultTimeoutSecs,
    http: {
      enabled: p.http.enabled,
      bindHost: p.http.bindHost,
      port: p.http.port,
      path: p.http.path,
      allowRemote: p.http.allowRemote,
      allowedHosts: [...(p.http.allowedHosts ?? [])],
      allowedOrigins: [...(p.http.allowedOrigins ?? [])],
    },
  };
}

/** Settings -> MCP & CLI central policy and Streamable HTTP management tab. */
export function McpSettingsTab() {
  const subTab = signal<McpSubTab>("access");
  const initialPolicy = nativeApi.getMcpPolicy();
  const saved = signal<McpPolicy>(clonePolicy(initialPolicy));
  const draft = signal<McpPolicy>(clonePolicy(initialPolicy));
  const dirty = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const notice = signal<string | null>(null);
  const httpStatus = signal<McpHttpStatus | null>(null);
  const catalog = nativeApi.listMcpToolCatalog();
  const cliPath = signal<string | null>(nativeApi.detectCliPath());

  const refreshStatus = async () => {
    try {
      const st = await nativeApi.getMcpHttpStatus();
      httpStatus.set(st);
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    }
  };
  void refreshStatus();

  const updateDraft = (updater: (current: McpPolicy) => McpPolicy) => {
    draft.set(updater(clonePolicy(draft())));
    dirty.set(true);
    notice.set(null);
  };

  const handleApply = async () => {
    busy.set(true);
    error.set(null);
    notice.set(null);
    try {
      const next = clonePolicy(draft());
      const st = await nativeApi.saveMcpPolicy(next);
      saved.set(clonePolicy(next));
      draft.set(clonePolicy(next));
      dirty.set(false);
      httpStatus.set(st);
      notice.set(t("mcp.saved_notice"));
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const handleCancel = () => {
    draft.set(clonePolicy(saved()));
    dirty.set(false);
    error.set(null);
    notice.set(null);
  };

  const handleRotateToken = async () => {
    busy.set(true);
    error.set(null);
    try {
      const st = await nativeApi.rotateMcpHttpToken();
      httpStatus.set(st);
      notice.set(t("mcp.token_rotated_notice"));
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const handleQuickToggleHttp = async (start: boolean) => {
    busy.set(true);
    error.set(null);
    try {
      const st = start ? await nativeApi.startMcpHttp() : await nativeApi.stopMcpHttp();
      httpStatus.set(st);
      const updated = nativeApi.getMcpPolicy();
      saved.set(clonePolicy(updated));
      if (!dirty()) {
        draft.set(clonePolicy(updated));
      } else {
        draft.set({
          ...clonePolicy(draft()),
          http: { ...draft().http, enabled: start },
        });
      }
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const tabs: { id: McpSubTab; label: () => string }[] = [
    { id: "access", label: () => t("mcp.subtab_access") },
    { id: "capabilities", label: () => t("mcp.subtab_capabilities") },
    { id: "permissions", label: () => t("mcp.subtab_permissions") },
  ];

  return (
    <View testID="settings-mcp-tab" class="gap-4">
      {/* Sub-tab header bar */}
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1 rounded-lg bg-surface-subtle p-1">
          {tabs.map((item) => {
            const active = () => subTab() === item.id;
            return (
              <Button
                testID={`mcp-subtab-${item.id}`}
                size="xs"
                variant={active() ? "primary" : "ghost"}
                label={item.label()}
                onPress={() => subTab.set(item.id)}
              />
            );
          })}
        </View>
        <If when={dirty()}>
          <Badge label={t("mcp.unsaved_draft")} tone="warning" />
        </If>
      </View>

      <If when={Boolean(error())}>
        <ErrorBanner message={error() ?? ""} />
      </If>

      <If when={Boolean(notice())}>
        <View
          class="border border-primary/30 bg-primary/8 px-3 py-2"
          style={{ borderRadius: 8, borderCurve: "continuous" }}
        >
          <Text class="text-xs text-primary">{notice()}</Text>
        </View>
      </If>

      <If when={subTab() === "access"}>
        <McpAccessPanel
          draft={draft()}
          httpStatus={httpStatus()}
          cliPath={cliPath()}
          busy={busy()}
          onUpdateDraft={updateDraft}
          onRotateToken={handleRotateToken}
          onQuickToggleHttp={handleQuickToggleHttp}
          onRedetectCli={() => cliPath.set(nativeApi.detectCliPath())}
        />
      </If>

      <If when={subTab() === "capabilities"}>
        <McpCapabilitiesPanel
          draft={draft()}
          catalog={catalog as McpToolDescriptor[]}
          onUpdateDraft={updateDraft}
        />
      </If>

      <If when={subTab() === "permissions"}>
        <McpPermissionsPanel draft={draft()} onUpdateDraft={updateDraft} />
      </If>

      {/* Draft Apply / Cancel bar */}
      <If when={dirty()}>
        <View
          class="flex-row items-center justify-between border border-border bg-card px-3.5 py-2.5"
          style={{ borderRadius: 10, borderCurve: "continuous" }}
        >
          <Text class="text-xs text-muted-foreground">{t("mcp.draft_hint")}</Text>
          <View class="flex-row items-center gap-2">
            <Button
              testID="mcp-cancel-btn"
              size="xs"
              variant="outline"
              label={t("common.cancel")}
              disabled={busy()}
              onPress={handleCancel}
            />
            <Button
              testID="mcp-apply-btn"
              size="xs"
              variant="primary"
              label={t("mcp.apply_and_save")}
              disabled={busy()}
              onPress={() => void handleApply()}
            />
          </View>
        </View>
      </If>
    </View>
  );
}
