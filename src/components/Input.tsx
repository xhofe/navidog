import { signal, split, Text, View, type InputRef, type ViewRef } from "nsh";
import { Input as BaseInput, type InputProps as BaseInputProps } from "nsh/base";
import { CopyErrorButton } from "./Badge";
import { Icon } from "./Icon";
import { IconButton } from "./Button";

export interface TextInputProps extends Omit<BaseInputProps, "onChange"> {
  value: string;
  onChange: (value: string) => void;
  invalid?: boolean;
  monospace?: boolean;
  size?: "xs" | "sm" | "md";
  /** Translucent spec `input-field` fill for a field sitting on vibrancy instead of an opaque card. */
  glass?: boolean;
}

/** Spec field heights: xs 20 / sm 28 (compact) / md 44 (standard code-style field). */
const INPUT_SIZE_CLASSES = {
  xs: "h-5 px-2 text-[11px]",
  sm: "h-7 px-2.5 text-xs",
  md: "h-11 px-3.5 text-sm",
} as const;

/** Styled single-line or multiline text input wrapping `nsh/base` Input. */
export function TextInput(props: TextInputProps) {
  const [own, rest] = split(props, ["value", "onChange", "invalid", "monospace", "size", "glass", "class"]);
  const size = () => own.size ?? "sm";
  const radiusClass = () => (size() === "md" || rest.multiline ? "rounded-[12px]" : "rounded-[10px]");

  return (
    <BaseInput
      {...rest}
      value={own.value}
      onChange={({ value }) => own.onChange(value)}
      accessibilityState={{ invalid: !!own.invalid }}
      class={`${radiusClass()} border text-foreground placeholder:text-muted-foreground transition-colors duration-140 ${
        own.glass ? "border-border/50 bg-input-field" : "border-border bg-card"
      } ${
        rest.multiline ? "min-h-20 p-2 text-xs" : INPUT_SIZE_CLASSES[size()]
      } ${own.monospace ? "font-mono" : ""} ${
        own.invalid
          ? "border-destructive"
          : own.glass
            ? "focus-visible:border-glass-focus-ring"
            : "focus-visible:border-primary"
      } ${own.class ?? ""}`}
      style={{ borderCurve: "continuous" }}
    />
  );
}

export interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  accessibilityLabel?: string;
  onSubmit?: () => void;
  ref?: (node: InputRef) => void;
  /** Translucent spec `input-field` fill for a field sitting on vibrancy instead of an opaque card. */
  glass?: boolean;
  class?: string;
}

/** Compact macOS-style search field with leading search icon and clear affordance. */
export function SearchInput(props: SearchInputProps) {
  return (
    <View
      class={`h-7 flex-row items-center gap-1.5 rounded-[10px] border px-2 ${
        props.glass
          ? "border-border/50 bg-input-field focus-within:border-glass-focus-ring"
          : "border-border/80 bg-card focus-within:border-primary"
      } ${props.class ?? ""}`}
      style={{ borderCurve: "continuous" }}
    >
      <Icon name="search" size={13} tone="muted-foreground" />
      <BaseInput
        ref={props.ref}
        value={props.value}
        placeholder={props.placeholder}
        accessibilityLabel={props.accessibilityLabel ?? props.placeholder ?? "Search"}
        onChange={({ value }) => props.onChange(value)}
        onSubmit={() => props.onSubmit?.()}
        class="flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground"
      />
      <If when={props.value.length > 0}>
        <IconButton
          icon="x"
          size="xs"
          accessibilityLabel="Clear search"
          onPress={() => props.onChange("")}
        />
      </If>
    </View>
  );
}

export interface FieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  help?: string;
  error?: string | null;
  masked?: boolean;
  multiline?: boolean;
  monospace?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
  submitBehavior?: BaseInputProps["submitBehavior"];
  onSubmit?: () => void;
  ref?: (input: InputRef) => void;
  testID?: string;
  class?: string;
}

/** Labeled form field with wired accessibility label and error/help description. */
export function Field(props: FieldProps) {
  const hintRef = signal<ViewRef>();
  const message = () => props.error ?? props.help;

  return (
    <View class={`gap-1 ${props.class ?? ""}`}>
      <Text class="text-xs font-medium text-foreground">{props.label}</Text>
      <TextInput
        ref={props.ref}
        testID={props.testID}
        value={props.value}
        onChange={props.onChange}
        placeholder={props.placeholder}
        masked={props.masked}
        multiline={props.multiline}
        monospace={props.monospace}
        disabled={props.disabled}
        autoFocus={props.autoFocus}
        submitBehavior={props.submitBehavior}
        invalid={!!props.error}
        accessibilityLabel={props.label}
        accessibilityDescribedBy={message() ? hintRef() ?? null : null}
        onSubmit={props.onSubmit}
      />
      <If when={message()}>
        {(msg) => (
          <View class="flex-row items-start justify-between gap-1.5">
            <Text
              ref={hintRef}
              class={`flex-1 text-xs ${props.error ? "text-destructive" : "text-muted-foreground"}`}
            >
              {msg()}
            </Text>
            <If when={Boolean(props.error)}>
              <CopyErrorButton text={msg()} />
            </If>
          </View>
        )}
      </If>
    </View>
  );
}
