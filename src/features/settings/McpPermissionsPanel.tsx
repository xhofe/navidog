import { Text, View, signal } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, Field, IconButton, Select, Switch } from "../../components";
import type {
  McpConnectionAccess,
  McpConnectionRule,
  McpDatabaseAccess,
  McpPermissionLevel,
  McpPolicy,
} from "../../lib/native";
import { connections } from "../../stores/connections";
import { SettingsGroup, SettingsItem } from "./SettingsShared";

export interface McpPermissionsPanelProps {
  draft: McpPolicy;
  onUpdateDraft: (updater: (current: McpPolicy) => McpPolicy) => void;
}

function emptyRule(): McpConnectionRule {
  return {
    permission: null,
    databaseAccess: "all",
    selectedDatabases: [],
    databasePermissions: {},
  };
}

/** Sub-tab 3: Global permission level, connection allowlist, and per-connection/per-database overrides. */
export function McpPermissionsPanel(props: McpPermissionsPanelProps) {
  const newDbInput = signal<Record<string, string>>({});

  const getRule = (connId: string): McpConnectionRule => {
    const existing = props.draft.connectionRules[connId];
    return existing
      ? {
          permission: existing.permission ?? null,
          databaseAccess: existing.databaseAccess,
          selectedDatabases: [...existing.selectedDatabases],
          databasePermissions: { ...existing.databasePermissions },
        }
      : emptyRule();
  };

  const patchRule = (connId: string, updater: (r: McpConnectionRule) => McpConnectionRule) => {
    props.onUpdateDraft((p) => {
      const current = p.connectionRules[connId] ?? emptyRule();
      const next = updater({
        permission: current.permission ?? null,
        databaseAccess: current.databaseAccess,
        selectedDatabases: [...current.selectedDatabases],
        databasePermissions: { ...current.databasePermissions },
      });
      return {
        ...p,
        connectionRules: {
          ...p.connectionRules,
          [connId]: next,
        },
      };
    });
  };

  const toggleSelectedConnection = (connId: string, selected: boolean) => {
    props.onUpdateDraft((p) => {
      const next = new Set(p.selectedConnectionIds);
      if (selected) {
        next.add(connId);
      } else {
        next.delete(connId);
      }
      return { ...p, selectedConnectionIds: Array.from(next) };
    });
  };

  const addDatabaseRule = (connId: string) => {
    const dbName = (newDbInput()[connId] ?? "").trim();
    if (!dbName) return;
    patchRule(connId, (r) => {
      if (!r.selectedDatabases.includes(dbName)) {
        r.selectedDatabases.push(dbName);
      }
      return r;
    });
    newDbInput.set({ ...newDbInput(), [connId]: "" });
  };

  const removeDatabaseRule = (connId: string, dbName: string) => {
    patchRule(connId, (r) => {
      r.selectedDatabases = r.selectedDatabases.filter((d) => d !== dbName);
      delete r.databasePermissions[dbName];
      return r;
    });
  };

  const permissionOptions = [
    { value: "inherit", label: t("mcp.perm_inherit") },
    { value: "read-only", label: t("mcp.perm_read_only") },
    { value: "write", label: t("mcp.perm_write") },
    { value: "full", label: t("mcp.perm_full") },
  ];

  return (
    <View class="gap-5">
      {/* Global Default Permission */}
      <SettingsGroup
        title={t("mcp.global_permission_title")}
        footnote={t("mcp.global_permission_footnote")}
      >
        <SettingsItem
          label={t("mcp.global_permission_label")}
          description={t("mcp.global_permission_desc")}
          first
        >
          <View class="flex-row gap-1.5">
            {(
              [
                { id: "read-only", label: t("mcp.perm_read_only") },
                { id: "write", label: t("mcp.perm_write") },
                { id: "full", label: t("mcp.perm_full") },
              ] as { id: McpPermissionLevel; label: string }[]
            ).map((opt) => (
              <Button
                size="xs"
                variant={props.draft.globalPermission === opt.id ? "primary" : "outline"}
                label={opt.label}
                onPress={() =>
                  props.onUpdateDraft((p) => ({ ...p, globalPermission: opt.id }))
                }
              />
            ))}
          </View>
        </SettingsItem>

        <SettingsItem
          label={t("mcp.connection_access_label")}
          description={t("mcp.connection_access_desc")}
        >
          <View class="flex-row gap-1.5">
            {(
              [
                { id: "all", label: t("mcp.access_all") },
                { id: "selected", label: t("mcp.access_selected") },
              ] as { id: McpConnectionAccess; label: string }[]
            ).map((opt) => (
              <Button
                size="xs"
                variant={props.draft.connectionAccess === opt.id ? "primary" : "outline"}
                label={opt.label}
                onPress={() =>
                  props.onUpdateDraft((p) => ({ ...p, connectionAccess: opt.id }))
                }
              />
            ))}
          </View>
        </SettingsItem>
      </SettingsGroup>

      {/* Per-Connection Access & Database Scope */}
      <SettingsGroup
        title={t("mcp.per_connection_title")}
        footnote={t("mcp.per_connection_footnote")}
      >
        <If when={connections().length === 0}>
          <View class="items-center py-4">
            <Text class="text-xs text-muted-foreground">{t("mcp.no_connections")}</Text>
          </View>
        </If>

        <View>
          {connections().map((conn, idx) => {
            const rule = getRule(conn.id);
            const isSelected = props.draft.selectedConnectionIds.includes(conn.id);
            const dbDraft = newDbInput()[conn.id] ?? "";
            return (
              <View
                class={`gap-2.5 px-3.5 py-3 ${idx === 0 ? "" : "border-t border-hairline"}`}
              >
                <View class="flex-row items-center justify-between gap-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <Text class="text-[13px] font-semibold text-foreground">{conn.name}</Text>
                      <Badge label={conn.dialect.toUpperCase()} tone="neutral" />
                      <If when={Boolean(conn.readOnly)}>
                        <Badge label={t("mcp.badge_read_only")} tone="warning" />
                      </If>
                      <If when={Boolean(conn.isProduction)}>
                        <Badge label={t("mcp.badge_production")} tone="danger" />
                      </If>
                    </View>
                    <Text class="truncate font-mono text-[11px] text-muted-foreground">
                      {conn.dialect === "sqlite"
                        ? conn.sqlitePath ?? ""
                        : `${conn.host}:${conn.port}${conn.database ? `/${conn.database}` : ""}`}
                    </Text>
                  </View>

                  <If when={props.draft.connectionAccess === "selected"}>
                    <Switch
                      checked={isSelected}
                      onChange={(checked: boolean) =>
                        toggleSelectedConnection(conn.id, checked)
                      }
                      label={t("mcp.expose_connection")}
                    />
                  </If>
                </View>

                <View class="flex-row flex-wrap items-center gap-3">
                  <View class="w-44 gap-1">
                    <Text class="text-[11px] font-medium text-muted-foreground">
                      {t("mcp.connection_perm_override")}
                    </Text>
                    <Select
                      accessibilityLabel={t("mcp.connection_perm_override")}
                      value={rule.permission ?? "inherit"}
                      onChange={(v: string | null) =>
                        patchRule(conn.id, (r) => ({
                          ...r,
                          permission:
                            !v || v === "inherit" ? null : (v as McpPermissionLevel),
                        }))
                      }
                      options={permissionOptions}
                    />
                  </View>

                  <View class="w-44 gap-1">
                    <Text class="text-[11px] font-medium text-muted-foreground">
                      {t("mcp.database_scope_label")}
                    </Text>
                    <Select
                      accessibilityLabel={t("mcp.database_scope_label")}
                      value={rule.databaseAccess}
                      onChange={(v: string | null) =>
                        patchRule(conn.id, (r) => ({
                          ...r,
                          databaseAccess: (v ?? "all") as McpDatabaseAccess,
                        }))
                      }
                      options={[
                        { value: "all", label: t("mcp.db_access_all") },
                        { value: "selected", label: t("mcp.db_access_selected") },
                        { value: "none", label: t("mcp.db_access_none") },
                      ]}
                    />
                  </View>
                </View>

                <If when={rule.databaseAccess === "selected"}>
                  <View class="gap-2 rounded-lg border border-hairline bg-surface-subtle/40 p-2.5">
                    <View class="flex-row items-center gap-2">
                      <Field
                        label=""
                        value={dbDraft}
                        onChange={(v: string) =>
                          newDbInput.set({ ...newDbInput(), [conn.id]: v })
                        }
                        placeholder={t("mcp.add_database_placeholder")}
                        monospace
                        class="flex-1"
                      />
                      <Button
                        size="xs"
                        variant="outline"
                        icon="plus"
                        label={t("mcp.add_database")}
                        onPress={() => addDatabaseRule(conn.id)}
                      />
                    </View>

                    {rule.selectedDatabases.map((dbName) => (
                      <View class="flex-row items-center justify-between gap-2">
                        <Text class="font-mono text-xs text-foreground">{dbName}</Text>
                        <View class="flex-row items-center gap-1.5">
                          <View class="w-36">
                            <Select
                              accessibilityLabel={dbName}
                              value={rule.databasePermissions[dbName] ?? "inherit"}
                              onChange={(v: string | null) =>
                                patchRule(conn.id, (r) => {
                                  if (!v || v === "inherit") {
                                    delete r.databasePermissions[dbName];
                                  } else {
                                    r.databasePermissions[dbName] = v as McpPermissionLevel;
                                  }
                                  return r;
                                })
                              }
                              options={permissionOptions}
                            />
                          </View>
                          <IconButton
                            icon="trash"
                            size="xs"
                            accessibilityLabel={t("common.delete")}
                            onPress={() => removeDatabaseRule(conn.id, dbName)}
                          />
                        </View>
                      </View>
                    ))}
                  </View>
                </If>
              </View>
            );
          })}
        </View>
      </SettingsGroup>
    </View>
  );
}
