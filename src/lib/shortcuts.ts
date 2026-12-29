import { effect, keymap } from "nsh";
import { isAvailable as desktopAvailable, Menu } from "nsh/desktop";
import { t } from "nsh/i18n";
import { runUpdateCheck } from "../stores/updater";
import { getObjectDetailsStagedChanges, getTabStagedChanges } from "../stores/activeChanges";
import { settings } from "../stores/settings";
import {
  commandPaletteOpen,
  commandLoggerOpen,
  cycleWorkspaceTab,
  openConnectionManager,
  openMainWindow,
  openNewConnectionDialog,
  openSettings,
  openWorkspaceTab,
  quickOpenOpen,
  resetDockLayout,
  toggleAiPanel,
} from "../stores/workspace";
import {
  closeTabInSession,
  cycleTabInSession,
  getFocusedWorkspaceSession,
  hasAnyOpenWorkspaceWindow,
  toggleInspectorInSession,
  toggleSidebarInSession,
} from "../stores/workspaceSessions";

export const SHORTCUTS = {
  commandPalette: "mod+k",
  quickOpen: "mod+p",
  connectionManager: "mod+n",
  newConnection: "mod+shift+n",
  newQuery: "mod+t",
  closeTab: "mod+w",
  prevTab: "mod+[",
  nextTab: "mod+]",
  toggleSidebar: "mod+1",
  toggleInspector: "mod+2",
  toggleAi: "mod+shift+a",
  commandLogger: "mod+shift+l",
  settings: "mod+,",
  runQuery: "mod+r",
  runQueryAlt: "mod+enter",
  runAll: "mod+shift+r",
  saveOrApply: "mod+s",
  undo: "mod+z",
  find: "mod+f",
} as const;

export function shortcutLabel(keystroke: string): string {
  try {
    return keymap.label(keystroke);
  } catch {
    return keystroke;
  }
}

export interface GlobalActionHandlers {
  onNewQuery?: () => void;
  onRunQuery?: () => void;
  onRunAll?: () => void;
  onSaveOrApply?: () => void;
  onUndo?: () => void;
  onRefresh?: () => void;
  onApplyFilters?: () => void;
}

export type TabActionHandlers = Omit<GlobalActionHandlers, "onNewQuery">;

let appNewQueryHandler: (() => void) | undefined;
const tabActionHandlers = new Map<string, TabActionHandlers>();

export function registerGlobalActionHandlers(handlers: GlobalActionHandlers): void {
  if (handlers.onNewQuery) {
    appNewQueryHandler = handlers.onNewQuery;
  }
}

/** Registers keyboard action handlers scoped strictly to `tabId` (never leaking across tabs or windows). */
export function registerTabActionHandlers(
  tabId: string,
  handlers: TabActionHandlers,
): () => void {
  tabActionHandlers.set(tabId, handlers);
  return () => {
    if (tabActionHandlers.get(tabId) === handlers) {
      tabActionHandlers.delete(tabId);
    }
  };
}

function getFocusedTabHandlers(): TabActionHandlers | undefined {
  const id = getFocusedWorkspaceSession().activeTabId();
  return id ? tabActionHandlers.get(id) : undefined;
}

/** Command+R: refresh the active table browser, otherwise run the active query. */
export function triggerActiveRefresh(): void {
  getFocusedTabHandlers()?.onRefresh?.();
}

function triggerPrimaryAction(): void {
  const session = getFocusedWorkspaceSession();
  const id = session.activeTabId();
  const tab = id ? session.tabsById()[id] : undefined;
  if (!tab) return;
  const handlers = tabActionHandlers.get(tab.id);
  if (tab.kind === "table" || tab.kind === "table-designer") {
    handlers?.onRefresh?.();
    return;
  }
  if (tab.kind === "query") {
    handlers?.onRunQuery?.();
  }
}

/** Command+Enter: apply active table filters on table tabs, otherwise run the active query. */
function triggerSecondaryRunOrApply(): void {
  const session = getFocusedWorkspaceSession();
  const id = session.activeTabId();
  const tab = id ? session.tabsById()[id] : undefined;
  if (!tab) return;
  const handlers = tabActionHandlers.get(tab.id);
  if (tab.kind === "table") {
    handlers?.onApplyFilters?.();
    return;
  }
  if (tab.kind === "query") {
    handlers?.onRunQuery?.();
  }
}

export function triggerNewQuery(): void {
  if (!hasAnyOpenWorkspaceWindow()) {
    openMainWindow();
  }
  if (appNewQueryHandler) {
    appNewQueryHandler();
    return;
  }
  const id = `query-${Date.now()}`;
  openWorkspaceTab({
    id,
    kind: "query",
    title: t("query.tab_title"),
    connectionId: "",
    isDefaultQuery: true,
    dirty: false,
  });
}

function triggerSaveOrApply(): void {
  const session = getFocusedWorkspaceSession();
  const objStaged = getObjectDetailsStagedChanges(session.windowId);
  if (objStaged && objStaged.count > 0) {
    void objStaged.commit();
    return;
  }
  const tabId = session.activeTabId();
  const handlers = tabId ? tabActionHandlers.get(tabId) : undefined;
  if (handlers?.onSaveOrApply) {
    handlers.onSaveOrApply();
    return;
  }
  const staged = getTabStagedChanges(tabId, session.windowId);
  if (staged && staged.count > 0) {
    void staged.commit();
  }
}

function triggerUndo(): void {
  const session = getFocusedWorkspaceSession();
  const objStaged = getObjectDetailsStagedChanges(session.windowId);
  if (objStaged && objStaged.count > 0) {
    if (objStaged.undo) objStaged.undo();
    else objStaged.discard();
    return;
  }
  const tabId = session.activeTabId();
  const staged = getTabStagedChanges(tabId, session.windowId);
  if (staged?.undo && staged.count > 0) {
    staged.undo();
    return;
  }
  const handlers = tabId ? tabActionHandlers.get(tabId) : undefined;
  handlers?.onUndo?.();
}

/** Binds global window shortcuts and returns a cleanup callback. */
export function bindGlobalShortcuts(): () => void {
  const unbindMain = keymap.bind(
    {
      [SHORTCUTS.commandPalette]: () => commandPaletteOpen.update((v) => !v),
      [SHORTCUTS.quickOpen]: () => quickOpenOpen.update((v) => !v),
      [SHORTCUTS.connectionManager]: () => {
        if (settings().uiStyle === "navicat") {
          openNewConnectionDialog();
        } else {
          openConnectionManager();
        }
      },
      [SHORTCUTS.newConnection]: () => openNewConnectionDialog(),
      [SHORTCUTS.newQuery]: () => triggerNewQuery(),
      [SHORTCUTS.toggleSidebar]: () => toggleSidebarInSession(getFocusedWorkspaceSession()),
      [SHORTCUTS.toggleInspector]: () => toggleInspectorInSession(getFocusedWorkspaceSession()),
      [SHORTCUTS.toggleAi]: () => toggleAiPanel(),
      [SHORTCUTS.commandLogger]: () => commandLoggerOpen.update((v) => !v),
      [SHORTCUTS.settings]: () => openSettings("general"),
      [SHORTCUTS.closeTab]: () => {
        const session = getFocusedWorkspaceSession();
        const cur = session.activeTabId();
        if (cur) closeTabInSession(session, cur);
      },
      [SHORTCUTS.prevTab]: () => cycleTabInSession(getFocusedWorkspaceSession(), -1),
      [SHORTCUTS.nextTab]: () => cycleTabInSession(getFocusedWorkspaceSession(), 1),
      [SHORTCUTS.runQueryAlt]: () => triggerSecondaryRunOrApply(),
      [SHORTCUTS.runAll]: () => getFocusedTabHandlers()?.onRunAll?.(),
    },
    { when: "always" },
  );
  // Cmd+R works even while a grid cell, editor, or toolbar control has keyboard focus.
  const unbindRun = keymap.bind(SHORTCUTS.runQuery, () => triggerPrimaryAction(), {
    when: "always",
    overFocused: true,
  });
  // Cmd+S works even while an inline grid input or details field has keyboard focus.
  const unbindSave = keymap.bind(SHORTCUTS.saveOrApply, () => triggerSaveOrApply(), {
    when: "always",
    overFocused: true,
  });
  // Cmd+Z reverts staged Data/Structure changes when not actively typing inside a text input.
  const unbindUndo = keymap.bind(SHORTCUTS.undo, () => triggerUndo(), {
    when: "notEditing",
  });
  return () => {
    unbindMain();
    unbindRun();
    unbindSave();
    unbindUndo();
  };
}

/** Keeps the native desktop menu bar synchronized with active translations. */
export function bindDesktopMenu(): void {
  if (!desktopAvailable) return;
  effect(() => {
    const session = getFocusedWorkspaceSession();
    const id = session.activeTabId();
    const kind = id ? session.tabsById()[id]?.kind : undefined;
    const onTable = kind === "table" || kind === "table-designer";
    Menu.setApplicationMenu([
      {
        label: t("app.name"),
        submenu: [
          {
            label: t("menu.about"),
            onSelect: () => openSettings("about"),
          },
          {
            label: t("menu.check_updates"),
            onSelect: () => {
              openSettings("updates");
              void runUpdateCheck(false);
            },
          },
          {
            label: t("menu.install_cli"),
            onSelect: () => openSettings("mcp"),
          },
          { type: "separator" },
          {
            label: t("menu.settings"),
            shortcut: SHORTCUTS.settings,
            onSelect: () => openSettings("general"),
          },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "showAll" },
          { type: "separator" },
          { role: "quit" },
        ],
      },
      {
        label: t("menu.file"),
        submenu: [
          ...(settings().uiStyle === "tableplus"
            ? [
                {
                  label: t("menu.connection_manager"),
                  shortcut: SHORTCUTS.connectionManager,
                  onSelect: () => openConnectionManager(),
                },
              ]
            : []),
          {
            label: t("menu.new_connection"),
            shortcut:
              settings().uiStyle === "navicat"
                ? SHORTCUTS.connectionManager
                : SHORTCUTS.newConnection,
            onSelect: () => openNewConnectionDialog(),
          },
          {
            label: t("menu.new_query"),
            shortcut: SHORTCUTS.newQuery,
            onSelect: () => triggerNewQuery(),
          },
          { type: "separator" },
          {
            label: t("menu.close_tab"),
            shortcut: SHORTCUTS.closeTab,
            onSelect: () => {
              const s = getFocusedWorkspaceSession();
              const cur = s.activeTabId();
              if (cur) closeTabInSession(s, cur);
            },
          },
        ],
      },
      {
        label: t("menu.edit"),
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "selectAll" },
        ],
      },
      {
        label: t("menu.view"),
        submenu: [
          {
            label: t("menu.toggle_sidebar"),
            shortcut: SHORTCUTS.toggleSidebar,
            onSelect: () => toggleSidebarInSession(getFocusedWorkspaceSession()),
          },
          {
            label: t("menu.toggle_inspector"),
            shortcut: SHORTCUTS.toggleInspector,
            onSelect: () => toggleInspectorInSession(getFocusedWorkspaceSession()),
          },
          {
            label: t("command.cmd_toggle_ai"),
            shortcut: SHORTCUTS.toggleAi,
            onSelect: () => toggleAiPanel(),
          },
          {
            label: t("command_logger.title"),
            shortcut: SHORTCUTS.commandLogger,
            onSelect: () => commandLoggerOpen.update((v) => !v),
          },
          {
            label: t("menu.reset_dock_layout"),
            onSelect: () => resetDockLayout(),
          },
          { type: "separator" },
          {
            label: t("menu.command_palette"),
            shortcut: SHORTCUTS.commandPalette,
            onSelect: () => commandPaletteOpen.set(true),
          },
          {
            label: t("menu.quick_open"),
            shortcut: SHORTCUTS.quickOpen,
            onSelect: () => quickOpenOpen.set(true),
          },
          { type: "separator" },
          { role: "toggleFullScreen" },
        ],
      },
      {
        label: t("menu.query"),
        submenu: [
          {
            label: onTable ? t("menu.refresh") : t("menu.run_query"),
            shortcut: SHORTCUTS.runQuery,
            onSelect: () => triggerPrimaryAction(),
          },
          {
            label: t("menu.run_all"),
            shortcut: SHORTCUTS.runAll,
            onSelect: () => getFocusedTabHandlers()?.onRunAll?.(),
          },
        ],
      },
    ]);
  });
}
