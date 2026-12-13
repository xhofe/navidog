import { LayoutAnimation, reduceMotion } from "nsh";

/**
 * Motion tokens converged from the Liquid Glass Design Spec (Duoasa/Liquid-Glass-Design-Spec):
 * hover/press differ per control kind, disclosures use the shared cubic-bezier curve.
 * Durations are milliseconds; matching Tailwind-style classes are `duration-140` etc.
 */
export const MOTION = {
  /** Standard button hover wash (`easeOut`), paired with `hover:scale-[1.01]`. */
  hoverMs: 140,
  /** Standard button press, paired with `active:scale-[0.985]`. */
  pressMs: 90,
  /** Circular icon button hover, paired with `hover:scale-[1.04]`. */
  iconHoverMs: 120,
  /** Circular icon button press, paired with `active:scale-[0.96]`. */
  iconPressMs: 80,
  /** Disclosure (chevron rotation, panel collapse) on `cubic-bezier(0.22, 1, 0.36, 1)`. */
  disclosureMs: 240,
  /** Stage/page transitions on the same curve. */
  stageMs: 380,
} as const;

/** Triggers a native layout animation for panel/disclosure toggles while honoring reduced motion. */
export function animatePanelLayout(): void {
  if (reduceMotion()) return;
  LayoutAnimation.configureNext({ duration: MOTION.disclosureMs });
}