import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { STATUS_META } from "../src/lib/api.ts";
import { createWorkingTicker, dotsPainter, pawPainter, progressPainter } from "../src/lib/workingTicker.ts";

test("STATUS_META uses theme CSS variables so working accent follows minimal and catcafe styles", () => {
  assert.equal(STATUS_META.working.color, "var(--blue)");
  assert.equal(STATUS_META.working.tint, "var(--blue-tint)");
  assert.equal(STATUS_META.working.ink, "var(--blue)");
  assert.equal(STATUS_META.needs_reply.color, "var(--amber)");
  assert.equal(STATUS_META.error.color, "var(--danger)");
});

function tickerFixture(reduced = false) {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const motion = Object.assign(new EventTarget(), { matches: reduced });
  const timers = new Map<number, () => void>();
  let id = 0;
  const subscribe = createWorkingTicker({
    document: doc,
    matchMedia: () => motion as MediaQueryList,
    clock: {
      setInterval(fn) {
        timers.set(++id, fn as () => void);
        return id;
      },
      clearInterval(key) {
        timers.delete(key!);
      },
    },
  });
  const tick = () => timers.forEach((fn) => fn());
  return { subscribe, timers, tick, doc, motion };
}

test("mixed indicators share phase and release inline styles on pause and completion", () => {
  const { subscribe, timers, tick, doc, motion } = tickerFixture();
  const element = (tagName = "I") =>
    ({
      tagName,
      isConnected: true,
      style: { transform: "", marginInline: "", opacity: "" },
    }) as HTMLElement;
  const fill = element("DIV");
  const hint = element("SPAN");
  const dots = [element(), element(), element()];
  const pad = element("svg");
  const toes = [element("SPAN"), element("SPAN"), element("SPAN")];
  const stopDots = subscribe(dots[0], dotsPainter([...dots, hint]));
  const stopPaw = subscribe(pad, pawPainter([pad, ...toes, fill]));
  tick();
  const knownProgress = subscribe(fill, progressPainter(fill));
  assert.equal(timers.size, 1);
  const initial = fill.style.transform;
  assert.equal(dots[0].style.opacity, "1");
  assert.equal(pad.style.transform, "scale(0.96)");
  assert.equal(pad.style.opacity, "0.97");
  assert.equal(toes[1].style.transform, "translateY(-12%)");
  assert.equal(toes[1].style.opacity, "1");
  tick();
  assert.equal(dots[1].style.opacity, "1");
  assert.equal(hint.style.opacity, "");
  assert.notEqual(fill.style.transform, initial);
  assert.equal(toes[2].style.opacity, "1");
  function reset() {
    assert.equal(fill.style.transform, "");
    assert.equal(fill.style.marginInline, "");
    assert.ok(dots.every((dot) => dot.style.opacity === ""));
    assert.equal(pad.style.opacity, "");
    assert.equal(pad.style.transform, "");
    assert.ok(toes.every((toe) => toe.style.opacity === "" && toe.style.transform === ""));
  }
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  reset();
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(fill.style.marginInline, "0");
  assert.equal(toes[0].style.opacity, "1");
  assert.equal(pad.style.transform, "");
  motion.matches = true;
  motion.dispatchEvent(new Event("change"));
  reset();
  motion.matches = false;
  motion.dispatchEvent(new Event("change"));
  tick();
  assert.equal(fill.style.transform, initial);
  knownProgress();
  stopPaw();
  stopDots();
  tick();
  reset();
  assert.equal(timers.size, 0);
  assert.equal(getEventListeners(doc, "visibilitychange").length, 0);
  assert.equal(getEventListeners(motion, "change").length, 0);
});
