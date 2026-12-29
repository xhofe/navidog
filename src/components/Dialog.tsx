import { Text, View, type JSX } from "nsh";
import { Dialog as BaseDialog } from "nsh/base";
import { Button, IconButton } from "./Button";

export interface ModalDialogProps {
  open: boolean;
  onClose: () => void;
  onOpen?: () => void;
  title: string;
  description?: string;
  size?: "sm" | "md" | "lg" | "xl";
  footer?: JSX.Element;
  children?: JSX.Element;
  testID?: string;
}

const DIALOG_WIDTHS = {
  sm: "w-[400px]",
  md: "w-[540px]",
  lg: "w-[700px]",
  xl: "w-[840px]",
} as const;

/** Centered macOS modal dialog wrapping `nsh/base` Dialog. */
export function ModalDialog(props: ModalDialogProps) {
  const size = () => props.size ?? "md";
  const hasFooter = "footer" in props;

  return (
    <BaseDialog
      open={props.open}
      animation="fade"
      accessibilityLabel={props.title}
      accessibilityDescription={props.description}
      closeOnEscape
      closeOnBackdropPress
      onOpen={props.onOpen}
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
      backdropClass="bg-scrim"
      class="flex-1 items-center justify-center p-6"
      style={{ pointerEvents: "box-none" }}
    >
      <View
        testID={props.testID}
        class={`${DIALOG_WIDTHS[size()]} max-h-[85%] overflow-hidden border border-border/80 bg-popover shadow-2xl`}
        style={{
          borderRadius: 14,
          borderCurve: "continuous",
          pointerEvents: "auto",
        }}
      >
        <View class="relative flex-row items-center justify-center px-5 pt-4 pb-2.5">
          <View class="items-center gap-0.5 px-6">
            <Text class="text-center text-[13.5px] font-semibold text-card-foreground">
              {props.title}
            </Text>
            <If when={props.description}>
              {(desc) => (
                <Text class="text-center text-xs text-muted-foreground">{desc()}</Text>
              )}
            </If>
          </View>
          {!hasFooter && (
            <View class="absolute right-3 top-3">
              <IconButton
                icon="x"
                size="xs"
                accessibilityLabel="Close dialog"
                onPress={props.onClose}
              />
            </View>
          )}
        </View>

        <View class="flex-1 px-5 py-1.5">{props.children}</View>

        {hasFooter && (
          <View class="flex-row items-center justify-end gap-2 px-5 pt-3 pb-4">
            {props.footer}
          </View>
        )}
      </View>
    </BaseDialog>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel: string;
  destructive?: boolean;
  busy?: boolean;
  testID?: string;
}

/** Confirmation alert dialog for destructive or guarded actions. */
export function ConfirmDialog(props: ConfirmDialogProps) {
  return (
    <ModalDialog
      open={props.open}
      onClose={props.onClose}
      title={props.title}
      testID={props.testID}
      size="sm"
      footer={
        <View class="flex-row items-center gap-2">
          <Button variant="soft" label={props.cancelLabel} onPress={props.onClose} />
          <Button
            variant={props.destructive ? "danger" : "primary"}
            label={props.confirmLabel}
            disabled={props.busy}
            busy={props.busy}
            onPress={props.onConfirm}
          />
        </View>
      }
    >
      <Text class="text-[13px] leading-5 text-card-foreground">{props.body}</Text>
    </ModalDialog>
  );
}
