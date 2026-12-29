import { cleanup, effect, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  ErrorBanner,
  Icon,
  SearchInput,
  Select,
  TextInput,
} from "../../../components";
import { nativeApi } from "../../../lib/native";
import { setObjectDetailsStagedChanges } from "../../../stores/activeChanges";
import {
  connectedStatus,
  getConnectionById,
  inspectObject,
  inspectorTarget,
  refreshAllObjects,
} from "../../../stores/connections";
import {
  getDetailsContext,
  type DataRowDetailsContext,
  type IndexItemDetailsContext,
  type StructureColumnDetailsContext,
} from "../../../stores/detailsContext";
import { guardWriteAction } from "../../../stores/safeMode";
import {
  diffColumnFields,
  diffIndexFields,
  displayColumnExtra,
  metadataToDraft,
  parseCustomType,
} from "../../shared/designer/columnTypes";

const DIRTY_INPUT_CLS = "border-warning/60 bg-dirty/80";
const DIRTY_SELECT_CLS = "rounded-(--radius) bg-dirty/80";

/** Single TablePlus-style Details field row: label + optional type hint on top, input/select below. */
function DetailField(props: {
  label: string;
  typeHint?: string;
  dirty?: boolean;
  children: unknown;
}) {
  return (
    <View class="gap-1">
      <View class="flex-row items-center justify-between gap-2 px-0.5">
        <Text
          class={`truncate font-mono text-[11px] ${
            props.dirty ? "font-semibold text-warning" : "text-muted-foreground"
          }`}
        >
          {props.label}
        </Text>
        <If when={Boolean(props.typeHint)}>
          <Text class="shrink-0 font-mono text-[10px] text-muted-foreground/80">
            {props.typeHint}
          </Text>
        </If>
      </View>
      {props.children as any}
    </View>
  );
}

/** Image 2: Selected Data Row — every column is listed with type hint and editable in-place. */
function DataRowDetails(props: { ctx: DataRowDetailsContext; query: string }) {
  const snapshot = () => {
    // Re-read when dataset revision or selected row changes.
    void props.ctx.rev;
    return nativeApi.getDatasetRowSnapshot(props.ctx.datasetId, props.ctx.rowIndex);
  };

  const visibleCols = () => {
    const q = props.query.trim().toLowerCase();
    const snap = snapshot();
    return props.ctx.columns
      .map((col, idx) => ({ col, idx, text: snap?.texts[idx] ?? "" }))
      .filter(({ col, text }) => {
        if (!q) return true;
        return (
          col.name.toLowerCase().includes(q) ||
          col.dataType.toLowerCase().includes(q) ||
          text.toLowerCase().includes(q)
        );
      });
  };

  const handleCellEdit = (colIdx: number, nextText: string) => {
    if (!props.ctx.editable) return;
    const stats = nativeApi.setDatasetCellInput(
      props.ctx.datasetId,
      props.ctx.rowIndex,
      colIdx,
      nextText,
    );
    props.ctx.onMutated(stats);
  };

  return (
    <View testID="details-data-row" class="gap-2.5 p-2.5">
      <Each of={visibleCols()} key={(item) => `${props.ctx.rowIndex}:${item.idx}:${item.col.name}`}>
        {(item) => {
          const snap = () => snapshot();
          const isNull = () => snap()?.values[item().idx]?.type === "null";
          const isDirty = () => snap()?.dirtyColumns.includes(item().idx) ?? false;
          const displayVal = () => (isNull() ? "" : (snap()?.texts[item().idx] ?? ""));
          return (
            <DetailField
              label={item().col.name}
              typeHint={item().col.dataType}
              dirty={isDirty()}
            >
              <TextInput
                size="xs"
                glass
                monospace
                readonly={!props.ctx.editable}
                value={displayVal()}
                placeholder={isNull() ? "NULL" : ""}
                accessibilityLabel={item().col.name}
                class={isDirty() ? DIRTY_INPUT_CLS : ""}
                onChange={(val) => handleCellEdit(item().idx, val)}
              />
            </DetailField>
          );
        }}
      </Each>
    </View>
  );
}

/** Image 3: Selected Structure Column — editable column metadata fields synced to TableDesigner. */
function StructureColumnDetails(props: { ctx: StructureColumnDetailsContext; query: string }) {
  const matches = (name: string, val = "") => {
    const q = props.query.trim().toLowerCase();
    if (!q) return true;
    return name.toLowerCase().includes(q) || val.toLowerCase().includes(q);
  };

  const col = () => props.ctx.column;
  const extraText = () => displayColumnExtra(col());
  const diff = () =>
    diffColumnFields(col(), props.ctx.originalColumn, {
      isUnique: props.ctx.isUnique,
      origIsUnique: props.ctx.originalIsUnique,
      fkLabel: props.ctx.fkLabel,
      origFkLabel: props.ctx.originalFkLabel,
      checkLabel: props.ctx.checkLabel,
      origCheckLabel: props.ctx.originalCheckLabel,
    });
  const isNew = () => diff().isNew;
  const fieldDirty = (flag: boolean) => isNew() || flag;

  return (
    <View testID="details-structure-column" class="gap-2.5 p-2.5">
      <If when={matches("ordinal_position", String(props.ctx.columnIndex + 1))}>
        <DetailField label="ordinal_position">
          <TextInput
            size="xs"
            glass
            monospace
            readonly
            value={String(props.ctx.columnIndex + 1)}
            onChange={() => {}}
            accessibilityLabel="ordinal_position"
          />
        </DetailField>
      </If>

      <If when={matches("column_name", col().name)}>
        <DetailField label="column_name" dirty={fieldDirty(diff().name)}>
          <TextInput
            size="xs"
            glass
            monospace
            readonly={props.ctx.readOnly}
            value={col().name}
            accessibilityLabel="column_name"
            class={fieldDirty(diff().name) ? DIRTY_INPUT_CLS : ""}
            onChange={(val) => props.ctx.onPatch({ name: val })}
          />
        </DetailField>
      </If>

      <If when={matches("data_type", col().dataType)}>
        <DetailField label="data_type" dirty={fieldDirty(diff().dataType)}>
          <TextInput
            size="xs"
            glass
            monospace
            readonly={props.ctx.readOnly}
            value={col().dataType}
            accessibilityLabel="data_type"
            class={fieldDirty(diff().dataType) ? DIRTY_INPUT_CLS : ""}
            onChange={(val) => {
              const parsed = parseCustomType(val);
              props.ctx.onPatch({ ...parsed, dataType: val });
            }}
          />
        </DetailField>
      </If>

      <If when={props.ctx.dialect !== "sqlite" && matches("character_set", col().characterSet ?? "")}>
        <DetailField label="character_set" dirty={fieldDirty(diff().characterSet)}>
          <TextInput
            size="xs"
            glass
            monospace
            readonly={props.ctx.readOnly}
            value={col().characterSet ?? ""}
            placeholder="NULL"
            accessibilityLabel="character_set"
            class={fieldDirty(diff().characterSet) ? DIRTY_INPUT_CLS : ""}
            onChange={(val) => props.ctx.onPatch({ characterSet: val.trim() || null })}
          />
        </DetailField>
      </If>

      <If when={props.ctx.dialect !== "sqlite" && matches("collation", col().collation ?? "")}>
        <DetailField label="collation" dirty={fieldDirty(diff().collation)}>
          <TextInput
            size="xs"
            glass
            monospace
            readonly={props.ctx.readOnly}
            value={col().collation ?? ""}
            placeholder="NULL"
            accessibilityLabel="collation"
            class={fieldDirty(diff().collation) ? DIRTY_INPUT_CLS : ""}
            onChange={(val) => props.ctx.onPatch({ collation: val.trim() || null })}
          />
        </DetailField>
      </If>

      <If when={matches("is_nullable", col().nullable ? "YES" : "NO")}>
        <DetailField label="is_nullable" dirty={fieldDirty(diff().nullable)}>
          <Select
            size="xs"
            glass
            disabled={props.ctx.readOnly || col().primaryKey}
            accessibilityLabel="is_nullable"
            value={col().nullable ? "YES" : "NO"}
            class={fieldDirty(diff().nullable) ? DIRTY_SELECT_CLS : ""}
            onChange={(v) => props.ctx.onPatch({ nullable: v === "YES" })}
            options={[
              { value: "YES", label: "YES" },
              { value: "NO", label: "NO" },
            ]}
          />
        </DetailField>
      </If>

      <If when={matches("primary_key", col().primaryKey ? "YES" : "NO")}>
        <DetailField label="primary_key" dirty={fieldDirty(diff().primaryKey)}>
          <Select
            size="xs"
            glass
            disabled={props.ctx.readOnly}
            accessibilityLabel="primary_key"
            value={col().primaryKey ? "YES" : "NO"}
            class={fieldDirty(diff().primaryKey) ? DIRTY_SELECT_CLS : ""}
            onChange={(v) => {
              const pk = v === "YES";
              props.ctx.onPatch({
                primaryKey: pk,
                nullable: pk ? false : col().nullable,
              });
            }}
            options={[
              { value: "YES", label: "YES" },
              { value: "NO", label: "NO" },
            ]}
          />
        </DetailField>
      </If>

      <If when={matches("is_unique", props.ctx.isUnique ? "YES" : "NO")}>
        <DetailField label="is_unique" dirty={fieldDirty(diff().isUnique)}>
          <Select
            size="xs"
            glass
            disabled={props.ctx.readOnly}
            accessibilityLabel="is_unique"
            value={props.ctx.isUnique ? "YES" : "NO"}
            class={fieldDirty(diff().isUnique) ? DIRTY_SELECT_CLS : ""}
            onChange={(v) => props.ctx.onSetUnique(v === "YES")}
            options={[
              { value: "YES", label: "YES" },
              { value: "NO", label: "NO" },
            ]}
          />
        </DetailField>
      </If>

      <If when={matches("column_default", col().defaultValue ?? "")}>
        <DetailField label="column_default" dirty={fieldDirty(diff().defaultValue)}>
          <TextInput
            size="xs"
            glass
            monospace
            readonly={props.ctx.readOnly}
            value={col().defaultValue ?? ""}
            placeholder="NULL"
            accessibilityLabel="column_default"
            class={fieldDirty(diff().defaultValue) ? DIRTY_INPUT_CLS : ""}
            onChange={(val) => {
              const nextDefault = val || null;
              if (props.ctx.dialect === "postgres" && nextDefault !== null) {
                props.ctx.onPatch({
                  defaultValue: nextDefault,
                  identityKind: null,
                  autoIncrement: false,
                });
              } else {
                props.ctx.onPatch({ defaultValue: nextDefault });
              }
            }}
          />
        </DetailField>
      </If>

      <If when={matches("extra", extraText())}>
        <DetailField label="extra" dirty={fieldDirty(diff().extra)}>
          <TextInput
            size="xs"
            glass
            monospace
            readonly={props.ctx.readOnly}
            value={extraText()}
            placeholder="EMPTY"
            accessibilityLabel="extra"
            class={fieldDirty(diff().extra) ? DIRTY_INPUT_CLS : ""}
            onChange={(val) => {
              const trimmed = val.trim();
              props.ctx.onPatch({
                extra: trimmed || null,
                autoIncrement: /\bauto_?increment\b/i.test(trimmed),
              });
            }}
          />
        </DetailField>
      </If>

      <If when={matches("foreign_key", props.ctx.fkLabel ?? "")}>
        <DetailField label="foreign_key" dirty={fieldDirty(diff().foreignKey)}>
          <TextInput
            size="xs"
            glass
            monospace
            readonly
            value={props.ctx.fkLabel || ""}
            placeholder="EMPTY"
            onChange={() => {}}
            accessibilityLabel="foreign_key"
          />
        </DetailField>
      </If>

      <If when={matches("comment", col().comment ?? "")}>
        <DetailField label="comment" dirty={fieldDirty(diff().comment)}>
          <TextInput
            size="xs"
            glass
            readonly={props.ctx.readOnly}
            value={col().comment ?? ""}
            placeholder="EMPTY"
            accessibilityLabel="comment"
            class={fieldDirty(diff().comment) ? DIRTY_INPUT_CLS : ""}
            onChange={(val) => props.ctx.onPatch({ comment: val || null })}
          />
        </DetailField>
      </If>
    </View>
  );
}

/** Image 4: Selected Index — editable index_name, index_algorithm, is_unique, column_name. */
function IndexItemDetails(props: { ctx: IndexItemDetailsContext; query: string }) {
  const matches = (name: string, val = "") => {
    const q = props.query.trim().toLowerCase();
    if (!q) return true;
    return name.toLowerCase().includes(q) || val.toLowerCase().includes(q);
  };

  const ix = () => props.ctx.index;
  const locked = () => props.ctx.readOnly || ix().primary;
  const diff = () => diffIndexFields(ix(), props.ctx.originalIndex);
  const fieldDirty = (flag: boolean) => diff().isNew || flag;

  return (
    <View testID="details-index-item" class="gap-2.5 p-2.5">
      <If when={matches("index_name", ix().name)}>
        <DetailField label="index_name" dirty={fieldDirty(diff().name)}>
          <TextInput
            size="xs"
            glass
            monospace
            readonly={locked()}
            value={ix().name}
            accessibilityLabel="index_name"
            class={fieldDirty(diff().name) ? DIRTY_INPUT_CLS : ""}
            onChange={(val) => props.ctx.onPatch({ name: val })}
          />
        </DetailField>
      </If>

      <If when={matches("index_algorithm", ix().method ?? "BTREE")}>
        <DetailField label="index_algorithm" dirty={fieldDirty(diff().method)}>
          <TextInput
            size="xs"
            glass
            monospace
            readonly={locked()}
            value={ix().method ?? "BTREE"}
            accessibilityLabel="index_algorithm"
            class={fieldDirty(diff().method) ? DIRTY_INPUT_CLS : ""}
            onChange={(val) => props.ctx.onPatch({ method: val || null })}
          />
        </DetailField>
      </If>

      <If when={matches("is_unique", ix().unique ? "TRUE" : "FALSE")}>
        <DetailField label="is_unique" dirty={fieldDirty(diff().unique)}>
          <Select
            size="xs"
            glass
            disabled={locked()}
            accessibilityLabel="is_unique"
            value={ix().unique ? "TRUE" : "FALSE"}
            class={fieldDirty(diff().unique) ? DIRTY_SELECT_CLS : ""}
            onChange={(v) => props.ctx.onPatch({ unique: v === "TRUE" })}
            options={[
              { value: "TRUE", label: "TRUE" },
              { value: "FALSE", label: "FALSE" },
            ]}
          />
        </DetailField>
      </If>

      <If when={matches("column_name", ix().columns.join(","))}>
        <DetailField label="column_name" dirty={fieldDirty(diff().columns)}>
          <TextInput
            size="xs"
            glass
            monospace
            readonly={locked()}
            value={ix().columns.join(",")}
            accessibilityLabel="column_name"
            class={fieldDirty(diff().columns) ? DIRTY_INPUT_CLS : ""}
            onChange={(val) => {
              const cols = val
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean);
              props.ctx.onPatch({ columns: cols });
            }}
          />
        </DetailField>
      </If>
    </View>
  );
}

/** Image 5: Selected Navigator object (table/view/connection) overview fields. */
function ObjectDetails(props: { query: string; windowId: string }) {
  const target = () => inspectorTarget();
  const conn = () => getConnectionById(target()?.connectionId);
  const status = () =>
    target()?.connectionId ? connectedStatus()[target()!.connectionId] : undefined;
  const commentDraft = signal<string | null>(null);
  const savingComment = signal(false);
  const commentError = signal<string | null>(null);
  let lastTargetKey = "";

  const targetKey = () => {
    const cur = target();
    if (!cur) return "";
    return `${cur.connectionId}::${cur.database ?? ""}::${cur.schema ?? ""}::${cur.kind}::${cur.name}`;
  };

  effect(() => {
    const key = targetKey();
    if (key !== lastTargetKey) {
      lastTargetKey = key;
      commentDraft.set(null);
      commentError.set(null);
    }
  });

  const canEditComment = () => {
    const cur = target();
    const c = conn();
    if (!cur || !c || c.readOnly) return false;
    if (cur.kind !== "table" || !cur.metadata) return false;
    return c.dialect === "mysql" || c.dialect === "mariadb" || c.dialect === "postgres";
  };

  const originalComment = () => {
    const cur = target();
    return cur?.metadata?.comment ?? cur?.summary?.comment ?? "";
  };

  const currentComment = () => commentDraft() ?? originalComment();
  const commentDirty = () => canEditComment() && currentComment() !== originalComment();

  const buildCommentStatements = (): string[] => {
    const cur = target();
    if (!cur?.metadata || !commentDirty()) return [];
    const nextDraft = metadataToDraft(cur.metadata);
    nextDraft.comment = currentComment() || null;
    try {
      return nativeApi.diffTable(cur.metadata, nextDraft).statements;
    } catch {
      return [];
    }
  };

  const discardComment = () => {
    commentDraft.set(null);
    commentError.set(null);
  };

  const commitComment = async () => {
    const cur = target();
    const c = conn();
    if (!cur?.metadata || !c || !commentDirty()) return;
    // Capture the exact metadata, target key, and comment text approved in Safe Mode
    // so concurrent edits or selection changes during await cannot corrupt state.
    const metaSnapshot = cur.metadata;
    const commentSnapshot = currentComment() || null;
    const keySnapshot = targetKey();
    const nextDraft = metadataToDraft(metaSnapshot);
    nextDraft.comment = commentSnapshot;
    const statements = nativeApi.diffTable(metaSnapshot, nextDraft).statements;
    if (statements.length === 0) return;
    const allowed = await guardWriteAction({
      connection: c,
      actionLabel: t("safe_mode.action_schema_change", { table: cur.name }),
      sqlStatements: statements,
      riskLevel: "ddl",
      onBlocked: (msg) => commentError.set(msg),
    });
    if (!allowed) return;
    savingComment.set(true);
    commentError.set(null);
    try {
      await nativeApi.applyTableDraft(
        c.id,
        metaSnapshot,
        nextDraft,
        cur.database ?? c.database ?? null,
      );
      if (targetKey() === keySnapshot) {
        commentDraft.set(null);
        await inspectObject(
          cur.connectionId,
          cur.database,
          cur.schema,
          "table",
          cur.name,
          cur.summary ? { ...cur.summary, comment: nextDraft.comment } : undefined,
          true,
        );
      }
      await refreshAllObjects(
        cur.connectionId,
        cur.database ?? c.database ?? null,
        cur.schema ?? null,
      );
    } catch (err) {
      if (targetKey() === keySnapshot) {
        commentError.set(err instanceof Error ? err.message : String(err));
      }
    } finally {
      savingComment.set(false);
    }
  };

  effect(() => {
    const cur = target();
    const c = conn();
    if (!cur || !c || !commentDirty()) {
      setObjectDetailsStagedChanges(null, props.windowId);
      return;
    }
    const stmts = buildCommentStatements();
    setObjectDetailsStagedChanges(
      {
        tabId: `object-details:${props.windowId}:${targetKey()}`,
        connectionId: c.id,
        database: cur.database ?? c.database ?? null,
        count: stmts.length,
        applying: savingComment(),
        getPreviewSql: buildCommentStatements,
        discard: discardComment,
        undo: discardComment,
        commit: commitComment,
      },
      props.windowId,
    );
  });

  cleanup(() => {
    setObjectDetailsStagedChanges(null, props.windowId);
  });

  const rows = () => {
    const cur = target();
    if (!cur) return [];
    const meta = cur.metadata;
    const sum = cur.summary;
    const items: Array<{ label: string; value: string; editableComment?: boolean }> = [];
    if (cur.name) items.push({ label: "name", value: cur.name });
    const engine = meta?.engine ?? sum?.engine;
    if (engine) items.push({ label: "engine", value: engine });
    const rowCount = sum?.rowCount;
    if (rowCount != null) items.push({ label: "row_count", value: String(rowCount) });
    const collation = meta?.collation;
    if (collation) items.push({ label: "collation", value: collation });
    const comment = currentComment();
    if (canEditComment() || comment) {
      items.push({ label: "comment", value: comment, editableComment: canEditComment() });
    }
    if (meta?.columns) items.push({ label: "columns", value: String(meta.columns.length) });
    if (meta?.indexes) items.push({ label: "indexes", value: String(meta.indexes.length) });
    if (meta?.foreignKeys) {
      items.push({ label: "foreign_keys", value: String(meta.foreignKeys.length) });
    }
    if (conn()?.dialect) items.push({ label: "dialect", value: conn()!.dialect.toUpperCase() });
    if (status()?.version) items.push({ label: "server_version", value: status()!.version });
    const q = props.query.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(q) || item.value.toLowerCase().includes(q),
    );
  };

  return (
    <View testID="details-object-overview" class="gap-2.5 p-2.5">
      <If when={commentError()}>
        {(err) => (
          <ErrorBanner message={err()} variant="inline" onDismiss={() => commentError.set(null)} />
        )}
      </If>
      <Each of={rows()} key={(item) => item.label}>
        {(item) => {
          const isEditableComment = () => Boolean(item().editableComment);
          const isDirty = () => isEditableComment() && commentDirty();
          return (
            <DetailField label={item().label} dirty={isDirty()}>
              <TextInput
                testID={isEditableComment() ? "details-object-comment-input" : undefined}
                size="xs"
                glass
                monospace={item().label !== "comment"}
                readonly={!isEditableComment()}
                value={item().value}
                placeholder={isEditableComment() ? "EMPTY" : ""}
                class={isDirty() ? DIRTY_INPUT_CLS : ""}
                onChange={(val) => {
                  if (isEditableComment()) commentDraft.set(val);
                }}
                accessibilityLabel={item().label}
              />
            </DetailField>
          );
        }}
      </Each>
    </View>
  );
}

/**
 * TablePlus-style contextual Details panel:
 * - Data row selected -> editable field list (Image 2)
 * - Structure column selected -> editable column properties (Image 3)
 * - Index item selected -> editable index properties (Image 4)
 * - Sidebar table/object selected -> table overview fields (Image 5)
 */
export function InspectorPanel(props?: { windowId?: string }) {
  const windowId = props?.windowId ?? "main";
  const search = signal("");
  const ctx = () => getDetailsContext(windowId);
  const hasAnyTarget = () => Boolean(ctx() || inspectorTarget());

  return (
    <View class="flex-1 bg-transparent" testID="inspector-panel">
      <View class="border-b border-hairline px-2.5 py-2">
        <SearchInput
          glass
          value={search()}
          onChange={(v: string) => search.set(v)}
          placeholder={t("details.search_fields")}
          class="w-full"
        />
      </View>

      <If
        when={hasAnyTarget()}
        else={
          <View class="flex-1 items-center justify-center gap-2 p-6">
            <Icon name="info" size={22} />
            <Text class="text-center text-xs text-muted-foreground">
              {t("inspector.empty")}
            </Text>
          </View>
        }
      >
        <Scroll class="flex-1">
          <If when={ctx()?.kind === "data-row"}>
            <DataRowDetails ctx={ctx() as DataRowDetailsContext} query={search()} />
          </If>
          <If when={ctx()?.kind === "structure-column"}>
            <StructureColumnDetails
              ctx={ctx() as StructureColumnDetailsContext}
              query={search()}
            />
          </If>
          <If when={ctx()?.kind === "index-item"}>
            <IndexItemDetails ctx={ctx() as IndexItemDetailsContext} query={search()} />
          </If>
          <If when={!ctx()}>
            <ObjectDetails query={search()} windowId={windowId} />
          </If>
        </Scroll>
      </If>
    </View>
  );
}
