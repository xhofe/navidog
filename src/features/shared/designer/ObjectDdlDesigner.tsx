import { effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, CodeEditor, ErrorBanner, Icon, IconButton, LoadingIndicator } from "../../../components";
import { nativeApi, type Dialect, type ObjectKind } from "../../../lib/native";
import { registerTabActionHandlers } from "../../../lib/shortcuts";
import { beginConnectionActivity, connections, refreshAllObjects } from "../../../stores/connections";
import { guardWriteAction } from "../../../stores/safeMode";
import { updateWorkspaceTab, type WorkspaceTab } from "../../../stores/workspace";
import { getFocusedWorkspaceSession } from "../../../stores/workspaceSessions";

function defaultDdlTemplate(dialect: Dialect, kind: ObjectKind, name: string): string {
  const safeName = name || `new_${kind}`;
  switch (kind) {
    case "view":
      return `CREATE VIEW ${safeName} AS\nSELECT 1 AS id;`;
    case "trigger":
      if (dialect === "postgres") {
        return `CREATE TRIGGER ${safeName}\nAFTER INSERT ON target_table\nFOR EACH ROW\nEXECUTE FUNCTION trigger_fn();`;
      }
      return `CREATE TRIGGER ${safeName}\nAFTER INSERT ON target_table\nFOR EACH ROW\nBEGIN\n  -- trigger body\nEND;`;
    case "function":
      if (dialect === "postgres") {
        return `CREATE OR REPLACE FUNCTION ${safeName}()\nRETURNS INTEGER\nLANGUAGE sql\nAS $$\n  SELECT 1;\n$$;`;
      }
      return `CREATE FUNCTION ${safeName}()\nRETURNS INT\nDETERMINISTIC\nBEGIN\n  RETURN 1;\nEND;`;
    case "procedure":
      return `CREATE PROCEDURE ${safeName}()\nBEGIN\n  SELECT 1;\nEND;`;
    case "event":
      return `CREATE EVENT ${safeName}\nON SCHEDULE EVERY 1 HOUR\nDO\n  SELECT 1;`;
    default:
      return `-- ${safeName}\n`;
  }
}

/**
 * DDL Designer for Views, Functions, Procedures, Triggers, and Events.
 */
export function ObjectDdlDesigner(props: { tab: WorkspaceTab }) {
  const conn = () => connections().find((c) => c.id === props.tab.connectionId);
  const dialect = (): Dialect => conn()?.dialect ?? "sqlite";
  const kind = (): ObjectKind => props.tab.objectKind ?? "view";

  const originalDdl = signal("");
  const ddl = signal(
    props.tab.initialSql ?? defaultDdlTemplate(dialect(), kind(), props.tab.objectName ?? ""),
  );
  const loading = signal(false);
  const applying = signal(false);
  const errorMsg = signal<string | null>(null);
  const successMsg = signal<string | null>(null);

  if (props.tab.objectName && !props.tab.initialSql) {
    const c = conn();
    if (c) {
      loading.set(true);
      void nativeApi
        .objectDdl(
          c.id,
          kind(),
          props.tab.objectName,
          props.tab.database ?? c.database ?? null,
          props.tab.schema ?? null,
        )
        .then((text) => {
          originalDdl.set(text);
          ddl.set(text);
        })
        .catch((err) => {
          errorMsg.set(err instanceof Error ? err.message : String(err));
        })
        .finally(() => loading.set(false));
    }
  }

  const isDirty = () => ddl().trim() !== originalDdl().trim();

  effect(() => {
    updateWorkspaceTab(props.tab.id, { dirty: isDirty() });
  });

  const applyDdl = async () => {
    const c = conn();
    const sqlSnapshot = ddl().trim();
    if (!c || !sqlSnapshot) return;
    const allowed = await guardWriteAction({
      connection: c,
      actionLabel: t("safe_mode.action_schema_change", { table: props.tab.title }),
      sqlStatements: [sqlSnapshot],
      riskLevel: "ddl",
      onBlocked: (msg) => errorMsg.set(msg),
    });
    if (!allowed) return;
    applying.set(true);
    errorMsg.set(null);
    successMsg.set(null);
    const finishActivity = beginConnectionActivity(c.id);
    try {
      const exec = await nativeApi.executeSql(
        c.id,
        sqlSnapshot,
        props.tab.database ?? c.database ?? null,
      );
      for (const r of exec.results) {
        if (r.datasetId != null) nativeApi.disposeDataset(r.datasetId);
      }
      originalDdl.set(sqlSnapshot);
      successMsg.set(`Applied (${exec.totalElapsedMs} ms).`);
      await refreshAllObjects(c.id, props.tab.database ?? c.database ?? null, props.tab.schema ?? null);
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      finishActivity();
      applying.set(false);
    }
  };

  effect(() =>
    registerTabActionHandlers(props.tab.id, {
      onSaveOrApply: () => void applyDdl(),
    }),
  );

  return (
    <View class="flex-1 bg-background" testID="object-ddl-designer">
      <View class="flex-row items-center justify-between border-b border-border bg-surface-subtle px-3 py-2">
        <View class="flex-row items-center gap-2">
          <Icon name="file-code" size={14} tone="primary" />
          <Text class="text-xs font-semibold text-foreground">{props.tab.title}</Text>
          <Badge label={kind().toUpperCase()} tone="primary" />
          <Badge label={dialect().toUpperCase()} tone="neutral" />
          <If when={loading()}>
            <LoadingIndicator label={t("app.loading")} />
          </If>
          <If when={applying()}>
            <LoadingIndicator label={t("app.saving")} />
          </If>
        </View>
        <View class="flex-row items-center gap-1.5">
          <Button
            size="xs"
            variant="ghost"
            icon="sparkles"
            label={t("query.format")}
            onPress={() => ddl.set(nativeApi.formatSql(dialect(), ddl()))}
          />
          <Button
            size="xs"
            variant="primary"
            busy={applying()}
            disabled={loading() || !ddl().trim()}
            label={t("common.apply")}
            onPress={() => void applyDdl()}
          />
        </View>
      </View>

      <If when={errorMsg()}>
        {(err) => (
          <ErrorBanner message={err()} mono onDismiss={() => errorMsg.set(null)} />
        )}
      </If>
      <If when={successMsg()}>
        {(msg) => (
          <View class="flex-row items-center justify-between border-b border-success/30 bg-success/10 px-3 py-1.5">
            <Text class="flex-1 text-xs text-success">{msg()}</Text>
            <IconButton icon="x" size="xs" accessibilityLabel={t("common.close")} onPress={() => successMsg.set(null)} />
          </View>
        )}
      </If>

      <CodeEditor
        value={ddl()}
        language="sql"
        onChange={({ value }) => ddl.set(value)}
      />
    </View>
  );
}
