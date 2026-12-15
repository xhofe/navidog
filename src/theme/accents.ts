import { setColorScheme, setTheme, type Theme } from "nsh";
import baseTheme from "./theme.json";

export type AppearanceMode = "system" | "light" | "dark";
export type AccentPreset = "blue" | "indigo" | "graphite" | "emerald";

interface AccentPalette {
  light: {
    primary: string;
    primaryForeground: string;
    ring: string;
    selection: string;
    selectionBorder: string;
  };
  dark: {
    primary: string;
    primaryForeground: string;
    ring: string;
    selection: string;
    selectionBorder: string;
  };
  swatch: string;
}

export const ACCENT_PRESETS: Record<AccentPreset, AccentPalette> = {
  blue: {
    light: {
      primary: "#007AFF",
      primaryForeground: "#FFFFFF",
      ring: "rgba(0, 122, 255, 0.35)",
      selection: "#D9EBFF",
      selectionBorder: "#007AFF",
    },
    dark: {
      primary: "#5C94FA",
      primaryForeground: "#FFFFFF",
      ring: "rgba(92, 148, 250, 0.45)",
      selection: "#1C3B63",
      selectionBorder: "#5C94FA",
    },
    swatch: "#5C94FA",
  },
  indigo: {
    light: {
      primary: "#5856D6",
      primaryForeground: "#FFFFFF",
      ring: "rgba(88, 86, 214, 0.35)",
      selection: "#E4E3FA",
      selectionBorder: "#5856D6",
    },
    dark: {
      primary: "#AD8FFF",
      primaryForeground: "#241243",
      ring: "rgba(173, 143, 255, 0.45)",
      selection: "#32265E",
      selectionBorder: "#AD8FFF",
    },
    swatch: "#AD8FFF",
  },
  graphite: {
    light: {
      primary: "#1C1C1E",
      primaryForeground: "#FFFFFF",
      ring: "rgba(28, 28, 30, 0.3)",
      selection: "#E5E5EA",
      selectionBorder: "#636366",
    },
    dark: {
      primary: "#E6E6E9",
      primaryForeground: "#171719",
      ring: "rgba(230, 230, 233, 0.35)",
      selection: "#343438",
      selectionBorder: "#8E8E93",
    },
    swatch: "#636366",
  },
  emerald: {
    light: {
      primary: "#138A5A",
      primaryForeground: "#FFFFFF",
      ring: "rgba(19, 138, 90, 0.35)",
      selection: "#D5F5E7",
      selectionBorder: "#138A5A",
    },
    dark: {
      primary: "#4CDB90",
      primaryForeground: "#0B2915",
      ring: "rgba(76, 219, 144, 0.4)",
      selection: "#133A25",
      selectionBorder: "#4CDB90",
    },
    swatch: "#4CDB90",
  },
};

/**
 * Reduced-transparency fallbacks (spec state 3): glass-tint and surface
 * tokens become solid fills so tint classes need no per-component branching.
 */
const SOLID_GLASS_LIGHT = {
  "glass-tint": "#ECECF0",
  "glass-tint-hover": "#E2E2E8",
  "glass-tint-active": "#D8D8E0",
  "glass-tint-disabled": "#F0F0F4",
  "inset-card": "#E8E8EC",
  "status-pill": "#E8E8EC",
  "segment-track": "#E0E0E6",
  "input-field": "#FFFFFF",
} as const;

const SOLID_GLASS_DARK = {
  "glass-tint": "#2C2C30",
  "glass-tint-hover": "#38383E",
  "glass-tint-active": "#44444C",
  "glass-tint-disabled": "#26262A",
  "inset-card": "rgba(0, 0, 0, 0.40)",
  "status-pill": "#1A1A1C",
  "segment-track": "#222226",
  "input-field": "#101012",
} as const;

export function buildThemeForAccent(accent: AccentPreset, solidGlass = false): Theme {
  const palette = ACCENT_PRESETS[accent];
  return {
    cssVars: {
      theme: { ...baseTheme.cssVars.theme },
      light: {
        ...baseTheme.cssVars.light,
        ...(solidGlass ? SOLID_GLASS_LIGHT : {}),
        primary: palette.light.primary,
        "primary-foreground": palette.light.primaryForeground,
        ring: palette.light.ring,
        "sidebar-primary": palette.light.primary,
        "sidebar-primary-foreground": palette.light.primaryForeground,
        "sidebar-ring": palette.light.ring,
        selection: palette.light.selection,
        "selection-border": palette.light.selectionBorder,
      },
      dark: {
        ...baseTheme.cssVars.dark,
        ...(solidGlass ? SOLID_GLASS_DARK : {}),
        primary: palette.dark.primary,
        "primary-foreground": palette.dark.primaryForeground,
        ring: palette.dark.ring,
        "sidebar-primary": palette.dark.primary,
        "sidebar-primary-foreground": palette.dark.primaryForeground,
        "sidebar-ring": palette.dark.ring,
        selection: palette.dark.selection,
        "selection-border": palette.dark.selectionBorder,
      },
    },
  };
}

export function applyAppearanceAndAccent(
  appearance: AppearanceMode,
  accent: AccentPreset,
  solidGlass = false,
): void {
  setColorScheme(appearance);
  setTheme(buildThemeForAccent(accent, solidGlass));
}
