import { effect, signal, Text, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Field, Select, Switch } from "../../../components";
import type {
  AiConnectionPolicy,
  ConnectionConfig,
  ConnectionGroup,
  RedisConnectionMode,
  SafeMode,
  SshAuthMethod,
  SslMode,
} from "../../../lib/native";

export type ConnectionTab = "general" | "ssl" | "ssh" | "advanced";

const COLOR_DOTS = [
  { id: "", label: "None", hex: "#9CA3AF" },
  { id: "blue", label: "Blue", hex: "#007AFF" },
  { id: "green", label: "Green", hex: "#34C759" },
  { id: "amber", label: "Amber", hex: "#FF9500" },
  { id: "red", label: "Red", hex: "#FF3B30" },
  { id: "purple", label: "Purple", hex: "#AF52DE" },
];

/** Rounded card grouping related fields inside ConnectionDialog. */
export function FormCard(props: { children?: unknown }) {
  return (
    <View
      class="gap-3 border border-border bg-card p-4"
      style={{ borderRadius: 10, borderCurve: "continuous" }}
    >
      {props.children as any}
    </View>
  );
}

export interface ConnectionFormTabsProps {
  tab: ConnectionTab;
  draft: ConnectionConfig;
  groups: ConnectionGroup[];
  isSqlite: boolean;
  dbPassword: string;
  onDbPasswordChange: (v: string) => void;
  sshSecret: string;
  onSshSecretChange: (v: string) => void;
  patch: (partial: Partial<ConnectionConfig>) => void;
}

/** Tab panels (General, SSL, SSH, Advanced) for ConnectionDialog. */
export function ConnectionFormTabs(props: ConnectionFormTabsProps) {
  // Preserve raw comma-separated node text while typing so trailing commas are never stripped mid-edit.
  const redisNodesText = signal((props.draft.redis?.nodes ?? []).join(", "));
  let lastSyncedNodesJoined = (props.draft.redis?.nodes ?? []).join(", ");
  effect(() => {
    const joined = (props.draft.redis?.nodes ?? []).join(", ");
    if (joined === lastSyncedNodesJoined) return;
    const currentParsed = untracked(() => redisNodesText())
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .join(", ");
    lastSyncedNodesJoined = joined;
    if (currentParsed !== joined) {
      redisNodesText.set(joined);
    }
  });

  return (
    <>
      <If when={props.tab === "general"}>
        <View class="gap-3">
          <FormCard>
            <View class="flex-row gap-3">
              <Field
                label={t("connection.name")}
                value={props.draft.name}
                onChange={(v: string) => props.patch({ name: v })}
                placeholder="Production Postgres"
                class="flex-1"
              />
              <View class="w-40 gap-1">
                <Text class="text-xs font-medium text-foreground">{t("connection.group")}</Text>
                <Select
                  accessibilityLabel={t("connection.group")}
                  value={props.draft.groupId ?? ""}
                  onChange={(v: string | null) => props.patch({ groupId: v || null })}
                  options={[
                    { value: "", label: t("common.none") },
                    ...props.groups.map((g) => ({ value: g.id, label: g.name })),
                  ]}
                />
              </View>
            </View>

            <If when={props.isSqlite}>
              <Field
                label={t("connection.sqlite_path")}
                value={props.draft.sqlitePath ?? ""}
                onChange={(v: string) => props.patch({ sqlitePath: v })}
                placeholder="/path/to/database.db or :memory:"
                monospace
              />
            </If>

            <If when={!props.isSqlite}>
              <View class="gap-3">
                <If when={props.draft.dialect === "redis"}>
                  <View class="flex-row gap-3">
                    <View class="flex-1 gap-1">
                      <Text class="text-xs font-medium text-foreground">
                        {t("connection.redis_mode")}
                      </Text>
                      <Select
                        accessibilityLabel={t("connection.redis_mode")}
                        value={props.draft.redis?.mode ?? "standalone"}
                        onChange={(v: string | null) => {
                          const mode = (v ?? "standalone") as RedisConnectionMode;
                          props.patch({
                            redis: {
                              mode,
                              db: props.draft.redis?.db ?? 0,
                              sentinelMasterName: props.draft.redis?.sentinelMasterName ?? null,
                              nodes: props.draft.redis?.nodes ?? [],
                              keySeparator: props.draft.redis?.keySeparator || ":",
                            },
                          });
                        }}
                        options={[
                          { value: "standalone", label: t("connection.redis_mode_standalone") },
                          { value: "sentinel", label: t("connection.redis_mode_sentinel") },
                          { value: "cluster", label: t("connection.redis_mode_cluster") },
                        ]}
                      />
                    </View>
                    <Field
                      label={t("connection.redis_key_separator")}
                      value={props.draft.redis?.keySeparator ?? ":"}
                      onChange={(v: string) =>
                        props.patch({
                          redis: {
                            mode: props.draft.redis?.mode ?? "standalone",
                            db: props.draft.redis?.db ?? 0,
                            sentinelMasterName: props.draft.redis?.sentinelMasterName ?? null,
                            nodes: props.draft.redis?.nodes ?? [],
                            keySeparator: v || ":",
                          },
                        })
                      }
                      placeholder=":"
                      monospace
                      class="w-32"
                    />
                  </View>
                </If>

                <View class="flex-row gap-3">
                  <Field
                    label={t("connection.host")}
                    value={props.draft.host}
                    onChange={(v: string) => props.patch({ host: v })}
                    placeholder="127.0.0.1"
                    monospace
                    class="flex-1"
                  />
                  <Field
                    label={t("connection.port")}
                    value={String(props.draft.port)}
                    onChange={(v: string) => props.patch({ port: Number(v) || 0 })}
                    monospace
                    class="w-28"
                  />
                </View>

                <If when={props.draft.dialect === "redis" && props.draft.redis?.mode === "sentinel"}>
                  <Field
                    label={t("connection.redis_sentinel_master")}
                    value={props.draft.redis?.sentinelMasterName ?? ""}
                    onChange={(v: string) =>
                      props.patch({
                        redis: {
                          mode: "sentinel",
                          db: props.draft.redis?.db ?? 0,
                          sentinelMasterName: v || null,
                          nodes: props.draft.redis?.nodes ?? [],
                          keySeparator: props.draft.redis?.keySeparator || ":",
                        },
                      })
                    }
                    placeholder="mymaster"
                    monospace
                  />
                </If>

                <If
                  when={
                    props.draft.dialect === "redis" &&
                    (props.draft.redis?.mode === "sentinel" || props.draft.redis?.mode === "cluster")
                  }
                >
                  <Field
                    label={t("connection.redis_nodes")}
                    value={redisNodesText()}
                    onChange={(v: string) => {
                      redisNodesText.set(v);
                      const parsed = v
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean);
                      lastSyncedNodesJoined = parsed.join(", ");
                      props.patch({
                        redis: {
                          mode: props.draft.redis?.mode ?? "cluster",
                          db: props.draft.redis?.db ?? 0,
                          sentinelMasterName: props.draft.redis?.sentinelMasterName ?? null,
                          nodes: parsed,
                          keySeparator: props.draft.redis?.keySeparator || ":",
                        },
                      });
                    }}
                    placeholder="127.0.0.1:7000, 127.0.0.1:7001"
                    monospace
                  />
                </If>

                <View class="flex-row gap-3">
                  <Field
                    label={t("connection.username")}
                    value={props.draft.username}
                    onChange={(v: string) => props.patch({ username: v })}
                    placeholder={props.draft.dialect === "redis" ? t("connection.redis_acl_optional") : ""}
                    monospace
                    class="flex-1"
                  />
                  <Field
                    label={t("connection.password")}
                    value={props.dbPassword}
                    onChange={props.onDbPasswordChange}
                    placeholder="••••••••"
                    masked
                    class="flex-1"
                  />
                </View>

                <View class="flex-row items-end gap-3">
                  <If
                    when={props.draft.dialect === "redis"}
                    else={
                      <Field
                        label={t("connection.database")}
                        value={props.draft.database ?? ""}
                        onChange={(v: string) => props.patch({ database: v || null })}
                        placeholder="Optional default database"
                        monospace
                        class="flex-1"
                      />
                    }
                  >
                    <Field
                      label={t("connection.redis_db_index")}
                      value={String(props.draft.redis?.db ?? 0)}
                      onChange={(v: string) => {
                        const dbIdx = Math.max(0, Number.parseInt(v, 10) || 0);
                        props.patch({
                          database: String(dbIdx),
                          redis: {
                            mode: props.draft.redis?.mode ?? "standalone",
                            db: dbIdx,
                            sentinelMasterName: props.draft.redis?.sentinelMasterName ?? null,
                            nodes: props.draft.redis?.nodes ?? [],
                            keySeparator: props.draft.redis?.keySeparator || ":",
                          },
                        });
                      }}
                      placeholder="0"
                      monospace
                      class="flex-1"
                    />
                  </If>
                  <View class="pb-1.5">
                    <Switch
                      checked={props.draft.savePassword}
                      onChange={(v: boolean) => props.patch({ savePassword: v })}
                      label={t("connection.save_password")}
                    />
                  </View>
                </View>
              </View>
            </If>

            <View class="flex-row items-center justify-between border-t border-hairline pt-2.5">
              <Text class="text-xs text-muted-foreground">{t("connection.color")}</Text>
              <View class="flex-row items-center gap-1.5">
                {COLOR_DOTS.map((dot) => (
                  <Button
                    variant={(props.draft.color ?? "") === dot.id ? "outline" : "ghost"}
                    size="xs"
                    onPress={() => props.patch({ color: dot.id || null })}
                    accessibilityLabel={dot.label}
                  >
                    <View class="flex-row items-center gap-1.5">
                      <View class="size-2.5 rounded-full" style={{ backgroundColor: dot.hex }} />
                      <Text class="text-[11px] text-foreground">{dot.label}</Text>
                    </View>
                  </Button>
                ))}
              </View>
            </View>
          </FormCard>
        </View>
      </If>

      <If when={props.tab === "ssl"}>
        <FormCard>
          <View class="gap-1">
            <Text class="text-xs font-medium text-foreground">{t("connection.ssl_mode")}</Text>
            <Select
              accessibilityLabel={t("connection.ssl_mode")}
              value={props.draft.ssl.mode}
              onChange={(v: string | null) =>
                props.patch({
                  ssl: {
                    ...props.draft.ssl,
                    enabled: (v ?? "disable") !== "disable",
                    mode: (v ?? "disable") as SslMode,
                  },
                })
              }
              options={[
                { value: "disable", label: "Disable" },
                { value: "prefer", label: "Prefer" },
                { value: "require", label: "Require" },
                { value: "verify-ca", label: "Verify CA" },
                { value: "verify-full", label: "Verify Full" },
              ]}
            />
          </View>
          <Field
            label={t("connection.ssl_ca")}
            value={props.draft.ssl.caCertPath ?? ""}
            onChange={(v: string) =>
              props.patch({ ssl: { ...props.draft.ssl, caCertPath: v || null } })
            }
            placeholder="/path/to/ca.pem"
            monospace
          />
          <Field
            label={t("connection.ssl_cert")}
            value={props.draft.ssl.clientCertPath ?? ""}
            onChange={(v: string) =>
              props.patch({ ssl: { ...props.draft.ssl, clientCertPath: v || null } })
            }
            placeholder="/path/to/client-cert.pem"
            monospace
          />
        </FormCard>
      </If>

      <If when={props.tab === "ssh"}>
        <FormCard>
          <Switch
            checked={props.draft.ssh.enabled}
            onChange={(enabled: boolean) =>
              props.patch({ ssh: { ...props.draft.ssh, enabled } })
            }
            label={t("connection.ssh_enable")}
          />
          <If when={props.draft.ssh.enabled}>
            <View class="gap-3">
              <View class="flex-row gap-3">
                <Field
                  label={t("connection.ssh_host")}
                  value={props.draft.ssh.host}
                  onChange={(host: string) => props.patch({ ssh: { ...props.draft.ssh, host } })}
                  placeholder="bastion.example.com"
                  monospace
                  class="flex-1"
                />
                <Field
                  label={t("connection.ssh_port")}
                  value={String(props.draft.ssh.port)}
                  onChange={(v: string) =>
                    props.patch({ ssh: { ...props.draft.ssh, port: Number(v) || 22 } })
                  }
                  monospace
                  class="w-24"
                />
              </View>
              <View class="flex-row gap-3">
                <Field
                  label={t("connection.ssh_user")}
                  value={props.draft.ssh.username}
                  onChange={(username: string) =>
                    props.patch({ ssh: { ...props.draft.ssh, username } })
                  }
                  monospace
                  class="flex-1"
                />
                <View class="w-40 gap-1">
                  <Text class="text-xs font-medium text-foreground">
                    {t("connection.ssh_auth_method")}
                  </Text>
                  <Select
                    accessibilityLabel={t("connection.ssh_auth_method")}
                    value={props.draft.ssh.authMethod}
                    onChange={(v: string | null) =>
                      props.patch({
                        ssh: {
                          ...props.draft.ssh,
                          authMethod: (v ?? "password") as SshAuthMethod,
                        },
                      })
                    }
                    options={[
                      { value: "password", label: t("connection.ssh_auth_password") },
                      { value: "privateKey", label: t("connection.ssh_auth_key") },
                    ]}
                  />
                </View>
              </View>
              <If when={props.draft.ssh.authMethod === "privateKey"}>
                <Field
                  label={t("connection.ssh_key_path")}
                  value={props.draft.ssh.privateKeyPath ?? ""}
                  onChange={(v: string) =>
                    props.patch({ ssh: { ...props.draft.ssh, privateKeyPath: v || null } })
                  }
                  placeholder="~/.ssh/id_ed25519"
                  monospace
                />
              </If>
              <View class="flex-row items-end gap-3">
                <Field
                  label={
                    props.draft.ssh.authMethod === "privateKey"
                      ? t("connection.ssh_passphrase")
                      : t("connection.ssh_password")
                  }
                  value={props.sshSecret}
                  onChange={props.onSshSecretChange}
                  masked
                  class="flex-1"
                />
                <View class="pb-1.5">
                  <Switch
                    checked={props.draft.ssh.saveSecret}
                    onChange={(saveSecret: boolean) =>
                      props.patch({ ssh: { ...props.draft.ssh, saveSecret } })
                    }
                    label={t("connection.save_password")}
                  />
                </View>
              </View>
            </View>
          </If>
        </FormCard>
      </If>

      <If when={props.tab === "advanced"}>
        <FormCard>
          <View class="flex-row gap-3">
            <Field
              label={t("connection.connect_timeout")}
              value={String(props.draft.connectTimeoutSecs)}
              onChange={(v: string) => props.patch({ connectTimeoutSecs: Number(v) || 10 })}
              monospace
              class="flex-1"
            />
            <Field
              label={t("connection.read_timeout")}
              value={String(props.draft.readTimeoutSecs)}
              onChange={(v: string) => props.patch({ readTimeoutSecs: Number(v) || 30 })}
              monospace
              class="flex-1"
            />
          </View>
          <Field
            label={t("connection.tab_notes")}
            value={props.draft.notes ?? ""}
            onChange={(v: string) => props.patch({ notes: v || null })}
            placeholder={t("connection.notes_placeholder")}
            multiline
          />
          <View class="gap-1">
            <Text class="text-xs font-medium text-foreground">
              {t("connection.ai_policy")}
            </Text>
            <Select
              accessibilityLabel={t("connection.ai_policy")}
              value={props.draft.aiPolicy ?? "full"}
              onChange={(v: string | null) =>
                props.patch({ aiPolicy: (v ?? "full") as AiConnectionPolicy })
              }
              options={[
                { value: "full", label: t("connection.ai_policy_full") },
                { value: "metadata-only", label: t("connection.ai_policy_metadata_only") },
                { value: "disabled", label: t("connection.ai_policy_disabled") },
              ]}
            />
          </View>
          <Field
            label={t("connection.ai_rules")}
            value={props.draft.aiRules ?? ""}
            onChange={(v: string) => props.patch({ aiRules: v || null })}
            placeholder={t("connection.ai_rules_placeholder")}
            multiline
          />
          <View class="gap-2 border-t border-hairline pt-3">
            <View class="gap-1">
              <Text class="text-xs font-medium text-foreground">
                {t("connection.safe_mode")}
              </Text>
              <Select
                accessibilityLabel={t("connection.safe_mode")}
                value={props.draft.safeMode ?? "silent"}
                onChange={(v: string | null) =>
                  props.patch({ safeMode: (v ?? "silent") as SafeMode })
                }
                options={[
                  { value: "silent", label: t("safe_mode.option_silent") },
                  { value: "alert1", label: t("safe_mode.option_alert1") },
                  { value: "alert2", label: t("safe_mode.option_alert2") },
                  { value: "safe1", label: t("safe_mode.option_safe1") },
                  { value: "safe2", label: t("safe_mode.option_safe2") },
                ]}
              />
            </View>
            <Switch
              checked={Boolean(props.draft.readOnly)}
              onChange={(readOnly: boolean) => props.patch({ readOnly })}
              label={t("connection.read_only_guard")}
            />
            <Switch
              checked={Boolean(props.draft.isProduction)}
              onChange={(isProduction: boolean) => props.patch({ isProduction })}
              label={t("connection.production_guard")}
            />
          </View>
        </FormCard>
      </If>
    </>
  );
}
