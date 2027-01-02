import { Image, Text, View, effect, type ImageAsset, type JSX, type ViewRef } from "nsh";
import { Radio, RadioGroup } from "nsh/base";
import { Icon } from "./Icon";

/** Inset single-choice list with a fixed lane for the selection mark. */
export function ChoiceList(props: { label: string; children: JSX.Element }) {
  return (
    <RadioGroup
      axis="vertical"
      accessibilityLabel={props.label}
      class="grow gap-1 rounded-(--radius-card) border border-hairline bg-card p-1.5"
      style={{ borderCurve: "continuous" }}
    >
      {props.children}
    </RadioGroup>
  );
}

export function ChoiceRow(props: {
  image: ImageAsset;
  label: string;
  description: string;
  checked: boolean;
  onSelect: () => void;
  onConfirm: () => void;
}) {
  // On macOS a click need not move keyboard focus. Wait for the group to
  // make the new selection its Tab stop before continuing with the arrows.
  let row: ViewRef | undefined;
  effect(() => {
    if (props.checked) queueMicrotask(() => row?.focus());
  });

  // A checked Radio doesn't emit onChange again. Count only primary pointer
  // releases here, so navigating or pressing Space never counts as a double-click.
  let lastRelease: number | undefined;
  return (
    <Radio
      ref={(node) => {
        row = node;
      }}
      accessibilityLabel={props.label}
      accessibilityDescription={props.description}
      checked={props.checked}
      onChange={props.onSelect}
      onMouseLeave={() => {
        lastRelease = undefined;
      }}
      onMouseUp={({ button }) => {
        if (button !== "left") return;
        const now = Date.now();
        if (props.checked && lastRelease !== undefined && now - lastRelease < 400) {
          props.onConfirm();
        }
        lastRelease = now;
      }}
      class={`min-h-12 grow flex-row items-center gap-3 rounded-lg px-3 py-1 transition-colors duration-120 ease-out motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring ${
        props.checked
          ? "bg-primary/10 hover:bg-primary/15 active:bg-primary/20"
          : "hover:bg-accent active:bg-foreground/10"
      }`}
      style={{ borderCurve: "continuous" }}
    >
      <View
        accessibilityElementsHidden
        class="size-10 shrink-0 items-center justify-center rounded-lg bg-logo-surface"
        style={{ borderCurve: "continuous" }}
      >
        <Image src={props.image} class="size-8" style={{ objectFit: "contain" }} />
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-sm font-semibold text-foreground">{props.label}</Text>
        <Text class="text-xs text-muted-foreground">{props.description}</Text>
      </View>
      <View
        accessibilityElementsHidden
        class={`size-5 shrink-0 items-center justify-center rounded-full border transition-colors duration-120 ease-out motion-reduce:transition-none ${
          props.checked ? "border-primary bg-primary" : "border-foreground/25"
        }`}
      >
        <View
          class={`transition-opacity duration-120 ease-out motion-reduce:transition-none ${
            props.checked ? "opacity-100" : "opacity-0"
          }`}
        >
          <Icon name="check" size={13} strokeWidth={2.5} tone="primary-foreground" />
        </View>
      </View>
    </Radio>
  );
}
