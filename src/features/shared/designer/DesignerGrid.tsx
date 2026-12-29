import { effect, signal, Scroll, Text, View, type JSX } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  Icon,
  IconButton,
  Popover,
  TextInput,
  type BadgeTone,
  type IconName,
} from "../../../components";

export const DESIGNER_HEADER_CELL = "text-[11px] font-medium text-muted-foreground";

export function designerRowClass(selected: boolean): string {
  return `flex-row items-center gap-1.5 border-b border-hairline/70 px-3 py-1 transition-colors duration-120 ${
    selected ? "bg-primary/14" : "hover:bg-accent/40"
  }`;
}

export function designerRowNumClass(selected: boolean): string {
  return `w-6 text-center text-[11px] ${
    selected ? "font-semibold text-primary" : "text-muted-foreground"
  }`;
}

export function clampSelection(idx: number, length: number): number {
  if (length <= 0) return -1;
  return idx < 0 ? 0 : idx >= length ? length - 1 : idx;
}

function parseCommaList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Editable comma-separated column list with a quick multi-select popover picker.
 * Preserves selection order (important for composite indexes and foreign keys)
 * while still allowing free-form typing.
 */
export function ColumnPickerInput(props: {
  values: string[];
  options: string[];
  onChange: (next: string[]) => void;
  onFocus?: () => void;
  onOpenPicker?: () => void;
  placeholder: string;
  accessibilityLabel: string;
  disabled?: boolean;
  class?: string;
}) {
  const text = signal(props.values.join(", "));
  const filter = signal("");

  effect(() => {
    const ext = props.values;
    if (!sameList(parseCommaList(text()), ext)) {
      text.set(ext.join(", "));
    }
  });

  const allOptions = () => {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const name of [...props.options, ...props.values]) {
      const trimmed = name.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        unique.push(trimmed);
      }
    }
    return unique;
  };

  const filteredOptions = () => {
    const q = filter().trim().toLowerCase();
    const list = allOptions();
    return q ? list.filter((c) => c.toLowerCase().includes(q)) : list;
  };

  const toggleColumn = (colName: string) => {
    const cur = props.values;
    const next = cur.includes(colName)
      ? cur.filter((c) => c !== colName)
      : [...cur, colName];
    text.set(next.join(", "));
    props.onChange(next);
  };

  return (
    <View class={`flex-row items-center gap-1 ${props.class ?? ""}`}>
      <TextInput
        value={text()}
        onFocus={props.onFocus}
        onChange={(v) => {
          text.set(v);
          props.onChange(parseCommaList(v));
        }}
        placeholder={props.placeholder}
        accessibilityLabel={props.accessibilityLabel}
        disabled={props.disabled}
        monospace
        size="xs"
        class="min-w-0 flex-1"
      />
      <Popover
        align="end"
        onOpen={() => {
          filter.set("");
          props.onFocus?.();
          props.onOpenPicker?.();
        }}
        trigger={
          <IconButton
            icon="chevron-down"
            size="xs"
            iconSize={12}
            disabled={props.disabled}
            tooltip={t("designer.pick_columns")}
            accessibilityLabel={t("designer.pick_columns")}
          />
        }
        class="w-56 p-1.5"
      >
        <View class="gap-1.5">
          <If when={allOptions().length > 6}>
            <TextInput
              value={filter()}
              onChange={(v) => filter.set(v)}
              placeholder={t("common.search")}
              accessibilityLabel={t("common.search")}
              size="xs"
            />
          </If>
          <If when={filteredOptions().length === 0}>
            <Text class="px-2 py-2 text-center text-xs text-muted-foreground">
              {t("designer.no_columns_available")}
            </Text>
          </If>
          <If when={filteredOptions().length > 0}>
            <Scroll class="max-h-56">
              <View class="gap-0.5">
                <Each of={filteredOptions()} key={(col) => col}>
                  {(col) => {
                    const order = () => props.values.indexOf(col());
                    const checked = () => order() >= 0;
                    return (
                      <View
                        onPress={() => toggleColumn(col())}
                        class={`flex-row items-center justify-between gap-2 rounded-[5px] px-2 py-1 transition-colors duration-100 ${
                          checked() ? "bg-primary/10" : "hover:bg-accent"
                        }`}
                      >
                        <View class="min-w-0 flex-1 flex-row items-center gap-2">
                          <Checkbox
                            checked={checked()}
                            onChange={() => toggleColumn(col())}
                            accessibilityLabel={col()}
                          />
                          <Text class="min-w-0 flex-1 truncate font-mono text-xs text-popover-foreground">
                            {col()}
                          </Text>
                        </View>
                        <If when={checked() && props.values.length > 1}>
                          <Text
                            class="text-[10px] font-semibold text-primary"
                            style={{ fontVariant: ["tabular-nums"] }}
                          >
                            {String(order() + 1)}
                          </Text>
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </If>
        </View>
      </Popover>
    </View>
  );
}

/** Consistent compact toolbar shared across Table Designer master-detail tabs. */
export function DesignerActionBar(props: {
  countLabel: string;
  children?: JSX.Element;
}) {
  return (
    <View class="flex-row items-center justify-between border-b border-hairline bg-surface-subtle/30 px-3 py-1.5">
      <View class="flex-row items-center gap-1">{props.children}</View>
      <Text
        class="text-[11px] text-muted-foreground"
        style={{ fontVariant: ["tabular-nums"] }}
      >
        {props.countLabel}
      </Text>
    </View>
  );
}

/** Consistent Navicat-style bottom properties panel for the currently selected table row. */
export function DesignerDetailPane(props: {
  icon: IconName;
  title: string;
  itemName?: string;
  badge?: string;
  badgeTone?: BadgeTone;
  children?: JSX.Element;
}) {
  return (
    <View class="gap-2 border-t border-border bg-surface-subtle/50 px-3 py-2.5">
      <View class="flex-row items-center gap-2">
        <Icon name={props.icon} size={12} tone="muted-foreground" />
        <Text class="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
          {props.title}
        </Text>
        <If when={Boolean(props.itemName)}>
          <Text class="font-mono text-xs font-medium text-foreground">{props.itemName}</Text>
        </If>
        <If when={Boolean(props.badge)}>
          <Badge label={props.badge ?? ""} tone={props.badgeTone ?? "neutral"} />
        </If>
      </View>
      {props.children}
    </View>
  );
}

/** Shared Navicat master-detail shell: action bar, headered scrollable table, and bottom detail pane. */
export function DesignerListTab(props: {
  count: number;
  countLabel: string;
  addLabel: string;
  emptyTitle: string;
  minWidthClass: string;
  deleteDisabled: boolean;
  onAdd: () => void;
  onDelete: () => void;
  header: JSX.Element;
  rows: JSX.Element;
  detail?: JSX.Element;
}) {
  return (
    <View class="flex-1">
      <DesignerActionBar countLabel={props.countLabel}>
        <Button
          size="xs"
          variant="outline"
          icon="plus"
          label={props.addLabel}
          onPress={props.onAdd}
        />
        <IconButton
          icon="trash"
          size="xs"
          disabled={props.deleteDisabled}
          tooltip={t("common.delete")}
          accessibilityLabel={t("common.delete")}
          onPress={props.onDelete}
        />
      </DesignerActionBar>

      <If when={props.count === 0}>
        <EmptyState title={props.emptyTitle} />
      </If>

      <If when={props.count > 0}>
        <Scroll class="flex-1">
          <View class={props.minWidthClass}>
            <View class="flex-row items-center gap-1.5 border-b border-hairline bg-surface-subtle/60 px-3 py-1.5">
              {props.header}
            </View>
            {props.rows}
          </View>
        </Scroll>
        {props.detail}
      </If>
    </View>
  );
}
