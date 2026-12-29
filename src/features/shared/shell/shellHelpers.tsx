import { Text, View, type JSX } from "nsh";
import { t } from "nsh/i18n";
import {
  Button,
  CopyErrorButton,
  EmptyState,
  type IconName,
} from "../../../components";
import {
  connectedStatus,
  connectingIds,
  connectionErrorById,
  connections,
  connectToConnection,
} from "../../../stores/connections";
import {
  requestCloseWorkspaceTab,
  type WorkspaceTab,
} from "../../../stores/workspace";
import type { WorkspaceSession } from "../../../stores/workspaceSessions";
import { ObjectDdlDesigner } from "../designer/ObjectDdlDesigner";
import { TableDesigner } from "../designer/TableDesigner";
import { MaintenanceView } from "../maintenance/MaintenanceView";
import { QueryWorkbench } from "../query/QueryWorkbench";
import { RedisBrowserView } from "../redis/RedisBrowserView";
import { RedisConsoleView } from "../redis/RedisConsoleView";
import { RedisDatabasesHomeView } from "../redis/RedisDatabasesHomeView";
import { RedisMonitorView } from "../redis/RedisMonitorView";
import { RedisPubSubView } from "../redis/RedisPubSubView";
import { RedisServerInfoView } from "../redis/RedisServerInfoView";
import { parseRedisDbIndex } from "../redis/redisUtils";
import { WelcomeSurface } from "./WelcomeSurface";

export function tabIcon(tab: WorkspaceTab): IconName {
  switch (tab.kind) {
    case "objects":
      return "layers";
    case "table":
      return "table";
    case "query":
      return "terminal";
    case "table-designer":
      return "wrench";
    case "object-designer":
      return "file-code";
    case "maintenance":
      return "sparkles";
    case "redis-browser":
      return "key";
    case "redis-console":
      return "terminal";
    case "redis-info":
      return "info";
    case "redis-pubsub":
      return "globe";
    case "redis-monitor":
      return "eye";
  }
}

/** Keeps tab titles crisp without leaving trailing whitespace from CSS max-width ellipsis. */
export function formatTabLabel(title: string, maxChars = 20): string {
  if (title.length <= maxChars) return title;
  return `${title.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Guards restored connection-dependent tabs while their connection is offline:
 * avoids firing disconnected RPC errors on startup and auto-mounts the tab as
 * soon as the connection opens (from this CTA or from the sidebar).
 */
export function ConnectedTabGate(props: { tab: WorkspaceTab; children: JSX.Element }) {
  const conn = () => connections().find((c) => c.id === props.tab.connectionId);
  const isConnected = () => Boolean(conn() && connectedStatus()[conn()!.id]);
  const isConnecting = () => Boolean(conn() && connectingIds()[conn()!.id]);
  const connError = () => connectionErrorById()[props.tab.connectionId];
  const targetLabel = () => props.tab.objectName ?? props.tab.title;

  return (
    <View class="flex-1 bg-background">
      <If
        when={isConnected()}
        else={
          <If
            when={conn()}
            else={
              <EmptyState
                showMark
                title={t("shell.tab_connection_missing_title")}
                description={t("shell.tab_connection_missing_desc", { target: targetLabel() })}
                action={
                  <Button
                    testID="disconnected-tab-close"
                    size="sm"
                    variant="outline"
                    label={t("menu.close_tab")}
                    onPress={() => requestCloseWorkspaceTab(props.tab.id)}
                  />
                }
              />
            }
          >
            {(c) => (
              <EmptyState
                showMark
                title={t("shell.tab_disconnected_title")}
                description={t("shell.tab_disconnected_desc", {
                  connection: c().name,
                  target: targetLabel(),
                })}
                action={
                  <View class="items-center gap-2">
                    <View class="flex-row items-center gap-2">
                      <Button
                        testID="disconnected-tab-connect"
                        size="sm"
                        variant="primary"
                        icon="link"
                        busy={isConnecting()}
                        disabled={isConnecting()}
                        label={isConnecting() ? t("app.connecting") : t("shell.tab_connect_cta")}
                        onPress={() => void connectToConnection(props.tab.connectionId)}
                      />
                      <Button
                        testID="disconnected-tab-close"
                        size="sm"
                        variant="outline"
                        label={t("menu.close_tab")}
                        onPress={() => requestCloseWorkspaceTab(props.tab.id)}
                      />
                    </View>
                    <If when={connError()}>
                      {(err) => (
                        <View class="max-w-sm flex-row items-start justify-center gap-1.5">
                          <Text
                            testID="disconnected-tab-error"
                            class="flex-1 text-center text-xs text-destructive"
                          >
                            {err()}
                          </Text>
                          <CopyErrorButton text={err()} />
                        </View>
                      )}
                    </If>
                  </View>
                }
              />
            )}
          </If>
        }
      >
        {props.children}
      </If>
    </View>
  );
}

/** Empty center workspace fallback: shows Redis databases overview for Redis, else WelcomeSurface. */
export function EmptyWorkspacePanel(props: { session: WorkspaceSession }) {
  const activeRedisConnId = () => {
    const cid = props.session.activeConnectionId();
    if (!cid || !connectedStatus()[cid]) return null;
    const cfg = connections().find((c) => c.id === cid);
    return cfg?.dialect === "redis" ? cid : null;
  };

  return (
    <If when={activeRedisConnId()} else={<WelcomeSurface />}>
      {(cid) => <RedisDatabasesHomeView connectionId={cid()} />}
    </If>
  );
}

/** Renders all document tab kinds shared between Navicat and TablePlus shells. */
export function renderSharedDocumentTab(
  tab: WorkspaceTab,
  renderTable: (tab: WorkspaceTab) => JSX.Element,
  renderObjects?: (tab: WorkspaceTab) => JSX.Element,
): JSX.Element {
  switch (tab.kind) {
    case "objects":
      return renderObjects ? renderObjects(tab) : <WelcomeSurface />;
    case "table":
      return <ConnectedTabGate tab={tab}>{renderTable(tab)}</ConnectedTabGate>;
    case "query":
      return <QueryWorkbench tab={tab} />;
    case "table-designer":
      return (
        <ConnectedTabGate tab={tab}>
          <TableDesigner tab={tab} />
        </ConnectedTabGate>
      );
    case "object-designer":
      return (
        <ConnectedTabGate tab={tab}>
          <ObjectDdlDesigner tab={tab} />
        </ConnectedTabGate>
      );
    case "maintenance":
      return (
        <ConnectedTabGate tab={tab}>
          <MaintenanceView tab={tab} />
        </ConnectedTabGate>
      );
    case "redis-browser":
      return (
        <ConnectedTabGate tab={tab}>
          <RedisBrowserView
            connectionId={tab.connectionId}
            initialDb={parseRedisDbIndex(tab.database, 0)}
          />
        </ConnectedTabGate>
      );
    case "redis-console":
      return (
        <ConnectedTabGate tab={tab}>
          <RedisConsoleView
            connectionId={tab.connectionId}
            initialDb={parseRedisDbIndex(tab.database, 0)}
            initialCommand={tab.initialSql}
          />
        </ConnectedTabGate>
      );
    case "redis-info":
      return (
        <ConnectedTabGate tab={tab}>
          <RedisServerInfoView connectionId={tab.connectionId} />
        </ConnectedTabGate>
      );
    case "redis-pubsub":
      return (
        <ConnectedTabGate tab={tab}>
          <RedisPubSubView connectionId={tab.connectionId} />
        </ConnectedTabGate>
      );
    case "redis-monitor":
      return (
        <ConnectedTabGate tab={tab}>
          <RedisMonitorView connectionId={tab.connectionId} />
        </ConnectedTabGate>
      );
  }
}
