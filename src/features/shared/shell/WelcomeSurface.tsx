import { Image, Text, View } from "nsh";
import { t } from "nsh/i18n";
import welcomeDog from "../../../../assets/welcome-dog.svg";
import { SHORTCUTS, shortcutLabel } from "../../../lib/shortcuts";

/** Calm, minimalist empty canvas shown in the center workspace when no tab is open. */
export function WelcomeSurface() {
  const hints = (): Array<{ label: string; keys: string }> => [
    { label: t("menu.connection_manager"), keys: shortcutLabel(SHORTCUTS.connectionManager) },
    { label: t("menu.new_connection"), keys: shortcutLabel(SHORTCUTS.newConnection) },
    { label: t("menu.new_query"), keys: shortcutLabel(SHORTCUTS.newQuery) },
    { label: t("menu.quick_open"), keys: shortcutLabel(SHORTCUTS.quickOpen) },
    { label: t("menu.command_palette"), keys: shortcutLabel(SHORTCUTS.commandPalette) },
  ];

  return (
    <View
      testID="welcome-surface"
      class="flex-1 items-center justify-center bg-background p-10"
    >
      <View class="w-full max-w-[260px] items-center gap-7">
        <Image
          testID="welcome-illustration"
          src={welcomeDog}
          accessibilityLabel={t("app.name")}
          style={{ width: 224, height: 141, objectFit: "contain" }}
        />

        <View class="w-full gap-2">
          {hints().map((h) => (
            <View class="flex-row items-center justify-between py-0.5">
              <Text class="text-[12px] text-muted-foreground">{h.label}</Text>
              <Text class="font-mono text-[11px] tracking-wider text-muted-foreground/80">
                {h.keys}
              </Text>
            </View>
          ))}
        </View>
      </View>
    </View>
  );
}
