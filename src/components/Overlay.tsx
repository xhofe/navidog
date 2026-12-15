import { platform, Text, View, type JSX } from "nsh";
import {
  Popover as BasePopover,
  Sheet as BaseSheet,
  Tooltip as BaseTooltip,
  type OpenChangeReason,
} from "nsh/base";
import { settings } from "../stores/settings";
import { IconButton } from "./Button";

export interface AppTooltipProps {
  text?: string | null;
  children?: JSX.Element;
  mono?: boolean;
  delay?: number;
  placement?: "top" | "bottom" | "left" | "right";
  class?: string;
}

/** Styled floating tooltip wrapping `nsh/base` Tooltip for buttons and truncated labels. */
export function AppTooltip(props: AppTooltipProps) {
  return (
    <BaseTooltip
      delay={props.delay ?? 350}
      placement={props.placement}
      class={`max-w-[360px] rounded-[10px] border border-border/80 bg-popover px-2.5 py-1.5 shadow-md ${props.class ?? ""}`}
    >
      {"children" in props ? (
        props.children
      ) : (
        <Text
          class={`text-xs text-popover-foreground ${props.mono ? "font-mono" : ""}`}
        >
          {props.text ?? ""}
        </Text>
      )}
    </BaseTooltip>
  );
}

export interface AppPopoverProps {
  open?: boolean;
  onOpenChange?: (open: boolean, reason: OpenChangeReason) => void;
  onOpen?: () => void;
  onClose?: () => void;
  closeOnEscape?: boolean;
  trigger: JSX.Element;
  children?: JSX.Element;
  placement?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  /** Translucent glass surface for a popover sitting over vibrancy instead of an opaque card. */
  glass?: boolean;
  class?: string;
}

/** Styled floating popover wrapping `nsh/base` Popover. */
export function Popover(props: AppPopoverProps) {
  const isMac = platform.os === "macos";
  const popupClass = () =>
    props.glass
      ? `${isMac ? "border-border/45 bg-status-pill" : "border-border/60 bg-popover/85"} border p-3 shadow-lg ${props.class ?? ""}`
      : `rounded-lg border border-border bg-popover p-3 shadow-lg ${props.class ?? ""}`;
  const popupStyle = () => {
    if (!props.glass || settings().reduceTransparency) {
      return { borderRadius: 10, borderCurve: "continuous" as const };
    }
    return {
      borderRadius: 10,
      borderCurve: "continuous" as const,
      ...(isMac
        ? { glassEffect: "regular" as const }
        : { backdropFilter: "blur(20px)" }),
    };
  };

  return (
    <BasePopover
      open={props.open}
      onOpenChange={({ open, reason }) => props.onOpenChange?.(open, reason)}
      onOpen={props.onOpen}
      onClose={props.onClose}
      closeOnEscape={props.closeOnEscape}
      trigger={props.trigger}
      placement={props.placement}
      align={props.align ?? "start"}
      offset={6}
      popupClass={popupClass()}
      popupStyle={popupStyle()}
    >
      {props.children}
    </BasePopover>
  );
}

export interface DrawerSheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  side?: "left" | "right" | "bottom";
  children?: JSX.Element;
  class?: string;
}

/** Side or bottom drawer wrapping `nsh/base` Sheet. */
export function DrawerSheet(props: DrawerSheetProps) {
  return (
    <BaseSheet
      open={props.open}
      side={props.side ?? "right"}
      accessibilityLabel={props.title}
      closeOnEscape
      closeOnBackdropPress
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
      backdropClass="bg-foreground/15"
      popupClass={`border-l border-hairline bg-card shadow-xl ${
        (props.side ?? "right") === "bottom" ? "max-h-[70%]" : "w-[420px]"
      } ${props.class ?? ""}`}
    >
      <View class="flex-1">
        <View class="flex-row items-center justify-between border-b border-hairline bg-surface-subtle px-4 py-2.5">
          <Text class="text-sm font-semibold text-card-foreground">{props.title}</Text>
          <IconButton icon="x" size="xs" accessibilityLabel="Close drawer" onPress={props.onClose} />
        </View>
        <View class="flex-1 p-4">{props.children}</View>
      </View>
    </BaseSheet>
  );
}
