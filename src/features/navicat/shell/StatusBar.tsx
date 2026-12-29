import { computed, platform, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { AppTooltip, LoadingIndicator } from "../../../components";
import {
  connectedStatus,
  connectingIds,
  connections,
  loadingScopes,
} from "../../../stores/connections";
import { statusInfo } from "../../../stores/workspace";
import type { WorkspaceSession } from "../../../stores/workspaceSessions";

/** Compact bottom status bar shown in Navicat style with live connection dot, loading indicator, and metrics. */
export function StatusBar(props: { session: WorkspaceSession }) {
  const effectiveStatus = computed(() => {
    const id = props.session.activeConnectionId();
    const status = id ? connectedStatus()[id] : undefined;
    const cfg = id ? connections().find((c) => c.id === id) : undefined;
    const connected = Boolean(status);
    const connectionId = id ?? undefined;
    const connectionLabel = cfg
      ? status
        ? `${cfg.name} · ${status.version}`
        : cfg.name
      : undefined;
    const prev = statusInfo();
    if (prev.connectionId === connectionId && Boolean(prev.connected) === connected) {
      return { ...prev, connectionLabel };
    }
    return { connectionId, connected, connectionLabel };
  });

  const globalBusyLabel = (): string | null => {
    if (Object.keys(connectingIds()).length > 0) return t("app.connecting");
    if (Object.keys(loadingScopes()).length > 0) return t("app.loading");
    return null;
  };

  return (
    <View
      testID="navicat-status-bar"
      class={`h-6 flex-row items-center justify-between border-t border-hairline px-3 ${
        platform.os === "macos" ? "bg-transparent" : "bg-surface-subtle"
      }`}
    >
      <View class="min-w-0 flex-1 flex-row items-center gap-2 overflow-hidden pr-2">
        <View
          class={`size-1.5 shrink-0 rounded-full ${
            effectiveStatus().connected ? "bg-success" : "bg-muted-foreground/45"
          }`}
        />
        <Text
          class="max-w-52 shrink-0 truncate text-[11px] text-muted-foreground"
          tooltip={
            <AppTooltip text={effectiveStatus().connectionLabel ?? t("app.no_connection")} />
          }
        >
          {effectiveStatus().connectionLabel ?? t("app.no_connection")}
        </Text>
        <If when={globalBusyLabel()}>
          {(lbl) => <LoadingIndicator label={lbl()} class="ml-1 shrink-0" />}
        </If>
        <If when={effectiveStatus().message}>
          {(msg) => (
            <Text
              class="min-w-0 flex-1 truncate text-[11px] text-foreground"
              tooltip={<AppTooltip text={msg()} />}
            >
              {msg()}
            </Text>
          )}
        </If>
      </View>

      <View class="shrink-0 flex-row items-center gap-3">
        <If when={(effectiveStatus().pendingChanges ?? 0) > 0}>
          <Text class="text-[11px] font-medium text-warning">
            {t("shell.status_changes", { count: effectiveStatus().pendingChanges ?? 0 })}
          </Text>
        </If>
        <If when={effectiveStatus().rowCount !== undefined}>
          <Text
            class="font-mono text-[11px] text-muted-foreground"
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {t("shell.status_rows", { count: effectiveStatus().rowCount ?? 0 })}
          </Text>
        </If>
        <If when={effectiveStatus().elapsedMs !== undefined}>
          <Text
            class="font-mono text-[11px] text-muted-foreground"
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {t("shell.status_elapsed", { ms: effectiveStatus().elapsedMs ?? 0 })}
          </Text>
        </If>
      </View>
    </View>
  );
}
