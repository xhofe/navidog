import { signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, IconButton, Select } from "../../../components";
import {
  type AiApprovalMode,
  type AiMode,
  type AiProfile,
} from "../../../lib/native";
import {
  aiProfiles,
  aiSettings,
  deleteAiProfileItem,
  hydrateAiState,
  setActiveAiProfile,
  updateAiSettings,
} from "../../../stores/ai";
import { AiProfileEditor, aiProviderMeta } from "./AiProfileEditor";
import { SettingsGroup, SettingsItem } from "./SettingsShared";

const MAX_STEP_CHOICES = [25, 50, 100, 200];

/** Step limit choices, keeping a saved value that is no longer offered selectable. */
function maxStepOptions() {
  const choices = new Set([...MAX_STEP_CHOICES, aiSettings().maxAgentSteps]);
  return [...choices]
    .sort((a, b) => a - b)
    .map((steps) => ({ value: String(steps), label: String(steps) }));
}

/** Settings pane for managing multi-profile, multi-model AI providers and Agent safety defaults. */
export function AiSettingsTab() {
  hydrateAiState();

  const editing = signal<AiProfile | null>(null);

  const openNewProfile = () => {
    const meta = aiProviderMeta("openai");
    editing.set({
      id: "",
      name: meta.label,
      provider: "openai",
      baseUrl: meta.defaultUrl || null,
      models: [meta.defaultModel],
      hasApiKey: false,
    });
  };

  const openEditProfile = (p: AiProfile) => {
    editing.set({ ...p, models: [...p.models] });
  };

  return (
    <View testID="settings-ai-tab" class="gap-5">
      {/* Profiles list */}
      <SettingsGroup
        title={t("ai.settings_profiles_title")}
        footnote={t("ai.settings_profiles_desc")}
      >
        <View class="gap-2 p-3">
          <If when={aiProfiles().length === 0 && !editing()}>
            <View class="items-center gap-2 py-3">
              <Text class="text-xs text-muted-foreground">
                {t("ai.settings_no_profiles")}
              </Text>
              <Button
                testID="ai-add-profile-btn"
                size="sm"
                variant="primary"
                icon="plus"
                label={t("ai.settings_add_profile")}
                onPress={openNewProfile}
              />
            </View>
          </If>

          <If when={aiProfiles().length > 0}>
            <View class="gap-1.5">
              {aiProfiles().map((profile) => {
                const isActive = () => aiSettings().activeProfileId === profile.id;
                const modelsSummary =
                  profile.models.length <= 3
                    ? profile.models.join(", ")
                    : `${profile.models.slice(0, 3).join(", ")} +${profile.models.length - 3}`;
                return (
                  <View
                    class={`flex-row items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                      isActive()
                        ? "border-primary/40 bg-primary/8"
                        : "border-hairline bg-surface-subtle/50"
                    }`}
                    style={{ borderCurve: "continuous" }}
                  >
                    <View class="min-w-0 flex-1 gap-0.5">
                      <View class="flex-row items-center gap-1.5">
                        <Text class="truncate text-xs font-semibold text-foreground">
                          {profile.name}
                        </Text>
                        <If when={isActive()}>
                          <Badge label={t("ai.settings_active")} tone="primary" />
                        </If>
                        <If when={profile.hasApiKey}>
                          <Badge label={t("ai.settings_key_saved")} tone="success" />
                        </If>
                      </View>
                      <Text class="truncate font-mono text-[11px] text-muted-foreground">
                        {aiProviderMeta(profile.provider).label} · {modelsSummary}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1">
                      <If when={!isActive()}>
                        <Button
                          size="xs"
                          variant="outline"
                          label={t("ai.settings_use")}
                          onPress={() => setActiveAiProfile(profile.id)}
                        />
                      </If>
                      <IconButton
                        icon="edit"
                        size="xs"
                        accessibilityLabel={t("common.edit")}
                        onPress={() => openEditProfile(profile)}
                      />
                      <IconButton
                        icon="trash"
                        size="xs"
                        accessibilityLabel={t("common.delete")}
                        onPress={() => deleteAiProfileItem(profile.id)}
                      />
                    </View>
                  </View>
                );
              })}

              <If when={!editing()}>
                <View class="flex-row justify-end pt-1">
                  <Button
                    testID="ai-add-profile-btn"
                    size="xs"
                    variant="outline"
                    icon="plus"
                    label={t("ai.settings_add_profile")}
                    onPress={openNewProfile}
                  />
                </View>
              </If>
            </View>
          </If>

          {/* Inline profile editor */}
          <If when={editing()}>
            {(draft) => (
              <AiProfileEditor
                initialProfile={draft()}
                onClose={() => editing.set(null)}
              />
            )}
          </If>
        </View>
      </SettingsGroup>

      {/* Default mode & safety limits */}
      <SettingsGroup title={t("ai.settings_defaults_title")}>
        <SettingsItem label={t("ai.settings_default_mode")} first>
          <View class="w-40">
            <Select
              accessibilityLabel={t("ai.settings_default_mode")}
              value={aiSettings().defaultMode}
              onChange={(v) => {
                if (v) updateAiSettings({ defaultMode: v as AiMode });
              }}
              options={[
                { value: "agent", label: t("ai.mode_agent") },
                { value: "ask", label: t("ai.mode_ask") },
              ]}
            />
          </View>
        </SettingsItem>

        <SettingsItem
          label={t("ai.approval_mode_label")}
          description={t("ai.settings_approval_desc")}
        >
          <View class="w-44">
            <Select
              accessibilityLabel={t("ai.approval_mode_label")}
              value={aiSettings().approvalMode}
              onChange={(v) => {
                if (v) updateAiSettings({ approvalMode: v as AiApprovalMode });
              }}
              options={[
                { value: "approve-all", label: t("ai.approval_mode_all") },
                { value: "read-auto", label: t("ai.approval_mode_read_auto") },
                { value: "auto-approve", label: t("ai.approval_mode_auto") },
                { value: "full-access", label: t("ai.approval_mode_full") },
              ]}
            />
          </View>
        </SettingsItem>

        <SettingsItem label={t("ai.settings_max_tables")}>
          <View class="w-28">
            <Select
              accessibilityLabel={t("ai.settings_max_tables")}
              value={String(aiSettings().maxSchemaTables)}
              onChange={(v) => updateAiSettings({ maxSchemaTables: Number(v) || 25 })}
              options={[
                { value: "10", label: "10" },
                { value: "25", label: "25" },
                { value: "40", label: "40" },
                { value: "60", label: "60" },
              ]}
            />
          </View>
        </SettingsItem>

        <SettingsItem label={t("ai.settings_max_steps")}>
          <View class="w-28">
            <Select
              accessibilityLabel={t("ai.settings_max_steps")}
              value={String(aiSettings().maxAgentSteps)}
              onChange={(v) => updateAiSettings({ maxAgentSteps: Number(v) || 100 })}
              options={maxStepOptions()}
            />
          </View>
        </SettingsItem>
      </SettingsGroup>
    </View>
  );
}
