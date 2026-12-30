import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import {
  createElapsedTicker,
  formatLiveElapsed,
  LIVE_ELAPSED_THRESHOLD_MS,
  resolveAgentStartMs,
} from "../src/lib/liveElapsed.ts";

test("formatLiveElapsed hides sub-threshold/invalid values and formats whole seconds, minutes, and hours cleanly", () => {
  const start = 1_000_000;
  assert.equal(LIVE_ELAPSED_THRESHOLD_MS, 3000);
  assert.equal(formatLiveElapsed(null, start + 5000), "");
  assert.equal(formatLiveElapsed(undefined, start + 5000), "");
  assert.equal(formatLiveElapsed(Number.NaN, start + 5000), "");
  assert.equal(formatLiveElapsed(start, start - 1000), "");
  assert.equal(formatLiveElapsed(start, start + 2999), "");
  assert.equal(formatLiveElapsed(start, start + 3000), "3s");
  assert.equal(formatLiveElapsed(start, start + 14900), "14s");
  assert.equal(formatLiveElapsed(start, start + 59999), "59s");
  assert.equal(formatLiveElapsed(start, start + 60000), "1m0s");
  assert.equal(formatLiveElapsed(start, start + 74900), "1m14s");
  assert.equal(formatLiveElapsed(start, start + 3599999), "59m59s");
  assert.equal(formatLiveElapsed(start, start + 3600000), "1h");
  assert.equal(formatLiveElapsed(start, start + 3900000), "1h5m");
});

test("resolveAgentStartMs aligns with message createdAt first and falls back to runtime startedAt", () => {
  assert.equal(
    resolveAgentStartMs(
      { agentId: "pi", startedAt: "2026-12-30T10:00:01.000Z" },
      { createdAt: "2026-12-30T10:00:00.000Z" },
    ),
    Date.parse("2026-12-30T10:00:00.000Z"),
  );
  assert.equal(
    resolveAgentStartMs(
      { agentId: "pi", startedAt: "2026-12-30T10:00:01.000Z" },
      { createdAt: "" },
    ),
    Date.parse("2026-12-30T10:00:01.000Z"),
  );
  assert.equal(resolveAgentStartMs(undefined, null), null);
});

test("createElapsedTicker shares one 1s interval, pauses when hidden, and cleans up on idle", () => {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextId = 0;
  let clockNow = 10_000;
  const subscribe = createElapsedTicker({
    document: doc,
    now: () => clockNow,
    clock: {
      setInterval(fn, ms) {
        timers.set(++nextId, { fn: fn as () => void, ms: Number(ms) });
        return nextId;
      },
      clearInterval(key) {
        timers.delete(key!);
      },
    },
  });

  const seenA: number[] = [];
  const seenB: number[] = [];
  const offA = subscribe((ts) => seenA.push(ts));
  const offB = subscribe((ts) => seenB.push(ts));

  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, 1000);
  assert.deepEqual(seenA, [10_000]);
  assert.deepEqual(seenB, []);

  clockNow = 11_000;
  timers.forEach((t) => t.fn());
  assert.deepEqual(seenA, [10_000, 11_000]);
  assert.deepEqual(seenB, [11_000]);

  // Tab hidden: interval pauses
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(timers.size, 0);

  // Tab visible again: emits fresh wall-clock timestamp immediately and restarts interval
  clockNow = 25_000;
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(timers.size, 1);
  assert.equal(seenA[seenA.length - 1], 25_000);
  assert.equal(seenB[seenB.length - 1], 25_000);

  // Unsubscribing one keeps ticker alive; unsubscribing last stops timer and removes listener
  offA();
  assert.equal(timers.size, 1);
  offB();
  assert.equal(timers.size, 0);
  assert.equal(getEventListeners(doc, "visibilitychange").length, 0);
});
