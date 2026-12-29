import { test } from "nsh/test";
import { assert, openMainWorkspace } from "./helpers";
import {
  applyLayoutChange,
  applyScrollEnd,
  applyScrollEvent,
  createAutoScrollState,
} from "../src/components/AutoScrollView";

test("AutoScrollView sticks to bottom on append and toggles floating jump-to-bottom button", async () => {
  // 1. Pure state machine edge-case checks
  const st = createAutoScrollState();
  // Content layout arriving before viewport layout (viewportHeight === 0) must not emit a bogus scrollTo
  let tr = applyLayoutChange(st, { contentHeight: 320 });
  assert(!tr.showButton && tr.scrollToY === null && !st.hasInitialLayout, "wait for viewportHeight > 0");

  // Initial layout with overflowing content snaps immediately without startup animation
  tr = applyLayoutChange(st, { viewportHeight: 200, contentHeight: 320 });
  assert(
    !tr.showButton && tr.scrollToY === 120 && !tr.animated && st.stickyToBottom,
    "initial overflow snaps to bottom without animation",
  );
  // Queued native onScroll(y=0) arriving before initial scrollTo settles must not show floating button
  st.programmaticScroll = true;
  st.programmaticTargetY = 120;
  tr = applyScrollEvent(st, { offsetY: 0, contentHeight: 320, viewportHeight: 200 });
  assert(!tr.showButton && tr.scrollToY === null && st.stickyToBottom, "queued y=0 never flashes button");
  tr = applyScrollEvent(st, { offsetY: 120, contentHeight: 320, viewportHeight: 200 });
  assert(!tr.showButton && !st.programmaticScroll && st.stickyToBottom, "landing at bottom clears programmaticScroll");

  // Subsequent content growth while sticky -> smoothly scrolls to 220, button stays hidden
  tr = applyLayoutChange(st, { contentHeight: 420 });
  assert(
    !tr.showButton && tr.scrollToY === 220 && tr.animated && st.stickyToBottom,
    "growing content smoothly auto-scrolls",
  );
  st.programmaticScroll = true;
  st.programmaticTargetY = 220;

  // Duplicate layout/scroll for the exact same target does not restart the animation
  tr = applyLayoutChange(st, { contentHeight: 420 });
  assert(!tr.showButton && tr.scrollToY === null, "same target skips duplicate scrollTo");
  st.programmaticScroll = false;
  st.programmaticTargetY = null;
  st.scrollOffsetY = 220;

  // Viewport resize tracks 1:1 without animation lag
  tr = applyLayoutChange(st, { viewportHeight: 180 });
  assert(
    !tr.showButton && tr.scrollToY === 240 && !tr.animated && st.stickyToBottom,
    "viewport resize snaps without animation",
  );
  tr = applyScrollEvent(st, { offsetY: 240, contentHeight: 420, viewportHeight: 180 });
  assert(!tr.showButton && st.stickyToBottom, "settled after viewport shrink");

  // Viewport grows (e.g. Redis console syntax hint hides) while content grows in the same turn:
  // must NOT issue a backward scrollTo, and native clamping of y (240 -> 220) must NOT flash the button or detach.
  tr = applyLayoutChange(st, { viewportHeight: 200 });
  assert(
    !tr.showButton && tr.scrollToY === null && st.stickyToBottom,
    "viewport growth never issues a backward scrollTo",
  );
  tr = applyLayoutChange(st, { contentHeight: 500 });
  assert(
    !tr.showButton && tr.scrollToY === 300 && tr.animated && st.stickyToBottom,
    "subsequent content growth smoothly animates to new bottom",
  );
  st.programmaticScroll = true;
  st.programmaticTargetY = 300;
  tr = applyScrollEvent(st, { offsetY: 240, contentHeight: 500, viewportHeight: 200 });
  assert(!tr.showButton && st.stickyToBottom, "queued pre-clamp y stays sticky");
  tr = applyScrollEvent(st, { offsetY: 220, contentHeight: 500, viewportHeight: 200 });
  assert(!tr.showButton && st.stickyToBottom, "layout clamp drop of 20pt does not detach or flash button");
  tr = applyScrollEvent(st, { offsetY: 300, contentHeight: 500, viewportHeight: 200 });
  assert(!tr.showButton && !st.programmaticScroll && st.stickyToBottom, "reaches bottom cleanly");

  // User scrolls up away from bottom -> detaches and shows floating button
  tr = applyScrollEvent(st, { offsetY: 140, contentHeight: 500, viewportHeight: 200 });
  assert(tr.showButton && tr.scrollToY === null && !st.stickyToBottom, "scrolling up shows button");

  // New content arrives while user is scrolled up -> does NOT yank user back to bottom
  tr = applyLayoutChange(st, { contentHeight: 620 });
  assert(tr.showButton && tr.scrollToY === null && !st.stickyToBottom, "appending while scrolled up preserves position");

  // Clicking floating button starts programmatic scroll; downward ticks keep button hidden
  st.stickyToBottom = true;
  st.programmaticScroll = true;
  st.programmaticTargetY = 420;
  tr = applyScrollEvent(st, { offsetY: 260, contentHeight: 620, viewportHeight: 200 });
  assert(!tr.showButton && tr.scrollToY === null && st.stickyToBottom, "downward programmatic scroll keeps button hidden");

  // Rapid content growth mid-animation updates target instead of detaching
  tr = applyScrollEvent(st, { offsetY: 300, contentHeight: 700, viewportHeight: 200 });
  assert(!tr.showButton && tr.scrollToY === 500 && tr.animated && st.stickyToBottom, "mid-animation growth updates target");
  st.programmaticTargetY = 500;

  // Premature onScrollEnd while sticky and still short of bottom catches up to bottom instead of detaching
  tr = applyScrollEnd(st);
  assert(!tr.showButton && tr.scrollToY === 500 && tr.animated && st.stickyToBottom, "premature scrollEnd catches up");

  // Even a subsequent downward tick without programmaticScroll stays sticky and scrolls to bottom
  tr = applyScrollEvent(st, { offsetY: 340, contentHeight: 700, viewportHeight: 200 });
  assert(!tr.showButton && tr.scrollToY === 500 && st.stickyToBottom, "downward tick while sticky never falsely detaches");

  // User scrolling up mid-animation interrupts programmatic jump
  st.programmaticScroll = true;
  st.programmaticTargetY = 500;
  tr = applyScrollEvent(st, { offsetY: 180, contentHeight: 700, viewportHeight: 200 });
  assert(tr.showButton && !st.programmaticScroll && !st.stickyToBottom, "upward interrupt re-shows button");

  // Scrolling back near bottom (within 24pt threshold) re-engages stickiness and hides button
  tr = applyScrollEvent(st, { offsetY: 485, contentHeight: 700, viewportHeight: 200 });
  assert(!tr.showButton && st.stickyToBottom, "returning within threshold re-engages sticky");

  // macOS overscroll bounce-back past bottom stays sticky
  tr = applyScrollEvent(st, { offsetY: 520, contentHeight: 700, viewportHeight: 200 });
  assert(!tr.showButton && st.stickyToBottom, "overscroll stays sticky");
  tr = applyScrollEvent(st, { offsetY: 500, contentHeight: 700, viewportHeight: 200 });
  assert(!tr.showButton && st.stickyToBottom, "bounce-back stays sticky");
  tr = applyScrollEnd(st);
  assert(!tr.showButton && st.stickyToBottom, "scroll end at bottom keeps button hidden");

  // Clearing/shrinking content while scrolled up hides button and restores sticky
  applyScrollEvent(st, { offsetY: 100, contentHeight: 700, viewportHeight: 200 });
  assert(!st.stickyToBottom, "detached before clear");
  tr = applyLayoutChange(st, { contentHeight: 80 });
  assert(!tr.showButton && st.stickyToBottom, "clearing content hides button and re-enables sticky");

  // 2. Verify AutoScrollView mounts cleanly in both AI Assistant and Query Messages tabs with button hidden at rest
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");
  await app.press("id:titlebar-new-query-btn");
  await app.waitFor("id:query-workbench");
  await app.waitFor("id:query-messages-scroll");
  assert(
    app.layout("id:query-messages-scroll-bottom-btn") === null,
    "Query messages scroll-to-bottom button should be hidden when at bottom",
  );

  await app.press("id:titlebar-right-dock-toggle");
  await app.waitFor("Details");
  await app.press("id:dock-tab-ai");
  await app.waitFor("id:ai-message-scroll");
  assert(
    app.layout("id:ai-message-scroll-bottom-btn") === null,
    "AI message scroll-to-bottom button should be hidden when at bottom",
  );
});
