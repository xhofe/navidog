import { Image, Scroll, Text, View, cleanup, computed, effect, linkedSignal, platform } from "nsh";
import appIcon from "../../../../assets/icon.svg";
import { Button as BaseButton } from "nsh/base";
import { Window, currentWindow, isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  Icon,
  IconButton,
  Link,
  ModalDialog,
  Select,
  Switch,
  type IconName,
} from "../../../components";
import {
  ACCENT_PRESETS,
  type AccentPreset,
  type AppearanceMode,
} from "../../../theme/accents";
import {
  settings,
  updateSettings,
  type LanguageMode,
  type StartupBehavior,
  type UiStyle,
} from "../../../stores/settings";
import { switchUiStyle } from "../../../stores/workspaceSessions";
import {
  markWindowFocused,
  resetDockLayout,
  settingsInitialTab,
  settingsOpen,
  settingsRequestNonce,
} from "../../../stores/workspace";
import { getAppVersionLabel } from "../../../stores/updater";
import { refreshVaultStatus } from "../../../stores/connections";
import { AiSettingsTab } from "./AiSettingsTab";
import { DiagnosticsSettingsGroup } from "./DiagnosticsSettingsGroup";
import { McpSettingsTab } from "./McpSettingsTab";
import { SecuritySettingsTab } from "./SecuritySettingsTab";
import { SettingsGroup, SettingsItem } from "./SettingsShared";
import { UpdatesSettingsTab } from "./UpdatesSettingsTab";

type SettingsTab = "general" | "editor" | "ai" | "mcp" | "security" | "updates" | "about";

const GITHUB_URL = "https://github.com/xhofe/navidog";

interface SidebarNavItem {
  id: SettingsTab;
  label: () => string;
  icon: IconName;
  tileBg: string;
}

const NAV_ITEMS: SidebarNavItem[] = [
  { id: "general", label: () => t("settings.tab_general"), icon: "settings", tileBg: "#007AFF" },
  { id: "editor", label: () => t("settings.tab_editor"), icon: "code", tileBg: "#5856D6" },
  { id: "ai", label: () => t("settings.tab_ai"), icon: "sparkles", tileBg: "#AF52DE" },
  { id: "mcp", label: () => t("settings.tab_mcp"), icon: "terminal", tileBg: "#0A84FF" },
  { id: "security", label: () => t("settings.tab_security"), icon: "shield", tileBg: "#34C759" },
  { id: "updates", label: () => t("settings.tab_updates"), icon: "download", tileBg: "#FF9500" },
  { id: "about", label: () => t("settings.tab_about"), icon: "info", tileBg: "#8E8E93" },
];

/**
 * macOS System Settings style Preferences window.
 * Opens in a native secondary `<Window id="settings">` on desktop (falling back
 * to a centered modal dialog on non-desktop environments).
 */
export function SettingsDialog() {
  const tab = linkedSignal<SettingsTab>(() => {
    void settingsRequestNonce();
    return settingsInitialTab();
  });

  let disposed = false;
  cleanup(() => {
    disposed = true;
  });

  effect(() => {
    void settingsRequestNonce();
    if (settingsOpen()) {
      queueMicrotask(() => {
        if (!disposed && settingsOpen()) {
          refreshVaultStatus();
        }
      });
    }
  });

  const SettingsContent = () => {
    const win = currentWindow();
    const isMac = platform.os === "macos";
    const leftTrafficLightInset = computed(() => {
      const tb = win?.titleBar();
      return Math.max(tb?.left ?? 0, isMac ? 76 : 12);
    });

    const activeLabel = () => {
      const item = NAV_ITEMS.find((n) => n.id === tab());
      return item ? item.label() : t("settings.title");
    };

    const versionInfo = getAppVersionLabel();

    return (
      <View
        testID="settings-dialog"
        class={`flex-1 flex-row ${isMac && desktopAvailable ? "bg-transparent" : "bg-background"}`}
      >
        {/* Left translucent macOS System Settings sidebar */}
        <View
          macos={
            isMac && desktopAvailable
              ? { backdrop: { material: "sidebar", blending: "behindWindow", state: "followsWindowActiveState" } }
              : undefined
          }
          class={`w-48 shrink-0 border-r border-hairline ${
            isMac && desktopAvailable ? "bg-transparent" : "bg-sidebar"
          }`}
        >
          <View
            desktop={{ windowDrag: true }}
            class="h-11 flex-row items-center px-3"
            style={{ paddingLeft: leftTrafficLightInset() }}
          />
          <View class="gap-0.5 px-2.5 pb-3">
            {NAV_ITEMS.map((item) => {
              const selected = () => tab() === item.id;
              return (
                <BaseButton
                  testID={`settings-nav-${item.id}`}
                  onPress={() => tab.set(item.id)}
                  class={`flex-row items-center gap-2.5 px-2.5 py-1.5 ${
                    selected() ? "bg-primary/14" : "hover:bg-accent active:bg-accent"
                  }`}
                  style={{ borderRadius: 7, borderCurve: "continuous" }}
                >
                  <View
                    class="size-5 items-center justify-center"
                    style={{
                      backgroundColor: item.tileBg,
                      borderRadius: 5,
                      borderCurve: "continuous",
                    }}
                  >
                    <Icon name={item.icon} size={12} color="#FFFFFF" strokeWidth={2} />
                  </View>
                  <Text
                    class={`text-[13px] ${
                      selected() ? "font-semibold text-primary" : "font-medium text-foreground"
                    }`}
                  >
                    {item.label()}
                  </Text>
                </BaseButton>
              );
            })}
          </View>
        </View>

        {/* Right pane: draggable titlebar + grouped settings cards */}
        <View class="min-w-0 flex-1 bg-background">
          <View
            desktop={{ windowDrag: true }}
            class="h-11 shrink-0 flex-row items-center justify-between border-b border-hairline px-5"
          >
            <Text class="text-[14px] font-semibold text-foreground">{activeLabel()}</Text>
            {!desktopAvailable && (
              <IconButton
                icon="x"
                size="xs"
                accessibilityLabel={t("common.close")}
                onPress={() => settingsOpen.set(false)}
              />
            )}
          </View>

          <Scroll class="flex-1" contentClass="gap-5 p-5">
            {tab() === "general" && (
              <View class="gap-5">
                <SettingsGroup title={t("settings.appearance")}>
                  <SettingsItem label={t("settings.appearance")} first>
                    <View class="flex-row gap-1.5">
                      {(
                        [
                          { id: "system", label: t("settings.appearance_system"), icon: "monitor" },
                          { id: "light", label: t("settings.appearance_light"), icon: "sun" },
                          { id: "dark", label: t("settings.appearance_dark"), icon: "moon" },
                        ] as { id: AppearanceMode; label: string; icon: IconName }[]
                      ).map((opt) => (
                        <Button
                          variant={settings().appearance === opt.id ? "primary" : "outline"}
                          size="xs"
                          icon={opt.icon}
                          label={opt.label}
                          onPress={() => updateSettings({ appearance: opt.id })}
                        />
                      ))}
                    </View>
                  </SettingsItem>

                  <SettingsItem label={t("settings.accent_color")}>
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      {(
                        [
                          { key: "blue", label: t("settings.accent_blue") },
                          { key: "indigo", label: t("settings.accent_indigo") },
                          { key: "graphite", label: t("settings.accent_graphite") },
                          { key: "emerald", label: t("settings.accent_emerald") },
                          { key: "crimson", label: t("settings.accent_crimson") },
                          { key: "amber", label: t("settings.accent_amber") },
                        ] as { key: AccentPreset; label: string }[]
                      ).map((preset) => {
                        const active = () => settings().accent === preset.key;
                        return (
                          <BaseButton
                            accessibilityLabel={preset.label}
                            onPress={() => updateSettings({ accent: preset.key })}
                            class={`flex-row items-center gap-1.5 border px-2 py-1 ${
                              active()
                                ? "border-primary bg-primary/10"
                                : "border-border bg-card hover:bg-accent"
                            }`}
                            style={{ borderRadius: 6, borderCurve: "continuous" }}
                          >
                            <View
                              class="size-3 rounded-full"
                              style={{ backgroundColor: ACCENT_PRESETS[preset.key].swatch }}
                            />
                            <Text class="text-[11px] font-medium text-foreground">
                              {preset.label}
                            </Text>
                          </BaseButton>
                        );
                      })}
                    </View>
                  </SettingsItem>
                  <SettingsItem
                    label={t("settings.ui_style")}
                    description={t("settings.ui_style_desc")}
                  >
                    <View class="flex-row gap-1.5">
                      {(
                        [
                          {
                            id: "tableplus",
                            label: t("settings.ui_style_tableplus"),
                            icon: "columns",
                          },
                          {
                            id: "navicat",
                            label: t("settings.ui_style_navicat"),
                            icon: "layers",
                          },
                        ] as { id: UiStyle; label: string; icon: IconName }[]
                      ).map((opt) => (
                        <Button
                          testID={`settings-ui-style-${opt.id}`}
                          variant={settings().uiStyle === opt.id ? "primary" : "outline"}
                          size="xs"
                          icon={opt.icon}
                          label={opt.label}
                          onPress={() => switchUiStyle(opt.id)}
                        />
                      ))}
                    </View>
                  </SettingsItem>
                </SettingsGroup>

                <SettingsGroup title={t("settings.language")}>
                  <SettingsItem label={t("settings.language")} first>
                    <View class="w-44">
                      <Select
                        accessibilityLabel={t("settings.language")}
                        value={settings().language}
                        onChange={(v: string | null) =>
                          updateSettings({ language: (v ?? "system") as LanguageMode })
                        }
                        options={[
                          { value: "system", label: t("settings.language_system") },
                          { value: "en", label: t("settings.language_en") },
                          { value: "zh-CN", label: t("settings.language_zh") },
                        ]}
                      />
                    </View>
                  </SettingsItem>
                </SettingsGroup>

                {settings().uiStyle === "tableplus" && (
                  <SettingsGroup title={t("settings.startup")}>
                    <SettingsItem
                      label={t("settings.startup_behavior")}
                      description={t("settings.startup_behavior_desc")}
                      first
                    >
                      <View class="w-52">
                        <Select
                          testID="settings-startup-behavior"
                          accessibilityLabel={t("settings.startup_behavior")}
                          value={settings().startupBehavior}
                          onChange={(v: string | null) =>
                            updateSettings({
                              startupBehavior: (v ?? "connection-manager") as StartupBehavior,
                            })
                          }
                          options={[
                            {
                              value: "connection-manager",
                              label: t("settings.startup_connection_manager"),
                            },
                            {
                              value: "restore-last-connection",
                              label: t("settings.startup_restore_last"),
                            },
                          ]}
                        />
                      </View>
                    </SettingsItem>
                  </SettingsGroup>
                )}

                <SettingsGroup title={t("settings.workspace_layout")}>
                  <SettingsItem
                    label={t("settings.reset_dock_layout")}
                    description={t("settings.reset_dock_layout_desc")}
                    first
                  >
                    <Button
                      testID="reset-dock-layout-btn"
                      size="xs"
                      variant="outline"
                      icon="refresh"
                      label={t("settings.reset_dock_layout")}
                      onPress={resetDockLayout}
                    />
                  </SettingsItem>
                </SettingsGroup>

                <DiagnosticsSettingsGroup />
              </View>
            )}

            {tab() === "editor" && (
              <View class="gap-5">
                <SettingsGroup title={t("settings.tab_editor")}>
                  <SettingsItem label={t("settings.page_size")} first>
                    <View class="w-32">
                      <Select
                        accessibilityLabel={t("settings.page_size")}
                        value={String(settings().pageSize)}
                        onChange={(v: string | null) => updateSettings({ pageSize: Number(v) || 100 })}
                        options={[
                          { value: "50", label: "50" },
                          { value: "100", label: "100" },
                          { value: "200", label: "200" },
                          { value: "500", label: "500" },
                          { value: "1000", label: "1000" },
                        ]}
                      />
                    </View>
                  </SettingsItem>

                  <SettingsItem label={t("settings.editor_font_size")}>
                    <View class="w-32">
                      <Select
                        accessibilityLabel={t("settings.editor_font_size")}
                        value={String(settings().editorFontSize)}
                        onChange={(v: string | null) =>
                          updateSettings({ editorFontSize: Number(v) || 13 })
                        }
                        options={[
                          { value: "12", label: "12 px" },
                          { value: "13", label: "13 px" },
                          { value: "14", label: "14 px" },
                          { value: "15", label: "15 px" },
                          { value: "16", label: "16 px" },
                        ]}
                      />
                    </View>
                  </SettingsItem>

                  <SettingsItem label={t("settings.grid_font_size")}>
                    <View class="w-32">
                      <Select
                        accessibilityLabel={t("settings.grid_font_size")}
                        value={String(settings().gridFontSize)}
                        onChange={(v: string | null) =>
                          updateSettings({ gridFontSize: Number(v) || 12 })
                        }
                        options={[
                          { value: "11", label: "11 px" },
                          { value: "12", label: "12 px" },
                          { value: "13", label: "13 px" },
                          { value: "14", label: "14 px" },
                        ]}
                      />
                    </View>
                  </SettingsItem>

                  <SettingsItem label={t("settings.auto_commit")}>
                    <Switch
                      checked={settings().autoCommit}
                      onChange={(autoCommit: boolean) => updateSettings({ autoCommit })}
                    />
                  </SettingsItem>
                </SettingsGroup>
              </View>
            )}

            {tab() === "ai" && <AiSettingsTab />}
            {tab() === "mcp" && <McpSettingsTab />}
            {tab() === "security" && <SecuritySettingsTab />}
            {tab() === "updates" && <UpdatesSettingsTab />}

            {tab() === "about" && (
              <SettingsGroup>
                <View class="items-center gap-3 px-6 py-8">
                  <Image
                    src={appIcon}
                    accessibilityLabel={t("app.name")}
                    class="size-16"
                    style={{ width: 64, height: 64, objectFit: "contain" }}
                  />
                  <View class="items-center gap-1">
                    <Text class="text-lg font-bold text-foreground">{t("app.name")}</Text>
                    <Text class="text-xs text-muted-foreground">{t("app.tagline")}</Text>
                  </View>
                  <Badge
                    label={t("settings.version_label", {
                      version: versionInfo.version,
                      build: versionInfo.build,
                    })}
                    tone="primary"
                  />
                  <Link href={GITHUB_URL} accessibilityLabel={t("settings.github")} class="text-xs">
                    <Text class="text-xs text-primary underline">{t("settings.github")}</Text>
                  </Link>
                </View>
              </SettingsGroup>
            )}
          </Scroll>
        </View>
      </View>
    );
  };

  if (desktopAvailable) {
    const isMac = platform.os === "macos";
    return (
      <Window
        id="settings"
        kind="normal"
        open={settingsOpen()}
        onOpenChange={({ open }) => settingsOpen.set(open)}
        onFocusChange={({ focused }) => {
          if (focused) markWindowFocused("settings");
        }}
        title={t("settings.title")}
        defaultSize={{ width: 720, height: 540 }}
        minSize={{ width: 600, height: 460 }}
        defaultPosition="center"
        titleBar={
          isMac
            ? { style: "hidden", height: 44, controlsOffset: { x: 16, y: 15 } }
            : { style: "default" }
        }
        backdrop={isMac ? "sidebar" : "none"}
        closeOnEscape
      >
        <SettingsContent />
      </Window>
    );
  }

  return (
    <ModalDialog
      testID="settings-dialog"
      open={settingsOpen()}
      onClose={() => settingsOpen.set(false)}
      title={t("settings.title")}
      size="lg"
    >
      <View class="h-[440px]">
        <SettingsContent />
      </View>
    </ModalDialog>
  );
}
