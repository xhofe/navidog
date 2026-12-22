import {
  createMotion,
  effect,
  platform,
  reduceMotion,
  Scroll,
  signal,
  Text,
  View,
  type Bounds,
  type JSX,
  type ScrollEvent,
  type ScrollRef,
} from "nsh";
import { Button as BaseButton, Tooltip as BaseTooltip } from "nsh/base";
import { t } from "nsh/i18n";
import { MOTION } from "../theme/motion";
import { Icon } from "./Icon";

const DEFAULT_BOTTOM_THRESHOLD = 24;
const SUBPIXEL_EPS = 1;

export interface AutoScrollState {
  viewportHeight: number;
  contentHeight: number;
  scrollOffsetY: number;
  lastScrollViewportHeight: number;
  lastScrollContentHeight: number;
  hasScrollOffset: boolean;
  userDragging: boolean;
  stickyToBottom: boolean;
  programmaticScroll: boolean;
  programmaticTargetY: number | null;
  /** Accumulated viewport growth / content shrink awaiting native offset clamping. */
  pendingLayoutDrop: number;
  hasInitialLayout: boolean;
}

export interface AutoScrollTransition {
  showButton: boolean;
  scrollToY: number | null;
  animated: boolean;
}

/** Pure scroll-state helpers kept separate from JSX so edge cases stay deterministic and unit-testable. */
export function createAutoScrollState(): AutoScrollState {
  return {
    viewportHeight: 0,
    contentHeight: 0,
    scrollOffsetY: 0,
    lastScrollViewportHeight: 0,
    lastScrollContentHeight: 0,
    hasScrollOffset: false,
    userDragging: false,
    stickyToBottom: true,
    programmaticScroll: false,
    programmaticTargetY: null,
    pendingLayoutDrop: 0,
    hasInitialLayout: false,
  };
}

function computeMaxScrollY(state: AutoScrollState): number {
  if (state.viewportHeight <= 0) return 0;
  return Math.max(0, state.contentHeight - state.viewportHeight);
}

function isAlreadyTargeting(state: AutoScrollState, targetY: number): boolean {
  return (
    state.programmaticScroll &&
    state.programmaticTargetY !== null &&
    Math.abs(state.programmaticTargetY - targetY) <= SUBPIXEL_EPS
  );
}

export function applyLayoutChange(
  state: AutoScrollState,
  next: { viewportHeight?: number; contentHeight?: number },
  threshold = DEFAULT_BOTTOM_THRESHOLD,
): AutoScrollTransition {
  const wasInitialized = state.hasInitialLayout;
  const prevViewportHeight = state.viewportHeight;
  const prevContentHeight = state.contentHeight;
  const prevMax = computeMaxScrollY(state);

  if (next.viewportHeight !== undefined) {
    if (prevViewportHeight > 0 && next.viewportHeight > prevViewportHeight + SUBPIXEL_EPS) {
      state.pendingLayoutDrop += next.viewportHeight - prevViewportHeight;
    }
    state.viewportHeight = next.viewportHeight;
  }
  if (next.contentHeight !== undefined) {
    if (prevContentHeight > 0 && next.contentHeight < prevContentHeight - SUBPIXEL_EPS) {
      state.pendingLayoutDrop += prevContentHeight - next.contentHeight;
    }
    state.contentHeight = next.contentHeight;
  }
  if (state.viewportHeight <= 0) {
    return { showButton: false, scrollToY: null, animated: false };
  }
  if (state.contentHeight > 0) {
    state.hasInitialLayout = true;
  }

  const nextMax = computeMaxScrollY(state);

  if (nextMax <= threshold) {
    state.stickyToBottom = true;
    state.programmaticScroll = false;
    state.programmaticTargetY = null;
    state.pendingLayoutDrop = 0;
    return { showButton: false, scrollToY: null, animated: false };
  }

  if (state.stickyToBottom) {
    // Only scroll forward when the bottom moved past our current offset.
    // Never issue a backward scrollTo when viewport grows or content shrinks; native clamping handles it.
    if (nextMax <= state.scrollOffsetY + SUBPIXEL_EPS || isAlreadyTargeting(state, nextMax)) {
      return { showButton: false, scrollToY: null, animated: false };
    }
    const contentGrew =
      next.contentHeight !== undefined &&
      next.contentHeight > prevContentHeight + SUBPIXEL_EPS &&
      nextMax > prevMax + SUBPIXEL_EPS;
    return {
      showButton: false,
      scrollToY: nextMax,
      animated: wasInitialized && (contentGrew || state.programmaticScroll),
    };
  }

  const dist = Math.max(0, nextMax - state.scrollOffsetY);
  if (dist <= threshold) {
    state.stickyToBottom = true;
    return { showButton: false, scrollToY: null, animated: false };
  }
  return { showButton: true, scrollToY: null, animated: false };
}

export function applyScrollEvent(
  state: AutoScrollState,
  event: { offsetY: number; contentHeight: number; viewportHeight: number },
  threshold = DEFAULT_BOTTOM_THRESHOLD,
): AutoScrollTransition {
  const wasInitialized = state.hasInitialLayout;
  const hadScrollOffset = state.hasScrollOffset;
  const prevY = state.scrollOffsetY;
  const prevScrollVh = state.lastScrollViewportHeight;
  const prevScrollCh = state.lastScrollContentHeight;

  state.scrollOffsetY = event.offsetY;
  state.lastScrollViewportHeight = event.viewportHeight;
  state.lastScrollContentHeight = event.contentHeight;
  state.hasScrollOffset = true;
  state.contentHeight = event.contentHeight;
  state.viewportHeight = event.viewportHeight;
  if (state.viewportHeight <= 0) {
    return { showButton: false, scrollToY: null, animated: false };
  }
  if (state.contentHeight > 0) {
    state.hasInitialLayout = true;
  }

  const nextMax = computeMaxScrollY(state);
  const dist = Math.max(0, nextMax - event.offsetY);

  if (nextMax <= threshold || dist <= threshold) {
    state.stickyToBottom = true;
    state.programmaticScroll = false;
    state.programmaticTargetY = null;
    state.pendingLayoutDrop = 0;
    return { showButton: false, scrollToY: null, animated: false };
  }

  const yDrop = prevY - event.offsetY;
  // Growing the viewport or shrinking the content legitimately clamps offset.y downward without user input.
  const directLayoutDrop = hadScrollOffset
    ? Math.max(0, event.viewportHeight - prevScrollVh) +
      Math.max(0, prevScrollCh - event.contentHeight)
    : 0;
  const allowedDrop = Math.max(directLayoutDrop, state.pendingLayoutDrop);

  let scrolledUp = false;
  if (hadScrollOffset && yDrop > SUBPIXEL_EPS) {
    if (state.userDragging || yDrop > allowedDrop + SUBPIXEL_EPS) {
      scrolledUp = true;
      state.pendingLayoutDrop = 0;
    } else {
      state.pendingLayoutDrop = Math.max(0, state.pendingLayoutDrop - yDrop);
    }
  } else if (hadScrollOffset && event.offsetY > prevY + SUBPIXEL_EPS) {
    // Scroll is advancing downward again; any prior layout clamp window has passed.
    state.pendingLayoutDrop = 0;
  }

  if (state.programmaticScroll) {
    // User scrolled upward mid-animation -> interrupt programmatic jump immediately.
    if (scrolledUp) {
      state.programmaticScroll = false;
      state.programmaticTargetY = null;
      state.stickyToBottom = false;
      return { showButton: true, scrollToY: null, animated: false };
    }
    // If content grew past the current animation target while gliding down, update the target.
    if (!isAlreadyTargeting(state, nextMax)) {
      return { showButton: false, scrollToY: nextMax, animated: wasInitialized };
    }
    return { showButton: false, scrollToY: null, animated: false };
  }

  if (state.stickyToBottom) {
    // Only disengage stickiness when the user genuinely scrolls upward away from the bottom.
    if (scrolledUp) {
      state.stickyToBottom = false;
      return { showButton: true, scrollToY: null, animated: false };
    }
    return { showButton: false, scrollToY: nextMax, animated: wasInitialized };
  }

  return { showButton: true, scrollToY: null, animated: false };
}

export function applyScrollEnd(
  state: AutoScrollState,
  threshold = DEFAULT_BOTTOM_THRESHOLD,
): AutoScrollTransition {
  state.userDragging = false;
  state.programmaticScroll = false;
  state.programmaticTargetY = null;
  state.pendingLayoutDrop = 0;
  if (state.viewportHeight <= 0) {
    return { showButton: false, scrollToY: null, animated: false };
  }
  const nextMax = computeMaxScrollY(state);
  const dist = Math.max(0, nextMax - state.scrollOffsetY);
  if (nextMax <= threshold || dist <= threshold) {
    state.stickyToBottom = true;
    return { showButton: false, scrollToY: null, animated: false };
  }
  // If an animation ended before reaching the latest bottom while still sticky, catch up.
  if (state.stickyToBottom) {
    return { showButton: false, scrollToY: nextMax, animated: state.hasInitialLayout };
  }
  return { showButton: true, scrollToY: null, animated: false };
}

export interface AutoScrollViewProps {
  /** Outer layout container classes (e.g. `"min-h-0 flex-1"`). */
  class?: string;
  /** Padding and layout classes applied to the inner content wrapper, keeping the scrollbar against the outer edge. */
  contentClass?: string;
  /** Points from the bottom that still count as pinned to the bottom (default 24). */
  bottomThreshold?: number;
  /** Translucent Liquid Glass treatment for floating buttons over vibrancy sidebars. */
  glass?: boolean;
  /** Changing this key resets stickiness and snaps back to the bottom (e.g. active conversation ID). */
  resetKey?: string | number | null;
  /** Test ID for the underlying `<Scroll>`; floating button uses `${testID}-bottom-btn`. */
  testID?: string;
  children?: JSX.Element;
}

function ScrollToBottomButton(props: {
  glass: boolean;
  testID: string;
  onPress: () => void;
}) {
  const isMac = platform.os === "macos";
  const motion = createMotion({
    enter: {
      keyframes: { opacity: [0, 1], translateY: [6, 0] },
      duration: MOTION.normalMs,
      easing: "easeOut",
    },
  });

  const buttonClass = () => {
    if (props.glass) {
      return isMac
        ? "size-8 items-center justify-center rounded-full border border-border/45 bg-popover/25 transition-all duration-120 hover:bg-foreground/12 active:scale-[0.96] focus-visible:border-ring"
        : "size-8 items-center justify-center rounded-full border border-border/60 bg-popover/85 shadow-md transition-all duration-120 hover:bg-accent active:scale-[0.96] focus-visible:border-ring";
    }
    return "size-8 items-center justify-center rounded-full border border-border/80 bg-popover/92 shadow-md transition-all duration-120 hover:bg-accent active:scale-[0.96] focus-visible:border-ring";
  };

  const buttonStyle = () => ({
    borderRadius: 16,
    borderCurve: "circular" as const,
    ...(props.glass
      ? isMac
        ? { glassEffect: "regular interactive" as const }
        : { backdropFilter: "blur(20px)" }
      : {}),
  });

  return (
    <View class="absolute right-4 bottom-3" style={motion.style}>
      <BaseButton
        testID={props.testID}
        accessibilityLabel={t("common.scroll_to_bottom")}
        tooltip={
          <BaseTooltip class="rounded-[7px] border border-border/80 bg-popover px-2 py-1 shadow-md">
            <Text class="text-xs text-popover-foreground">
              {t("common.scroll_to_bottom")}
            </Text>
          </BaseTooltip>
        }
        onPress={props.onPress}
        class={buttonClass()}
        style={buttonStyle()}
      >
        <Icon name="arrow-down" size={14} tone="foreground" />
      </BaseButton>
    </View>
  );
}

/**
 * Sticky-bottom vertical scroll container for streaming chats, command consoles, and live logs.
 * Smoothly follows newly appended content while pinned at the bottom, and displays a floating
 * scroll-to-bottom button whenever scrolled up with unread content below.
 */
export function AutoScrollView(props: AutoScrollViewProps) {
  const showScrollToBottom = signal(false);
  const state = createAutoScrollState();
  let scrollRef: ScrollRef | null = null;
  let lastResetKey: string | number | null | undefined = undefined;

  const threshold = () => props.bottomThreshold ?? DEFAULT_BOTTOM_THRESHOLD;
  const buttonTestID = () =>
    props.testID ? `${props.testID}-bottom-btn` : "scroll-to-bottom-btn";

  const setShowButton = (next: boolean) => {
    if (showScrollToBottom() !== next) {
      showScrollToBottom.set(next);
    }
  };

  const scrollToY = (y: number, animated: boolean) => {
    if (!scrollRef) return;
    const clampedY = Math.max(0, y);
    const shouldAnimate = animated && !reduceMotion();
    // Never overwrite state.scrollOffsetY here; only native onScroll reports the real offset.
    state.programmaticScroll = true;
    state.programmaticTargetY = clampedY;
    scrollRef.scrollTo({ y: clampedY, animated: shouldAnimate });
  };

  const applyTransition = (transition: AutoScrollTransition) => {
    setShowButton(transition.showButton);
    if (transition.scrollToY !== null) {
      scrollToY(transition.scrollToY, transition.animated);
    }
  };

  const handleScroll = (e: ScrollEvent) => {
    applyTransition(
      applyScrollEvent(
        state,
        {
          offsetY: e.offset.y,
          contentHeight: e.contentSize.height,
          viewportHeight: e.size.height,
        },
        threshold(),
      ),
    );
  };

  const handleViewportLayout = (e: { bounds: Bounds }) => {
    applyTransition(
      applyLayoutChange(state, { viewportHeight: e.bounds.size.height }, threshold()),
    );
  };

  const handleContentLayout = (e: { bounds: Bounds }) => {
    applyTransition(
      applyLayoutChange(state, { contentHeight: e.bounds.size.height }, threshold()),
    );
  };

  const handleScrollDragStart = () => {
    state.userDragging = true;
    state.programmaticScroll = false;
    state.programmaticTargetY = null;
    state.pendingLayoutDrop = 0;
  };

  const handleScrollDragEnd = () => {
    state.userDragging = false;
  };

  const handleScrollEnd = () => {
    applyTransition(applyScrollEnd(state, threshold()));
  };

  const handleJumpToBottom = () => {
    state.userDragging = false;
    state.pendingLayoutDrop = 0;
    state.stickyToBottom = true;
    setShowButton(false);
    scrollToY(computeMaxScrollY(state), true);
  };

  // Reset stickiness and snap to bottom when switching conversation/context identity.
  effect(() => {
    const next = props.resetKey;
    if (next === lastResetKey) return;
    const isInitial = lastResetKey === undefined;
    lastResetKey = next;
    if (isInitial) return;
    state.userDragging = false;
    state.stickyToBottom = true;
    state.programmaticScroll = false;
    state.programmaticTargetY = null;
    state.pendingLayoutDrop = 0;
    state.hasInitialLayout = false;
    setShowButton(false);
    const maxY = computeMaxScrollY(state);
    if (maxY > 0) {
      scrollToY(maxY, false);
    }
  });

  return (
    <View class={`relative min-h-0 min-w-0 flex-1 ${props.class ?? ""}`}>
      <Scroll
        testID={props.testID}
        ref={(node) => {
          scrollRef = node;
        }}
        class="min-h-0 min-w-0 flex-1"
        onLayout={handleViewportLayout}
        onScroll={handleScroll}
        onScrollDragStart={handleScrollDragStart}
        onScrollDragEnd={handleScrollDragEnd}
        onScrollEnd={handleScrollEnd}
      >
        <View
          class={`min-w-0 ${props.contentClass ?? ""}`}
          onLayout={handleContentLayout}
        >
          {props.children}
        </View>
      </Scroll>

      <If when={showScrollToBottom()}>
        <ScrollToBottomButton
          glass={Boolean(props.glass)}
          testID={buttonTestID()}
          onPress={handleJumpToBottom}
        />
      </If>
    </View>
  );
}
