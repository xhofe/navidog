import { Text, View, signal } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, Field, IconButton, Select, Switch } from "../../../components";
import type {
  McpConnectionAccess,
  McpConnectionRule,
  McpDatabaseAccess,
  McpPermissionLevel,
  McpPolicy,
} from "../../../lib/native";
import { connections } from "../../../stores/connections";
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

  const addDatabaseRule = (connId: string, mode: McpDatabaseAccess, rawName: string): boolean => {
    const dbName = rawName.trim();
    if (!dbName) return false;
    patchRule(connId, (r) => {
      if (mode === "selected") {
        if (!r.selectedDatabases.includes(dbName)) {
          r.selectedDatabases.push(dbName);
        }
      } else if (!r.databasePermissions[dbName]) {
        r.databasePermissions[dbName] = "read-only";
      }
      return r;
    });
    return true;
  };

  const removeDatabaseRule = (connId: string, dbName: string) => {
    patchRule(connId, (r) => {
      r.selectedDatabases = r.selectedDatabases.filter((d) => d !== dbName);
      delete r.databasePermissions[dbName];
      return r;
    });
  };

  const permissionOptions = () => [
    { value: "inherit", label: t("mcp.perm_inherit") },
    { value: "read-only", label: t("mcp.perm_read_only") },
    { value: "write", label: t("mcp.perm_write") },
    { value: "full", label: t("mcp.perm_full") },
  ];

  return (
    <View class="min-w-0 gap-5">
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
          <View class="flex-row flex-wrap gap-1.5">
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
          <View class="flex-row flex-wrap gap-1.5">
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
          <Each of={connections()} key={(c) => c.id}>
            {(conn, idx) => {
              const dbDraft = signal("");
              const rule = () => getRule(conn().id);
              const isSelected = () =>
                props.draft.selectedConnectionIds.includes(conn().id);
              const overrideKeys = () =>
                Object.keys(rule().databasePermissions).filter((k) =>
                  Boolean(rule().databasePermissions[k]),
                );
              // Keep active per-database overrides visible even when databaseAccess is "all".
              const listedDatabases = () =>
                Array.from(
                  new Set([
                    ...(rule().databaseAccess === "selected" ? rule().selectedDatabases : []),
                    ...overrideKeys(),
                  ]),
                );
              const showDatabasePanel = () =>
                rule().databaseAccess === "selected" || overrideKeys().length > 0;

              return (
                <View
                  class={`min-w-0 gap-2.5 px-3.5 py-3 ${idx() === 0 ? "" : "border-t border-hairline"}`}
                >
                  <View class="flex-row flex-wrap items-center justify-between gap-2">
                    <View class="min-w-[140px] flex-1 gap-0.5">
                      <View class="flex-row flex-wrap items-center gap-1.5">
                        <Text class="text-[13px] font-semibold text-foreground">{conn().name}</Text>
                        <Badge label={conn().dialect.toUpperCase()} tone="neutral" />
                        <If when={Boolean(conn().readOnly)}>
                          <Badge label={t("mcp.badge_read_only")} tone="warning" />
                        </If>
                        <If when={Boolean(conn().isProduction)}>
                          <Badge label={t("mcp.badge_production")} tone="danger" />
                        </If>
                      </View>
                      <Text class="truncate font-mono text-[11px] text-muted-foreground">
                        {conn().dialect === "sqlite"
                          ? conn().sqlitePath ?? ""
                          : `${conn().host}:${conn().port}${conn().database ? `/${conn().database}` : ""}`}
                      </Text>
                    </View>

                    <If when={props.draft.connectionAccess === "selected"}>
                      <View class="shrink-0">
                        <Switch
                          checked={isSelected()}
                          onChange={(checked: boolean) =>
                            toggleSelectedConnection(conn().id, checked)
                          }
                          label={t("mcp.expose_connection")}
                        />
                      </View>
                    </If>
                  </View>

                  <View class="flex-row flex-wrap items-end gap-2.5">
                    <View class="min-w-[140px] flex-1 gap-1">
                      <Text class="text-[11px] font-medium text-muted-foreground">
                        {t("mcp.connection_perm_override")}
                      </Text>
                      <Select
                        accessibilityLabel={t("mcp.connection_perm_override")}
                        value={rule().permission ?? "inherit"}
                        onChange={(v: string | null) =>
                          patchRule(conn().id, (r) => ({
                            ...r,
                            permission:
                              !v || v === "inherit" ? null : (v as McpPermissionLevel),
                          }))
                        }
                        options={permissionOptions()}
                      />
                    </View>

                    <View class="min-w-[140px] flex-1 gap-1">
                      <Text class="text-[11px] font-medium text-muted-foreground">
                        {t("mcp.database_scope_label")}
                      </Text>
                      <Select
                        accessibilityLabel={t("mcp.database_scope_label")}
                        value={rule().databaseAccess}
                        onChange={(v: string | null) =>
                          patchRule(conn().id, (r) => ({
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

                  <If when={showDatabasePanel()}>
                    <View class="min-w-0 gap-2 rounded-lg border border-hairline bg-surface-subtle/40 p-2.5">
                      <If when={rule().databaseAccess !== "selected"}>
                        <Text class="text-[11px] font-medium text-muted-foreground">
                          {t("mcp.db_overrides_title")}
                        </Text>
                      </If>

                      <If when={rule().databaseAccess === "selected"}>
                        <View class="flex-row flex-wrap items-center gap-2">
                          <Field
                            label=""
                            value={dbDraft()}
                            onChange={(v: string) => dbDraft.set(v)}
                            placeholder={t("mcp.add_database_placeholder")}
                            monospace
                            class="min-w-[140px] flex-1"
                          />
                          <View class="shrink-0">
                            <Button
                              size="xs"
                              variant="outline"
                              icon="plus"
                              label={t("mcp.add_database")}
                              onPress={() => {
                                if (addDatabaseRule(conn().id, rule().databaseAccess, dbDraft())) {
                                  dbDraft.set("");
                                }
                              }}
                            />
                          </View>
                        </View>
                      </If>

                      <Each of={listedDatabases()} key={(dbName) => dbName}>
                        {(dbName) => (
                          <View class="flex-row flex-wrap items-center justify-between gap-2">
                            <Text class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                              {dbName()}
                            </Text>
                            <View class="shrink-0 flex-row items-center gap-1.5">
                              <View class="w-32">
                                <Select
                                  accessibilityLabel={dbName()}
                                  value={rule().databasePermissions[dbName()] ?? "inherit"}
                                  onChange={(v: string | null) =>
                                    patchRule(conn().id, (r) => {
                                      if (!v || v === "inherit") {
                                        delete r.databasePermissions[dbName()];
                                      } else {
                                        r.databasePermissions[dbName()] = v as McpPermissionLevel;
                                      }
                                      return r;
                                    })
                                  }
                                  options={permissionOptions()}
                                />
                              </View>
                              <IconButton
                                icon="trash"
                                size="xs"
                                accessibilityLabel={t("common.delete")}
                                onPress={() => removeDatabaseRule(conn().id, dbName())}
                              />
                            </View>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </SettingsGroup>
    </View>
  );
}
