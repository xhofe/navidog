import { cleanup, mount, platform } from "nsh";
import { Application, Window, isAvailable as desktopAvailable } from "nsh/desktop";
import { NavicatAppShell } from "./src/features/navicat/shell/NavicatAppShell";
import {
  ConnectionDialog,
  MasterUnlockDialog,
  PasswordPromptDialog,
} from "./src/features/shared/connections/ConnectionDialog";
import { SettingsDialog } from "./src/features/shared/settings/SettingsDialog";
import { ConnectionManagerWindow } from "./src/features/tableplus/connections/ConnectionManagerWindow";
import { TablePlusAppShell } from "./src/features/tableplus/shell/TablePlusAppShell";
import {
  closeConnectionManager,
  connectionManagerOpen,
  ensureObjectsHomeTabInMain,
  hydrateWorkspace,
  mainWindowOpen,
  openConnectionManager,
  openMainWindow,
  removeObjectsHomeTabFromMain,
  syncActiveTabToMainDock,
} from "./src/stores/workspace";
import {
  extraWorkspaceSessions,
  mainWorkspaceSession,
  markWorkspaceFocused,
  requestCloseExtraWorkspaceSession,
} from "./src/stores/workspaceSessions";
import {
  bindReloadSnapshotSync,
  flushReloadSnapshotOnTeardown,
  restoreInProcessReloadState,
} from "./src/stores/reloadState";
import { bindDesktopMenu, bindGlobalShortcuts } from "./src/lib/shortcuts";
import { bindSettingsEffects, hydrateSettings, settings } from "./src/stores/settings";
import {
  getConnectionById,
  getLastConnectedId,
  hydrateRecentConnections,
  loadConnectionStore,
  openConnectionInSession,
} from "./src/stores/connections";
import { runUpdateCheck } from "./src/stores/updater";

function Root() {
  bindSettingsEffects();
  loadConnectionStore();
  bindDesktopMenu();
  bindReloadSnapshotSync();

  const unbindShortcuts = bindGlobalShortcuts();
  cleanup(() => {
    flushReloadSnapshotOnTeardown();
    unbindShortcuts();
  });

  void Promise.all([hydrateSettings(), hydrateRecentConnections(), hydrateWorkspace()]).then(
    async () => {
      if (settings().autoCheckUpdates) {
        void runUpdateCheck(true);
      }
      if (await restoreInProcessReloadState()) {
        return;
      }

      if (settings().uiStyle === "navicat") {
        ensureObjectsHomeTabInMain();
        closeConnectionManager();
        openMainWindow();
        return;
      }

      removeObjectsHomeTabFromMain();
      const behavior = settings().startupBehavior;
      if (behavior === "restore-last-connection") {
        const lastId = getLastConnectedId();
        if (lastId) {
          openMainWindow();
          closeConnectionManager();
          const ok = await openConnectionInSession(mainWorkspaceSession, lastId);
          if (!ok && desktopAvailable) {
            openConnectionManager();
          }
          return;
        }
      }
      if (desktopAvailable) {
        openConnectionManager();
      } else {
        openMainWindow();
        openConnectionManager();
      }
    },
  );

  if (desktopAvailable) {
    // macOS keeps the Dock icon after the last window closes and asks the app to show itself again.
    const stop = Application.on("reopen", () => {
      if (settings().uiStyle === "navicat") {
        openMainWindow();
        return;
      }
      if (mainWindowOpen()) {
        openMainWindow();
      } else if (extraWorkspaceSessions().length > 0) {
        const first = extraWorkspaceSessions()[0];
        const win = Window.get(first.windowId);
        win?.show();
        win?.focus();
      } else if (connectionManagerOpen()) {
        openConnectionManager();
      } else if (settings().startupBehavior === "restore-last-connection") {
        openMainWindow();
      } else {
        openConnectionManager();
      }
    });
    cleanup(stop);
  }

  const windowTitleForSession = (session: typeof mainWorkspaceSession): string => {
    const conn = getConnectionById(session.activeConnectionId());
    const db = session.activeDatabase();
    if (conn && db) return `${conn.name} : ${db} — Navidog`;
    if (conn) return `${conn.name} — Navidog`;
    return "Navidog";
  };

  return (
    <>
      <Window
        id="main"
        open={mainWindowOpen()}
        onOpenChange={({ open }) => {
          if (!open) mainWindowOpen.set(false);
        }}
        onFocusChange={({ focused }) => {
          if (focused) {
            markWorkspaceFocused("main");
            syncActiveTabToMainDock();
          }
        }}
        title={windowTitleForSession(mainWorkspaceSession)}
        defaultSize={{ width: 1280, height: 800 }}
        titleBar={{
          style: "hidden",
          height: 48,
          ...(platform.os === "macos" ? { controlsOffset: { x: 16, y: 17 } } : {}),
        }}
        backdrop={platform.os === "macos" ? "sidebar" : "none"}
        minSize={{ width: 960, height: 620 }}
      >
        <If
          when={settings().uiStyle === "navicat"}
          else={<TablePlusAppShell session={mainWorkspaceSession} />}
        >
          <NavicatAppShell />
        </If>
      </Window>
      <Each of={extraWorkspaceSessions()} key={(s) => s.windowId}>
        {(session) => (
          <Window
            id={session().windowId}
            open
            onOpenChange={({ open }) => {
              if (!open) requestCloseExtraWorkspaceSession(session().windowId);
            }}
            onFocusChange={({ focused }) => {
              if (focused) {
                markWorkspaceFocused(session().windowId);
              }
            }}
            title={windowTitleForSession(session())}
            defaultSize={{ width: 1280, height: 800 }}
            defaultPosition="center"
            titleBar={{
              style: "hidden",
              height: 48,
              ...(platform.os === "macos" ? { controlsOffset: { x: 16, y: 17 } } : {}),
            }}
            backdrop={platform.os === "macos" ? "sidebar" : "none"}
            minSize={{ width: 960, height: 620 }}
          >
            <TablePlusAppShell session={session()} />
          </Window>
        )}
      </Each>
      <If when={settings().uiStyle === "tableplus"}>
        <ConnectionManagerWindow />
      </If>
      <SettingsDialog />
      <ConnectionDialog />
      <PasswordPromptDialog />
      <MasterUnlockDialog />
    </>
  );
}

mount(Root);
