import assert from "node:assert/strict";
import test from "node:test";
import {
  getMonthDaySkipHint,
  getTimezoneOptions,
  humanizeCron,
  parseVisualCron,
  serializeVisualCron,
} from "../src/lib/scheduleCron.ts";

test("parseVisualCron & serializeVisualCron round-trip all 5 frequencies", () => {
  const cases = [
    "* * * * *",
    "*/5 * * * *",
    "*/15 * * * *",
    "*/30 * * * *",
    "0 * * * *",
    "30 * * * *",
    "15 */2 * * *",
    "0 */6 * * *",
    "0 3 * * *",
    "30 9 * * *",
    "0 10 * * 1",
    "30 9 * * 1,3,5",
    "30 9 * * 1-5",
    "0 9 * * 0-6",
    "30 9 15 * *",
    "0 8 31 * *",
  ];

  for (const expr of cases) {
    const parsed = parseVisualCron(expr);
    assert.ok(parsed, `expected ${expr} to be parsed as visual rule`);
    assert.equal(serializeVisualCron(parsed), expr, `round-trip mismatch for ${expr}`);
  }
});

test("weekly preserves Sunday 0/7, English names, ranges, and all 7 days", () => {
  const sun7 = parseVisualCron("0 9 * * 7");
  assert.ok(sun7);
  assert.equal(sun7.freq, "weekly");
  assert.deepEqual(sun7.days, [0]);
  assert.equal(serializeVisualCron(sun7), "0 9 * * 0");

  const eng = parseVisualCron("30 9 * * MON-FRI");
  assert.ok(eng);
  assert.equal(eng.freq, "weekly");
  assert.deepEqual(eng.days, [1, 2, 3, 4, 5]);
  assert.equal(serializeVisualCron(eng), "30 9 * * 1-5");

  const allSeven = parseVisualCron("0 9 * * 0,1,2,3,4,5,6");
  assert.ok(allSeven);
  assert.equal(allSeven.freq, "weekly");
  assert.deepEqual(allSeven.days, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(serializeVisualCron(allSeven), "0 9 * * 0-6");

  const sunRange = parseVisualCron("0 9 * * 5-7");
  assert.ok(sunRange);
  assert.deepEqual(sunRange.days, [0, 5, 6]);
});

test("parseVisualCron rejects non-whitelist, @presets, and Vixie OR semantics", () => {
  const complex = [
    "",
    "@daily",
    "@hourly",
    "*/7 * * * *",
    "0 */5 * * *",
    "0 9,18 * * 1-5",
    "0 9 15 1 *",
    "0 9 15 * 1", // dom + dow OR semantics
    "0 9 L * *",
    "0 9 * * 1#2",
    "0 9 * * * *",
    "99 * * * *",
  ];
  for (const expr of complex) {
    assert.equal(parseVisualCron(expr), null, `expected null for ${JSON.stringify(expr)}`);
  }
});

test("humanizeCron outputs readable zh-CN and en summaries", () => {
  assert.equal(humanizeCron("0 10 * * 1", "zh-CN"), "每周一 10:00");
  assert.equal(humanizeCron("0 10 * * 1", "en"), "Mon 10:00");
  assert.equal(humanizeCron("30 9 * * 1-5", "zh-CN"), "工作日 09:30");
  assert.equal(humanizeCron("30 9 * * 1-5", "en"), "Weekdays 09:30");
  assert.equal(humanizeCron("0 9 * * 0-6", "zh-CN"), "每周 7 天 09:00");
  assert.equal(humanizeCron("0 9 * * 0-6", "en"), "Weekly (all 7 days) 09:00");
  assert.equal(humanizeCron("*/15 * * * *", "zh-CN"), "每 15 分钟");
  assert.equal(humanizeCron("30 */2 * * *", "zh-CN"), "每 2 小时 :30");
  assert.equal(humanizeCron("0 3 * * *", "zh-CN"), "每天 03:00");
  assert.equal(humanizeCron("0 9 15 * *", "zh-CN"), "每月 15 日 09:00");
  assert.equal(humanizeCron("@daily", "zh-CN"), "每天 00:00");
  assert.equal(humanizeCron("@weekly", "en"), "Sun 00:00");
  assert.equal(humanizeCron("0 9,18 * * 1-5", "zh-CN"), "自定义周期");
  assert.equal(humanizeCron("0 9,18 * * 1-5", "en"), "Custom schedule");
});

test("getTimezoneOptions deduplicates common zones and preserves legacy aliases", () => {
  const opts = getTimezoneOptions("Asia/Chongqing", "zh-CN");
  const values = opts.map((o) => o.value);
  assert.equal(new Set(values).size, values.length, "timezone options must be deduplicated");
  assert.ok(values.includes("Asia/Shanghai"));
  assert.ok(values.includes("UTC"));
  assert.ok(values.includes("Asia/Chongqing"), "legacy alias must be preserved");
});

test("getMonthDaySkipHint warns only for days 29-31", () => {
  assert.equal(getMonthDaySkipHint(28, "zh-CN"), "");
  assert.ok(getMonthDaySkipHint(29, "zh-CN").includes("29"));
  assert.ok(getMonthDaySkipHint(31, "en").includes("31"));
});
