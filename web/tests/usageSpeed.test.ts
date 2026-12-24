import assert from "node:assert/strict";
import test from "node:test";
import { formatLedgerTimingDetail } from "../src/lib/usageTrend.ts";

test("formatLedgerTimingDetail appends API and tool durations only when present", () => {
  assert.equal(
    formatLedgerTimingDetail({ ttftMs: 5900, toolCalls: 13 }, "zh-CN"),
    "5.9s / 13 次",
  );
  assert.equal(
    formatLedgerTimingDetail({ ttftMs: 5900, toolCalls: 13 }, "en"),
    "5.9s / 13",
  );
  assert.equal(
    formatLedgerTimingDetail({ ttftMs: 5900, toolCalls: 13, toolDurationMs: 125000 }, "zh-CN"),
    "5.9s / 13 次 · 工具 2m 5s",
  );
  assert.equal(
    formatLedgerTimingDetail({ ttftMs: 7400, toolCalls: 4, apiDurationMs: 8200 }, "en"),
    "7.4s / 4 · API 8.2s",
  );
  assert.equal(
    formatLedgerTimingDetail(
      { ttftMs: 5000, toolCalls: 6, apiDurationMs: 10000, toolDurationMs: 30000 },
      "zh-CN",
    ),
    "5.0s / 6 次 · API 10.0s · 工具 30.0s",
  );
});
