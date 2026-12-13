import { Text, View } from "nsh";
import { Select as BaseSelect, type SelectItem } from "nsh/base";
import { Icon } from "./Icon";
import { AppTooltip } from "./Overlay";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  group?: string;
}

export interface AppSelectProps {
  value: string | null;
  options: SelectOption[];
  onChange: (value: string | null) => void;
  placeholder?: string;
  accessibilityLabel: string;
  searchable?: boolean;
  disabled?: boolean;
  size?: "xs" | "sm";
  /** Translucent fill for a field sitting on vibrancy instead of an opaque card. */
  glass?: boolean;
  class?: string;
}

/** Styled macOS-style Select wrapping `nsh/base` Select. */
export function Select(props: AppSelectProps) {
  const isXs = () => props.size === "xs";
  const items = (): SelectItem[] =>
    props.options.map((opt) => ({
      value: opt.value,
      title: opt.label,
      disabled: opt.disabled,
      group: opt.group,
    }));

  const currentLabel = () => {
    const found = props.options.find((o) => o.value === props.value);
    return found?.label ?? props.placeholder ?? "";
  };

  return (
    <BaseSelect
      value={props.value}
      items={items()}
      searchable={props.searchable}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      onChange={({ value }) => props.onChange(value)}
      class={`min-w-0 ${props.class ?? ""}`}
      trigger={
        <View
          tooltip={currentLabel() ? <AppTooltip text={currentLabel()} /> : undefined}
          class={`min-w-0 flex-row items-center justify-between overflow-hidden rounded-(--radius) border focus-visible:border-ring disabled:opacity-45 ${
            props.glass
              ? "border-border/50 bg-input-field hover:bg-glass-tint-hover"
              : "border-input bg-background hover:bg-accent/50"
          } ${
            isXs() ? "h-5 gap-1.5 px-2" : "h-7 gap-2 px-2.5"
          }`}
        >
          <Text
            class={`min-w-0 shrink truncate ${isXs() ? "text-[11px]" : "text-xs"} ${
              props.value ? "text-foreground" : "text-muted-foreground"
            }`}
            style={isXs() ? { fontVariant: ["tabular-nums"] } : undefined}
          >
            {currentLabel()}
          </Text>
          <View class="shrink-0">
            <Icon name="chevron-down" size={isXs() ? 11 : 12} tone="muted-foreground" />
          </View>
        </View>
      }
      popupClass="rounded-[10px] border border-border bg-popover p-1 shadow-md"
      listClass="max-h-60"
      itemClass="h-7 flex-row items-center justify-between overflow-hidden rounded-[8px] px-2 text-xs text-popover-foreground focus:bg-accent selected:bg-primary/10 selected:text-primary disabled:opacity-40"
      groupClass="px-2 py-1 text-xs font-medium text-muted-foreground"
      searchClass="mb-1 h-7 rounded-(--radius) border border-input bg-background px-2 text-xs text-foreground placeholder:text-muted-foreground"
    />
  );
}
