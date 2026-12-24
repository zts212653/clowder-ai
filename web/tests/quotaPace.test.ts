import assert from "node:assert/strict";
import test from "node:test";
import { computeQuotaPace, inferWindowSpanMs, quotaNotStarted } from "../src/lib/quotaPace.ts";

const NOW = Date.parse("2026-12-16T08:00:00Z");

test("computeQuotaPace detects faster-than-even consumption in both modes", () => {
  // 7-day window with 3.5 days (50%) left -> 50% elapsed, 96% used -> 46% fast
  const resetsAt = new Date(NOW + 3.5 * 86_400_000).toISOString();
  const win = {
    name: "7 天",
    usedPercent: 96,
    spanSeconds: 7 * 86_400,
    resetsAt,
  };

  const remMode = computeQuotaPace(win, true, NOW);
  assert.ok(remMode);
  assert.equal(remMode.status, "fast");
  assert.equal(remMode.label, "快了 46%");
  assert.ok(Math.abs(remMode.elapsedPct - 50) < 0.01);
  assert.ok(Math.abs(remMode.markerPct - 50) < 0.01);
  assert.match(remMode.tooltip, /按匀速应剩 50%，实际剩余 4%/);

  const usedMode = computeQuotaPace(win, false, NOW);
  assert.ok(usedMode);
  assert.equal(usedMode.status, "fast");
  assert.equal(usedMode.label, "快了 46%");
  assert.ok(Math.abs(usedMode.markerPct - 50) < 0.01);
  assert.match(usedMode.tooltip, /按匀速应用 50%，实际已用 96%/);
});

test("computeQuotaPace aligns markerPct with remaining vs used mode for asymmetric elapsed", () => {
  // 5-hour window with 1h left -> 80% elapsed, 20% remaining time
  const resetsAt = new Date(NOW + 3_600_000).toISOString();
  const win = {
    name: "5 小时",
    usedPercent: 10,
    spanSeconds: 5 * 3_600,
    resetsAt,
  };

  const remMode = computeQuotaPace(win, true, NOW);
  assert.ok(remMode);
  assert.equal(remMode.status, "slow");
  assert.equal(remMode.label, "慢了 70%");
  assert.ok(Math.abs(remMode.markerPct - 20) < 0.01);

  const usedMode = computeQuotaPace(win, false, NOW);
  assert.ok(usedMode);
  assert.equal(usedMode.status, "slow");
  assert.equal(usedMode.label, "慢了 70%");
  assert.ok(Math.abs(usedMode.markerPct - 80) < 0.01);
});

test("computeQuotaPace identifies even pace when delta rounds to 0", () => {
  const resetsAt = new Date(NOW + 2.5 * 3_600_000).toISOString();
  const res = computeQuotaPace(
    { name: "5 小时", usedPercent: 50.3, spanSeconds: 5 * 3_600, resetsAt },
    true,
    NOW,
  );
  assert.ok(res);
  assert.equal(res.status, "even");
  assert.equal(res.label, "匀速");
});

test("inferWindowSpanMs falls back to window name when spanSeconds is absent", () => {
  assert.equal(inferWindowSpanMs({ name: "5 小时" }), 5 * 3_600_000);
  assert.equal(inferWindowSpanMs({ name: "7 天 · Sonnet" }), 7 * 86_400_000);
  assert.equal(inferWindowSpanMs({ name: "1 天" }), 86_400_000);
  assert.equal(inferWindowSpanMs({ name: "Weekly" }), 7 * 86_400_000);
  assert.equal(inferWindowSpanMs({ name: "MCP · 月度" }), 30 * 86_400_000);
  assert.equal(inferWindowSpanMs({ name: "ACU 额度" }), 0);
});

test("computeQuotaPace returns null for display-only, expired, unknown-span, or far-future windows", () => {
  const futureReset = new Date(NOW + 3_600_000).toISOString();
  assert.equal(
    computeQuotaPace({ name: "限额", usedPercent: 0, display: "按量计费", resetsAt: futureReset }, true, NOW),
    null,
  );
  assert.equal(
    computeQuotaPace({ name: "5 小时", usedPercent: 10, spanSeconds: 18_000 }, true, NOW),
    null,
  );
  assert.equal(
    computeQuotaPace(
      { name: "5 小时", usedPercent: 10, spanSeconds: 18_000, resetsAt: new Date(NOW - 1000).toISOString() },
      true,
      NOW,
    ),
    null,
  );
  assert.equal(
    computeQuotaPace({ name: "ACU 额度", usedPercent: 10, resetsAt: futureReset }, true, NOW),
    null,
  );
  assert.equal(
    computeQuotaPace(
      { name: "5 小时", usedPercent: 0, spanSeconds: 18_000, resetsAt: new Date(NOW + 6 * 3_600_000).toISOString() },
      true,
      NOW,
    ),
    null,
  );

  // Small 10s clock skew at start of cycle clamps cleanly to 0% elapsed
  const skewed = computeQuotaPace(
    { name: "5 小时", usedPercent: 0.1, spanSeconds: 18_000, resetsAt: new Date(NOW + 18_010_000).toISOString() },
    false,
    NOW,
  );
  assert.ok(skewed);
  assert.equal(skewed.elapsedPct, 0);
  assert.equal(skewed.status, "even");
});

test("zero usage is idle only near the start of a quota window", () => {
  const now = Date.UTC(2026, 11, 20);
  const win = { usedPercent: 0, spanSeconds: 18000, resetsAt: new Date(now + 17880000).toISOString() };
  assert.equal(quotaNotStarted(win, now), true);
  assert.equal(computeQuotaPace(win, true, now), null);
  assert.equal(quotaNotStarted(win, now + 1), false);
  assert.equal(quotaNotStarted({ ...win, usedPercent: 1 }, now), false);
  assert.equal(quotaNotStarted({ usedPercent: 0, display: "$0" }), false);
  assert.equal(quotaNotStarted({ usedPercent: 0 }), true);
});
