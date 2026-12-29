import { split } from "nsh";
import { DockArea as BaseDockArea, type DockAreaProps as BaseDockAreaProps } from "nsh/base";

export interface DockWorkspaceProps extends BaseDockAreaProps {}

/**
 * Unified desktop DockArea hosting vibrant left/right utility docks and opaque center tabs.
 * Tab bar height and chrome are rendered per-tab so single-panel side docks collapse their
 * tab bar to 0px while multi-panel docks and center groups show draggable tabs.
 */
export function DockWorkspace(props: DockWorkspaceProps) {
  const [own, rest] = split(props, [
    "class",
    "groupClass",
    "tabBarClass",
    "tabClass",
    "contentClass",
    "dropIndicatorClass",
    "handleClass",
    "dockClass",
    "compact",
  ]);
  return (
    <BaseDockArea
      {...rest}
      // Keep the desktop DockArea out of mobile compact mode (<600pt):
      // switching between compact_view and regular_view during startup/resize
      // reparents renderPanel holders and drops press events on macOS.
      compact={own.compact ?? false}
      class={`flex-1 bg-transparent ${own.class ?? ""}`}
      groupClass={`flex-1 bg-transparent ${own.groupClass ?? ""}`}
      tabBarClass={`flex-row items-center bg-transparent ${own.tabBarClass ?? ""}`}
      tabClass={`group ${own.tabClass ?? ""}`}
      contentClass={`flex-1 bg-transparent ${own.contentClass ?? ""}`}
      dropIndicatorClass={`rounded-[8px] border-2 border-primary bg-primary/10 ${
        own.dropIndicatorClass ?? ""
      }`}
      handleClass={`w-[5px] bg-transparent hover:bg-primary/40 active:bg-primary/70 transition-colors duration-120 ${
        own.handleClass ?? ""
      }`}
      dockClass={`bg-transparent ${own.dockClass ?? ""}`}
    />
  );
}
