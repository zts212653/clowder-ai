import test from "node:test";
import assert from "node:assert/strict";
import { billingKindLabel, bucketTime, bucketTotal, fmtDateRange, labelIndices, priceSourceLabel, trendSeries, trendTicks } from "../src/lib/usageTrend.ts";

const data = Array.from({ length: 10 }, (_, i) => ({
  key: String(i), label: String(i), tokens: i, total: i, calls: 10 - i, costUsd: i % 2,
  values: [0, i], counts: [0, 10 - i], costs: [0, i % 2],
}));

test("rank by metric and preserve every bucket across the legend limit", () => {
  for (const metric of ["tokens", "calls", "cost"] as const) {
    for (const n of [3, 7, 10]) {
      const rows = data.slice(0, n);
      const result = trendSeries(rows, metric);
      assert.equal(result.length, Math.min(7, n));
      assert.equal(result.at(-1)?.isOther, n > 7);
      const sum = rows.reduce((v, s) => v + s[metric === "cost" ? "costUsd" : metric], 0);
      assert.equal(result.reduce((v, s) => v + s.total, 0), sum);
      assert.deepEqual([0, 1].map(i => result.reduce((v, s) => v + s.points[i], 0)), [0, sum]);
    }
  }
  assert.equal(trendSeries(data, "calls")[0].key, "0");
  assert.equal(trendSeries(data, "tokens")[0].key, "9");
  assert.deepEqual(trendSeries(data, "cost").slice(0, 3).map(s => s.key), ["9", "7", "5"]);
  const ties = ["z", "b", "a"].map(key => ({ ...data[0], key, calls: key === "z" ? 12 : 10 }));
  assert.deepEqual(trendSeries(ties, "cost").map(s => s.key), ["z", "a", "b"]);
});

test("axes cover stacks, individual peaks and empty periods", () => {
  assert.ok(Math.max(...trendTicks([90], [], true)) >= 90);
  const peak = Math.max(...trendTicks([90], [[40], [50]], true));
  assert.ok(peak >= 50 && peak < 90);
  assert.ok(trendTicks([0], [], false).every(Number.isFinite));
  assert.deepEqual(labelIndices(1, 300), [0]);
  assert.deepEqual(labelIndices(2, 300), [0, 1]);
  assert.ok(labelIndices(24, 300).length < labelIndices(24, 900).length);
});

test("bucket time and authoritative totals", () => {
  assert.equal(bucketTime("2026-12-20T03"), "2026-12-20 03:00");
  assert.equal(bucketTime("2026-12-20"), "2026-12-20");
  const bucket = { totalTokens: 100, costUsd: 0.03, calls: 0 };
  assert.deepEqual((["tokens", "cost", "calls"] as const).map(m => bucketTotal(bucket, m)), [100, 0.03, 0]);
});

test("custom range label repeats a year only when the reader needs it", () => {
  assert.equal(fmtDateRange("2026-12-16", "2026-12-29", 2026), "12-16 → 12-29");
  assert.equal(fmtDateRange("2025-12-16", "2026-01-02", 2026), "2025-12-16 → 01-02");
  assert.equal(fmtDateRange("2024-12-16", "2026-01-02", 2026), "2024-12-16 → 2026-01-02");
  assert.equal(fmtDateRange("", "2026-12-29", 2026), "");
});

test("usage cost labels cover price sources and billing kinds", () => {
  const en = (_zh: string, english: string) => english;
  assert.deepEqual(["reported", "unpriced", "catalog", "custom"].map((k) => priceSourceLabel(k, en)), ["CLI reported", "Unpriced", "List price", "Custom"]);
  assert.deepEqual(["api", "subscription", undefined].map((k) => billingKindLabel(k, en)), ["Pay-as-you-go API", "Subscription", "Unidentified account"]);
});
