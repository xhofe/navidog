import { Text, View, signal } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, Field, Switch } from "../../../components";
import type { McpPolicy, McpToolDescriptor, McpToolRisk } from "../../../lib/native";
import { SettingsGroup } from "./SettingsShared";

export interface McpCapabilitiesPanelProps {
  draft: McpPolicy;
  catalog: McpToolDescriptor[];
  onUpdateDraft: (updater: (current: McpPolicy) => McpPolicy) => void;
}

type ToolGroupFilter = "all" | "connections" | "schema" | "query" | "sessions";

function riskTone(risk: McpToolRisk): "success" | "warning" | "danger" | "primary" {
  switch (risk) {
    case "read-only":
      return "success";
    case "write":
      return "warning";
    case "full":
      return "danger";
    case "dynamic":
      return "primary";
  }
}

function riskLabel(risk: McpToolRisk): string {
  switch (risk) {
    case "read-only":
      return t("mcp.risk_read_only");
    case "write":
      return t("mcp.risk_write");
    case "full":
      return t("mcp.risk_full");
    case "dynamic":
      return t("mcp.risk_dynamic");
  }
}

/** Sub-tab 2: Built-in MCP tool groups and per-tool enable/disable switches. */
export function McpCapabilitiesPanel(props: McpCapabilitiesPanelProps) {
  const groupFilter = signal<ToolGroupFilter>("all");
  const query = signal("");

  const isEnabled = (name: string) => {
    if (props.draft.disabledTools.includes(name)) return false;
    if (props.draft.toolAllowlist != null) {
      return props.draft.toolAllowlist.includes(name);
    }
    return true;
  };

  const toggleTool = (name: string, enabled: boolean) => {
    props.onUpdateDraft((p) => {
      const nextDisabled = new Set(p.disabledTools);
      if (enabled) {
        nextDisabled.delete(name);
      } else {
        nextDisabled.add(name);
      }
      let nextAllowlist = p.toolAllowlist;
      if (nextAllowlist != null) {
        const allowSet = new Set(nextAllowlist);
        if (enabled) {
          allowSet.add(name);
        } else {
          allowSet.delete(name);
        }
        nextAllowlist = Array.from(allowSet).sort();
      }
      return {
        ...p,
        disabledTools: Array.from(nextDisabled).sort(),
        toolAllowlist: nextAllowlist,
      };
    });
  };

  const setGroupEnabled = (tools: McpToolDescriptor[], enabled: boolean) => {
    props.onUpdateDraft((p) => {
      const nextDisabled = new Set(p.disabledTools);
      for (const tool of tools) {
        if (enabled) {
          nextDisabled.delete(tool.name);
        } else {
          nextDisabled.add(tool.name);
        }
      }
      let nextAllowlist = p.toolAllowlist;
      if (nextAllowlist != null) {
        const allowSet = new Set(nextAllowlist);
        for (const tool of tools) {
          if (enabled) {
            allowSet.add(tool.name);
          } else {
            allowSet.delete(tool.name);
          }
        }
        nextAllowlist = Array.from(allowSet).sort();
      }
      return {
        ...p,
        disabledTools: Array.from(nextDisabled).sort(),
        toolAllowlist: nextAllowlist,
      };
    });
  };

  const filteredTools = () => {
    const q = query().trim().toLowerCase();
    const g = groupFilter();
    return props.catalog.filter((tool) => {
      if (g !== "all" && tool.group !== g) return false;
      if (!q) return true;
      return (
        tool.name.toLowerCase().includes(q) ||
        tool.title.toLowerCase().includes(q) ||
        tool.description.toLowerCase().includes(q)
      );
    });
  };

  const groups: { id: ToolGroupFilter; label: () => string }[] = [
    { id: "all", label: () => t("mcp.group_all") },
    { id: "connections", label: () => t("mcp.group_connections") },
    { id: "schema", label: () => t("mcp.group_schema") },
    { id: "query", label: () => t("mcp.group_query") },
    { id: "sessions", label: () => t("mcp.group_sessions") },
  ];

  const enabledCount = () =>
    props.catalog.filter((tool) => isEnabled(tool.name)).length;

  return (
    <View class="min-w-0 gap-4">
      <View class="gap-2.5">
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <View class="flex-row flex-wrap items-center gap-1">
            {groups.map((g) => (
              <Button
                size="xs"
                variant={groupFilter() === g.id ? "primary" : "outline"}
                label={g.label()}
                onPress={() => groupFilter.set(g.id)}
              />
            ))}
          </View>
          <Text class="shrink-0 text-[11px] text-muted-foreground">
            {t("mcp.tools_enabled_count", {
              enabled: enabledCount(),
              total: props.catalog.length,
            })}
          </Text>
        </View>

        <View class="flex-row flex-wrap items-center gap-2">
          <Field
            label=""
            value={query()}
            onChange={(v: string) => query.set(v)}
            placeholder={t("mcp.search_tools_placeholder")}
            class="min-w-[160px] flex-1"
          />
          <View class="shrink-0 flex-row items-center gap-1.5">
            <Button
              size="xs"
              variant="outline"
              label={t("mcp.enable_visible")}
              onPress={() => setGroupEnabled(filteredTools(), true)}
            />
            <Button
              size="xs"
              variant="outline"
              label={t("mcp.disable_visible")}
              onPress={() => setGroupEnabled(filteredTools(), false)}
            />
          </View>
        </View>
      </View>

      <SettingsGroup
        title={t("mcp.capabilities_list_title")}
        footnote={t("mcp.capabilities_footnote")}
      >
        <View>
          {filteredTools().map((tool, idx) => (
            <View
              class={`flex-row items-center justify-between gap-3 px-3.5 py-2.5 ${
                idx === 0 ? "" : "border-t border-hairline"
              }`}
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Text class="text-[12px] font-semibold text-foreground">{tool.title}</Text>
                  <Badge label={riskLabel(tool.risk)} tone={riskTone(tool.risk)} />
                </View>
                <Text class="truncate font-mono text-[10px] text-muted-foreground">
                  {tool.name}
                </Text>
                <Text class="text-[11px] text-muted-foreground">{tool.description}</Text>
              </View>
              <View class="shrink-0">
                <Switch
                  accessibilityLabel={tool.title}
                  checked={isEnabled(tool.name)}
                  onChange={(checked: boolean) => toggleTool(tool.name, checked)}
                />
              </View>
            </View>
          ))}
        </View>
      </SettingsGroup>
    </View>
  );
}
