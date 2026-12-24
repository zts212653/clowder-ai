import assert from "node:assert/strict";
import test from "node:test";
import {
  hasNewTimelineMessage,
  historyPosition,
  observeTimeline,
  shouldIgnoreSmoothScrollFlight,
  timelinePosition,
} from "../src/components/mobile/useMobileTimelineScroll.ts";

function viewport(clientHeight: number, scrollTop: number) {
  return { clientWidth: 390, clientHeight, scrollTop, scrollHeight: 2000 };
}

for (const distance of [0, 200]) {
  for (const scrollFirst of [true, false]) {
    test(`keyboard and multiline preserve bottom edge, distance=${distance}, scrollFirst=${scrollFirst}`, () => {
      let prev = viewport(600, 1400 - distance);
      for (const height of [638, 338, 248, 600]) {
        const el = viewport(height, Math.min(prev.scrollTop, 2000 - height));
        for (const observing of [!scrollFirst, scrollFirst]) {
          const next = timelinePosition(prev, el, distance === 0, observing)!;
          assert.equal(next.top + height, 2000 - distance);
          assert.equal(next.showJump, distance > 0);
          assert.equal(next.pinned, distance === 0);
          prev = viewport(height, next.top);
          el.scrollTop = next.top;
        }
      }
    });
  }
}

test("stream growth follows only pinned readers", () => {
  assert.ok(hasNewTimelineMessage("first", { id: "next" }, false));
  assert.ok(!hasNewTimelineMessage("first", { id: "first" }, false));
  assert.ok(!hasNewTimelineMessage("first", { id: "next" }, true));
  assert.ok(!hasNewTimelineMessage("first", { id: "next", channel: "dm" }, false));
  const prev = viewport(600, 1100);
  const el = { ...prev, scrollHeight: 2500 };
  assert.deepEqual(timelinePosition(prev, el, false, true), { top: 1100, pinned: false, showJump: true });
  assert.equal(timelinePosition(viewport(600, 1400), el, true, true)?.top, 1900);
});

test("rotation and hidden views invalidate the old edge", () => {
  const prev = viewport(600, 1100);
  assert.equal(timelinePosition(prev, viewport(0, 0), false, true), null);
  const rotated = { ...viewport(300, 900), clientWidth: 844 };
  assert.equal(timelinePosition(prev, rotated, false, true)?.top, 900);
  assert.equal(timelinePosition(null, rotated, false, true)?.top, 900);
});

test("history preserves the visible row, switching topics discards the anchor", () => {
  const anchor = viewport(600, 80);
  assert.equal(historyPosition(anchor, 2400, false), 480);
  assert.equal(historyPosition(anchor, 2400, true), 2400);
});

test("observe the empty stage, then its content, release both on cleanup", () => {
  const original = globalThis.ResizeObserver;
  const targets = new Set<Element>();
  globalThis.ResizeObserver = class {
    observe(el: Element) { targets.add(el); }
    unobserve(el: Element) { targets.delete(el); }
    disconnect() { targets.clear(); }
  };
  try {
    const root = {} as HTMLElement;
    const content = {} as HTMLElement;
    const stop = observeTimeline(root, null, () => {});
    assert.ok(targets.has(root));
    stop();
    assert.ok(!targets.has(root));
    const cleanup = observeTimeline(root, content, () => {});
    assert.ok(targets.has(root) && targets.has(content));
    cleanup();
    assert.ok(!targets.size);
  } finally {
    globalThis.ResizeObserver = original;
  }
});

test("smooth jump-to-bottom ignores mid-flight scroll frames until near bottom or timeout", () => {
  // Mid-flight well above bottom threshold -> ignored so pinned state is preserved.
  assert.equal(shouldIgnoreSmoothScrollFlight(400, 1200, 2500), true);
  // Arrived within bottom threshold -> no longer ignored, settles cleanly.
  assert.equal(shouldIgnoreSmoothScrollFlight(24, 1400, 2500), false);
  // Past smooth deadline or cancelled (0) -> no longer ignored.
  assert.equal(shouldIgnoreSmoothScrollFlight(400, 2500, 2500), false);
  assert.equal(shouldIgnoreSmoothScrollFlight(400, 1200, 0), false);
});
