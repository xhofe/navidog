import { Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Checkbox, Icon, Select, TextInput } from "../../components";
import type { ColumnDraft, Dialect } from "../../lib/native";
import {
  hasUnsignedModifier,
  presetFor,
  renderTypeText,
  toggleUnsignedModifier,
} from "./columnTypes";

export interface FieldPropertiesPaneProps {
  dialect: Dialect;
  column: ColumnDraft;
  isUnique: boolean;
  onPatchColumn: (patch: Partial<ColumnDraft>) => void;
  onSetUnique: (unique: boolean) => void;
}

/** Navicat-style bottom inspector for the currently selected column in the Table Designer. */
export function FieldPropertiesPane(props: FieldPropertiesPaneProps) {
  const preset = () => presetFor(props.dialect, props.column.typeBase ?? "");
  const isCustomPgType = () =>
    props.dialect === "postgres" && preset() == null && Boolean(props.column.typeBase);

  const pgIdentityOptions = () => [
    { value: "", label: t("designer.col_identity_none") },
    { value: "by default", label: t("designer.col_identity_by_default") },
    { value: "always", label: t("designer.col_identity_always") },
  ];

  return (
    <View class="gap-2 border-t border-border bg-surface-subtle/50 px-3 py-2.5">
      <View class="flex-row items-center gap-2">
        <Icon name="columns" size={12} tone="muted-foreground" />
        <Text class="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          {t("designer.field_properties")}
        </Text>
        <Text class="font-mono text-xs font-medium text-foreground">
          {props.column.name || "—"}
        </Text>
        <Badge label={renderTypeText(props.column) || props.column.dataType} tone="neutral" />
      </View>

      <View class="flex-row flex-wrap items-center gap-x-4 gap-y-2">
        <View class="min-w-52 flex-1 flex-row items-center gap-2">
          <Text class="w-16 shrink-0 text-[11px] font-medium text-muted-foreground">
            {t("designer.col_default")}
          </Text>
          <TextInput
            value={props.column.defaultValue ?? ""}
            onChange={(v) =>
              props.onPatchColumn({
                defaultValue: v || null,
                ...(props.dialect === "postgres" && v.trim()
                  ? { identityKind: null, autoIncrement: v.trim().startsWith("nextval(") }
                  : {}),
              })
            }
            placeholder="NULL"
            accessibilityLabel={t("designer.col_default")}
            monospace
            size="xs"
            class="min-w-0 flex-1"
          />
        </View>

        <If when={props.dialect === "postgres"}>
          <View class="flex-row items-center gap-2">
            <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
              {t("designer.col_identity")}
            </Text>
            <Select
              value={props.column.identityKind ?? ""}
              options={pgIdentityOptions()}
              onChange={(v) => {
                const kind = v || null;
                props.onPatchColumn({
                  identityKind: kind,
                  autoIncrement: kind != null,
                  ...(kind != null ? { defaultValue: null } : {}),
                });
              }}
              accessibilityLabel={t("designer.col_identity")}
              size="xs"
              class="w-36"
            />
          </View>
        </If>

        <If when={isCustomPgType()}>
          <View class="flex-row items-center gap-2">
            <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
              {t("designer.col_type_schema")}
            </Text>
            <TextInput
              value={props.column.typeSchema ?? ""}
              onChange={(v) => props.onPatchColumn({ typeSchema: v.trim() || null })}
              placeholder="public"
              accessibilityLabel={t("designer.col_type_schema")}
              monospace
              size="xs"
              class="w-28"
            />
          </View>
        </If>

        <If when={props.dialect !== "postgres"}>
          <Checkbox
            checked={props.column.autoIncrement}
            onChange={(v) => props.onPatchColumn({ autoIncrement: v })}
            label={t("designer.col_auto_inc")}
          />
        </If>

        <If when={props.dialect === "mysql" || props.dialect === "mariadb"}>
          <Checkbox
            checked={hasUnsignedModifier(props.column.typeSuffix)}
            disabled={preset() != null && !preset()?.unsigned}
            onChange={(v) =>
              props.onPatchColumn({
                typeSuffix: toggleUnsignedModifier(props.column.typeSuffix, v),
              })
            }
            label={t("designer.col_unsigned")}
          />
        </If>

        <Checkbox
          checked={props.isUnique}
          disabled={!props.column.name.trim()}
          onChange={props.onSetUnique}
          label={t("designer.col_unique")}
        />
      </View>
    </View>
  );
}
