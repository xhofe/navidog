import { Text, View, effect, signal, type InputRef } from "nsh";
import { Window, isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import { Button, ErrorBanner, Field, ModalDialog } from "../../../components";
import { nativeApi } from "../../../lib/native";
import {
  connectToConnection,
  masterUnlockPrompt,
  openConnectionInSession,
  passwordPrompt,
  refreshVaultStatus,
} from "../../../stores/connections";
import {
  closeConnectionManager,
  connectionManagerOpen,
  resolveActiveParentWindowId,
} from "../../../stores/workspace";
import { allocateWorkspaceForConnectionManager } from "../../../stores/workspaceSessions";

function resolveAuthParentWindow(explicitParent?: string): string {
  return resolveActiveParentWindowId(explicitParent);
}

/** Interactive prompt for connections configured with "ask password" or requiring auth credentials. */
export function PasswordPromptDialog() {
  const pwd = signal("");
  const ssh = signal("");
  const busy = signal(false);
  let pwdRef: InputRef | null = null;
  let sshRef: InputRef | null = null;
  let wasOpen = false;
  let needsInitialFocus = false;

  const showDbPassword = () => passwordPrompt()?.needsDbPassword !== false;
  const showSshSecret = () => Boolean(passwordPrompt()?.needsSshSecret);

  const focusPassword = () => {
    if (showDbPassword()) {
      pwdRef?.focus();
    } else if (showSshSecret()) {
      sshRef?.focus();
    }
  };

  effect(() => {
    const isOpen = passwordPrompt() !== null;
    if (isOpen && !wasOpen) {
      needsInitialFocus = true;
      setTimeout(() => {
        if (passwordPrompt() !== null) focusPassword();
      }, 0);
    } else if (!isOpen) {
      needsInitialFocus = false;
    }
    wasOpen = isOpen;
  });

  const dismiss = () => {
    busy.set(false);
    passwordPrompt.set(null);
    pwd.set("");
    ssh.set("");
  };

  const submit = async () => {
    const prompt = passwordPrompt();
    if (!prompt || busy()) return;
    const isStillOwner = () => {
      const cur = passwordPrompt();
      if (!cur) return false;
      return prompt.attemptId !== undefined ? cur.attemptId === prompt.attemptId : cur === prompt;
    };
    busy.set(true);
    const dbSecret = showDbPassword() ? pwd() : prompt.presetDbPassword;
    const sshSec = showSshSecret() ? ssh() : prompt.presetSshSecret;
    if (prompt.onSubmit) {
      const res = await prompt.onSubmit(dbSecret ?? null, sshSec ?? null);
      if (!isStillOwner()) return;
      busy.set(false);
      if (res.ok) {
        pwd.set("");
        ssh.set("");
        passwordPrompt.set(null);
      } else {
        if (res.error !== undefined) {
          passwordPrompt.update((p) => (p ? { ...p, error: res.error } : null));
        }
        setTimeout(focusPassword, 0);
      }
      return;
    }
    const ok = await connectToConnection(
      prompt.connectionId,
      dbSecret,
      sshSec,
      { updateActive: prompt.updateActive, onAfterAuth: prompt.onConnected },
    );
    if (!ok && !isStillOwner()) return;
    busy.set(false);
    if (ok) {
      if (isStillOwner()) {
        pwd.set("");
        ssh.set("");
      }
      if (prompt.onConnected) {
        await prompt.onConnected();
      } else if (connectionManagerOpen() || prompt.parentWindowId === "connection-manager") {
        const session = allocateWorkspaceForConnectionManager();
        await openConnectionInSession(session, prompt.connectionId);
        closeConnectionManager();
      }
    } else if (isStillOwner()) {
      setTimeout(focusPassword, 0);
    }
  };

  const description = () =>
    passwordPrompt()
      ? t("connection.ask_password_prompt", { name: passwordPrompt()!.connectionName })
      : undefined;

  const Body = () => (
    <View class="gap-3">
      <If when={showDbPassword()}>
        <Field
          testID="password-prompt-input"
          ref={(node) => {
            pwdRef = node;
            if (needsInitialFocus && showDbPassword()) setTimeout(focusPassword, 0);
          }}
          label={t("connection.password")}
          value={pwd()}
          onChange={(v: string) => pwd.set(v)}
          onSubmit={() => void submit()}
          autoFocus
          submitBehavior="submit"
          masked
        />
      </If>
      <If when={showSshSecret()}>
        <Field
          testID="password-prompt-ssh-input"
          ref={(node) => {
            sshRef = node;
            if (needsInitialFocus && !showDbPassword()) setTimeout(focusPassword, 0);
          }}
          label={t("connection.ssh_password")}
          value={ssh()}
          onChange={(v: string) => ssh.set(v)}
          onSubmit={() => void submit()}
          autoFocus={!showDbPassword()}
          submitBehavior="submit"
          masked
        />
      </If>
      <If when={passwordPrompt()?.error}>
        {(err) => <ErrorBanner message={err()} variant="inline" />}
      </If>
    </View>
  );

  const Footer = () => (
    <View class="flex-row items-center justify-end gap-2">
      <Button variant="outline" size="sm" label={t("common.cancel")} onPress={dismiss} />
      <Button
        variant="primary"
        size="sm"
        busy={busy()}
        label={t("navigator.action_open_conn")}
        onPress={() => void submit()}
      />
    </View>
  );

  if (desktopAvailable) {
    return (
      <If when={passwordPrompt()}>
        {(prompt) => (
          <Window
            id="password-prompt"
            kind="dialog"
            modal
            parent={resolveAuthParentWindow(prompt().parentWindowId)}
            open={true}
            onOpenChange={({ open }) => {
              if (!open) dismiss();
            }}
            onFocusChange={({ focused }) => {
              if (focused && needsInitialFocus) {
                needsInitialFocus = false;
                setTimeout(focusPassword, 0);
              }
            }}
            title={t("connection.ask_password_title")}
            defaultSize={{
              width: 400,
              height:
                prompt().needsDbPassword !== false && prompt().needsSshSecret ? 296 : 232,
            }}
            defaultPosition="parentCenter"
            resizable={false}
            closeOnEscape
          >
            <View testID="password-prompt-dialog" class="flex-1 justify-between bg-background">
              <View class="gap-3 p-4">
                <If when={description()}>
                  {(desc) => <Text class="text-xs text-muted-foreground">{desc()}</Text>}
                </If>
                <Body />
              </View>
              <View class="border-t border-hairline bg-surface-subtle/60 px-4 py-2.5">
                <Footer />
              </View>
            </View>
          </Window>
        )}
      </If>
    );
  }

  return (
    <ModalDialog
      testID="password-prompt-dialog"
      open={passwordPrompt() !== null}
      onOpen={focusPassword}
      onClose={dismiss}
      title={t("connection.ask_password_title")}
      description={description()}
      size="sm"
      footer={<Footer />}
    >
      <Body />
    </ModalDialog>
  );
}

/** Single-prompt dialog to unlock the master-password encrypted credential vault once per session. */
export function MasterUnlockDialog() {
  const masterPwd = signal("");
  const busy = signal(false);
  let masterPwdRef: InputRef | null = null;
  let wasOpen = false;
  let needsInitialFocus = false;

  const focusMasterPassword = () => {
    masterPwdRef?.focus();
  };

  effect(() => {
    const isOpen = masterUnlockPrompt() !== null;
    if (isOpen && !wasOpen) {
      needsInitialFocus = true;
      setTimeout(() => {
        if (masterUnlockPrompt() !== null) focusMasterPassword();
      }, 0);
    } else if (!isOpen) {
      needsInitialFocus = false;
    }
    wasOpen = isOpen;
  });

  const dismiss = () => {
    masterUnlockPrompt.set(null);
    masterPwd.set("");
  };

  const submit = () => {
    const prompt = masterUnlockPrompt();
    if (!prompt || busy()) return;
    busy.set(true);
    try {
      nativeApi.unlockVault(masterPwd());
      refreshVaultStatus();
      const cb = prompt.onUnlocked;
      masterPwd.set("");
      masterUnlockPrompt.set(null);
      cb?.();
    } catch (err) {
      masterUnlockPrompt.update((p) =>
        p ? { ...p, error: err instanceof Error ? err.message : String(err) } : null,
      );
      setTimeout(focusMasterPassword, 0);
    } finally {
      busy.set(false);
    }
  };

  const Body = () => (
    <View class="gap-3">
      <Field
        testID="master-unlock-input"
        ref={(node) => {
          masterPwdRef = node;
          if (needsInitialFocus) setTimeout(focusMasterPassword, 0);
        }}
        label={t("security.unlock_field")}
        value={masterPwd()}
        onChange={(v: string) => masterPwd.set(v)}
        onSubmit={submit}
        autoFocus
        submitBehavior="submit"
        masked
      />
      <If when={masterUnlockPrompt()?.error}>
        {(err) => <ErrorBanner message={err()} variant="inline" />}
      </If>
    </View>
  );

  const Footer = () => (
    <View class="flex-row items-center justify-end gap-2">
      <Button variant="outline" size="sm" label={t("common.cancel")} onPress={dismiss} />
      <Button
        variant="primary"
        size="sm"
        busy={busy()}
        label={t("security.unlock_cta")}
        onPress={submit}
      />
    </View>
  );

  if (desktopAvailable) {
    return (
      <If when={masterUnlockPrompt()}>
        {(prompt) => (
          <Window
            id="master-unlock"
            kind="dialog"
            modal
            parent={resolveAuthParentWindow(prompt().parentWindowId)}
            open={true}
            onOpenChange={({ open }) => {
              if (!open) dismiss();
            }}
            onFocusChange={({ focused }) => {
              if (focused && needsInitialFocus) {
                needsInitialFocus = false;
                setTimeout(focusMasterPassword, 0);
              }
            }}
            title={t("security.unlock_title")}
            defaultSize={{ width: 380, height: 188 }}
            sizeToContent="height"
            minSize={{ width: 360, height: 168 }}
            defaultPosition="parentCenter"
            resizable={false}
            closeOnEscape
          >
            <View testID="master-unlock-dialog" class="bg-background">
              <View class="gap-3 px-4 pt-3.5 pb-3">
                <Text class="text-[12.5px] leading-5 text-muted-foreground">
                  {t("security.unlock_prompt")}
                </Text>
                <Body />
              </View>
              <View class="border-t border-hairline px-4 py-3">
                <Footer />
              </View>
            </View>
          </Window>
        )}
      </If>
    );
  }

  return (
    <ModalDialog
      testID="master-unlock-dialog"
      open={masterUnlockPrompt() !== null}
      onOpen={focusMasterPassword}
      onClose={dismiss}
      title={t("security.unlock_title")}
      description={t("security.unlock_prompt")}
      size="sm"
      footer={<Footer />}
    >
      <Body />
    </ModalDialog>
  );
}
