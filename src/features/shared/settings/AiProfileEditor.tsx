import { Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Button,
  ErrorBanner,
  Field,
  Icon,
  IconButton,
  Select,
  TextInput,
} from "../../../components";
import {
  type AiProfile,
  type AiProviderKind,
  type AiTestResult,
} from "../../../lib/native";
import {
  fetchAiModelsForProfile,
  saveAiProfileItem,
  testAiProfileItem,
} from "../../../stores/ai";
import {
  isVaultLockedError,
  masterUnlockPrompt,
  refreshVaultStatus,
  vaultStatus,
} from "../../../stores/connections";

export const AI_PROVIDER_OPTIONS: Array<{
  value: AiProviderKind;
  label: string;
  defaultModel: string;
  defaultUrl: string;
}> = [
  { value: "openai", label: "OpenAI", defaultModel: "gpt-4o", defaultUrl: "" },
  { value: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-sonnet-4-5", defaultUrl: "" },
  { value: "gemini", label: "Google Gemini", defaultModel: "gemini-2.5-flash", defaultUrl: "" },
  { value: "deepseek", label: "DeepSeek", defaultModel: "deepseek-chat", defaultUrl: "https://api.deepseek.com/v1" },
  { value: "openrouter", label: "OpenRouter", defaultModel: "anthropic/claude-sonnet-4-5", defaultUrl: "https://openrouter.ai/api/v1" },
  { value: "ollama", label: "Ollama (Local)", defaultModel: "qwen2.5-coder:7b", defaultUrl: "http://127.0.0.1:11434" },
  { value: "openai-compatible", label: "OpenAI Compatible", defaultModel: "gpt-4o-mini", defaultUrl: "" },
];

export function aiProviderMeta(kind: AiProviderKind) {
  return AI_PROVIDER_OPTIONS.find((p) => p.value === kind) ?? AI_PROVIDER_OPTIONS[0];
}

export interface AiProfileEditorProps {
  initialProfile: AiProfile;
  onClose: () => void;
}

/** Inline editor for creating or modifying a multi-model AI provider profile. */
export function AiProfileEditor(props: AiProfileEditorProps) {
  const draft = signal<AiProfile>({
    ...props.initialProfile,
    models: [...props.initialProfile.models],
  });
  const apiKeyInput = signal("");
  const clearKey = signal(false);
  const customModelInput = signal("");
  const fetchedModels = signal<string[]>([]);
  const modelFilter = signal("");
  const fetchingModels = signal(false);
  const testing = signal(false);
  const testResult = signal<AiTestResult | null>(null);
  const formError = signal<string | null>(null);

  const patchDraft = (partial: Partial<AiProfile>) => {
    draft.update((cur) => ({ ...cur, ...partial }));
  };

  const addModel = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    draft.update((cur) => {
      if (cur.models.includes(clean)) return cur;
      return { ...cur, models: [...cur.models, clean] };
    });
  };

  const removeModel = (model: string) => {
    draft.update((cur) => ({
      ...cur,
      models: cur.models.filter((m) => m !== model),
    }));
  };

  const toggleModel = (model: string) => {
    const clean = model.trim();
    if (!clean) return;
    draft.update((cur) => {
      if (cur.models.includes(clean)) {
        return { ...cur, models: cur.models.filter((m) => m !== clean) };
      }
      return { ...cur, models: [...cur.models, clean] };
    });
  };

  const handleProviderChange = (provider: AiProviderKind) => {
    const cur = draft();
    const meta = aiProviderMeta(provider);
    const prevMeta = aiProviderMeta(cur.provider);
    const shouldReplaceName = !cur.id && (!cur.name || cur.name === prevMeta.label);
    const shouldReplaceModels =
      cur.models.length === 0 ||
      (cur.models.length === 1 && cur.models[0] === prevMeta.defaultModel);
    const shouldReplaceUrl = !cur.baseUrl || cur.baseUrl === prevMeta.defaultUrl;
    patchDraft({
      provider,
      name: shouldReplaceName ? meta.label : cur.name,
      models: shouldReplaceModels ? [meta.defaultModel] : cur.models,
      baseUrl: shouldReplaceUrl ? meta.defaultUrl || null : cur.baseUrl,
    });
    fetchedModels.set([]);
    modelFilter.set("");
    testResult.set(null);
  };

  const handleSaveProfile = () => {
    const cur = draft();
    // Also commit any pending text in the custom model input.
    const extra = customModelInput().trim();
    const models = [...cur.models];
    if (extra && !models.includes(extra)) {
      models.push(extra);
      customModelInput.set("");
    }
    const cleanModels = models.map((m) => m.trim()).filter(Boolean);
    if (!cur.name.trim() || cleanModels.length === 0) {
      formError.set(t("ai.settings_name_model_required"));
      return;
    }
    const keyToSave = apiKeyInput().trim() || null;
    refreshVaultStatus();
    if (vaultStatus().locked && (keyToSave || clearKey())) {
      masterUnlockPrompt.set({
        error: null,
        parentWindowId: "settings",
        onUnlocked: () => handleSaveProfile(),
      });
      return;
    }
    const res = saveAiProfileItem(
      {
        ...cur,
        name: cur.name.trim(),
        models: cleanModels,
        baseUrl: cur.baseUrl?.trim() || null,
      },
      keyToSave,
      clearKey(),
    );
    if (!res.ok) {
      if (res.locked) {
        refreshVaultStatus();
        masterUnlockPrompt.set({
          error: null,
          parentWindowId: "settings",
          onUnlocked: () => handleSaveProfile(),
        });
        return;
      }
      formError.set(res.error ?? "Failed to save profile");
      return;
    }
    props.onClose();
  };

  const handleFetchModels = async () => {
    const overrideKey = apiKeyInput().trim() || null;
    refreshVaultStatus();
    if (vaultStatus().locked && !overrideKey && draft().hasApiKey) {
      masterUnlockPrompt.set({
        error: null,
        parentWindowId: "settings",
        onUnlocked: () => {
          void handleFetchModels();
        },
      });
      return;
    }
    fetchingModels.set(true);
    formError.set(null);
    try {
      const models = await fetchAiModelsForProfile(draft(), overrideKey);
      fetchedModels.set(models);
      modelFilter.set("");
    } catch (err) {
      if (isVaultLockedError(err)) {
        refreshVaultStatus();
        masterUnlockPrompt.set({
          error: null,
          parentWindowId: "settings",
          onUnlocked: () => {
            void handleFetchModels();
          },
        });
        return;
      }
      formError.set(err instanceof Error ? err.message : String(err));
    } finally {
      fetchingModels.set(false);
    }
  };

  const handleTest = async () => {
    const overrideKey = apiKeyInput().trim() || null;
    refreshVaultStatus();
    if (vaultStatus().locked && !overrideKey && draft().hasApiKey) {
      masterUnlockPrompt.set({
        error: null,
        parentWindowId: "settings",
        onUnlocked: () => {
          void handleTest();
        },
      });
      return;
    }
    testing.set(true);
    testResult.set(null);
    formError.set(null);
    try {
      const res = await testAiProfileItem(draft(), overrideKey);
      if (res.locked) {
        refreshVaultStatus();
        masterUnlockPrompt.set({
          error: null,
          parentWindowId: "settings",
          onUnlocked: () => {
            void handleTest();
          },
        });
        return;
      }
      testResult.set(res);
    } finally {
      testing.set(false);
    }
  };

  const visibleFetchedModels = () => {
    const q = modelFilter().trim().toLowerCase();
    const all = fetchedModels();
    if (!q) return all;
    return all.filter((m) => m.toLowerCase().includes(q));
  };

  return (
    <View
      testID="ai-profile-editor"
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
          onPress={props.onClose}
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
            options={AI_PROVIDER_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
          />
        </View>
      </View>

      <Field
        label={t("ai.settings_base_url")}
        value={draft().baseUrl ?? ""}
        onChange={(v) => patchDraft({ baseUrl: v || null })}
        placeholder={aiProviderMeta(draft().provider).defaultUrl || "https://api.openai.com/v1"}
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

      {/* Multi-model selection */}
      <View class="gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs font-medium text-foreground">
            {t("ai.settings_models")} ({draft().models.length})
          </Text>
          <Button
            testID="ai-fetch-models-btn"
            size="xs"
            variant="outline"
            icon="refresh"
            busy={fetchingModels()}
            label={t("ai.settings_fetch_models")}
            onPress={() => void handleFetchModels()}
          />
        </View>

        {/* Selected model chips */}
        <If when={draft().models.length > 0}>
          <View class="flex-row flex-wrap gap-1.5">
            {draft().models.map((m) => (
              <View
                class="flex-row items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-2 py-0.5"
                style={{ borderCurve: "continuous" }}
              >
                <Text class="font-mono text-[11px] font-medium text-primary">
                  {m}
                </Text>
                <IconButton
                  icon="x"
                  size="xs"
                  accessibilityLabel={t("common.delete")}
                  onPress={() => removeModel(m)}
                />
              </View>
            ))}
          </View>
        </If>

        {/* Manual custom model input */}
        <View class="flex-row items-center gap-1.5">
          <View class="flex-1">
            <TextInput
              testID="ai-custom-model-input"
              value={customModelInput()}
              onChange={(v) => customModelInput.set(v)}
              onSubmit={() => {
                addModel(customModelInput());
                customModelInput.set("");
              }}
              placeholder={t("ai.settings_add_model_placeholder", {
                example: aiProviderMeta(draft().provider).defaultModel,
              })}
              monospace
              size="sm"
            />
          </View>
          <Button
            testID="ai-add-model-btn"
            size="sm"
            variant="outline"
            icon="plus"
            label={t("ai.settings_add_model")}
            disabled={customModelInput().trim().length === 0}
            onPress={() => {
              addModel(customModelInput());
              customModelInput.set("");
            }}
          />
        </View>

        {/* Searchable multi-select list of fetched provider models */}
        <If when={fetchedModels().length > 0}>
          <View
            class="gap-1.5 rounded-md border border-hairline bg-surface-subtle/60 p-2"
            style={{ borderCurve: "continuous" }}
          >
            <TextInput
              value={modelFilter()}
              onChange={(v) => modelFilter.set(v)}
              placeholder={t("ai.settings_filter_models")}
              size="sm"
            />
            <Scroll class="max-h-40" contentClass="gap-0.5">
              {visibleFetchedModels().map((m) => {
                const selected = () => draft().models.includes(m);
                return (
                  <Button
                    size="xs"
                    variant={selected() ? "secondary" : "ghost"}
                    icon={selected() ? "check" : "plus"}
                    label={m}
                    onPress={() => toggleModel(m)}
                    class="w-full justify-start"
                  />
                );
              })}
            </Scroll>
          </View>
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
            onPress={props.onClose}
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
  );
}
