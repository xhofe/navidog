import { Text, View, type JSX } from "nsh";
import { Tab as BaseTab, Tabs as BaseTabs } from "nsh/base";
import { Icon, type IconName } from "./Icon";

export interface TabOption {
  id: string;
  label: string;
  icon?: IconName;
  badge?: string | number;
  disabled?: boolean;
}

export interface SegmentedTabsProps {
  value: string;
  items: TabOption[];
  onChange: (id: string) => void;
  variant?: "segmented" | "underline";
  accessibilityLabel?: string;
  /** Translucent track and a stronger selected pill, for a vibrancy surface. */
  glass?: boolean;
  class?: string;
}

/** Styled tab strip wrapping `nsh/base` Tabs & Tab (segmented or underline). */
export function Tabs(props: SegmentedTabsProps) {
  const variant = () => props.variant ?? "segmented";

  return (
    <BaseTabs
      orientation="horizontal"
      accessibilityLabel={props.accessibilityLabel}
      indicatorClass={
        variant() === "segmented"
          ? props.glass
            ? "inset-y-0.5 rounded-[6px] bg-foreground/14"
            : "inset-y-0.5 rounded-[6px] bg-card shadow-xs"
          : "bottom-0 h-[2px] bg-primary"
      }
      class={
        variant() === "segmented"
          ? `flex-row items-center gap-0.5 rounded-[8px] p-0.5 ${
              props.glass ? "bg-foreground/10" : "bg-muted/90"
            } ${props.class ?? ""}`
          : `flex-row items-center gap-1 border-b border-hairline px-2 ${props.class ?? ""}`
      }
    >
      <Each of={props.items} key={(item) => item.id}>
        {(item) => {
          const active = () => props.value === item().id;
          return (
            <BaseTab
              selected={active()}
              disabled={item().disabled}
              onPress={() => props.onChange(item().id)}
              class={
                variant() === "segmented"
                  ? `h-6 flex-row items-center gap-1.5 rounded-[6px] px-2.5 transition-colors duration-120 hover:text-foreground disabled:opacity-40 ${
                      props.glass
                        ? "selected:bg-foreground/14"
                        : "selected:bg-background selected:shadow-xs"
                    }`
                  : "h-8 flex-row items-center gap-1.5 border-b-2 border-transparent px-2.5 transition-colors duration-120 hover:text-foreground selected:border-primary disabled:opacity-40"
              }
            >
              <If when={item().icon}>
                {(icon) => (
                  <Icon
                    name={icon()}
                    size={13}
                    tone={active() ? "foreground" : "muted-foreground"}
                  />
                )}
              </If>
              <Text
                class={`text-xs ${active() ? "font-medium text-foreground" : "text-muted-foreground"}`}
              >
                {item().label}
              </Text>
              <If when={item().badge !== undefined}>
                <View class="rounded-full bg-muted px-1.5 py-0.25">
                  <Text class="text-[10px] font-medium text-muted-foreground">
                    {String(item().badge)}
                  </Text>
                </View>
              </If>
            </BaseTab>
          );
        }}
      </Each>
    </BaseTabs>
  );
}
