import assert from "node:assert/strict";
import test from "node:test";
import { collectActiveScheduleTopicIds } from "../src/lib/scheduleTopics.ts";

test("collectActiveScheduleTopicIds only includes enabled reuse schedules with a topicId", () => {
  const ids = collectActiveScheduleTopicIds([
    { enabled: true, topicMode: "reuse", topicId: "topic-active" },
    { enabled: false, topicMode: "reuse", topicId: "topic-paused" },
    { enabled: true, topicMode: "new", topicId: "topic-new-mode-stale" },
    { enabled: true, topicMode: "reuse", topicId: "" },
    { enabled: true, topicMode: "reuse", topicId: "   " },
    { enabled: true, topicMode: "reuse", topicId: "  topic-trimmed  " },
  ]);

  assert.deepEqual([...ids].sort(), ["topic-active", "topic-trimmed"]);
});

test("collectActiveScheduleTopicIds keeps topic when at least one bound schedule is enabled", () => {
  const mixed = collectActiveScheduleTopicIds([
    { enabled: false, topicMode: "reuse", topicId: "topic-shared" },
    { enabled: true, topicMode: "reuse", topicId: "topic-shared" },
  ]);
  assert.equal(mixed.has("topic-shared"), true);

  const allPaused = collectActiveScheduleTopicIds([
    { enabled: false, topicMode: "reuse", topicId: "topic-shared" },
    { enabled: false, topicMode: "reuse", topicId: "topic-shared" },
  ]);
  assert.equal(allPaused.has("topic-shared"), false);
});
