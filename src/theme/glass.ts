/**
 * Liquid Glass spec constants (Duoasa/Liquid-Glass-Design-Spec `tokens.json`):
 * aurora presets and the top-lit window edge. Color/radius/height tokens that
 * components reference by class live in `theme.json`; only gradients that have
 * no token form live here.
 *
 * ponytail: aurora is a static CSS gradient standing in for the spec's Metal
 * micro-aurora shader (NSH has no shader surface for window backdrops).
 * Upgrade path: swap `auroraBackground` for a native Metal-backed view once
 * NSH exposes one; callers keep the same preset names.
 */

export type AuroraPreset = "brandBlue" | "substageIndigo" | "activeEmerald" | "warningAmber";

interface AuroraStops {
  stops: [string, string, string];
  radial: string;
}

const AURORA_PRESETS: Record<AuroraPreset, AuroraStops> = {
  brandBlue: {
    stops: ["rgb(38, 99, 235)", "rgb(56, 188, 247)", "rgb(79, 69, 230)"],
    radial: "rgba(92, 148, 250, 0.15)",
  },
  substageIndigo: {
    stops: ["rgb(66, 56, 201)", "rgb(130, 140, 247)", "rgb(110, 41, 217)"],
    radial: "rgba(92, 148, 250, 0.15)",
  },
  activeEmerald: {
    stops: ["rgb(5, 150, 105)", "rgb(51, 212, 153)", "rgb(3, 105, 161)"],
    radial: "rgba(76, 219, 144, 0.15)",
  },
  warningAmber: {
    stops: ["rgb(194, 65, 12)", "rgb(250, 145, 61)", "rgb(190, 24, 93)"],
    radial: "rgba(250, 190, 82, 0.15)",
  },
};

/** Static aurora + top radial glow as a CSS `backgroundImage` value. */
export function auroraBackground(preset: AuroraPreset): string {
  const { stops, radial } = AURORA_PRESETS[preset];
  return (
    `radial-gradient(ellipse 70% 50% at 50% 0%, ${radial}, transparent), ` +
    `linear-gradient(135deg, ${stops[0]}, ${stops[1]} 55%, ${stops[2]})`
  );
}

/** Spec `darkBorder.windowTopLitGradient`: white 0.24 → 0.08 → 0.04, top-to-bottom. */
export const TOP_LIT_GRADIENT =
  "linear-gradient(to bottom, rgba(255, 255, 255, 0.24), rgba(255, 255, 255, 0.08) 55%, rgba(255, 255, 255, 0.04))";

/** Spec concentric-corner rule: `R_inner = max(0, R_outer - inset)`. */
export function innerRadius(outer: number, inset: number): number {
  return Math.max(0, outer - inset);
}
