import { cleanup, mount, platform, signal } from "nsh";
import { Application, Window, isAvailable as desktopAvailable } from "nsh/desktop";
import { AppShell } from "./src/features/shell/AppShell";
import { markWindowFocused, syncActiveTabToMainDock } from "./src/stores/workspace";

function Root() {
  const mainOpen = signal(true);
  if (desktopAvailable) {
    // macOS keeps the Dock icon after the last window closes and asks the app to show itself again.
    const stop = Application.on("reopen", () => {
      mainOpen.set(true);
      const win = Window.get("main");
      win?.show();
      win?.focus();
    });
    cleanup(stop);
  }

  return (
    <Window
      id="main"
      open={mainOpen()}
      onOpenChange={({ open }) => {
        if (!open) mainOpen.set(false);
      }}
      onFocusChange={({ focused }) => {
        if (focused) {
          markWindowFocused("main");
          syncActiveTabToMainDock();
        }
      }}
      title="Navidog"
      defaultSize={{ width: 1280, height: 800 }}
      titleBar={{
        style: "hidden",
        height: 48,
        ...(platform.os === "macos" ? { controlsOffset: { x: 16, y: 17 } } : {}),
      }}
      backdrop={platform.os === "macos" ? "sidebar" : "none"}
      minSize={{ width: 960, height: 620 }}
    >
      <AppShell />
    </Window>
  );
}

mount(Root);
