import assert from "node:assert/strict";
import test from "node:test";
import { parseVisualCron, serializeVisualCron } from "../src/lib/scheduleCron.ts";
import {
  canCommitTimeForTask,
  createSerialSaveQueue,
  resolveCreateTimeBlock,
  resolvePropSyncValue,
} from "../src/components/schedules/scheduleEditorGuards.ts";

test("parseVisualCron & serializeVisualCron round-trip 5 frequencies, normalize weekdays, and reject Vixie OR/complex cron", () => {
  for (const expr of [
    "* * * * *",
    "*/5 * * * *",
    "*/15 * * * *",
    "*/30 * * * *",
    "0 * * * *",
    "15 */2 * * *",
    "0 */6 * * *",
    "30 9 * * *",
    "0 10 * * 1",
    "30 9 * * 1,3,5",
    "30 9 * * 1-5",
    "0 9 * * 0-6",
    "30 9 15 * *",
    "0 8 31 * *",
  ]) {
    const parsed = parseVisualCron(expr);
    assert.ok(parsed, `expected ${expr} to parse`);
    assert.equal(serializeVisualCron(parsed), expr, `round-trip mismatch for ${expr}`);
  }

  // Sunday 7, English weekday ranges, and Sunday-ending ranges normalize cleanly.
  assert.equal(serializeVisualCron(parseVisualCron("0 9 * * 7")!), "0 9 * * 0");
  assert.equal(serializeVisualCron(parseVisualCron("30 9 * * MON-FRI")!), "30 9 * * 1-5");
  assert.deepEqual(parseVisualCron("0 9 * * 5-7")?.days, [0, 5, 6]);
  assert.deepEqual(parseVisualCron("0 9 * * SAT-SUN")?.days, [0, 6]);
  assert.deepEqual(parseVisualCron("0 9 * * FRI-SUN")?.days, [0, 5, 6]);
  assert.deepEqual(parseVisualCron("0 9 * * MON-SUN")?.days, [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(parseVisualCron("0 9 * * 6-0")?.days, [0, 6]);
  assert.deepEqual(parseVisualCron("0 9 * * 7-0")?.days, [0]);
  assert.deepEqual(parseVisualCron("0 9 * * SUN-SUN")?.days, [0]);

  // Complex, non-whitelist, @presets, and Vixie OR (dom + dow) must return null to avoid silent cron corruption.
  for (const complex of [
    "",
    "@daily",
    "*/7 * * * *",
    "0 */5 * * *",
    "0 9,18 * * 1-5",
    "0 9 15 1 *",
    "0 9 15 * 1",
    "0 9 L * *",
    "0 9 * * 1#2",
    "0 9 * * * *",
    "99 * * * *",
    "0 9 * * FRI-MON",
    "0 9 * * 7-1",
  ]) {
    assert.equal(parseVisualCron(complex), null, `expected null for ${JSON.stringify(complex)}`);
  }
});

test("createSerialSaveQueue serializes writes and coalesces to latest draft without out-of-order overwrite", async () => {
  const started: string[] = [];
  const committed: string[] = [];
  const resolvers: Array<() => void> = [];
  const settledEvents: Array<{ value: string; hasMore: boolean }> = [];

  const queue = createSerialSaveQueue<string>({
    write: (value) =>
      new Promise<void>((resolve) => {
        started.push(value);
        resolvers.push(() => {
          committed.push(value);
          resolve();
        });
      }),
    onSettled: (value, _ok, _err, hasMore) => settledEvents.push({ value, hasMore }),
  });

  queue.enqueue("04:00");
  queue.enqueue("04:30");
  queue.enqueue("05:00");
  assert.deepEqual(started, ["04:00"]);
  assert.equal(queue.isBusy(), true);

  resolvers.shift()!();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(started, ["04:00", "05:00"]);

  resolvers.shift()!();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(committed, ["04:00", "05:00"]);
  assert.equal(queue.isBusy(), false);
  assert.deepEqual(settledEvents, [
    { value: "04:00", hasMore: true },
    { value: "05:00", hasMore: false },
  ]);
});

test("schedule editor guards block cross-task commits, pending/errored creation, and clobbered typing", () => {
  assert.equal(canCommitTimeForTask("sched-a", "sched-b"), false);
  assert.equal(canCommitTimeForTask("", "sched-b"), false);
  assert.equal(canCommitTimeForTask("sched-b", "sched-b"), true);

  assert.equal(resolveCreateTimeBlock({ error: "", pending: false }), "ok");
  assert.equal(resolveCreateTimeBlock({ error: "", pending: true }), "pending");
  assert.equal(resolveCreateTimeBlock({ error: "invalid cron", pending: false }), "error");
  assert.equal(resolveCreateTimeBlock({ error: "invalid cron", pending: true }), "error");

  assert.equal(resolvePropSyncValue("0 3 * * *", "0 3 * * *", "0 7 * * *", false), "0 7 * * *");
  assert.equal(resolvePropSyncValue("0 3 * * *", "0 8 * * *", "0 7 * * *", false), "0 8 * * *");
  assert.equal(resolvePropSyncValue("0 3 * * *", "0 8 * * *", "0 9", true), "0 9");
});
