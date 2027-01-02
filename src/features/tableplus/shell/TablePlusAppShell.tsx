import { computed, platform, Text, View, type JSX } from "nsh";
import type { DockNode } from "nsh/base";
import { isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import {
  AppTooltip,
  DockWorkspace,
  Icon,
  IconButton,
} from "../../../components";
import { showContextMenu } from "../../../lib/contextMenu";
import { registerGlobalActionHandlers } from "../../../lib/shortcuts";
import {
  openQueryTabForConnection,
  reopenLastClosedQueryTab,
} from "../../../stores/connections";
import { closedQueryCount } from "../../shared/query/queryDraftStore";
import {
  AI_PANEL_ID,
  canDetachTab,
  closeAllWorkspaceTabs,
  closeOtherWorkspaceTabs,
  detachWorkspaceTab,
  duplicateWorkspaceTab,
  handleWorkspacePanelRemoved,
  INSPECTOR_PANEL_ID,
  isDockUtilityPanel,
  isPanelInSideDock,
  isSingleTabSideDockPanel,
  isTabDetached,
  NAVIGATOR_PANEL_ID,
  type WorkspaceTab,
} from "../../../stores/workspace";
import {
  closeTabInSession,
  findBackgroundTabInSession,
  focusTabInSession,
  focusedWorkspaceId,
  getBackgroundTabsInSession,
  getFocusedWorkspaceSession,
  mainWorkspaceSession,
  pinTabInSession,
  setActiveTabInSession,
  setDockLayoutInSession,
  type WorkspaceSession,
} from "../../../stores/workspaceSessions";
import { AiAssistantPanel } from "../../shared/ai/AiAssistantPanel";
import { CommandPalettes } from "../../shared/command-palette/CommandPalettes";
import { SafeModeDialog } from "../../shared/connections/SafeModeDialog";
import { InspectorPanel } from "../inspector/TablePlusInspectorPanel";
import { CreateDbSchemaDialog } from "../../shared/maintenance/MaintenanceView";
import { CommandLoggerDialog } from "../../shared/shell/CommandLoggerDialog";
import { DetachedTabWindows } from "../../shared/shell/DetachedTabWindows";
import {
  EmptyWorkspacePanel,
  formatTabLabel,
  renderSharedDocumentTab,
  tabIcon,
} from "../../shared/shell/shellHelpers";
import { UnsavedTabCloseDialog } from "../../shared/shell/UnsavedTabCloseDialog";
import {
  OpenConnectionPickerModal,
  OpenDatabasePickerModal,
} from "../connections/WorkspacePickers";
import { NavigatorTree } from "../navigator/TablePlusNavigatorTree";
import { TableViewer } from "../table-viewer/TablePlusTableViewer";
import { TitleBar } from "./TablePlusTitleBar";

function appendPanelsToDockNode(node: DockNode, panelIds: string[]): DockNode {
  if (node.type === "tabs") {
    const existing = new Set(node.panels);
    const extra = panelIds.filter((id) => !existing.has(id));
    return extra.length > 0 ? { ...node, panels: [...node.panels, ...extra] } : node;
  }
  if (node.children.length === 0) {
    return {
      ...node,
      children: [{ type: "tabs", id: 990001, panels: panelIds, activeIndex: 0 }],
    };
  }
  return {
    ...node,
    children: [appendPanelsToDockNode(node.children[0]!, panelIds), ...node.children.slice(1)],
  };
}

function stripPanelsFromDockNode(
  node: DockNode,
  toStrip: ReadonlySet<string>,
): DockNode | null {
  if (node.type === "tabs") {
    const panels = node.panels.filter((id) => !toStrip.has(id));
    if (panels.length === 0) return null;
    const activeIndex = Math.max(0, Math.min(node.activeIndex ?? 0, panels.length - 1));
    return { ...node, panels, activeIndex };
  }
  const children = node.children
    .map((child) => stripPanelsFromDockNode(child, toStrip))
    .filter((child): child is DockNode => child !== null);
  if (children.length === 0) return null;
  if (children.length !== node.children.length) {
    const { sizes: _stale, ...rest } = node;
    return { ...rest, children };
  }
  return { ...node, children };
}

export interface TablePlusAppShellSlots {
  session?: WorkspaceSession;
  renderSidebar?: () => JSX.Element;
  renderInspector?: () => JSX.Element;
  renderTabContent?: (tab: WorkspaceTab) => JSX.Element;
  renderOverlays?: () => JSX.Element;
}

export function TablePlusAppShell(props: TablePlusAppShellSlots) {
  const session = props.session ?? mainWorkspaceSession;
  let lastTabClickPanel: string | null = null;
  let lastTabClickAt = 0;

  if (session.isMain) {
    registerGlobalActionHandlers({
      onNewQuery: () => {
        const active = getFocusedWorkspaceSession();
        openQueryTabForConnection(active.activeConnectionId(), active.activeDatabase());
      },
    });
  }

  const openTabContextMenu = (panelId: string, pagePos: { x: number; y: number }) => {
    const tab = session.tabsById()[panelId];
    const hasOtherTabs = Object.keys(session.tabsById()).some((id) => id !== panelId);
    showContextMenu(
      [
        tab?.preview
          ? {
              label: t("menu.keep_tab_open"),
              onSelect: () => pinTabInSession(session, panelId),
            }
          : null,
        {
          label: t("menu.close_tab"),
          shortcut: "mod+w",
          onSelect: () => closeTabInSession(session, panelId),
        },
        session.isMain
          ? {
              label: t("menu.close_other_tabs"),
              disabled: !hasOtherTabs,
              onSelect: () => closeOtherWorkspaceTabs(panelId),
            }
          : null,
        session.isMain
          ? {
              label: t("menu.close_all_tabs"),
              disabled: Object.keys(session.tabsById()).length === 0,
              onSelect: () => closeAllWorkspaceTabs(),
            }
          : null,
        session.isMain && tab ? { type: "separator" as const } : null,
        session.isMain && tab
          ? {
              label: t("menu.duplicate_tab"),
              onSelect: () => duplicateWorkspaceTab(panelId),
            }
          : null,
        closedQueryCount() > 0
          ? {
              label: t("menu.reopen_closed_query"),
              onSelect: () => {
                reopenLastClosedQueryTab();
              },
            }
          : null,
        session.isMain && desktopAvailable && tab
          ? {
              label: t("menu.detach_tab"),
              disabled: !canDetachTab(panelId).ok,
              onSelect: () => {
                detachWorkspaceTab(panelId);
              },
            }
          : null,
      ],
      pagePos,
    );
  };

  const renderTabBody = (tab: WorkspaceTab): JSX.Element => {
    if (props.renderTabContent) {
      return props.renderTabContent(tab);
    }
    return renderSharedDocumentTab(tab, (tableTab) => (
      <TableViewer tab={tableTab} windowId={session.windowId} />
    ));
  };

  const isMac = platform.os === "macos";

  // Keep inactive opened-database tabs mounted inside a hidden closed bottom dock so
  // switching databases from the left rail never unmounts/remounts tables or re-runs queries.
  const backgroundPanelIds = computed(() =>
    getBackgroundTabsInSession(session)
      .filter((tab) => !isTabDetached(tab.id))
      .map((tab) => tab.id),
  );

  const dockLayoutWithBackground = computed(() => {
    const base = session.dockLayout();
    const bgIds = backgroundPanelIds();
    if (bgIds.length === 0) return base;
    if (base.bottom) {
      return {
        ...base,
        bottom: {
          ...base.bottom,
          layout: appendPanelsToDockNode(base.bottom.layout, bgIds),
        },
      };
    }
    return {
      ...base,
      bottom: {
        layout: { type: "tabs" as const, id: 990001, panels: bgIds, activeIndex: 0 },
        size: 100,
        open: false,
        collapsible: false,
      },
    };
  });

  return (
    <View
      testID="navidog-shell"
      class={`flex-1 ${isMac ? "bg-transparent" : "bg-background"}`}
    >
      <TitleBar session={session} />

      <DockWorkspace
        layout={dockLayoutWithBackground()}
        onLayoutChange={({ layout }) => {
          const bgSet = new Set(backgroundPanelIds());
          if (bgSet.size === 0 || !layout.bottom) {
            setDockLayoutInSession(session, layout);
            return;
          }
          const cleanedBottom = stripPanelsFromDockNode(layout.bottom.layout, bgSet);
          setDockLayoutInSession(session, {
            ...layout,
            bottom: cleanedBottom ? { ...layout.bottom, layout: cleanedBottom } : null,
          });
        }}
        onPanelActiveChange={({ panel, active }) => {
          if (active && !isDockUtilityPanel(panel) && panel in session.tabsById()) {
            setActiveTabInSession(session, panel);
          }
        }}
        onPanelRemove={({ panel }) => {
          if (backgroundPanelIds().includes(panel)) return;
          if (session.isMain) {
            handleWorkspacePanelRemoved(panel);
          } else {
            closeTabInSession(session, panel);
          }
        }}
        onPanelDropOutside={({ panel, screenPoint }) => {
          if (session.isMain && desktopAvailable) {
            detachWorkspaceTab(panel, screenPoint);
          }
        }}
        panels={[
          { id: NAVIGATOR_PANEL_ID, closable: false, zoomable: false },
          { id: INSPECTOR_PANEL_ID, closable: false, zoomable: false },
          { id: AI_PANEL_ID, closable: false, zoomable: false },
          ...Object.values(session.tabsById())
            .filter((tab) => tab.dirty)
            .map((tab) => ({ id: tab.id, closable: false })),
          ...backgroundPanelIds().map((id) => ({
            id,
            closable: false,
            zoomable: false,
            visible: false,
          })),
        ]}
        renderEmpty={() => (
          <View class="flex-1 bg-background">
            <EmptyWorkspacePanel session={session} />
          </View>
        )}
        renderToolbar={(dockTab) => {
          const layout = session.dockLayout();
          if (isSingleTabSideDockPanel(layout, dockTab.panel)) {
            return <View class="hidden" />;
          }
          const inSideDock = isPanelInSideDock(layout, dockTab.panel);
          return (
            <View
              class={`h-[34px] flex-1 border-b border-hairline ${
                inSideDock ? (isMac ? "bg-transparent" : "bg-sidebar") : "bg-surface-subtle/80"
              }`}
            />
          );
        }}
        renderTab={(dockTab) => {
          const layout = session.dockLayout();
          if (isSingleTabSideDockPanel(layout, dockTab.panel)) {
            return <View class="hidden" />;
          }

          const inSideDock = isPanelInSideDock(layout, dockTab.panel);
          const barBg = inSideDock
            ? isMac
              ? "bg-transparent"
              : "bg-sidebar"
            : "bg-surface-subtle/80";
          const pillCls = dockTab.active
            ? inSideDock
              ? "h-[26px] flex-row items-center gap-1.5 rounded-[6px] border border-border/60 bg-foreground/12 px-2"
              : "h-[26px] flex-row items-center gap-1.5 rounded-[6px] border border-border/80 bg-card px-2 shadow-xs"
            : inSideDock
              ? "h-[26px] flex-row items-center gap-1.5 rounded-[6px] px-2 hover:bg-foreground/10"
              : "h-[26px] flex-row items-center gap-1.5 rounded-[6px] px-2 hover:bg-accent/70";

          if (dockTab.panel === NAVIGATOR_PANEL_ID) {
            return (
              <View class={`h-[34px] flex-row items-center border-b border-hairline px-1 ${barBg}`}>
                <View testID="dock-tab-navigator" class={pillCls}>
                  <Icon
                    name="database"
                    size={12}
                    tone={dockTab.active ? "primary" : "muted-foreground"}
                  />
                  <Text class="text-xs font-medium text-foreground">{t("shell.sidebar_title")}</Text>
                </View>
              </View>
            );
          }
          if (dockTab.panel === INSPECTOR_PANEL_ID) {
            return (
              <View class={`h-[34px] flex-row items-center border-b border-hairline px-1 ${barBg}`}>
                <View testID="dock-tab-inspector" class={pillCls}>
                  <Icon
                    name="info"
                    size={12}
                    tone={dockTab.active ? "primary" : "muted-foreground"}
                  />
                  <Text class="text-xs font-medium text-foreground">
                    {t("shell.inspector_title")}
                  </Text>
                </View>
              </View>
            );
          }
          if (dockTab.panel === AI_PANEL_ID) {
            return (
              <View class={`h-[34px] flex-row items-center border-b border-hairline px-1 ${barBg}`}>
                <View testID="dock-tab-ai" class={pillCls}>
                  <Icon
                    name="sparkles"
                    size={12}
                    tone={dockTab.active ? "primary" : "muted-foreground"}
                  />
                  <Text class="text-xs font-medium text-foreground">{t("ai.tab_label")}</Text>
                </View>
              </View>
            );
          }
          const tab = () => session.tabsById()[dockTab.panel];
          const handleTabTitlePress = (clickCount: number) => {
            if (!dockTab.active) {
              focusTabInSession(session, dockTab.panel);
            }
            if (clickCount >= 2) {
              lastTabClickPanel = null;
              lastTabClickAt = 0;
              pinTabInSession(session, dockTab.panel);
              return;
            }
            const now = Date.now();
            if (lastTabClickPanel === dockTab.panel && now - lastTabClickAt < 400) {
              lastTabClickPanel = null;
              lastTabClickAt = 0;
              pinTabInSession(session, dockTab.panel);
              return;
            }
            lastTabClickPanel = dockTab.panel;
            lastTabClickAt = now;
          };
          return (
            <View class={`h-[34px] flex-row items-center border-b border-hairline px-1 ${barBg}`}>
              <View
                testID={`dock-tab-${dockTab.panel}`}
                class={pillCls}
                tooltip={tab() ? <AppTooltip text={tab()!.title} /> : undefined}
                onContextMenu={(e) => openTabContextMenu(dockTab.panel, e.pagePosition)}
              >
                <If when={tab()}>
                  {(tItem) => (
                    <View
                      testID={`dock-tab-title-${dockTab.panel}`}
                      class="flex-row items-center gap-1.5"
                      onPress={(e) => handleTabTitlePress(e.clickCount)}
                    >
                      <Icon
                        name={tabIcon(tItem())}
                        size={12}
                        tone={dockTab.active ? "primary" : "muted-foreground"}
                      />
                      <Text
                        testID={`dock-tab-label-${dockTab.panel}`}
                        class={`text-xs text-foreground ${tItem().preview ? "italic" : ""}`}
                      >
                        {formatTabLabel(tItem().title)}
                      </Text>
                      <If when={Boolean(tItem().dirty)}>
                        <View class="size-1.5 rounded-full bg-primary" />
                      </If>
                    </View>
                  )}
                </If>
                <View
                  class="shrink-0"
                  onTouchStart={(e) => e.stopPropagation()}
                  onTouchMove={(e) => e.stopPropagation()}
                  onStartShouldSetResponder={() => true}
                  onResponderTerminationRequest={() => false}
                >
                  <IconButton
                    icon="x"
                    iconSize={11}
                    size="xs"
                    hitSlop={4}
                    accessibilityLabel={t("menu.close_tab")}
                    onPress={() => closeTabInSession(session, dockTab.panel)}
                    class="size-5 shrink-0 rounded-[4px]"
                  />
                </View>
              </View>
            </View>
          );
        }}
        renderPanel={(panel) => {
          const sidebarSurface = isMac ? "bg-transparent" : "bg-sidebar";
          const sidebarBackdrop = isMac
            ? {
                backdrop: {
                  material: "sidebar" as const,
                  blending: "behindWindow" as const,
                  state: "followsWindowActiveState" as const,
                },
              }
            : undefined;

          if (panel.id === NAVIGATOR_PANEL_ID) {
            return (
              <View macos={sidebarBackdrop} class={`flex-1 ${sidebarSurface}`}>
                {props.renderSidebar ? props.renderSidebar() : <NavigatorTree session={session} />}
              </View>
            );
          }
          if (panel.id === INSPECTOR_PANEL_ID) {
            return (
              <View macos={sidebarBackdrop} class={`flex-1 ${sidebarSurface}`}>
                {props.renderInspector ? (
                  props.renderInspector()
                ) : (
                  <InspectorPanel windowId={session.windowId} />
                )}
              </View>
            );
          }
          if (panel.id === AI_PANEL_ID) {
            return (
              <View macos={sidebarBackdrop} class={`flex-1 ${sidebarSurface}`}>
                <AiAssistantPanel />
              </View>
            );
          }
          const tab = session.tabsById()[panel.id] ?? findBackgroundTabInSession(session, panel.id);
          if (!tab) {
            return (
              <View class="flex-1 bg-background">
                <EmptyWorkspacePanel session={session} />
              </View>
            );
          }
          return <View class="flex-1 bg-background">{renderTabBody(tab)}</View>;
        }}
      />

      {/* Workspace overlays & detached tab windows */}
      <OpenConnectionPickerModal session={session} />
      <OpenDatabasePickerModal session={session} />
      <If when={focusedWorkspaceId() === session.windowId}>
        <CommandLoggerDialog />
        <SafeModeDialog />
      </If>
      {session.isMain && (
        <>
          <UnsavedTabCloseDialog />
          <CommandPalettes />
          <DetachedTabWindows tabIcon={tabIcon} renderTabBody={renderTabBody} />
          <CreateDbSchemaDialog />
        </>
      )}
      {props.renderOverlays?.()}
    </View>
  );
}

export { TablePlusAppShell as AppShell };
