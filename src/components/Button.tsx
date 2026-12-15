import { split, Text, type JSX } from "nsh";
import { Button as BaseButton, Tooltip as BaseTooltip, type ButtonProps as BaseButtonProps } from "nsh/base";
import { Icon, type IconName, type IconTone } from "./Icon";
import { Spinner } from "./Spinner";

export type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";
export type ButtonSize = "xs" | "sm" | "md" | "lg";

export interface AppButtonProps extends Omit<BaseButtonProps, "children"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: IconName;
  iconRight?: IconName;
  label?: string;
  /** Translucent spec glass-tint fill for a control sitting on vibrancy instead of an opaque card. */
  glass?: boolean;
  children?: JSX.Element;
}

/** Spec control heights: xs 20 / sm 28 / md 36 / lg 44, radii xs 8 / sm 10 / md+lg 14. */
export const BUTTON_SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "h-5 px-2 gap-1 rounded-[8px]",
  sm: "h-7 px-2.5 gap-1.5 rounded-[10px]",
  md: "h-9 px-3.5 gap-1.5 rounded-[14px]",
  lg: "h-11 px-4 gap-1.5 rounded-[14px]",
};

/** Icon-only sizes: sm is the spec `28×28 Circle` glass icon button. */
export const ICON_BUTTON_SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "size-5 rounded-[8px]",
  sm: "size-7 rounded-full",
  md: "size-9 rounded-[14px]",
  lg: "size-11 rounded-full",
};

export const BUTTON_ICON_SIZES: Record<ButtonSize, number> = {
  xs: 13,
  sm: 14,
  md: 15,
  lg: 16,
};

const TEXT_SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "text-[11px]",
  sm: "text-[13px]",
  md: "text-[13px]",
  lg: "text-sm font-semibold",
};

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "bg-primary shadow-xs hover:opacity-90 focus-visible:border-ring disabled:opacity-45",
  secondary:
    "bg-card border border-border/80 shadow-xs hover:bg-accent/60 focus-visible:border-ring disabled:opacity-45",
  outline:
    "bg-card/80 border border-border/80 hover:bg-accent/60 focus-visible:border-ring disabled:opacity-45",
  ghost:
    "bg-transparent hover:bg-accent/70 focus-visible:border-ring disabled:opacity-45",
  danger:
    "bg-destructive shadow-xs hover:opacity-90 focus-visible:border-ring disabled:opacity-45",
};

/**
 * Spec secondary/icon glass tints (rest 0.06 / hover 0.12 / active 0.18 / disabled 0.03),
 * resolved through theme tokens so light mode uses the black-based equivalents.
 */
const GLASS_VARIANT_CLASSES: Partial<Record<ButtonVariant, string>> = {
  secondary:
    "bg-glass-tint border border-border/50 hover:bg-glass-tint-hover active:bg-glass-tint-active focus-visible:border-ring disabled:bg-glass-tint-disabled",
  outline:
    "bg-glass-tint border border-border/50 hover:bg-glass-tint-hover active:bg-glass-tint-active focus-visible:border-ring disabled:bg-glass-tint-disabled",
  ghost:
    "bg-transparent hover:bg-glass-tint-hover active:bg-glass-tint-active focus-visible:border-ring disabled:opacity-45",
};

const TEXT_CLASSES: Record<ButtonVariant, string> = {
  primary: "text-primary-foreground font-medium",
  secondary: "text-foreground font-medium",
  outline: "text-foreground font-medium",
  ghost: "text-foreground",
  danger: "text-primary-foreground font-medium",
};

const ICON_TONES: Record<ButtonVariant, IconTone> = {
  primary: "primary-foreground",
  secondary: "foreground",
  outline: "foreground",
  ghost: "muted-foreground",
  danger: "primary-foreground",
};

/** Styled macOS-native button wrapping `nsh/base` Button with continuous squircle corners. */
export function Button(props: AppButtonProps) {
  const [own, rest] = split(props, [
    "variant",
    "size",
    "icon",
    "iconRight",
    "label",
    "glass",
    "children",
    "class",
    "style",
    "onPress",
  ]);
  const variant = () => own.variant ?? "secondary";
  const size = () => own.size ?? "sm";
  const variantClass = () =>
    (own.glass ? GLASS_VARIANT_CLASSES[variant()] : undefined) ?? VARIANT_CLASSES[variant()];

  return (
    <BaseButton
      {...rest}
      onPress={() => own.onPress?.()}
      class={`flex-row items-center justify-center transition-all duration-140 hover:scale-[1.01] active:scale-[0.985] ${variantClass()} ${BUTTON_SIZE_CLASSES[size()]} ${own.class ?? ""}`}
      style={[{ borderCurve: "continuous" }, own.style ?? null]}
    >
      <If when={rest.busy}>
        <Spinner size={BUTTON_ICON_SIZES[size()]} tone={ICON_TONES[variant()]} />
      </If>
      <If when={!rest.busy && Boolean(own.icon)}>
        <Icon name={own.icon!} size={BUTTON_ICON_SIZES[size()]} tone={ICON_TONES[variant()]} />
      </If>
      <If when={own.label}>
        {(label) => (
          <Text
            adjustsFontSizeToFit
            minimumFontScale={0.9}
            class={`line-clamp-2 text-center ${TEXT_SIZE_CLASSES[size()]} ${TEXT_CLASSES[variant()]}`}
          >
            {label()}
          </Text>
        )}
      </If>
      {own.children}
      <If when={own.iconRight}>
        {(name) => <Icon name={name()} size={BUTTON_ICON_SIZES[size()]} tone={ICON_TONES[variant()]} />}
      </If>
    </BaseButton>
  );
}

export interface IconButtonProps extends Omit<BaseButtonProps, "children" | "accessibilityLabel"> {
  icon: IconName;
  iconSize?: number;
  accessibilityLabel: string;
  tooltip?: string;
  size?: ButtonSize;
  variant?: "ghost" | "outline" | "secondary" | "primary";
  active?: boolean;
  tone?: IconTone;
  /** Translucent spec glass-tint fill for a control sitting on vibrancy instead of an opaque card. */
  glass?: boolean;
}

/** Square icon-only button with mandatory accessibilityLabel and optional native Tooltip. */
export function IconButton(props: IconButtonProps) {
  const [own, rest] = split(props, [
    "icon",
    "iconSize",
    "accessibilityLabel",
    "tooltip",
    "size",
    "variant",
    "active",
    "tone",
    "glass",
    "class",
    "style",
    "onPress",
  ]);
  const size = () => own.size ?? "sm";
  const variant = () => own.variant ?? "ghost";
  const variantClass = () =>
    (own.glass ? GLASS_VARIANT_CLASSES[variant()] : undefined) ?? VARIANT_CLASSES[variant()];
  const tone = (): IconTone => {
    if (own.tone) return own.tone;
    if (variant() === "primary") return "primary-foreground";
    if (own.active) return "primary";
    return "muted-foreground";
  };

  return (
    <BaseButton
      {...rest}
      onPress={() => own.onPress?.()}
      selected={own.active}
      accessibilityLabel={own.accessibilityLabel}
      tooltip={
        own.tooltip ? (
          <BaseTooltip class="rounded-[10px] border border-border/80 bg-popover px-2 py-1 shadow-md">
            <Text class="text-xs text-popover-foreground">{own.tooltip}</Text>
          </BaseTooltip>
        ) : undefined
      }
      class={`items-center justify-center transition-all duration-120 hover:scale-[1.04] active:scale-[0.96] ${ICON_BUTTON_SIZE_CLASSES[size()]} ${variantClass()} ${
        own.active ? (own.glass ? "bg-glass-tint-active" : "bg-accent/90") : ""
      } ${own.class ?? ""}`}
      style={[{ borderCurve: "continuous" }, own.style ?? null]}
    >
      <Icon name={own.icon} size={own.iconSize ?? BUTTON_ICON_SIZES[size()] + 1} tone={tone()} />
    </BaseButton>
  );
}
