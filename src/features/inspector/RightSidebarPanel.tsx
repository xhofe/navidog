import { View } from "nsh";
import { t } from "nsh/i18n";
import { Tabs } from "../../components";
import {
  rightPaneMode,
  setRightPaneMode,
  type RightPaneMode,
} from "../../stores/workspace";
import { AiAssistantPanel } from "../ai/AiAssistantPanel";
import { InspectorPanel } from "./InspectorPanel";

/**
 * Shared right trailing pane switching cleanly between Object Inspector (`inspector`)
 * and AI Assistant (`ai`) via a compact segmented control on macOS sidebar vibrancy.
 */
export function RightSidebarPanel() {
  return (
    <View testID="right-sidebar-panel" class="flex-1 bg-transparent">
      <View class="border-b border-hairline px-2.5 py-1.5">
        <Tabs
          value={rightPaneMode()}
          onChange={(v) => setRightPaneMode(v as RightPaneMode)}
          items={[
            { id: "inspector", label: t("shell.inspector_title") },
            { id: "ai", label: t("ai.tab_label") },
          ]}
        />
      </View>

      <If when={rightPaneMode() === "inspector"}>
        <InspectorPanel />
      </If>
      <If when={rightPaneMode() === "ai"}>
        <AiAssistantPanel />
      </If>
    </View>
  );
}
