import { signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  ErrorBanner,
  Field,
  Icon,
  IconButton,
  Select,
  Spinner,
} from "../../components";
import {
  type AiApprovalMode,
  type AiMode,
  type AiProfile,
  type AiProviderKind,
  type AiTestResult,
} from "../../lib/native";
import {
  aiProfiles,
  aiSettings,
  deleteAiProfileItem,
  fetchAiModelsForProfile,
  hydrateAiState,
  saveAiProfileItem,
  setActiveAiProfile,
  testAiProfileItem,
  updateAiSettings,
} from "../../stores/ai";
import { masterUnlockPrompt, vaultStatus } from "../../stores/connections";
import { SettingsGroup, SettingsItem } from "./SettingsShared";

const PROVIDER_OPTIONS: Array<{ value: AiProviderKind; label: string; defaultModel: string; defaultUrl: string }> = [
  { value: "openai", label: "OpenAI", defaultModel: "gpt-4o", defaultUrl: "" },
  { value: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-sonnet-4-5", defaultUrl: "" },
  { value: "gemini", label: "Google Gemini", defaultModel: "gemini-2.5-flash", defaultUrl: "" },
  { value: "deepseek", label: "DeepSeek", defaultModel: "deepseek-chat", defaultUrl: "https://api.deepseek.com/v1" },
  { value: "openrouter", label: "OpenRouter", defaultModel: "anthropic/claude-sonnet-4-5", defaultUrl: "https://openrouter.ai/api/v1" },
  { value: "ollama", label: "Ollama (Local)", defaultModel: "qwen2.5-coder:7b", defaultUrl: "http://127.0.0.1:11434" },
  { value: "openai-compatible", label: "OpenAI Compatible", defaultModel: "gpt-4o-mini", defaultUrl: "" },
];

function providerMeta(kind: AiProviderKind) {
  return PROVIDER_OPTIONS.find((p) => p.value === kind) ?? PROVIDER_OPTIONS[0];
}

/** Settings pane for managing multi-profile AI providers, encrypted API keys, and Agent safety defaults. */
export function AiSettingsTab() {
  hydrateAiState();

  const editing = signal<AiProfile | null>(null);
  const apiKeyInput = signal("");
  const clearKey = signal(false);
  const fetchedModels = signal<string[]>([]);
  const fetchingModels = signal(false);
  const testing = signal(false);
  const testResult = signal<AiTestResult | null>(null);
  const formError = signal<string | null>(null);

  const openNewProfile = () => {
    const meta = providerMeta("openai");
    editing.set({
      id: "",
      name: meta.label,
      provider: "openai",
      baseUrl: meta.defaultUrl || null,
      model: meta.defaultModel,
      hasApiKey: false,
    });
    apiKeyInput.set("");
    clearKey.set(false);
    fetchedModels.set([]);
    testResult.set(null);
    formError.set(null);
  };

  const openEditProfile = (p: AiProfile) => {
    editing.set({ ...p });
    apiKeyInput.set("");
    clearKey.set(false);
    fetchedModels.set([]);
    testResult.set(null);
    formError.set(null);
  };

  const patchDraft = (partial: Partial<AiProfile>) => {
    editing.update((cur) => (cur ? { ...cur, ...partial } : cur));
  };

  const handleProviderChange = (provider: AiProviderKind) => {
    const cur = editing();
    if (!cur) return;
    const meta = providerMeta(provider);
    const prevMeta = providerMeta(cur.provider);
    const shouldReplaceName = !cur.id && (!cur.name || cur.name === prevMeta.label);
    const shouldReplaceModel = !cur.model || cur.model === prevMeta.defaultModel;
    const shouldReplaceUrl = !cur.baseUrl || cur.baseUrl === prevMeta.defaultUrl;
    patchDraft({
      provider,
      name: shouldReplaceName ? meta.label : cur.name,
      model: shouldReplaceModel ? meta.defaultModel : cur.model,
      baseUrl: shouldReplaceUrl ? (meta.defaultUrl || null) : cur.baseUrl,
    });
    fetchedModels.set([]);
    testResult.set(null);
  };

  const handleSaveProfile = () => {
    const draft = editing();
    if (!draft) return;
    if (!draft.name.trim() || !draft.model.trim()) {
      formError.set(t("ai.settings_name_model_required"));
      return;
    }
    const keyToSave = apiKeyInput().trim() || null;
    if (vaultStatus().locked && (keyToSave || clearKey())) {
      masterUnlockPrompt.set({
        onUnlocked: () => handleSaveProfile(),
      });
      return;
    }
    const res = saveAiProfileItem(
      {
        ...draft,
        name: draft.name.trim(),
        model: draft.model.trim(),
        baseUrl: draft.baseUrl?.trim() || null,
      },
      keyToSave,
      clearKey(),
    );
    if (!res.ok) {
      if (res.locked) {
        masterUnlockPrompt.set({ onUnlocked: () => handleSaveProfile() });
        return;
      }
      formError.set(res.error ?? "Failed to save profile");
      return;
    }
    editing.set(null);
    formError.set(null);
  };

  const handleFetchModels = async () => {
    const draft = editing();
    if (!draft) return;
    fetchingModels.set(true);
    formError.set(null);
    try {
      const models = await fetchAiModelsForProfile(draft, apiKeyInput().trim() || null);
      fetchedModels.set(models);
    } catch (err) {
      formError.set(err instanceof Error ? err.message : String(err));
    } finally {
      fetchingModels.set(false);
    }
  };

  const handleTest = async () => {
    const draft = editing();
    if (!draft) return;
    testing.set(true);
    testResult.set(null);
    formError.set(null);
    try {
      const res = await testAiProfileItem(draft, apiKeyInput().trim() || null);
      testResult.set(res);
    } finally {
      testing.set(false);
    }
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
                return (
                  <View
                    class={`flex-row items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                      isActive() ? "border-primary/40 bg-primary/8" : "border-hairline bg-surface-subtle/50"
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
                        {providerMeta(profile.provider).label} · {profile.model}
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
              <View
                class="mt-1 gap-3 rounded-lg border border-border bg-background p-3.5"
                style={{ borderCurve: "continuous" }}
              >
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs font-semibold text-foreground">
                    {draft().id ? t("ai.settings_edit_profile") : t("ai.settings_new_profile")}
                  </Text>
                  <IconButton
                    icon="x"
                    size="xs"
                    accessibilityLabel={t("common.close")}
                    onPress={() => editing.set(null)}
                  />
                </View>

                <View class="flex-row gap-3">
                  <Field
                    label={t("ai.settings_profile_name")}
                    value={draft().name}
                    onChange={(v) => patchDraft({ name: v })}
                    placeholder="Work Claude"
                    class="flex-1"
                  />
                  <View class="w-44 gap-1">
                    <Text class="text-xs font-medium text-foreground">
                      {t("ai.settings_provider")}
                    </Text>
                    <Select
                      accessibilityLabel={t("ai.settings_provider")}
                      value={draft().provider}
                      onChange={(v) => {
                        if (v) handleProviderChange(v as AiProviderKind);
                      }}
                      options={PROVIDER_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
                    />
                  </View>
                </View>

                <Field
                  label={t("ai.settings_base_url")}
                  value={draft().baseUrl ?? ""}
                  onChange={(v) => patchDraft({ baseUrl: v || null })}
                  placeholder={providerMeta(draft().provider).defaultUrl || "https://api.openai.com/v1"}
                  monospace
                />

                <View class="gap-1.5">
                  <Field
                    label={t("ai.settings_api_key")}
                    value={apiKeyInput()}
                    onChange={(v) => {
                      apiKeyInput.set(v);
                      if (v) clearKey.set(false);
                    }}
                    placeholder={
                      draft().hasApiKey && !clearKey()
                        ? t("ai.settings_key_placeholder_saved")
                        : draft().provider === "ollama"
                          ? t("ai.settings_key_optional_ollama")
                          : "sk-..."
                    }
                    masked
                    help={t("ai.settings_vault_hint")}
                  />
                  <If when={draft().hasApiKey && !clearKey()}>
                    <View class="flex-row justify-end">
                      <Button
                        size="xs"
                        variant="ghost"
                        label={t("ai.settings_clear_key")}
                        onPress={() => {
                          clearKey.set(true);
                          apiKeyInput.set("");
                        }}
                      />
                    </View>
                  </If>
                </View>

                <View class="gap-1.5">
                  <View class="flex-row items-end gap-2">
                    <Field
                      label={t("ai.settings_model")}
                      value={draft().model}
                      onChange={(v) => patchDraft({ model: v })}
                      placeholder={providerMeta(draft().provider).defaultModel}
                      monospace
                      class="flex-1"
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      icon="refresh"
                      busy={fetchingModels()}
                      label={t("ai.settings_fetch_models")}
                      onPress={() => void handleFetchModels()}
                    />
                  </View>

                  <If when={fetchedModels().length > 0}>
                    <Select
                      searchable
                      accessibilityLabel={t("ai.settings_pick_model")}
                      value={draft().model}
                      placeholder={t("ai.settings_pick_model")}
                      onChange={(v) => {
                        if (v) patchDraft({ model: v });
                      }}
                      options={fetchedModels().map((m) => ({ value: m, label: m }))}
                    />
                  </If>
                </View>

                <If when={formError()}>
                  {(err) => <ErrorBanner message={err()} variant="inline" />}
                </If>

                <If when={testResult()}>
                  {(res) => (
                    <View
                      class={`flex-row items-center gap-2 rounded-md border px-2.5 py-1.5 ${
                        res().ok
                          ? "border-success/40 bg-success/10"
                          : "border-destructive/40 bg-destructive/10"
                      }`}
                    >
                      <Icon
                        name={res().ok ? "check-circle" : "alert-triangle"}
                        size={13}
                        tone={res().ok ? "success" : "destructive"}
                      />
                      <Text class="flex-1 text-xs text-foreground">
                        {res().message}
                        {res().ok ? ` · ${res().latencyMs} ms` : ""}
                      </Text>
                    </View>
                  )}
                </If>

                <View class="flex-row items-center justify-between pt-1">
                  <Button
                    size="sm"
                    variant="outline"
                    busy={testing()}
                    label={t("ai.settings_test")}
                    onPress={() => void handleTest()}
                  />
                  <View class="flex-row items-center gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      label={t("common.cancel")}
                      onPress={() => editing.set(null)}
                    />
                    <Button
                      testID="ai-save-profile-btn"
                      size="sm"
                      variant="primary"
                      label={t("common.save")}
                      onPress={handleSaveProfile}
                    />
                  </View>
                </View>
              </View>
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
              onChange={(v) => updateAiSettings({ maxAgentSteps: Number(v) || 20 })}
              options={[
                { value: "10", label: "10" },
                { value: "20", label: "20" },
                { value: "35", label: "35" },
                { value: "50", label: "50" },
              ]}
            />
          </View>
        </SettingsItem>
      </SettingsGroup>
    </View>
  );
}
