import { platform, Text, View, type JSX } from "nsh";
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
  activeConnectionId,
  activeDatabase,
  connectedStatus,
  connections,
  openQueryTabForConnection,
  reopenLastClosedQueryTab,
} from "../../../stores/connections";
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
  NAVIGATOR_PANEL_ID,
  OBJECTS_HOME_TAB_ID,
  type WorkspaceTab,
} from "../../../stores/workspace";
import {
  closeTabInSession,
  focusTabInSession,
  getFocusedWorkspaceSession,
  mainWorkspaceSession,
  setActiveTabInSession,
  setDockLayoutInSession,
} from "../../../stores/workspaceSessions";
import { AiAssistantPanel } from "../../shared/ai/AiAssistantPanel";
import { CommandPalettes } from "../../shared/command-palette/CommandPalettes";
import { SafeModeDialog } from "../../shared/connections/SafeModeDialog";
import { CreateDbSchemaDialog } from "../../shared/maintenance/MaintenanceView";
import { closedQueryCount } from "../../shared/query/queryDraftStore";
import { RedisDatabasesHomeView } from "../../shared/redis/RedisDatabasesHomeView";
import { CommandLoggerDialog } from "../../shared/shell/CommandLoggerDialog";
import { DetachedTabWindows } from "../../shared/shell/DetachedTabWindows";
import {
  EmptyWorkspacePanel,
  formatTabLabel,
  renderSharedDocumentTab,
  tabIcon,
} from "../../shared/shell/shellHelpers";
import { UnsavedTabCloseDialog } from "../../shared/shell/UnsavedTabCloseDialog";
import { NavicatInspectorPanel } from "../inspector/NavicatInspectorPanel";
import { NavicatNavigatorTree } from "../navigator/NavicatNavigatorTree";
import { ObjectListView } from "../objects/ObjectListView";
import { NavicatTableViewer } from "../table-viewer/NavicatTableViewer";
import { NavicatTitleBar } from "./NavicatTitleBar";
import { StatusBar } from "./StatusBar";

const HOME_OBJECTS_TAB: WorkspaceTab = {
  id: OBJECTS_HOME_TAB_ID,
  kind: "objects",
  title: "",
  connectionId: "",
};

/** Pinned Navicat Objects home panel: shows Redis databases overview for Redis, else ObjectListView. */
function ObjectsHomePanel() {
  const activeRedisConnId = () => {
    const cid = activeConnectionId();
    if (!cid || !connectedStatus()[cid]) return null;
    const cfg = connections().find((c) => c.id === cid);
    return cfg?.dialect === "redis" ? cid : null;
  };

  return (
    <If
      when={activeRedisConnId()}
      else={<ObjectListView tab={HOME_OBJECTS_TAB} syncedCategory />}
    >
      {(cid) => <RedisDatabasesHomeView connectionId={cid()} />}
    </If>
  );
}

export interface NavicatAppShellSlots {
  renderSidebar?: () => JSX.Element;
  renderInspector?: () => JSX.Element;
  renderTabContent?: (tab: WorkspaceTab) => JSX.Element;
  renderOverlays?: () => JSX.Element;
}

/**
 * Classic Navicat-style single-window workbench shell:
 * - Category-switching toolbar in `NavicatTitleBar`
 * - Hierarchical connection/database/schema/object tree in `NavicatNavigatorTree`
 * - Pinned non-closable `Objects` home tab (`ObjectListView`)
 * - Classic `NavicatTableViewer` with top bar, `GridToolbar`, and CRUD bottom bar
 * - Shared modern QueryWorkbench, TableDesigner, InspectorPanel, AI Assistant, Safe Mode & SQL Logger
 * - Compact bottom `StatusBar`
 */
export function NavicatAppShell(props: NavicatAppShellSlots) {
  const session = mainWorkspaceSession;

  registerGlobalActionHandlers({
    onNewQuery: () => {
      const active = getFocusedWorkspaceSession();
      openQueryTabForConnection(active.activeConnectionId(), active.activeDatabase());
    },
  });

  const openTabContextMenu = (panelId: string, pagePos: { x: number; y: number }) => {
    const isObjects = panelId === OBJECTS_HOME_TAB_ID;
    const tab = session.tabsById()[panelId];
    const hasOtherTabs = Object.keys(session.tabsById()).some((id) => id !== panelId);
    showContextMenu(
      [
        !isObjects
          ? {
              label: t("menu.close_tab"),
              shortcut: "mod+w",
              onSelect: () => closeTabInSession(session, panelId),
            }
          : null,
        {
          label: t("menu.close_other_tabs"),
          disabled: !hasOtherTabs,
          onSelect: () => closeOtherWorkspaceTabs(panelId),
        },
        {
          label: t("menu.close_all_tabs"),
          disabled: Object.keys(session.tabsById()).length === 0,
          onSelect: () => closeAllWorkspaceTabs(),
        },
        !isObjects && tab ? { type: "separator" as const } : null,
        !isObjects && tab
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
        !isObjects && desktopAvailable && tab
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
    return renderSharedDocumentTab(
      tab,
      (tableTab) => <NavicatTableViewer tab={tableTab} />,
      (objTab) => <ObjectListView tab={objTab} />,
    );
  };

  const isMac = platform.os === "macos";

  return (
    <View
      testID="navidog-shell"
      class={`flex-1 ${isMac ? "bg-transparent" : "bg-background"}`}
    >
      <NavicatTitleBar />

      <DockWorkspace
        layout={session.dockLayout()}
        onLayoutChange={({ layout }) => setDockLayoutInSession(session, layout)}
        onPanelActiveChange={({ panel, active }) => {
          if (active && !isDockUtilityPanel(panel)) {
            setActiveTabInSession(session, panel);
          }
        }}
        onPanelRemove={({ panel }) => {
          handleWorkspacePanelRemoved(panel);
        }}
        onPanelDropOutside={({ panel, screenPoint }) => {
          if (desktopAvailable && panel !== OBJECTS_HOME_TAB_ID) {
            detachWorkspaceTab(panel, screenPoint);
          }
        }}
        panels={[
          { id: NAVIGATOR_PANEL_ID, closable: false, zoomable: false },
          { id: INSPECTOR_PANEL_ID, closable: false, zoomable: false },
          { id: AI_PANEL_ID, closable: false, zoomable: false },
          { id: OBJECTS_HOME_TAB_ID, closable: false, zoomable: false },
          ...Object.values(session.tabsById())
            .filter((tab) => tab.dirty)
            .map((tab) => ({ id: tab.id, closable: false })),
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
          if (dockTab.panel === OBJECTS_HOME_TAB_ID) {
            return (
              <View class={`h-[34px] flex-row items-center border-b border-hairline px-1 ${barBg}`}>
                <View
                  testID="dock-tab-objects"
                  class={pillCls}
                  onContextMenu={(e) => openTabContextMenu(OBJECTS_HOME_TAB_ID, e.pagePosition)}
                  onPress={() => focusTabInSession(session, OBJECTS_HOME_TAB_ID)}
                >
                  <Icon
                    name="layers"
                    size={12}
                    tone={dockTab.active ? "primary" : "muted-foreground"}
                  />
                  <Text class="text-xs font-medium text-foreground">
                    {t("shell.objects_tab")}
                  </Text>
                </View>
              </View>
            );
          }

          const tab = () => session.tabsById()[dockTab.panel];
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
                      onPress={() => {
                        if (!dockTab.active) focusTabInSession(session, dockTab.panel);
                      }}
                    >
                      <Icon
                        name={tabIcon(tItem())}
                        size={12}
                        tone={dockTab.active ? "primary" : "muted-foreground"}
                      />
                      <Text
                        testID={`dock-tab-label-${dockTab.panel}`}
                        class="text-xs text-foreground"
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
                {props.renderSidebar ? props.renderSidebar() : <NavicatNavigatorTree />}
              </View>
            );
          }
          if (panel.id === INSPECTOR_PANEL_ID) {
            return (
              <View macos={sidebarBackdrop} class={`flex-1 ${sidebarSurface}`}>
                {props.renderInspector ? (
                  props.renderInspector()
                ) : (
                  <NavicatInspectorPanel />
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
          if (panel.id === OBJECTS_HOME_TAB_ID) {
            return (
              <View class="flex-1 bg-background">
                <ObjectsHomePanel />
              </View>
            );
          }
          const tab = session.tabsById()[panel.id];
          if (!tab) {
            return (
              <View class="flex-1 bg-background">
                <ObjectsHomePanel />
              </View>
            );
          }
          return <View class="flex-1 bg-background">{renderTabBody(tab)}</View>;
        }}
      />

      <StatusBar session={session} />

      <UnsavedTabCloseDialog />
      <CommandPalettes />
      <CommandLoggerDialog />
      <SafeModeDialog />
      <DetachedTabWindows tabIcon={tabIcon} renderTabBody={renderTabBody} />
      <CreateDbSchemaDialog />
      {props.renderOverlays?.()}
    </View>
  );
}
