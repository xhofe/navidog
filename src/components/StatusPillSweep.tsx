import {
  Animated,
  cleanup,
  colorScheme,
  createAnimatedValue,
  Easing,
  effect,
  reduceMotion,
  signal,
  token,
  View,
} from "nsh";

export const SWEEP_CYCLE_MS = 1150;
export const MIN_SWEEP_MS = 850;
const FADE_IN_MS = 140;
const FADE_OUT_MS = 240;
const DEFAULT_PILL_WIDTH = 360;

export interface StatusPillSweepProps {
  active: boolean;
  tintHex?: string | null;
  radius?: number;
  testID?: string;
}

type RgbTuple = [number, number, number];

function parseHexRgb(hex: string | null | undefined): RgbTuple {
  if (!hex) return [0, 122, 255];
  const cleaned = hex.trim().replace(/^#/, "");
  if (cleaned.length === 3) {
    const red = Number.parseInt(cleaned[0] + cleaned[0], 16);
    const green = Number.parseInt(cleaned[1] + cleaned[1], 16);
    const blue = Number.parseInt(cleaned[2] + cleaned[2], 16);
    if (!Number.isNaN(red) && !Number.isNaN(green) && !Number.isNaN(blue)) {
      return [red, green, blue];
    }
  }
  if (cleaned.length >= 6) {
    const red = Number.parseInt(cleaned.slice(0, 2), 16);
    const green = Number.parseInt(cleaned.slice(2, 4), 16);
    const blue = Number.parseInt(cleaned.slice(4, 6), 16);
    if (!Number.isNaN(red) && !Number.isNaN(green) && !Number.isNaN(blue)) {
      return [red, green, blue];
    }
  }
  return [0, 122, 255];
}

function rgba(rgb: RgbTuple, alpha: number): string {
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

interface SweepPalette {
  washBg: string;
  topEdgeGlint: string;
  primaryBeam: string;
  trailingGlint: string;
  railTrack: string;
  cometBeam: string;
  reducedFill: string;
  reducedRail: string;
}

function buildSweepPalette(rgb: RgbTuple, isDark: boolean): SweepPalette {
  const clearTint = rgba(rgb, 0);
  return {
    washBg: rgba(rgb, isDark ? 0.08 : 0.05),
    topEdgeGlint: `linear-gradient(90deg, rgba(255, 255, 255, 0) 0%, rgba(255, 255, 255, ${isDark ? 0.35 : 0.65}) 50%, rgba(255, 255, 255, 0) 100%)`,
    primaryBeam: `linear-gradient(90deg, ${clearTint} 0%, ${rgba(rgb, isDark ? 0.14 : 0.1)} 25%, ${rgba(rgb, isDark ? 0.34 : 0.24)} 52%, ${rgba(rgb, isDark ? 0.16 : 0.11)} 78%, ${clearTint} 100%)`,
    trailingGlint: `linear-gradient(90deg, rgba(255, 255, 255, 0) 0%, rgba(255, 255, 255, ${isDark ? 0.16 : 0.36}) 46%, rgba(255, 255, 255, ${isDark ? 0.24 : 0.52}) 56%, rgba(255, 255, 255, 0) 100%)`,
    railTrack: rgba(rgb, isDark ? 0.18 : 0.13),
    cometBeam: `linear-gradient(90deg, ${clearTint} 0%, ${rgba(rgb, isDark ? 0.28 : 0.22)} 24%, ${rgba(rgb, isDark ? 0.88 : 0.82)} 74%, rgba(255, 255, 255, ${isDark ? 0.95 : 0.92}) 88%, ${rgba(rgb, 0.95)} 94%, ${clearTint} 100%)`,
    reducedFill: `linear-gradient(90deg, ${rgba(rgb, isDark ? 0.1 : 0.07)} 0%, ${rgba(rgb, isDark ? 0.24 : 0.18)} 50%, ${rgba(rgb, isDark ? 0.1 : 0.07)} 100%)`,
    reducedRail: rgba(rgb, isDark ? 0.85 : 0.78),
  };
}

export function StatusPillSweep(props: StatusPillSweepProps) {
  const pillWidth = signal(DEFAULT_PILL_WIDTH);
  const visible = signal(false);
  const opacity = createAnimatedValue(0);
  const progress = createAnimatedValue(0);

  let sweepLoop: ReturnType<typeof Animated.loop> | null = null;
  let fadeAnim: ReturnType<typeof Animated.timing> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let activeSince: number | null = null;
  let wasActive = false;
  let mounted = true;

  const clearSettleTimer = () => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  const stopFade = () => {
    if (fadeAnim) {
      fadeAnim.stop();
      fadeAnim = null;
    }
  };

  const stopLoop = () => {
    if (sweepLoop) {
      sweepLoop.stop();
      sweepLoop = null;
    }
  };

  const startLoop = () => {
    if (sweepLoop || reduceMotion()) return;
    progress.set(0);
    sweepLoop = Animated.loop(
      Animated.timing(progress, {
        toValue: 1,
        duration: SWEEP_CYCLE_MS,
        easing: Easing.bezier(0.38, 0, 0.22, 1),
      }),
      { resetBeforeIteration: true },
    );
    sweepLoop.start();
  };

  const beginFadeOut = () => {
    clearSettleTimer();
    stopFade();
    const anim = Animated.timing(opacity, {
      toValue: 0,
      duration: FADE_OUT_MS,
      easing: Easing.out(Easing.quad),
    });
    fadeAnim = anim;
    anim.start(({ finished }) => {
      if (fadeAnim === anim) fadeAnim = null;
      if (!mounted || !finished || props.active) return;
      stopLoop();
      progress.set(0);
      activeSince = null;
      visible.set(false);
    });
  };

  effect(() => {
    const busy = props.active;
    const reduced = reduceMotion();

    if (busy) {
      clearSettleTimer();
      stopFade();
      if (!wasActive) {
        activeSince = Date.now();
      }
      visible.set(true);
      const anim = Animated.timing(opacity, {
        toValue: 1,
        duration: FADE_IN_MS,
        easing: Easing.out(Easing.cubic),
      });
      fadeAnim = anim;
      anim.start(({ finished }) => {
        if (fadeAnim === anim && finished) fadeAnim = null;
      });
      if (reduced) {
        stopLoop();
        progress.set(0);
      } else {
        startLoop();
      }
    } else if (wasActive) {
      const elapsed = activeSince !== null ? Date.now() - activeSince : MIN_SWEEP_MS;
      const remaining = Math.max(0, MIN_SWEEP_MS - elapsed);
      if (remaining > 0 && !reduced) {
        clearSettleTimer();
        settleTimer = setTimeout(() => {
          settleTimer = null;
          if (mounted && !props.active) beginFadeOut();
        }, remaining);
      } else {
        beginFadeOut();
      }
    } else if (reduced && sweepLoop) {
      stopLoop();
      progress.set(0);
    }

    wasActive = busy;
  });

  cleanup(() => {
    mounted = false;
    clearSettleTimer();
    stopFade();
    stopLoop();
  });

  const palette = (): SweepPalette => {
    const rgb = parseHexRgb(props.tintHex || token("primary"));
    return buildSweepPalette(rgb, colorScheme() === "dark");
  };

  const radius = () => props.radius ?? 15;
  const primaryWidth = () => Math.max(150, Math.round(pillWidth() * 0.52));
  const glintWidth = () => Math.max(76, Math.round(pillWidth() * 0.24));
  const cometWidth = () => Math.max(112, Math.round(pillWidth() * 0.38));

  const primaryX = () =>
    progress.interpolate({
      inputRange: [0, 1],
      outputRange: [-primaryWidth() - 16, pillWidth() + 24],
    });

  const glintX = () =>
    progress.interpolate({
      inputRange: [0, 1],
      outputRange: [-glintWidth() - 24, pillWidth() + 36],
    });

  const cometX = () =>
    progress.interpolate({
      inputRange: [0, 1],
      outputRange: [-cometWidth() - 12, pillWidth() + 16],
    });

  return (
    <View
      onLayout={({ bounds }) => {
        const measuredWidth = bounds.size.width;
        if (measuredWidth > 0 && Math.abs(measuredWidth - pillWidth()) >= 2) {
          pillWidth.set(measuredWidth);
        }
      }}
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        overflow: "hidden",
        borderRadius: radius(),
        borderCurve: "continuous",
        pointerEvents: "none",
      }}
    >
      <If when={visible()}>
        <View
          testID={props.testID}
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            opacity,
            backgroundColor: palette().washBg,
            pointerEvents: "none",
          }}
        >
          <If
            when={!reduceMotion()}
            else={
              <View
                style={{
                  position: "absolute",
                  top: 0,
                  right: 0,
                  bottom: 0,
                  left: 0,
                  backgroundImage: palette().reducedFill,
                }}
              >
                <View
                  style={{
                    position: "absolute",
                    right: 0,
                    bottom: 0,
                    left: 0,
                    height: 2,
                    backgroundColor: palette().reducedRail,
                  }}
                />
              </View>
            }
          >
            <View
              style={{
                position: "absolute",
                top: 0,
                bottom: 0,
                left: 0,
                width: primaryWidth(),
                backgroundImage: palette().primaryBeam,
                transform: [{ translateX: primaryX() }],
              }}
            />

            <View
              style={{
                position: "absolute",
                top: 0,
                bottom: 0,
                left: 0,
                width: glintWidth(),
                backgroundImage: palette().trailingGlint,
                transform: [{ translateX: glintX() }, { skewX: "-22deg" }],
              }}
            />

            <View
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                height: 1,
                width: glintWidth(),
                backgroundImage: palette().topEdgeGlint,
                transform: [{ translateX: glintX() }],
              }}
            />

            <View
              style={{
                position: "absolute",
                right: 0,
                bottom: 0,
                left: 0,
                height: 2,
                backgroundColor: palette().railTrack,
              }}
            />

            <View
              style={{
                position: "absolute",
                bottom: 0,
                left: 0,
                height: 2,
                width: cometWidth(),
                backgroundImage: palette().cometBeam,
                transform: [{ translateX: cometX() }],
              }}
            />
          </If>
        </View>
      </If>
    </View>
  );
}
