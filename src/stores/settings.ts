import { signal, Storage } from "nsh";
import { setLocale } from "nsh/i18n";
import {
  applyAppearanceAndAccent,
  type AccentPreset,
  type AppearanceMode,
} from "../theme/accents";
import { nativeApi } from "../lib/native";

export type LanguageMode = "system" | "en" | "zh-CN";
export type UiStyle = "tableplus" | "navicat";
export type UpdateChannel = "stable" | "nightly";
export type StartupBehavior = "connection-manager" | "restore-last-connection";
export type QueryDefaultRunMode = "current" | "all";
export type SqlIndentWith = "tab" | "spaces";
export type SqlIndentWidth = 2 | 4 | 8;
export type SqlIndentType = "standard" | "tabular-left" | "tabular-right";

export interface AppSettings {
  appearance: AppearanceMode;
  accent: AccentPreset;
  uiStyle: UiStyle;
  language: LanguageMode;
  startupBehavior: StartupBehavior;
  pageSize: number;
  editorFontSize: number;
  gridFontSize: number;
  autoCommit: boolean;
  queryRowLimit: number | null;
  queryDefaultRunMode: QueryDefaultRunMode;
  sqlIndentWith: SqlIndentWith;
  sqlIndentWidth: SqlIndentWidth;
  sqlIndentType: SqlIndentType;
  dbRailShowDatabaseName: boolean;
  dbRailShowConnectionName: boolean;
  updateChannel: UpdateChannel;
  autoCheckUpdates: boolean;
  debugLogging: boolean;
}

const STORAGE_KEY = "navidog.settings.v1";

export const DEFAULT_SETTINGS: AppSettings = {
  appearance: "system",
  accent: "blue",
  uiStyle: "tableplus",
  language: "system",
  startupBehavior: "connection-manager",
  pageSize: 1000,
  editorFontSize: 12,
  gridFontSize: 12,
  autoCommit: true,
  queryRowLimit: null,
  queryDefaultRunMode: "current",
  sqlIndentWith: "spaces",
  sqlIndentWidth: 2,
  sqlIndentType: "standard",
  dbRailShowDatabaseName: true,
  dbRailShowConnectionName: false,
  updateChannel: "stable",
  autoCheckUpdates: true,
  debugLogging: false,
};

export const settings = signal<AppSettings>(DEFAULT_SETTINGS);
export const loggingError = signal<string | null>(null);
let hydrated = false;

function syncNativeLogging(desired: boolean): boolean {
  try {
    const applied = nativeApi.setDebugLogging(desired);
    loggingError.set(null);
    return applied;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    loggingError.set(message);
    try {
      return nativeApi.isDebugLogging();
    } catch {
      return false;
    }
  }
}

function applySettingsSideEffects(s: AppSettings): AppSettings {
  applyAppearanceAndAccent(s.appearance, s.accent);
  setLocale(s.language === "system" ? null : s.language);
  const actualDebug = syncNativeLogging(s.debugLogging);
  if (actualDebug !== s.debugLogging) {
    return { ...s, debugLogging: actualDebug };
  }
  return s;
}

export async function hydrateSettings(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const raw = await Storage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AppSettings> & {
        dbRailLabelMode?: "database" | "connection";
      };
      const migrated: Partial<AppSettings> = { ...parsed };
      if (
        parsed.dbRailShowDatabaseName === undefined &&
        parsed.dbRailShowConnectionName === undefined &&
        parsed.dbRailLabelMode
      ) {
        migrated.dbRailShowDatabaseName = parsed.dbRailLabelMode === "database";
        migrated.dbRailShowConnectionName = parsed.dbRailLabelMode === "connection";
      }
      const merged = { ...DEFAULT_SETTINGS, ...migrated };
      const effective = applySettingsSideEffects(merged);
      settings.set(effective);
    }
  } catch {
    // Keep defaults if storage is empty or malformed.
  }
}

export function updateSettings(patch: Partial<AppSettings>): void {
  const merged = { ...settings(), ...patch };
  const effective = applySettingsSideEffects(merged);
  settings.set(effective);
  void Storage.setItem(STORAGE_KEY, JSON.stringify(effective));
}

/** Applies the current appearance, accent theme, and i18n locale once on shell mount. */
export function bindSettingsEffects(): void {
  const effective = applySettingsSideEffects(settings());
  if (effective.debugLogging !== settings().debugLogging) {
    settings.set(effective);
  }
}
