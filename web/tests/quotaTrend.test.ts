import test from "node:test";
import assert from "node:assert/strict";
import { computeQuotaPace, inferWindowSpanMs, quotaNotStarted } from "../src/lib/quotaPace.ts";
import { resetReminders, buildQuotaTrendModel, trendReading, mergeQuotasPreservingHistory } from "../src/lib/quotaTrend.ts";
import type { UsageQuotaWindow } from "../src/lib/api.ts";

const now = Date.UTC(2026, 11, 20);
const hour = 3600000;
const iso = (h: number) => new Date(now + h * hour).toISOString();
const point = (h: number, usedPercent: number) => ({ at: iso(h), usedPercent });
const win = { name: "5h", spanSeconds: 18000, resetsAt: iso(3), usedPercent: 60, history: [point(-1, 30)] };
const line = (patch: Partial<UsageQuotaWindow> = {}) =>
  buildQuotaTrendModel([{ ...win, ...patch }], "cycle", true, now, false, iso(0)).series[0];

test("cycle uses the union of intervals and fixed ranges end now", () => {
  const model = buildQuotaTrendModel([win, { ...win, name: "7d", spanSeconds: 604800, resetsAt: iso(24) }], "cycle", true, now, false, iso(0));
  assert.equal(model.xStartMs, now - 144 * hour);
  assert.equal(model.xEndMs, now + 24 * hour);
  assert.equal(model.series[0].value, 40);
  assert.equal(model.series[0].projection?.value, 0);
  for (const [range, hours] of [["24h", 24], ["7d", 168], ["30d", 720]] as const) {
    const fixed = buildQuotaTrendModel([win], range, false, now, false, iso(0));
    assert.equal(fixed.xEndMs, now);
    assert.equal(fixed.xStartMs, now - hours * hour);
    assert.equal(fixed.series[0].value, 60);
    assert.equal(fixed.series[0].projection, undefined);
    assert.equal(fixed.series[0].etaMs, now + 40 / 30 * hour);
  }
});

test("forecast respects reset, flat usage, cold start, exhaustion and idle windows", () => {
  assert.equal(line().state, "will_exhaust");
  assert.equal(line({ usedPercent: 31 }).state, "safe");
  assert.equal(line({ usedPercent: 30 }).state, "flat");
  assert.equal(line({ history: [point(-0.05, 20)] }).state, "insufficient");
  assert.equal(line({ usedPercent: 99.5 }).state, "exhausted");
  assert.equal(line({ usedPercent: 0, resetsAt: iso(5) }).state, "not_started");
  assert.equal(line({ usedPercent: 0, resetsAt: undefined }).projection, undefined);
  assert.equal(line({ resetsAt: undefined, history: [point(-24, 59.8)] }).state, "insufficient");
  const reset = line({ history: [point(-3, 2), point(-2, 92), point(-1, 20), point(-1, 40), point(1, 80)] });
  assert.deepEqual(reset.points.map(p => p.value), [60, 40]);
  assert.equal(reset.etaMs, now + 2 * hour);
});

test("long windows prefer meaningful consumption in the last day", () => {
  const long = { spanSeconds: 30 * 86400, resetsAt: iso(500), history: [point(-100, 10), point(-20, 40)] };
  assert.equal(line(long).etaMs, now + 40 * hour);
  assert.equal(line({ ...long, history: [point(-100, 10), point(-20, 60)] }).etaMs, now + 80 * hour);
});

test("display-only cards, top five, cold and stale histories", () => {
  assert.equal(buildQuotaTrendModel([{ ...win, display: "$2" }], "cycle", true, now, false, iso(0)).series.length, 0);
  const many = Array.from({ length: 7 }, (_, i) => ({ ...win, group: String(i), usedPercent: i }));
  assert.deepEqual(buildQuotaTrendModel(many, "24h", false, now, false, iso(0)).series.map(s => s.value), [6, 5, 4, 3, 2]);
  assert.ok(buildQuotaTrendModel([{ ...win, history: [] }], "cycle", true, now, false, iso(0)).cold);
  const stale = buildQuotaTrendModel([{ ...win, history: [point(-2, 20), point(-1, 30)] }], "cycle", true, now, true);
  assert.equal(stale.series[0].state, "paused");
  assert.equal(stale.series[0].projection, undefined);
  assert.equal(stale.series[0].points.length, 2);
});

test("SSE carries history across partial updates only for matching accounts and groups", () => {
  const response = (accountId: string, windows: UsageQuotaWindow[]) => ({
    cards: [{ provider: "agy", name: "Antigravity", accountId, readAt: iso(0), windows }],
    days: 30, fetchedAt: iso(0),
  });
  const prev = response("a", [win]);
  const bare = { ...win, history: undefined };
  const next = response("a", [bare, { ...bare, group: "other" }]);
  const merged = mergeQuotasPreservingHistory(prev, next);
  assert.deepEqual(merged.cards[0].windows[0].history, [point(-1, 30), point(0, 60)]);
  assert.equal(merged.cards[0].windows[1].history, undefined);
  assert.deepEqual(mergeQuotasPreservingHistory(merged, next), merged);
  assert.equal(mergeQuotasPreservingHistory(prev, response("b", [bare])).cards[0].windows[0].history, undefined);
  assert.equal(win.history.length, 1);
});

test("one actual reading never becomes a forecast as the clock advances", () => {
  const w = { ...win, usedPercent: 94, history: [point(-0.2, 94)] };
  for (const readAt of [undefined, iso(-0.2)]) {
    const m = buildQuotaTrendModel([w], "cycle", true, now, false, readAt);
    assert.ok(m.cold);
    assert.equal(m.series[0].state, "insufficient");
    assert.equal(m.series[0].projection, undefined);
    assert.equal(m.series[0].etaMs, undefined);
  }
});
test("hover only reads inside sampled ranges and skips idle windows", () => {
  const s = line();
  assert.equal(trendReading(s, now - 2 * hour), undefined);
  assert.equal(trendReading(s, now + hour), undefined);
  assert.equal(trendReading(s, now - hour)?.value, 70);
  assert.equal(trendReading({ ...s, state: "not_started" }, now), undefined);
});

test("delayed REST readings cannot replace fresher SSE readings on either page", async () => {
  const { mergeAccountReadings } = await import("../src/lib/quotaTrend.ts");
  const reading = (readAt: string, error = "") => ({ readAt, error, windows: [win] });
  const usage = (readAt: string, error = "") => ({
    cards: [{ provider: "codex", name: "Codex", accountId: "A", ...reading(readAt, error) }],
    days: 1, fetchedAt: readAt,
  });
  const settings = (readAt: string, error = "") => ({
    adapters: [], autoSwitch: {}, magpieAvailable: false, magpieImportCount: 0,
    accounts: [{ id: "A", adapter: "codex", user: "A", alias: "", active: true, inPool: true,
      authKind: "oauth", seenAt: readAt, updatedAt: readAt, quota: reading(readAt, error) }],
  });
  const delayed = Promise.resolve([usage(iso(-1)), settings(iso(-1))] as const);
  const current = usage(iso(0)), accounts = settings(iso(0));
  const [oldUsage, oldSettings] = await delayed;
  assert.equal(mergeQuotasPreservingHistory(current, oldUsage).cards[0].readAt, iso(0));
  assert.equal(mergeAccountReadings(accounts, oldSettings).accounts[0].quota?.readAt, iso(0));
  assert.equal(mergeQuotasPreservingHistory(current, usage(iso(0), "offline")).cards[0].error, "offline");
  assert.equal(mergeAccountReadings(accounts, settings(iso(0), "offline")).accounts[0].quota?.error, "offline");
});

test("a delayed same-time success cannot erase a retained failure on accounts, keys or usage cards", async () => {
  const { mergeAccountReadings } = await import("../src/lib/quotaTrend.ts");
  const snapshot = (readAt: string, usedPercent: number, error = "") => {
    const probe = { readAt, error, windows: [{ ...win, usedPercent }] };
    return {
      adapters: [], autoSwitch: {}, magpieAvailable: false, magpieImportCount: 0,
      accounts: [{ id: "A", adapter: "codex", user: "A", alias: "", active: true, inPool: true,
        authKind: "oauth", seenAt: readAt, updatedAt: readAt, quota: probe }],
      providers: [{ id: "p", preset: "opencode-go", name: "Go", protocol: "openai-completions",
        baseUrl: "", models: [], targets: {}, createdAt: readAt, updatedAt: readAt,
        keys: [{ id: "k", bindingId: "b", alias: "", maskedKey: "sk-***", active: true,
          createdAt: readAt, updatedAt: readAt, probe }] }],
    };
  };
  const success = snapshot(iso(0), 31);
  const stale = snapshot(iso(-1), 10);
  const failed = snapshot(iso(0), 31, "offline");
  const merged = mergeAccountReadings(success, stale);
  assert.equal(merged.providers?.[0].keys[0].probe?.windows?.[0].usedPercent, 31);
  const replayed = mergeAccountReadings(mergeAccountReadings(success, failed), success);
  assert.equal(replayed.accounts[0].quota?.error, "offline");
  assert.equal(replayed.providers?.[0].keys[0].probe?.error, "offline");
  const recovered = mergeAccountReadings(replayed, snapshot(iso(1), 32));
  assert.equal(recovered.providers?.[0].keys[0].probe?.error, "");
  const usage = (error: string, readAt = iso(0)) => ({
    cards: [{ provider: "opencode-go", name: "Go", readAt, error, windows: [win] }],
    days: 1, fetchedAt: readAt,
  });
  const replay = mergeQuotasPreservingHistory(usage("offline"), usage(""));
  assert.equal(replay.cards[0].error, "offline");
  assert.equal(mergeQuotasPreservingHistory(replay, usage("", iso(1))).cards[0].error, "");
});

test("computeQuotaPace math, inferWindowSpanMs fallback, clock-skew clamp, and quotaNotStarted", () => {
  const t0 = Date.parse("2026-12-16T08:00:00Z");
  const fast = computeQuotaPace({ name: "7 天", usedPercent: 96, spanSeconds: 7 * 86_400, resetsAt: new Date(t0 + 3.5 * 86_400_000).toISOString() }, true, t0);
  assert.equal(fast?.status, "fast");
  assert.ok(Math.abs((fast?.markerPct ?? 0) - 50) < 0.01);

  const slowWin = { name: "5 小时", usedPercent: 10, spanSeconds: 18_000, resetsAt: new Date(t0 + 3_600_000).toISOString() };
  assert.ok(Math.abs((computeQuotaPace(slowWin, true, t0)?.markerPct ?? 0) - 20) < 0.01);
  assert.ok(Math.abs((computeQuotaPace(slowWin, false, t0)?.markerPct ?? 0) - 80) < 0.01);

  assert.equal(computeQuotaPace({ name: "5 小时", usedPercent: 50.3, spanSeconds: 18_000, resetsAt: new Date(t0 + 2.5 * 3_600_000).toISOString() }, true, t0)?.status, "even");
  assert.equal(inferWindowSpanMs({ name: "5 小时" }), 5 * 3_600_000);
  assert.equal(inferWindowSpanMs({ name: "Weekly" }), 7 * 86_400_000);
  assert.equal(inferWindowSpanMs({ name: "MCP · 月度" }), 30 * 86_400_000);
  assert.equal(inferWindowSpanMs({ name: "ACU 额度" }), 0);

  // Display-only, missing/expired/far-future reset return null; small 10s skew clamps to 0%.
  assert.equal(computeQuotaPace({ name: "限额", usedPercent: 0, display: "按量计费", resetsAt: new Date(t0 + 3_600_000).toISOString() }, true, t0), null);
  assert.equal(computeQuotaPace({ name: "5 小时", usedPercent: 10, spanSeconds: 18_000, resetsAt: new Date(t0 - 1000).toISOString() }, true, t0), null);
  assert.equal(computeQuotaPace({ name: "5 小时", usedPercent: 0, spanSeconds: 18_000, resetsAt: new Date(t0 + 6 * 3_600_000).toISOString() }, true, t0), null);
  assert.equal(computeQuotaPace({ name: "5 小时", usedPercent: 0.1, spanSeconds: 18_000, resetsAt: new Date(t0 + 18_010_000).toISOString() }, false, t0)?.elapsedPct, 0);

  const idleWin = { usedPercent: 0, spanSeconds: 18000, resetsAt: new Date(now + 17880000).toISOString() };
  assert.equal(quotaNotStarted(idleWin, now), true);
  assert.equal(computeQuotaPace(idleWin, true, now), null);
  assert.equal(quotaNotStarted(idleWin, now + 1), false);
  assert.equal(quotaNotStarted({ ...idleWin, usedPercent: 1 }, now), false);
  assert.equal(quotaNotStarted({ usedPercent: 0, display: "$0" }), false);
});

test("reset reminders pair the active account and dismiss only the selected cycle", () => {
  const current = { provider: "agy", name: "Antigravity", active: true, accountId: "a", windows: [] };
  const spare = { ...current, active: false, accountId: "b", windows: [1, 0, 2].map(h =>
    ({ ...win, resetSoon: true, resetsAt: iso(h) })) };
  assert.deepEqual(resetReminders([spare], [], now), []);
  const items = resetReminders([current, spare], [], now);
  assert.equal(items.length, 2);
  assert.equal(items[0].current, current);
  assert.deepEqual(resetReminders([current, spare], [items[0].key], now), [items[1]]);
});
