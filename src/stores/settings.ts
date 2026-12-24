import { signal, Storage } from "nsh";
import { setLocale } from "nsh/i18n";
import {
  applyAppearanceAndAccent,
  type AccentPreset,
  type AppearanceMode,
} from "../theme/accents";
import { nativeApi } from "../lib/native";

export type LanguageMode = "system" | "en" | "zh-CN";
export type UpdateChannel = "stable" | "nightly";

export interface AppSettings {
  appearance: AppearanceMode;
  accent: AccentPreset;
  language: LanguageMode;
  pageSize: number;
  editorFontSize: number;
  gridFontSize: number;
  autoCommit: boolean;
  updateChannel: UpdateChannel;
  autoCheckUpdates: boolean;
  debugLogging: boolean;
}

const STORAGE_KEY = "navidog.settings.v1";

export const DEFAULT_SETTINGS: AppSettings = {
  appearance: "system",
  accent: "blue",
  language: "system",
  pageSize: 1000,
  editorFontSize: 12,
  gridFontSize: 12,
  autoCommit: true,
  updateChannel: "stable",
  autoCheckUpdates: true,
  debugLogging: false,
};

export const settings = signal<AppSettings>(DEFAULT_SETTINGS);
let hydrated = false;

function applySettingsSideEffects(s: AppSettings): void {
  applyAppearanceAndAccent(s.appearance, s.accent);
  setLocale(s.language === "system" ? null : s.language);
  try {
    nativeApi.setDebugLogging(s.debugLogging);
  } catch {
    // Ignore when running outside a native bridge context.
  }
}

export async function hydrateSettings(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const raw = await Storage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AppSettings>;
      const next = { ...DEFAULT_SETTINGS, ...parsed };
      settings.set(next);
      applySettingsSideEffects(next);
    }
  } catch {
    // Keep defaults if storage is empty or malformed.
  }
}

export function updateSettings(patch: Partial<AppSettings>): void {
  const next = { ...settings(), ...patch };
  settings.set(next);
  applySettingsSideEffects(next);
  void Storage.setItem(STORAGE_KEY, JSON.stringify(next));
}

/** Applies the current appearance, accent theme, and i18n locale once on shell mount. */
export function bindSettingsEffects(): void {
  applySettingsSideEffects(settings());
}
