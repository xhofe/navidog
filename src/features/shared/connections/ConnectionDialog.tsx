import { Scroll, Text, View, batch, cleanup, computed, effect, platform, signal, untracked } from "nsh";
import { Window, isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  CopyErrorButton,
  ErrorBanner,
  Icon,
  ModalDialog,
  Tabs,
  TextInput,
  WindowTitleBar,
} from "../../../components";
import {
  type ConnectionConfig,
  type Dialect,
  nativeApi,
} from "../../../lib/native";
import {
  classifyAuthError,
  connectAndOpenWorkspace,
  connectToConnection,
  createDefaultConnection,
  getConnectionById,
  groups,
  isVaultLockedError,
  masterUnlockPrompt,
  nextPasswordPromptAttemptId,
  openConnectionInSession,
  passwordPrompt,
  refreshVaultStatus,
  saveConnectionConfig,
  vaultStatus,
} from "../../../stores/connections";
import {
  closeConnectionDialog,
  connectionDialogState,
  markWindowFocused,
} from "../../../stores/workspace";
import { settings } from "../../../stores/settings";
import { getWorkspaceSession } from "../../../stores/workspaceSessions";
import { ConnectionFormTabs, type ConnectionTab } from "./ConnectionFormTabs";
import { DIALECTS, DialectPickerStep } from "./DialectPickerStep";

export { MasterUnlockDialog, PasswordPromptDialog } from "./AuthDialogs";

type WizardStep = "pick" | "form";

/**
 * Navicat-style 2-step New Connection wizard (Step 1: pick database engine, Step 2: form)
 * and direct edit window for existing connections.
 */
export function ConnectionDialog() {
  const step = signal<WizardStep>("pick");
  const pickedDialect = signal<Dialect>("postgres");
  const tab = signal<ConnectionTab>("general");
  const draft = signal<ConnectionConfig>(createDefaultConnection("postgres"));
  const dbPassword = signal("");
  const sshSecret = signal("");
  const uriInput = signal("");
  const testing = signal(false);
  const saving = signal(false);
  const testResult = signal<{ ok: boolean; message: string } | null>(null);
  const formError = signal<string | null>(null);

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  effect(() => {
    const state = connectionDialogState();
    if (!state.open) return;
    queueMicrotask(() => {
      if (disposed || connectionDialogState() !== state) return;
      batch(() => {
        testResult.set(null);
        formError.set(null);
        uriInput.set("");
        tab.set("general");
        dbPassword.set("");
        sshSecret.set("");
        if (state.editId) {
          const existing = untracked(() => getConnectionById(state.editId));
          if (existing) {
            draft.set({
              ...existing,
              ssl: { ...existing.ssl },
              ssh: { ...existing.ssh },
              redis: existing.redis
                ? { ...existing.redis, nodes: [...(existing.redis.nodes ?? [])] }
                : { mode: "standalone", db: 0, sentinelMasterName: null, nodes: [], keySeparator: ":" },
              extraParams: { ...(existing.extraParams ?? {}) },
            });
            step.set("form");
            return;
          }
        }
        draft.set(createDefaultConnection("postgres"));
        pickedDialect.set("postgres");
        step.set("pick");
      });
    });
  });

  const patch = (partial: Partial<ConnectionConfig>) => {
    draft.update((cur) => ({ ...cur, ...partial }));
  };

  const selectDialect = (d: Dialect) => {
    const meta = DIALECTS.find((x) => x.value === d)!;
    draft.update((cur) => ({
      ...cur,
      dialect: d,
      port: meta.defaultPort,
      host: d === "sqlite" ? "" : cur.host || "127.0.0.1",
      username:
        d === "sqlite" || d === "redis"
          ? ""
          : cur.username || meta.defaultUser,
      database:
        d === "postgres"
          ? cur.dialect === "redis" || !cur.database
            ? "postgres"
            : cur.database
          : d === "redis"
            ? String(cur.redis?.db ?? 0)
            : d === "sqlite"
              ? null
              : cur.dialect === "redis" || cur.database === "postgres"
                ? null
                : cur.database,
      sqlitePath: d === "sqlite" ? cur.sqlitePath || ":memory:" : cur.sqlitePath,
      redis:
        cur.redis ?? {
          mode: "standalone",
          db: 0,
          sentinelMasterName: null,
          nodes: [],
          keySeparator: ":",
        },
    }));
    if (d === "sqlite" && (tab() === "ssl" || tab() === "ssh")) {
      tab.set("general");
    }
  };

  const handleImportUri = () => {
    const raw = uriInput().trim();
    if (!raw) return;
    try {
      const parsed = nativeApi.parseUri(raw);
      const prev = draft();
      draft.set({
        ...parsed.config,
        id: prev.id,
        aiPolicy: prev.aiPolicy,
        aiRules: prev.aiRules,
        readOnly: prev.readOnly,
        isProduction: prev.isProduction,
        safeMode: prev.safeMode,
      });
      if (parsed.password) dbPassword.set(parsed.password);
      formError.set(null);
    } catch (err) {
      formError.set(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTest = async (
    overrideDbPwd?: string | null,
    overrideSshSec?: string | null,
  ) => {
    const cur = draft();
    const effectiveDbPwd = overrideDbPwd ?? (dbPassword() || null);
    const effectiveSshSec = overrideSshSec ?? (sshSecret() || null);

    refreshVaultStatus();
    if (vaultStatus().locked && cur.id) {
      const needsSavedDb =
        cur.dialect !== "sqlite" &&
        !effectiveDbPwd &&
        cur.savePassword &&
        nativeApi.hasSavedPassword(cur.id);
      const needsSavedSsh =
        cur.ssh.enabled &&
        !effectiveSshSec &&
        cur.ssh.saveSecret &&
        nativeApi.hasSavedSshSecret(cur.id);
      if (needsSavedDb || needsSavedSsh) {
        masterUnlockPrompt.set({
          error: null,
          parentWindowId: "connection-editor",
          onUnlocked: () => {
            void handleTest(overrideDbPwd, overrideSshSec);
          },
        });
        return;
      }
    }

    testing.set(true);
    testResult.set(null);
    formError.set(null);
    try {
      const res = await nativeApi.testConnection(cur, effectiveDbPwd, effectiveSshSec);
      testResult.set({
        ok: true,
        message: t("connection.test_success", { version: res.version, ms: res.latencyMs }),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isVaultLockedError(err)) {
        refreshVaultStatus();
        masterUnlockPrompt.set({
          error: null,
          parentWindowId: "connection-editor",
          onUnlocked: () => {
            void handleTest(overrideDbPwd, overrideSshSec);
          },
        });
        return;
      }
      const authNeed = classifyAuthError(err, cur);
      if (authNeed) {
        const hadSavedOrTyped =
          (authNeed.needsDbPassword &&
            (Boolean(effectiveDbPwd) || Boolean(cur.id && nativeApi.hasSavedPassword(cur.id)))) ||
          (authNeed.needsSshSecret &&
            (Boolean(effectiveSshSec) || Boolean(cur.id && nativeApi.hasSavedSshSecret(cur.id))));
        const attemptId = nextPasswordPromptAttemptId();
        passwordPrompt.set({
          attemptId,
          connectionId: cur.id || "connection-editor-test",
          connectionName: cur.name.trim() || `${cur.dialect}@${cur.host}:${cur.port}`,
          needsDbPassword: authNeed.needsDbPassword,
          needsSshSecret: authNeed.needsSshSecret,
          presetDbPassword: effectiveDbPwd,
          presetSshSecret: effectiveSshSec,
          error: hadSavedOrTyped ? msg : null,
          parentWindowId: "connection-editor",
          onSubmit: async (promptDbPwd, promptSshSec) => {
            const nextDbPwd = promptDbPwd ?? effectiveDbPwd;
            const nextSshSec = promptSshSec ?? effectiveSshSec;
            try {
              const res = await nativeApi.testConnection(cur, nextDbPwd, nextSshSec);
              if (promptDbPwd !== null) dbPassword.set(promptDbPwd);
              if (promptSshSec !== null) sshSecret.set(promptSshSec);
              testResult.set({
                ok: true,
                message: t("connection.test_success", {
                  version: res.version,
                  ms: res.latencyMs,
                }),
              });
              return { ok: true };
            } catch (retryErr) {
              const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
              const nextAuth = classifyAuthError(retryErr, cur);
              const activePrompt = passwordPrompt();
              if (
                activePrompt &&
                activePrompt.attemptId === attemptId &&
                nextAuth &&
                ((nextAuth.needsDbPassword && activePrompt.needsDbPassword === false) ||
                  (nextAuth.needsSshSecret && !activePrompt.needsSshSecret))
              ) {
                passwordPrompt.set({
                  ...activePrompt,
                  needsDbPassword: nextAuth.needsDbPassword,
                  needsSshSecret: nextAuth.needsSshSecret,
                  presetDbPassword: nextDbPwd,
                  presetSshSecret: nextSshSec,
                  error: null,
                });
                return { ok: false };
              }
              return { ok: false, error: retryMsg };
            }
          },
        });
        return;
      }
      testResult.set({
        ok: false,
        message: t("connection.test_failed", { error: msg }),
      });
    } finally {
      testing.set(false);
    }
  };

  const handleSave = async () => {
    const cur = { ...draft() };
    if (!cur.name.trim()) {
      cur.name =
        cur.dialect === "sqlite"
          ? cur.sqlitePath || "SQLite"
          : `${cur.dialect}@${cur.host}:${cur.port}`;
    }
    saving.set(true);
    try {
      const dialogState = connectionDialogState();
      const isEditing = Boolean(dialogState.editId);
      const targetSessionId = dialogState.targetSessionId ?? null;
      const saved = saveConnectionConfig(cur, dbPassword() || null, sshSecret() || null);
      closeConnectionDialog();
      if (!isEditing && (saved.dialect === "sqlite" || saved.savePassword)) {
        if (settings().uiStyle === "navicat") {
          void connectToConnection(
            saved.id,
            dbPassword() || null,
            sshSecret() || null,
            { updateActive: true },
          );
        } else if (targetSessionId) {
          const targetSession = getWorkspaceSession(targetSessionId);
          void openConnectionInSession(
            targetSession,
            saved.id,
            dbPassword() || null,
            sshSecret() || null,
          );
        } else {
          // Authenticate before allocating a workspace window so a password/unlock prompt
          // is never bound to an extra session that gets torn down on failed initial auth.
          void connectToConnection(
            saved.id,
            dbPassword() || null,
            sshSecret() || null,
            {
              updateActive: false,
              onAfterAuth: async () => {
                await connectAndOpenWorkspace(saved.id);
              },
            },
          ).then((ok) => {
            if (ok) {
              void connectAndOpenWorkspace(saved.id);
            }
          });
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isVaultLockedError(err)) {
        refreshVaultStatus();
        masterUnlockPrompt.set({
          error: null,
          parentWindowId: "connection-editor",
          onUnlocked: () => {
            void handleSave();
          },
        });
        return;
      }
      formError.set(msg);
    } finally {
      saving.set(false);
    }
  };

  const isEditing = computed(() => Boolean(connectionDialogState().editId));
  const isSqlite = computed(() => draft().dialect === "sqlite");
  const selectedMeta = computed(
    () => DIALECTS.find((d) => d.value === draft().dialect) ?? DIALECTS[0],
  );
  const windowTitle = computed(() => {
    const base = isEditing() ? t("connection.title_edit") : t("connection.title_new");
    return step() === "form" ? `${base} — ${selectedMeta().label}` : base;
  });

  const formTabs = () =>
    isSqlite()
      ? [
          { id: "general", label: t("connection.tab_general") },
          { id: "advanced", label: t("connection.tab_advanced") },
        ]
      : [
          { id: "general", label: t("connection.tab_general") },
          { id: "ssl", label: t("connection.tab_ssl") },
          { id: "ssh", label: t("connection.tab_ssh") },
          { id: "advanced", label: t("connection.tab_advanced") },
        ];

  const showForm = () => {
    // Browsing the list after Back must not overwrite the user's connection details.
    if (pickedDialect() !== draft().dialect) selectDialect(pickedDialect());
    step.set("form");
  };

  const FormBody = () => (
    <View class={step() === "pick" ? "grow justify-center" : "gap-3.5"}>
      <If when={step() === "pick"}>
        <DialectPickerStep
          selected={pickedDialect()}
          onSelect={(dialect) => pickedDialect.set(dialect)}
          onConfirm={showForm}
        />
      </If>

      <If when={step() === "form"}>
        <>
          {/* Quick URI import (for server dialects) */}
          <If when={!isSqlite()}>
            <View class="flex-row items-center gap-2">
              <TextInput
                value={uriInput()}
                onChange={(v: string) => uriInput.set(v)}
                placeholder={t("connection.uri_placeholder")}
                monospace
                class="flex-1"
              />
              <Button
                variant="outline"
                size="sm"
                label={t("connection.parse_uri")}
                onPress={handleImportUri}
              />
            </View>
          </If>

          <Tabs
            value={tab()}
            onChange={(v: string) => tab.set(v as ConnectionTab)}
            items={formTabs()}
          />

          <ConnectionFormTabs
            tab={tab()}
            draft={draft()}
            groups={groups()}
            isSqlite={isSqlite()}
            dbPassword={dbPassword()}
            onDbPasswordChange={(v) => dbPassword.set(v)}
            sshSecret={sshSecret()}
            onSshSecretChange={(v) => sshSecret.set(v)}
            patch={patch}
          />

          <If when={testResult()}>
            {(res) => (
              <View
                class="flex-row items-center gap-2 border border-border bg-card px-3 py-2"
                style={{ borderRadius: 8, borderCurve: "continuous" }}
              >
                <Badge
                  label={res().ok ? "OK" : "ERR"}
                  tone={res().ok ? "success" : "danger"}
                />
                <Text class="flex-1 text-xs text-foreground">{res().message}</Text>
                <If when={!res().ok}>
                  <CopyErrorButton text={res().message} />
                </If>
              </View>
            )}
          </If>

          <If when={formError()}>
            {(err) => <ErrorBanner message={err()} variant="box" />}
          </If>
        </>
      </If>
    </View>
  );

  const ActionFooter = () => (
    <View class="flex-1 flex-row items-center justify-between">
      <View class="flex-row items-center gap-2">
        <If when={step() === "form" && !isEditing()}>
          <Button
            variant="ghost"
            size="sm"
            icon="arrow-left"
            label={t("common.back")}
            onPress={() => {
              testResult.set(null);
              formError.set(null);
              pickedDialect.set(draft().dialect);
              step.set("pick");
            }}
          />
        </If>
        <If when={step() === "form"}>
          <Button
            variant="outline"
            size="sm"
            busy={testing()}
            label={testing() ? t("connection.testing") : t("connection.test_connection")}
            onPress={() => void handleTest()}
          />
        </If>
      </View>

      <View class="flex-row items-center gap-2">
        <Button variant="outline" size="sm" label={t("common.cancel")} onPress={closeConnectionDialog} />
        <If when={step() === "pick"}>
          <Button
            variant="primary"
            size="sm"
            iconRight="arrow-right"
            label={t("common.next")}
            onPress={showForm}
          />
        </If>
        <If when={step() === "form"}>
          <Button
            variant="primary"
            size="sm"
            busy={saving()}
            label={t("common.save")}
            onPress={() => void handleSave()}
          />
        </If>
      </View>
    </View>
  );

  const ConnectionWindowBody = () => {
    const isMac = platform.os === "macos";
    return (
      <View
        testID="connection-dialog"
        class={`flex-1 ${isMac ? "bg-transparent" : "bg-background"}`}
      >
        <View
          macos={
            isMac
              ? { backdrop: { material: "titlebar", blending: "withinWindow", state: "followsWindowActiveState" } }
              : undefined
          }
          class={`shrink-0 border-b border-hairline ${isMac ? "bg-transparent" : "bg-sidebar"}`}
        >
          <WindowTitleBar class="min-h-[44px] flex-row items-center justify-between">
            <View class="flex-row items-center gap-2 px-3">
              <Icon name={step() === "form" ? selectedMeta().icon : "database"} size={14} tone="primary" />
              <Text class="text-[13px] font-semibold text-foreground">{windowTitle()}</Text>
            </View>
          </WindowTitleBar>
        </View>

        <Scroll
          class={step() === "pick" ? "flex-1 bg-surface-subtle" : "flex-1 bg-background"}
          contentClass={step() === "pick" ? "grow px-5 py-4" : "p-5"}
        >
          <FormBody />
        </Scroll>

        <View class="shrink-0 flex-row items-center border-t border-hairline bg-surface-subtle px-5 py-3">
          <ActionFooter />
        </View>
      </View>
    );
  };

  if (desktopAvailable) {
    const isMac = platform.os === "macos";
    return (
      <Window
        id="connection-editor"
        kind="normal"
        open={connectionDialogState().open}
        onOpenChange={({ open }) => {
          if (!open) closeConnectionDialog();
        }}
        onFocusChange={({ focused }) => {
          if (focused) markWindowFocused("connection-editor");
        }}
        title={windowTitle()}
        defaultSize={{ width: 660, height: 560 }}
        minSize={{ width: 560, height: 460 }}
        defaultPosition="center"
        titleBar={
          isMac
            ? { style: "hidden", height: 44, controlsOffset: { x: 16, y: 15 } }
            : { style: "default" }
        }
        backdrop={isMac ? "sidebar" : "none"}
        closeOnEscape
      >
        <ConnectionWindowBody />
      </Window>
    );
  }

  return (
    <ModalDialog
      testID="connection-dialog"
      open={connectionDialogState().open}
      onClose={closeConnectionDialog}
      title={windowTitle()}
      size="lg"
      footer={<ActionFooter />}
    >
      <FormBody />
    </ModalDialog>
  );
}
