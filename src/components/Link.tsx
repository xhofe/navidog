import { split } from "nsh";
import { Link as BaseLink, type LinkProps as BaseLinkProps } from "nsh/base";

export interface AppLinkProps extends BaseLinkProps {}

/** Styled external/resource link wrapping `nsh/base` Link. */
export function Link(props: AppLinkProps) {
  const [own, rest] = split(props, ["class"]);
  return (
    <BaseLink
      {...rest}
      class={`text-primary underline hover:opacity-80 focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-ring ${own.class ?? ""}`}
    />
  );
}
