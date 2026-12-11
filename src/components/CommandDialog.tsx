import { Text, View } from "nsh";
import {
  Command as BaseCommand,
  Dialog as BaseDialog,
  type CommandItem,
  type CommandRef,
} from "nsh/base";
import { shortcutLabel } from "../lib/shortcuts";
import { Icon, type IconName } from "./Icon";
import { AppTooltip } from "./Overlay";

export type { CommandItem, CommandRef };

export interface CommandPopoverListProps {
  ref?: (node: CommandRef) => void;
  items: CommandItem[];
  placeholder: string;
  accessibilityLabel: string;
  emptyText: string;
  onSelect: (id: string) => void;
  onCancel?: () => void;
  icons?: Record<string, IconName>;
  query?: string;
  onQueryChange?: (query: string) => void;
  autoFocus?: boolean;
  testID?: string;
}

/** Compact keyboard-navigable searchable list wrapping `nsh/base` Command for popovers. */
export function CommandPopoverList(props: CommandPopoverListProps) {
  return (
    <BaseCommand
      ref={props.ref}
      testID={props.testID}
      items={props.items}
      query={props.query}
      onQueryChange={({ query }) => props.onQueryChange?.(query)}
      placeholder={props.placeholder}
      accessibilityLabel={props.accessibilityLabel}
      autoFocus={props.autoFocus}
      onSelect={({ id }) => props.onSelect(id)}
      onCancel={props.onCancel}
      searchBarClass="h-8 flex-row items-center gap-1.5 border-b border-border/70 px-2.5"
      searchPrefix={<Icon name="search" size={12} tone="muted-foreground" />}
      searchClass="flex-1 bg-transparent text-xs text-popover-foreground placeholder:text-muted-foreground"
      listClass="max-h-52 p-1"
      groupClass="px-2 pt-1.5 pb-0.5 text-[10.5px] font-semibold text-muted-foreground"
      itemClass="group h-7 flex-row items-center rounded-[5px] px-2 transition-colors duration-100 hover:bg-accent focus:bg-accent disabled:opacity-40"
      separatorClass="my-1 h-px bg-border/60"
      renderItem={(entry) => (
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
          <If when={props.icons?.[entry.id]}>
            {(name) => <Icon name={name()} size={11} tone="muted-foreground" />}
          </If>
          <Text class="min-w-0 flex-1 truncate text-xs text-popover-foreground">
            {entry.label}
          </Text>
        </View>
      )}
      empty={
        <Text class="px-2 py-3 text-center text-[11px] text-muted-foreground">
          {props.emptyText}
        </Text>
      }
    />
  );
}

export interface CommandDialogProps {
  open: boolean;
  onClose: () => void;
  items: CommandItem[];
  placeholder: string;
  accessibilityLabel: string;
  emptyText: string;
  onSelect: (id: string) => void;
  /** Icons kept in JS: `CommandItem` drops unknown fields on the way through Rust. */
  icons?: Record<string, IconName>;
  query?: string;
  onQueryChange?: (query: string) => void;
  testID?: string;
}

/** Spotlight-style centered command / quick-open modal wrapping `nsh/base` Dialog + Command. */
export function CommandDialog(props: CommandDialogProps) {
  return (
    <BaseDialog
      open={props.open}
      animation="fade"
      accessibilityLabel={props.accessibilityLabel}
      closeOnEscape
      closeOnBackdropPress
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
      backdropClass="bg-scrim"
      class="flex-1 items-center px-6 pt-24"
      style={{ pointerEvents: "box-none" }}
    >
      <View
        testID={props.testID}
        macos={{ backdrop: { material: "popover", blending: "behindWindow", state: "active" } }}
        class="w-[560px] max-h-[440px] overflow-hidden border border-border bg-popover shadow-2xl"
        style={{
          borderRadius: 14,
          borderCurve: "continuous",
          pointerEvents: "auto",
        }}
      >
        <BaseCommand
          items={props.items}
          query={props.query}
          onQueryChange={({ query }) => props.onQueryChange?.(query)}
          placeholder={props.placeholder}
          accessibilityLabel={props.accessibilityLabel}
          autoFocus
          onSelect={({ id }) => {
            props.onSelect(id);
            props.onClose();
          }}
          onCancel={props.onClose}
          searchBarClass="h-12 flex-row items-center gap-2.5 border-b border-border/70 px-3.5"
          searchPrefix={<Icon name="search" size={16} tone="muted-foreground" />}
          searchClass="flex-1 bg-transparent text-sm text-popover-foreground placeholder:text-muted-foreground"
          listClass="max-h-[360px] p-1.5"
          groupClass="px-2.5 pt-2 pb-1 text-[11px] font-semibold text-muted-foreground"
          itemClass="group h-8 flex-row items-center justify-between rounded-[7px] px-2.5 transition-colors duration-120 hover:bg-accent focus:bg-accent disabled:opacity-40"
          separatorClass="my-1 h-px bg-border/60"
          renderItem={(entry) => (
            <View
              class="w-full flex-1 flex-row items-center justify-between gap-2"
              tooltip={entry.label ? <AppTooltip text={entry.label} /> : undefined}
            >
              <View class="min-w-0 flex-1 flex-row items-center gap-2">
                <If when={props.icons?.[entry.id]}>
                  {(name) => <Icon name={name()} size={14} tone="muted-foreground" />}
                </If>
                <Text class="min-w-0 flex-1 truncate text-[13px] text-popover-foreground">
                  {entry.label}
                </Text>
              </View>
              <If when={entry.shortcut}>
                {(shortcut) => (
                  <View class="shrink-0 rounded bg-muted px-1.5 py-0.5">
                    <Text class="font-mono text-[10px] text-muted-foreground">
                      {shortcutLabel(shortcut())}
                    </Text>
                  </View>
                )}
              </If>
            </View>
          )}
          empty={
            <View class="items-center justify-center py-8">
              <Text class="text-xs text-muted-foreground">{props.emptyText}</Text>
            </View>
          }
        />
      </View>
    </BaseDialog>
  );
}
