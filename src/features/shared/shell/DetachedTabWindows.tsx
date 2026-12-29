import { cleanup, keymap, platform, Text, View, type JSX } from "nsh";
import { TitleBar as WindowTitleBar } from "nsh/base";
import { Window, isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import { Button, Icon, type IconName } from "../../../components";
import { SHORTCUTS } from "../../../lib/shortcuts";
import { connections } from "../../../stores/connections";
import {
  activeTabId,
  detachedWindows,
  markWindowFocused,
  raiseMainWindow,
  reattachWorkspaceTab,
  requestCloseWorkspaceTab,
  tabsById,
  type DetachedTabWindow,
  type WorkspaceTab,
} from "../../../stores/workspace";

export interface DetachedTabWindowsProps {
  tabIcon: (tab: WorkspaceTab) => IconName;
  renderTabBody: (tab: WorkspaceTab) => JSX.Element;
}

function DetachedTabWindowContent(props: {
  tabId: string;
  tabIcon: (tab: WorkspaceTab) => IconName;
  renderTabBody: (tab: WorkspaceTab) => JSX.Element;
}) {
  const isMac = platform.os === "macos";

  const handleCloseRequest = () => {
    const cur = tabsById()[props.tabId];
    if (cur?.dirty) {
      raiseMainWindow();
    }
    requestCloseWorkspaceTab(props.tabId);
  };

  const unbind = keymap.bind(
    {
      [SHORTCUTS.closeTab]: handleCloseRequest,
    },
    { when: "always", scope: "window" },
  );
  cleanup(unbind);

  const tab = () => tabsById()[props.tabId] ?? null;
  const scopeSubtitle = () => {
    const cur = tab();
    if (!cur) return "";
    const conn = connections().find((c) => c.id === cur.connectionId);
    const parts = [conn?.name, cur.database, cur.schema].filter(Boolean);
    return parts.join(" · ");
  };

  return (
    <View
      testID={`detached-window-${props.tabId}`}
      class={`flex-1 ${isMac ? "bg-transparent" : "bg-background"}`}
    >
      {/* Unified 48px WindowTitleBar: never pass p-* / px-* / pl-* / pr-* on TitleBar itself */}
      <WindowTitleBar
        macos={
          isMac
            ? {
                backdrop: {
                  material: "titlebar",
                  blending: "withinWindow",
                  state: "followsWindowActiveState",
                },
              }
            : undefined
        }
        class={`h-12 shrink-0 flex-row items-center justify-between gap-3 border-b border-hairline ${
          isMac ? "bg-transparent" : "bg-surface-subtle"
        }`}
      >
        <View
          class={`min-w-0 flex-1 flex-row items-center gap-2 overflow-hidden ${
            isMac ? "pl-1" : "pl-3"
          }`}
        >
          <If when={tab()}>
            {(cur) => (
              <>
                <Icon name={props.tabIcon(cur())} size={13} tone="primary" />
                <Text class="truncate text-[13px] font-semibold text-foreground">
                  {cur().title}
                </Text>
                <If when={Boolean(cur().dirty)}>
                  <View class="size-1.5 shrink-0 rounded-full bg-primary" />
                </If>
                <If when={scopeSubtitle().length > 0}>
                  <Text class="truncate text-[11px] text-muted-foreground">
                    {scopeSubtitle()}
                  </Text>
                </If>
              </>
            )}
          </If>
        </View>

        <View class="mr-3 shrink-0 flex-row items-center gap-1.5">
          <Button
            testID={`reattach-tab-${props.tabId}`}
            size="xs"
            variant="outline"
            glass={isMac}
            icon="undo"
            label={t("menu.reattach_tab")}
            onPress={() => reattachWorkspaceTab(props.tabId)}
          />
        </View>
      </WindowTitleBar>

      <View class="min-h-0 flex-1 bg-background">
        <If when={tab()}>{(cur) => props.renderTabBody(cur())}</If>
      </View>
    </View>
  );
}

/** Renders native secondary windows for every detached workspace document tab. */
export function DetachedTabWindows(props: DetachedTabWindowsProps) {
  if (!desktopAvailable) return null;
  const isMac = platform.os === "macos";

  return (
    <Each of={detachedWindows()} key={(item: DetachedTabWindow) => item.windowId}>
      {(item) => {
        const title = () => {
          const tab = tabsById()[item().tabId];
          return tab ? `${tab.title} — ${t("app.name")}` : t("app.name");
        };
        const handleClosePress = () => {
          const tab = tabsById()[item().tabId];
          if (tab?.dirty) {
            raiseMainWindow();
          }
          requestCloseWorkspaceTab(item().tabId);
        };

        return (
          <Window
            id={item().windowId}
            kind="normal"
            open={true}
            closeOnPress={false}
            onClosePress={handleClosePress}
            onFocusChange={({ focused }) => {
              if (focused) {
                activeTabId.set(item().tabId);
                markWindowFocused(item().windowId);
              }
            }}
            title={title()}
            defaultSize={{ width: 980, height: 680 }}
            minSize={{ width: 640, height: 420 }}
            defaultPosition={item().position ?? "center"}
            titleBar={{
              style: "hidden",
              height: 48,
              ...(isMac ? { controlsOffset: { x: 16, y: 17 } } : {}),
            }}
            backdrop={isMac ? "sidebar" : "none"}
          >
            <DetachedTabWindowContent
              tabId={item().tabId}
              tabIcon={props.tabIcon}
              renderTabBody={props.renderTabBody}
            />
          </Window>
        );
      }}
    </Each>
  );
}
