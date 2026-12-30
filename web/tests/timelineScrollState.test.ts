import assert from "node:assert/strict";
import test from "node:test";
import {
  ANCHOR_SETTLE_MS,
  BOTTOM_PIN_THRESHOLD,
  JUMP_BTN_THRESHOLD,
  SMOOTH_TO_BOTTOM_MS,
  createInitialScrollMachine,
  hasTailMessageAppended,
  recordProgrammaticScroll,
  resolveResizeAction,
  resolveRestoredScrollOutcome,
  resolveTailAppendAction,
  transitionAnchor,
  transitionFree,
  transitionOnScroll,
  transitionPinBottom,
  transitionUserIntent,
} from "../src/lib/timelineScrollState.ts";
import {
  findActiveTurnIndex,
  sliceVisibleRailTicks,
} from "../src/lib/chatTurnIndex.ts";
import {
  applyTimelineAnchor,
  captureTimelineSnapshot,
  writeProgrammaticScrollTop,
} from "../src/components/chat/chatTimelineScrollHelpers.ts";

test("initial state starts pinned-bottom, follows streaming resizes & tail appends, and releases immediately on upward scroll", () => {
  let machine = createInitialScrollMachine();
  assert.deepEqual(machine.state, { mode: "pinned-bottom" });

  // ResizeObserver while pinned-bottom triggers instant pin-bottom.
  const resized = resolveResizeAction(machine, "t1", 1000);
  assert.deepEqual(resized.action, { kind: "pin-bottom" });

  // Tail append while pinned-bottom triggers instant pin-bottom.
  assert.equal(resolveTailAppendAction(machine, "public"), "pin-bottom");

  // Even a small upward scroll (20px < BOTTOM_PIN_THRESHOLD) immediately releases pinned-bottom to free.
  const smallUp = transitionOnScroll(machine, {
    scrollTop: 980,
    distanceFromBottom: 20,
    now: 1050,
    prevScrollTop: 1000,
  });
  assert.equal(smallUp.ignored, false);
  assert.deepEqual(smallUp.machine.state, { mode: "free" });
  assert.deepEqual(resolveResizeAction(smallUp.machine, "t1", 1060).action, { kind: "none" });

  // User scrolls further upward past jump button threshold -> stays free and shows jump button.
  const scrolledUp = transitionOnScroll(smallUp.machine, {
    scrollTop: 500,
    distanceFromBottom: JUMP_BTN_THRESHOLD + 40,
    now: 1100,
    prevScrollTop: 980,
  });
  machine = scrolledUp.machine;
  assert.equal(scrolledUp.ignored, false);
  assert.equal(scrolledUp.showJumpToBottom, true);
  assert.equal(scrolledUp.clearUnreadBelow, false);
  assert.equal(scrolledUp.shouldPersistSnapshot, true);
  assert.deepEqual(machine.state, { mode: "free" });

  // Once free, ResizeObserver never fights user scroll; public tail appends mark unread while DMs stay quiet.
  assert.deepEqual(resolveResizeAction(machine, "t1", 1200).action, { kind: "none" });
  assert.equal(resolveTailAppendAction(machine, "public"), "mark-unread");
  assert.equal(resolveTailAppendAction(machine, "dm"), "none");
});

test("programmatic scrollTop writes are absorbed once without misclassifying as user scroll, while diverged scrollTop is honored", () => {
  // Start in anchored state and perform a programmatic anchor alignment to scrollTop=420.
  let machine = transitionAnchor(createInitialScrollMachine(), {
    topicId: "t1",
    anchorId: "m-10",
    anchorOffset: 24,
    settleUntil: 2000,
  });
  machine = recordProgrammaticScroll(machine, 420);

  // Async scroll echo at 420 (within 2px tolerance) is ignored and keeps anchored state intact.
  const echo = transitionOnScroll(machine, {
    scrollTop: 421,
    distanceFromBottom: 600,
    now: 1200,
  });
  assert.equal(echo.ignored, true);
  assert.equal(echo.shouldPersistSnapshot, false);
  assert.equal(echo.machine.state.mode, "anchored");
  assert.equal(echo.machine.programmaticScrollTop, null);

  // A subsequent real scroll event is NOT ignored now that the echo was consumed.
  const realScroll = transitionOnScroll(echo.machine, {
    scrollTop: 380,
    distanceFromBottom: 640,
    now: 1250,
    prevScrollTop: 421,
  });
  assert.equal(realScroll.ignored, false);
  assert.deepEqual(realScroll.machine.state, { mode: "free" });

  // If scrollTop already diverged from expected programmatic value (e.g. momentum wheel), do NOT swallow it.
  const armed = recordProgrammaticScroll(createInitialScrollMachine(), 1000);
  const diverged = transitionOnScroll(armed, {
    scrollTop: 720,
    distanceFromBottom: 280,
    now: 1300,
    prevScrollTop: 1000,
  });
  assert.equal(diverged.ignored, false);
  assert.deepEqual(diverged.machine.state, { mode: "free" });
  assert.equal(diverged.machine.programmaticScrollTop, null);
});

test("writeProgrammaticScrollTop only arms guard when DOM scrollTop actually changes", () => {
  let currentTop = 200;
  const mockEl = {
    get scrollTop() {
      return currentTop;
    },
    set scrollTop(v: number) {
      currentTop = Math.max(0, Math.min(500, v));
    },
  } as unknown as HTMLElement;

  // No-op write returns null so no phantom programmatic guard is armed.
  assert.equal(writeProgrammaticScrollTop(mockEl, 200), null);
  assert.equal(recordProgrammaticScroll(createInitialScrollMachine(), null).programmaticScrollTop, null);

  // Clamped real write returns the effective clamped scrollTop.
  assert.equal(writeProgrammaticScrollTop(mockEl, 999), 500);
  assert.equal(currentTop, 500);
});

test("history prepend preserves free scroll state and absorbs compensation scroll event", () => {
  let machine = transitionFree(createInitialScrollMachine());
  // User is scrolled up at scrollTop=100; prepending adds 600px -> compensation writes scrollTop=700.
  machine = recordProgrammaticScroll(machine, 700);
  const echo = transitionOnScroll(machine, {
    scrollTop: 700,
    distanceFromBottom: 900,
    now: 1500,
  });
  assert.equal(echo.ignored, true);
  assert.deepEqual(echo.machine.state, { mode: "free" });
  assert.equal(echo.machine.programmaticScrollTop, null);
});

test("topic switch restore enters pinned-bottom, anchored, or free accurately and settles anchor drift", () => {
  // 1. No saved snapshot or atBottom snapshot -> pinned-bottom.
  const fresh = resolveRestoredScrollOutcome({
    topicId: "t1",
    saved: null,
    anchored: false,
    appliedScrollTop: 1200,
    distanceFromBottom: 0,
    now: 1000,
  });
  assert.deepEqual(fresh.machine.state, { mode: "pinned-bottom" });
  assert.equal(fresh.showJumpToBottom, false);
  assert.equal(fresh.machine.programmaticScrollTop, 1200);

  // 2. Saved anchor away from bottom -> anchored with settleUntil window.
  const anchored = resolveRestoredScrollOutcome({
    topicId: "t1",
    saved: { atBottom: false, scrollTop: 320, anchorId: "m-5", anchorOffset: 16, updatedAt: 900 },
    anchored: true,
    appliedScrollTop: 340,
    distanceFromBottom: 420,
    now: 1000,
  });
  assert.deepEqual(anchored.machine.state, {
    mode: "anchored",
    topicId: "t1",
    anchorId: "m-5",
    anchorOffset: 16,
    settleUntil: 1000 + ANCHOR_SETTLE_MS,
  });
  assert.equal(anchored.showJumpToBottom, true);

  // During settle window, ResizeObserver re-applies anchor.
  const duringSettle = resolveResizeAction(anchored.machine, "t1", 1000 + ANCHOR_SETTLE_MS - 10);
  assert.deepEqual(duringSettle.action, { kind: "reapply-anchor", anchorId: "m-5", anchorOffset: 16 });

  // After settle window expires, ResizeObserver releases anchor cleanly to free.
  const afterSettle = resolveResizeAction(anchored.machine, "t1", 1000 + ANCHOR_SETTLE_MS + 1);
  assert.deepEqual(afterSettle.action, { kind: "none" });
  assert.deepEqual(afterSettle.machine.state, { mode: "free" });

  // Mismatched topicId also releases anchor cleanly.
  const wrongTopic = resolveResizeAction(anchored.machine, "t2", 1000 + 100);
  assert.deepEqual(wrongTopic.action, { kind: "none" });
  assert.deepEqual(wrongTopic.machine.state, { mode: "free" });

  // 3. Saved anchor not found (fallback scrollTop) away from bottom -> free.
  const fallbackFree = resolveRestoredScrollOutcome({
    topicId: "t1",
    saved: { atBottom: false, scrollTop: 300, anchorId: "deleted", anchorOffset: 0, updatedAt: 900 },
    anchored: false,
    appliedScrollTop: 300,
    distanceFromBottom: 300,
    now: 1000,
  });
  assert.deepEqual(fallbackFree.machine.state, { mode: "free" });
  assert.equal(fallbackFree.showJumpToBottom, true);

  // 4. Saved non-bottom snapshot that lands within BOTTOM_PIN_THRESHOLD promotes to pinned-bottom.
  const nearBottomRestore = resolveRestoredScrollOutcome({
    topicId: "t1",
    saved: { atBottom: false, scrollTop: 980, anchorId: "m-9", anchorOffset: 0, updatedAt: 900 },
    anchored: true,
    appliedScrollTop: 980,
    distanceFromBottom: BOTTOM_PIN_THRESHOLD,
    now: 1000,
  });
  assert.deepEqual(nearBottomRestore.machine.state, { mode: "pinned-bottom" });
  assert.equal(nearBottomRestore.showJumpToBottom, false);
});

test("smooth jump-to-bottom stays pinned across mid-flight scroll frames, completes on arrival, and yields immediately to user interruption", () => {
  const startNow = 5000;
  let machine = transitionPinBottom(transitionFree(createInitialScrollMachine()), {
    smoothUntil: startNow + SMOOTH_TO_BOTTOM_MS,
  });

  // Mid-flight scroll frames are ignored while smooth animation is moving toward bottom.
  const midFlight = transitionOnScroll(machine, {
    scrollTop: 800,
    distanceFromBottom: 400,
    now: startNow + 200,
    prevScrollTop: 600,
  });
  assert.equal(midFlight.ignored, true);
  assert.equal(midFlight.machine.state.mode, "pinned-bottom");
  assert.equal(midFlight.machine.state.smoothUntil, startNow + SMOOTH_TO_BOTTOM_MS);

  // Arrival at bottom clears smoothUntil and settles into plain pinned-bottom.
  const arrived = transitionOnScroll(midFlight.machine, {
    scrollTop: 1180,
    distanceFromBottom: 20,
    now: startNow + 450,
    prevScrollTop: 800,
  });
  assert.equal(arrived.ignored, false);
  assert.deepEqual(arrived.machine.state, { mode: "pinned-bottom" });
  assert.equal(arrived.clearUnreadBelow, true);

  // User interruption mid-flight immediately yields control to free mode.
  const interrupted = transitionUserIntent(machine);
  assert.deepEqual(interrupted.state, { mode: "free" });
  const afterInterruptScroll = transitionOnScroll(interrupted, {
    scrollTop: 750,
    distanceFromBottom: 450,
    now: startNow + 260,
    prevScrollTop: 800,
  });
  assert.equal(afterInterruptScroll.ignored, false);
  assert.deepEqual(afterInterruptScroll.machine.state, { mode: "free" });
  assert.equal(afterInterruptScroll.showJumpToBottom, true);

  // Timeout without reaching bottom also settles back to free cleanly.
  const timedOut = transitionOnScroll(machine, {
    scrollTop: 700,
    distanceFromBottom: 500,
    now: startNow + SMOOTH_TO_BOTTOM_MS + 10,
  });
  assert.equal(timedOut.ignored, false);
  assert.deepEqual(timedOut.machine.state, { mode: "free" });
});

test("releasing bottom pin (e.g. reply fold toggle) and smooth upward jumps do not snap back to pinned-bottom while scrolling up", () => {
  let machine = createInitialScrollMachine();
  machine = transitionFree(machine);
  assert.deepEqual(machine.state, { mode: "free" });

  // Even while still inside BOTTOM_PIN_THRESHOLD, upward scroll motion keeps free mode.
  const upStep = transitionOnScroll(machine, {
    scrollTop: 980,
    distanceFromBottom: 20,
    now: 2000,
    prevScrollTop: 1000,
  });
  assert.equal(upStep.ignored, false);
  assert.deepEqual(upStep.machine.state, { mode: "free" });

  // Scrolling downward back into bottom threshold re-pins cleanly.
  const downStep = transitionOnScroll(upStep.machine, {
    scrollTop: 1000,
    distanceFromBottom: 0,
    now: 2050,
    prevScrollTop: 980,
  });
  assert.equal(downStep.ignored, false);
  assert.deepEqual(downStep.machine.state, { mode: "pinned-bottom" });
  assert.equal(downStep.clearUnreadBelow, true);
});

test("conservation law keeps pinned-bottom across layout shrinks & growth while releasing on genuine upward scroll", () => {
  // 1. Layout shrink clamping scrollTop downward at bottom (dist=0) stays pinned.
  let machine = recordProgrammaticScroll(createInitialScrollMachine(), 1900);
  const clampedAfterProgrammatic = transitionOnScroll(machine, {
    scrollTop: 1340,
    distanceFromBottom: 0,
    now: 1100,
    prevScrollTop: 1900,
  });
  assert.equal(clampedAfterProgrammatic.ignored, false);
  assert.deepEqual(clampedAfterProgrammatic.machine.state, { mode: "pinned-bottom" });
  assert.equal(clampedAfterProgrammatic.showJumpToBottom, false);

  // 2. Subpixel Retina / Windows fractional-DPI clamp (dist=1.5) while steady-state pinned stays pinned.
  machine = createInitialScrollMachine();
  const clampedSteady = transitionOnScroll(machine, {
    scrollTop: 920,
    distanceFromBottom: 1.5,
    now: 1200,
    prevScrollTop: 1340,
  });
  assert.equal(clampedSteady.ignored, false);
  assert.deepEqual(clampedSteady.machine.state, { mode: "pinned-bottom" });

  // 3. Content growth before ResizeObserver (scrollTop unchanged, dist jumps 0 -> 391) stays pinned & ignored.
  const growthBeforeRo = transitionOnScroll(machine, {
    scrollTop: 1857,
    distanceFromBottom: 391,
    now: 1400,
    prevScrollTop: 1857,
  });
  assert.equal(growthBeforeRo.ignored, true);
  assert.deepEqual(growthBeforeRo.machine.state, { mode: "pinned-bottom" });
  assert.equal(growthBeforeRo.showJumpToBottom, false);
  assert.equal(growthBeforeRo.shouldPersistSnapshot, false);

  // 4. Shrink-then-grow without user scroll input (e.g. step collapse + follow-up before scroll fires) stays pinned.
  const shrinkThenGrowNoIntent = transitionOnScroll(machine, {
    scrollTop: 1400,
    distanceFromBottom: 600,
    now: 1405,
    prevScrollTop: 1857,
    hasUserIntent: false,
  });
  assert.equal(shrinkThenGrowNoIntent.ignored, true);
  assert.deepEqual(shrinkThenGrowNoIntent.machine.state, { mode: "pinned-bottom" });
  assert.equal(shrinkThenGrowNoIntent.showJumpToBottom, false);
  assert.equal(shrinkThenGrowNoIntent.shouldPersistSnapshot, false);

  // 5. Genuine small upward user scroll (even 12px or during content growth) immediately releases pin.
  const genuineUp = transitionOnScroll(machine, {
    scrollTop: 908,
    distanceFromBottom: 12,
    now: 1300,
    prevScrollTop: 920,
    hasUserIntent: true,
  });
  assert.equal(genuineUp.ignored, false);
  assert.deepEqual(genuineUp.machine.state, { mode: "free" });

  const userUpDuringGrowth = transitionOnScroll(machine, {
    scrollTop: 1780,
    distanceFromBottom: 468,
    now: 1410,
    prevScrollTop: 1857,
    hasUserIntent: true,
  });
  assert.equal(userUpDuringGrowth.ignored, false);
  assert.deepEqual(userUpDuringGrowth.machine.state, { mode: "free" });
  assert.equal(userUpDuringGrowth.showJumpToBottom, true);
});

test("hasTailMessageAppended detects normal appends, first message, and same-length seq advances without false positives", () => {
  // Normal append in same topic.
  assert.equal(
    hasTailMessageAppended(
      { topicId: "t1", id: "m1", seq: 1, count: 1 },
      { topicId: "t1", id: "m2", seq: 2, count: 2 },
    ),
    true,
  );
  // First message arriving in an empty topic.
  assert.equal(
    hasTailMessageAppended(
      { topicId: "t1", id: null, seq: 0, count: 0 },
      { topicId: "t1", id: "m1", seq: 1, count: 1 },
    ),
    true,
  );
  // Same-length reconcile where an older row was removed and a newer seq arrived at the tail.
  assert.equal(
    hasTailMessageAppended(
      { topicId: "t1", id: "m2", seq: 2, count: 2 },
      { topicId: "t1", id: "m3", seq: 3, count: 2 },
    ),
    true,
  );
  // Empty-streaming reorder where tail id changes to an earlier seq with same length is NOT an append.
  assert.equal(
    hasTailMessageAppended(
      { topicId: "t1", id: "m3", seq: 3, count: 3 },
      { topicId: "t1", id: "m2", seq: 2, count: 3 },
    ),
    false,
  );
  // Topic switch or unchanged tail is NOT an append.
  assert.equal(
    hasTailMessageAppended(
      { topicId: "t1", id: "m2", seq: 2, count: 2 },
      { topicId: "t2", id: "m9", seq: 9, count: 9 },
    ),
    false,
  );
  assert.equal(
    hasTailMessageAppended(
      { topicId: "t1", id: "m2", seq: 2, count: 2 },
      { topicId: "t1", id: "m2", seq: 2, count: 3 },
    ),
    false,
  );
});

test("anchor measurement & restoration stay invariant when the scroll container itself glides vertically", () => {
  const containerTop = 100;
  let containerTranslateY = 12;
  let scrollTop = 750;
  const scroller = {
    scrollHeight: 2000,
    clientHeight: 600,
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(v: number) {
      scrollTop = v;
    },
    getBoundingClientRect: () => ({
      top: containerTop + containerTranslateY,
      bottom: containerTop + containerTranslateY + 600,
    }),
  } as unknown as HTMLElement;

  const makeRow = (id: string, layoutTop: number) =>
    ({
      dataset: { scrollAnchor: id },
      getBoundingClientRect: () => {
        const top = containerTop + containerTranslateY + layoutTop - scrollTop;
        return { top, bottom: top + 80, height: 80 };
      },
    }) as unknown as HTMLElement;

  const inner = {
    children: [makeRow("m1", 0), makeRow("m2", 770)],
  } as unknown as HTMLElement;

  // Snapshot captured while `.timeline` glides by +12px records exact layout offset (20).
  const snap = captureTimelineSnapshot(scroller, inner);
  assert.equal(snap.anchorId, "m2");
  assert.equal(snap.anchorOffset, 20);

  // When newer items are hidden below the window, reaching local bottom still saves an anchor, never atBottom=true.
  const bottomScroller = { ...scroller, scrollHeight: 1360 } as unknown as HTMLElement;
  const boundedSnap = captureTimelineSnapshot(bottomScroller, inner, true);
  assert.equal(boundedSnap.atBottom, false);
  assert.equal(boundedSnap.anchorId, "m2");

  // When machine is logically pinned-bottom and at live tail, transient height growth or hidden
  // clientHeight=0 during pagehide/visibilitychange must still persist atBottom=true.
  const transientGrowthScroller = { ...scroller, scrollHeight: 2400, clientHeight: 0 } as unknown as HTMLElement;
  assert.deepEqual(captureTimelineSnapshot(transientGrowthScroller, inner, false, true), {
    atBottom: true,
    scrollTop: 2400,
  });
  assert.equal(captureTimelineSnapshot(transientGrowthScroller, inner, true, true).atBottom, false);

  // Restoring that anchor mid-glide and after glide completes keeps scrollTop exact (750).
  const res = applyTimelineAnchor(scroller, inner, "m2", 20);
  assert.equal(res.found, true);
  assert.equal(res.appliedScrollTop, null);
  assert.equal(scrollTop, 750);

  containerTranslateY = 0;
  const settled = applyTimelineAnchor(scroller, inner, "m2", 20);
  assert.equal(settled.found, true);
  assert.equal(settled.appliedScrollTop, null);
  assert.equal(scrollTop, 750);
});

test("findActiveTurnIndex handles bidirectional windows, sparse turns without mounted user rows, and rail tick slicing", () => {
  const denseTurns = Array.from({ length: 200 }, (_, i) => ({ itemIndex: i * 2 }));
  const sparseTurns = Array.from({ length: 25 }, (_, i) => ({ itemIndex: i * 100 }));
  const cases: Array<{
    name: string;
    turns: Array<{ itemIndex: number }>;
    start: number;
    end: number;
    getTop: (idx: number) => number | null;
    atBottom?: boolean;
    expected: number;
  }> = [
    {
      name: "middle mounted slice picks last turn above probe",
      turns: denseTurns,
      start: 100,
      end: 140,
      getTop: (idx) => (idx >= 50 && idx <= 69 ? (idx - 58) * 100 : null),
      expected: 58,
    },
    {
      name: "sparse window with no mounted user row resolves preceding turn instead of tail",
      turns: sparseTurns,
      start: 440,
      end: 480,
      getTop: () => null,
      expected: 4,
    },
    {
      name: "window before first turn clamps to 0",
      turns: [{ itemIndex: 50 }, { itemIndex: 150 }],
      start: 0,
      end: 40,
      getTop: () => null,
      expected: 0,
    },
    {
      name: "atBottom returns final turn",
      turns: denseTurns,
      start: 360,
      end: 400,
      getTop: () => null,
      atBottom: true,
      expected: 199,
    },
  ];
  for (const c of cases) {
    assert.equal(findActiveTurnIndex(c.turns, c.start, c.end, c.getTop, 88, Boolean(c.atBottom)), c.expected, c.name);
  }
  assert.deepEqual(sliceVisibleRailTicks(200, 100, 60), { start: 70, end: 130 });
  assert.deepEqual(sliceVisibleRailTicks(12, 5, 60), { start: 0, end: 12 });
});
