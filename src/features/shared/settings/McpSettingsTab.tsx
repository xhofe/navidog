import { Text, View, signal } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, ErrorBanner } from "../../../components";
import {
  nativeApi,
  type CliStatus,
  type McpHttpStatus,
  type McpPolicy,
  type McpToolDescriptor,
} from "../../../lib/native";
import {
  isVaultLockedError,
  masterUnlockPrompt,
  refreshVaultStatus,
  vaultStatus,
} from "../../../stores/connections";
import { getAppVersionLabel } from "../../../stores/updater";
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

function tryLoadPolicy(): { policy: McpPolicy | null; loadError: string | null } {
  try {
    return { policy: clonePolicy(nativeApi.getMcpPolicy()), loadError: null };
  } catch (err) {
    return {
      policy: null,
      loadError: err instanceof Error ? err.message : String(err),
    };
  }
}

// Module-level CLI installer state so an in-flight GitHub download outlives
// Settings tab switches and cannot be double-triggered on remount.
const sharedCliStatus = signal<CliStatus | null>(null);
const sharedCliInstalling = signal(false);
const sharedCliInstallError = signal<string | null>(null);
const sharedCliInstallNotice = signal<string | null>(null);

async function refreshSharedCliStatus(): Promise<void> {
  try {
    const st = await nativeApi.getCliStatus();
    sharedCliStatus.set(st);
  } catch {
    // Keep fast sync path fallback if async status probe fails.
  }
}

async function runSharedCliInstall(appVersion: string): Promise<void> {
  if (sharedCliInstalling()) return;
  sharedCliInstalling.set(true);
  sharedCliInstallError.set(null);
  sharedCliInstallNotice.set(null);
  try {
    const res = await nativeApi.installCli(appVersion);
    sharedCliStatus.set({
      path: res.path,
      version: res.version,
      inPath: res.inPath,
      installDir: res.installDir,
    });
    sharedCliInstallNotice.set(
      t("mcp.cli_installed_notice", { version: res.version, path: res.path }),
    );
  } catch (err) {
    sharedCliInstallError.set(err instanceof Error ? err.message : String(err));
  } finally {
    sharedCliInstalling.set(false);
  }
}

/** Settings -> MCP & CLI central policy and Streamable HTTP management tab. */
export function McpSettingsTab() {
  const subTab = signal<McpSubTab>("access");
  const initial = tryLoadPolicy();
  const loadError = signal<string | null>(initial.loadError);
  const saved = signal<McpPolicy | null>(initial.policy);
  const draft = signal<McpPolicy | null>(initial.policy ? clonePolicy(initial.policy) : null);
  const draftRevision = signal(0);
  const dirty = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const notice = signal<string | null>(null);
  const httpStatus = signal<McpHttpStatus | null>(null);
  const catalog = nativeApi.listMcpToolCatalog();
  const appVersion = getAppVersionLabel().version;

  if (!sharedCliStatus()) {
    sharedCliStatus.set({
      path: nativeApi.detectCliPath(),
      version: null,
      inPath: true,
      installDir: "",
    });
  }
  if (!sharedCliInstalling()) {
    void refreshSharedCliStatus();
  }

  const cliStatus = (): CliStatus =>
    sharedCliStatus() ?? {
      path: null,
      version: null,
      inPath: true,
      installDir: "",
    };

  const handleInstallCli = () => runSharedCliInstall(appVersion);

  const refreshStatus = async () => {
    try {
      const st = await nativeApi.getMcpHttpStatus();
      httpStatus.set(st);
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    }
  };
  if (initial.policy) {
    void refreshStatus();
  }

  const retryInitialLoad = () => {
    const res = tryLoadPolicy();
    loadError.set(res.loadError);
    if (res.policy) {
      saved.set(clonePolicy(res.policy));
      draft.set(clonePolicy(res.policy));
      dirty.set(false);
      error.set(null);
      void refreshStatus();
    }
  };

  const updateDraft = (updater: (current: McpPolicy) => McpPolicy) => {
    const cur = draft();
    if (!cur) return;
    draft.set(updater(clonePolicy(cur)));
    draftRevision.set(draftRevision() + 1);
    dirty.set(true);
    notice.set(null);
  };

  const handleApply = async () => {
    const cur = draft();
    if (!cur) return;
    refreshVaultStatus();
    if (cur.http.enabled && vaultStatus().locked) {
      masterUnlockPrompt.set({
        error: null,
        parentWindowId: "settings",
        onUnlocked: () => {
          void handleApply();
        },
      });
      return;
    }
    const applyRev = draftRevision();
    busy.set(true);
    error.set(null);
    notice.set(null);
    try {
      const next = clonePolicy(cur);
      const st = await nativeApi.saveMcpPolicy(next);
      saved.set(clonePolicy(next));
      httpStatus.set(st);
      // Only clear dirty / reset draft if the user did not make newer edits while awaiting save.
      if (draftRevision() === applyRev) {
        draft.set(clonePolicy(next));
        dirty.set(false);
      }
      if (st.lastError) {
        error.set(st.lastError);
      } else {
        notice.set(t("mcp.saved_notice"));
      }
    } catch (err) {
      if (isVaultLockedError(err)) {
        refreshVaultStatus();
        masterUnlockPrompt.set({
          error: null,
          parentWindowId: "settings",
          onUnlocked: () => {
            void handleApply();
          },
        });
        return;
      }
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const handleCancel = () => {
    const s = saved();
    if (!s) return;
    draft.set(clonePolicy(s));
    draftRevision.set(draftRevision() + 1);
    dirty.set(false);
    error.set(null);
    notice.set(null);
  };

  const handleRotateToken = async () => {
    refreshVaultStatus();
    if (vaultStatus().locked) {
      masterUnlockPrompt.set({
        error: null,
        parentWindowId: "settings",
        onUnlocked: () => {
          void handleRotateToken();
        },
      });
      return;
    }
    busy.set(true);
    error.set(null);
    try {
      const st = await nativeApi.rotateMcpHttpToken();
      httpStatus.set(st);
      notice.set(t("mcp.token_rotated_notice"));
    } catch (err) {
      if (isVaultLockedError(err)) {
        refreshVaultStatus();
        masterUnlockPrompt.set({
          error: null,
          parentWindowId: "settings",
          onUnlocked: () => {
            void handleRotateToken();
          },
        });
        return;
      }
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const handleToggleHttp = async (enabled: boolean) => {
    if (enabled) {
      refreshVaultStatus();
      if (vaultStatus().locked) {
        masterUnlockPrompt.set({
          error: null,
          parentWindowId: "settings",
          onUnlocked: () => {
            void handleToggleHttp(true);
          },
        });
        return;
      }
    }
    busy.set(true);
    error.set(null);
    notice.set(null);
    try {
      const st = enabled ? await nativeApi.startMcpHttp() : await nativeApi.stopMcpHttp();
      httpStatus.set(st);
      const nextEnabled = st.running;
      const curSaved = saved();
      if (curSaved) {
        saved.set({
          ...clonePolicy(curSaved),
          http: { ...curSaved.http, enabled: nextEnabled },
        });
      }
      const curDraft = draft();
      if (curDraft) {
        draft.set({
          ...clonePolicy(curDraft),
          http: { ...curDraft.http, enabled: nextEnabled },
        });
      }
      if (st.lastError) {
        error.set(st.lastError);
      }
    } catch (err) {
      if (enabled && isVaultLockedError(err)) {
        refreshVaultStatus();
        masterUnlockPrompt.set({
          error: null,
          parentWindowId: "settings",
          onUnlocked: () => {
            void handleToggleHttp(true);
          },
        });
        return;
      }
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

  const hasLoadedPolicy = () => !loadError() && Boolean(draft());

  return (
    <View testID="settings-mcp-tab" class="min-w-0 gap-4">
      <If when={!hasLoadedPolicy()}>
        <View class="gap-4">
          <ErrorBanner message={`${t("mcp.load_error_title")}: ${loadError() ?? ""}`} />
          <View class="flex-row">
            <Button
              size="xs"
              variant="outline"
              icon="refresh"
              label={t("mcp.retry_load")}
              onPress={retryInitialLoad}
            />
          </View>
        </View>
      </If>

      <If when={hasLoadedPolicy()}>
        <View class="min-w-0 gap-4">
          {/* Responsive sub-tab header bar */}
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <View class="flex-row flex-wrap items-center gap-1 rounded-lg bg-surface-subtle p-1">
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

          <If when={subTab() === "access" && Boolean(draft())}>
            <McpAccessPanel
              draft={draft() as McpPolicy}
              httpStatus={httpStatus()}
              cliStatus={cliStatus()}
              appVersion={appVersion}
              cliInstalling={sharedCliInstalling()}
              cliInstallError={sharedCliInstallError()}
              cliInstallNotice={sharedCliInstallNotice()}
              busy={busy()}
              onUpdateDraft={updateDraft}
              onToggleHttp={handleToggleHttp}
              onRotateToken={handleRotateToken}
              onRedetectCli={() => {
                sharedCliInstallError.set(null);
                void refreshSharedCliStatus();
              }}
              onInstallCli={handleInstallCli}
            />
          </If>

          <If when={subTab() === "capabilities" && Boolean(draft())}>
            <McpCapabilitiesPanel
              draft={draft() as McpPolicy}
              catalog={catalog as McpToolDescriptor[]}
              onUpdateDraft={updateDraft}
            />
          </If>

          <If when={subTab() === "permissions" && Boolean(draft())}>
            <McpPermissionsPanel draft={draft() as McpPolicy} onUpdateDraft={updateDraft} />
          </If>

          {/* Responsive Draft Apply / Cancel bar */}
          <If when={dirty()}>
            <View
              class="flex-row flex-wrap items-center justify-between gap-2.5 border border-border bg-card px-3.5 py-2.5"
              style={{ borderRadius: 10, borderCurve: "continuous" }}
            >
              <Text class="min-w-[160px] flex-1 text-xs text-muted-foreground">
                {t("mcp.draft_hint")}
              </Text>
              <View class="shrink-0 flex-row items-center gap-2">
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
      </If>
    </View>
  );
}
