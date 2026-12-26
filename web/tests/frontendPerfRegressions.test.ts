import assert from "node:assert/strict";
import test from "node:test";
import type { Message, SuggestTask } from "../src/lib/api.ts";
import { mergePrependedMessages, reconcilePagedSnapshot } from "../src/lib/historyWindow.ts";
import { createSuggestTaskRefreshController } from "../src/lib/smartGroups.ts";
import {
  applyTopicStreamEvent,
  reconcileTopicMessagesSnapshot,
  type TopicStreamEvent,
} from "../src/lib/topicStream.ts";
import { createTopicStreamBatcher, type StreamAgentTouch } from "../src/lib/topicStreamBatcher.ts";
import { makeMessage } from "./_helpers.ts";

const streamMsg = (overrides: Parameters<typeof makeMessage>[0] = {}) =>
  makeMessage({ agentId: "antigravity", status: "streaming", ...overrides });

function makeSuggestTask(status: SuggestTask["status"], runId = "run-1"): SuggestTask {
  return {
    projectId: "proj-1",
    runId,
    agentId: "antigravity",
    status,
    stage: status === "done" ? "completed" : "grouping",
    processedTopics: status === "done" ? 10 : 4,
    totalTopics: 10,
    elapsedMs: 1200,
    options: { scope: "ungrouped", mode: "prefer_existing", granularity: "auto" },
    assignments: [],
    otherGroup: "其他",
  };
}

test("topicStreamBatcher renders first token immediately, coalesces same-frame deltas, and settles done synchronously in order", () => {
  const scheduled = new Map<number, () => void>();
  let nextFrameId = 1;
  let canceledCount = 0;
  const flushes: Array<{ events: TopicStreamEvent[]; touches: StreamAgentTouch[] }> = [];

  const batcher = createTopicStreamBatcher({
    scheduleFrame: (cb) => {
      const id = nextFrameId++;
      scheduled.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      if (scheduled.delete(id)) canceledCount += 1;
    },
    onFlush: (events, touches) => flushes.push({ events, touches }),
  });

  batcher.enqueue({ type: "message_created", message: streamMsg({ id: "m1", seq: 2 }) });
  assert.equal(flushes.length, 1);
  assert.equal(scheduled.size, 0);

  batcher.enqueue(
    { type: "delta", delta: { messageId: "m1", agentId: "antigravity", kind: "text", text: "首", rev: 1, timestamp: "2026-12-20T00:00:01.000Z" } },
    { agentId: "antigravity", messageId: "m1", timestamp: "2026-12-20T00:00:01.000Z" },
  );
  assert.equal(flushes.length, 2);
  assert.equal(scheduled.size, 0);

  for (let i = 2; i <= 31; i += 1) {
    const ts = `2026-12-20T00:00:${String(i).padStart(2, "0")}.000Z`;
    batcher.enqueue(
      { type: "delta", delta: { messageId: "m1", agentId: "antigravity", kind: "text", text: `[${i}]`, rev: i, timestamp: ts } },
      { agentId: "antigravity", messageId: "m1", timestamp: ts },
    );
  }
  assert.equal(flushes.length, 2);
  assert.equal(scheduled.size, 1);

  const [frameCb] = Array.from(scheduled.values());
  scheduled.clear();
  frameCb();
  assert.equal(flushes.length, 3);
  assert.equal(flushes[2].events.length, 30);
  assert.equal(flushes[2].touches.length, 1);

  let items: Message[] = [];
  for (const batch of flushes) {
    for (const ev of batch.events) items = applyTopicStreamEvent(items, ev);
  }
  const expectedTail = Array.from({ length: 30 }, (_, idx) => `[${idx + 2}]`).join("");
  assert.equal(items[0].content, `首${expectedTail}`);
  assert.equal(items[0].streamRev, 31);

  batcher.enqueue({ type: "delta", delta: { messageId: "m1", agentId: "antigravity", kind: "text", text: "尾", rev: 32 } });
  batcher.enqueue({
    type: "message_done",
    message: streamMsg({ id: "m1", seq: 2, status: "complete", content: `首${expectedTail}尾`, streamRev: 32 }),
  });
  assert.equal(canceledCount, 1);
  assert.equal(scheduled.size, 0);
  assert.deepEqual(flushes[3].events.map((e) => e.type), ["delta", "message_done"]);
});

test("topicStreamBatcher preserves raw streamRev for snapshot reconciliation and stops cleanly on clearPending/dispose", () => {
  const scheduled = new Map<number, () => void>();
  let nextFrameId = 1;
  const activeSyncEvents: TopicStreamEvent[] = [];
  const flushes: TopicStreamEvent[][] = [];

  const batcher = createTopicStreamBatcher({
    scheduleFrame: (cb) => {
      const id = nextFrameId++;
      scheduled.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      scheduled.delete(id);
    },
    onFlush: (events) => flushes.push(events),
  });

  const dispatch = (ev: TopicStreamEvent) => {
    activeSyncEvents.push(ev);
    batcher.enqueue(ev);
  };
  dispatch({ type: "delta", delta: { messageId: "m1", agentId: "a1", kind: "text", text: "A", rev: 1 } });
  dispatch({ type: "delta", delta: { messageId: "m1", agentId: "a1", kind: "text", text: "B", rev: 2 } });
  dispatch({ type: "delta", delta: { messageId: "m1", agentId: "a1", kind: "text", text: "C", rev: 3 } });

  batcher.clearPending();
  assert.equal(scheduled.size, 0);

  const reconciled = reconcileTopicMessagesSnapshot([streamMsg({ id: "m1", seq: 1, content: "A", streamRev: 1 })], activeSyncEvents);
  assert.equal(reconciled[0].content, "ABC");
  assert.equal(reconciled[0].streamRev, 3);

  batcher.dispose();
  const prevFlushCount = flushes.length;
  batcher.enqueue({ type: "delta", delta: { messageId: "m2", agentId: "a1", kind: "text", text: "X", rev: 1 } });
  assert.equal(flushes.length, prevFlushCount);
  assert.equal(scheduled.size, 0);
});

test("suggestTaskRefreshController coalesces overlapping slow polls/events and drops stale polls after local mutation", async () => {
  const inflight: Array<PromiseWithResolvers<SuggestTask>> = [];
  const applied: SuggestTask[] = [];
  const controller = createSuggestTaskRefreshController<SuggestTask>(
    () => {
      const d = Promise.withResolvers<SuggestTask>();
      inflight.push(d);
      return d.promise;
    },
    (_projectId, task) => applied.push(task),
  );

  const p1 = controller.refresh("proj-1");
  for (let i = 0; i < 7; i += 1) void controller.refresh("proj-1");
  assert.equal(inflight.length, 1);

  inflight[0].resolve(makeSuggestTask("running"));
  await p1;
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(inflight.length, 2);

  inflight[1].resolve(makeSuggestTask("done"));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(applied.map((t) => t.status), ["running", "done"]);

  // Local mutation (e.g. cancel) invalidates in-flight poll; StrictMode dispose -> activate resumes cleanly.
  applied.length = 0;
  const req = controller.refresh("proj-1");
  controller.markMutation("proj-1");
  inflight.at(-1)!.resolve(makeSuggestTask("running"));
  await req;
  assert.equal(applied.length, 0);

  controller.dispose();
  controller.activate();
  const req2 = controller.refresh("proj-1");
  inflight.at(-1)!.resolve(makeSuggestTask("done"));
  await req2;
  assert.equal(applied[0]?.status, "done");
});

test("suggestTaskRefreshController polls each active project independently so a hung project never stalls others", async () => {
  let bCalls = 0;
  const appliedByProject: Record<string, SuggestTask["status"][]> = {};
  const controller = createSuggestTaskRefreshController<SuggestTask>(
    (projectId) => {
      if (projectId === "proj-a") return new Promise<SuggestTask>(() => {});
      bCalls += 1;
      return Promise.resolve({ ...makeSuggestTask(bCalls >= 3 ? "done" : "running"), projectId });
    },
    (projectId, task) => {
      (appliedByProject[projectId] ??= []).push(task.status);
    },
  );
  try {
    controller.syncPolling(["proj-a", "proj-b"], 15);
    await new Promise((r) => setTimeout(r, 90));
    assert.ok(bCalls >= 3);
    assert.equal(appliedByProject["proj-b"]?.at(-1), "done");
  } finally {
    controller.dispose();
  }
});

test("desktop message pagination merges prepended pages without duplicates and preserves loaded history across reconnect snapshots", () => {
  const older = [
    streamMsg({ id: "m1", seq: 1, status: "complete" }),
    streamMsg({ id: "m2", seq: 2, status: "complete" }),
    streamMsg({ id: "m3", seq: 3, status: "complete" }),
  ];
  const current = [
    streamMsg({ id: "m3", seq: 3, status: "complete" }),
    streamMsg({ id: "m4", seq: 4, status: "complete" }),
    streamMsg({ id: "m5", seq: 5, status: "complete" }),
  ];
  const merged = mergePrependedMessages(older, current);
  assert.deepEqual(merged.map((m) => m.id), ["m1", "m2", "m3", "m4", "m5"]);

  const latestPage = [
    streamMsg({ id: "m4", seq: 4, status: "complete" }),
    streamMsg({ id: "m5", seq: 5, status: "complete" }),
    streamMsg({ id: "m6", seq: 6, status: "complete" }),
  ];
  const rec = reconcilePagedSnapshot(merged, false, latestPage, true);
  assert.deepEqual(rec.items.map((m) => m.id), ["m1", "m2", "m3", "m4", "m5", "m6"]);
  assert.equal(rec.hasMore, false);
  assert.equal(rec.oldestSeq, 1);

  const fresh = reconcilePagedSnapshot([], false, latestPage, true);
  assert.deepEqual(fresh.items.map((m) => m.id), ["m4", "m5", "m6"]);
  assert.equal(fresh.hasMore, true);
  assert.equal(fresh.oldestSeq, 4);
  assert.equal(fresh.keptOlder, false);
});

test("reconcilePagedSnapshot prevents 60->62 gap, stale streaming, empty-tail seq bug, and handles deletion gaps", () => {
  // 1. Old 1..60 (60 streaming) vs new 62..121 (hasMore=true): drop stale prefix, no fake continuity, no stuck streaming.
  const oldPage = Array.from({ length: 60 }, (_, i) =>
    streamMsg({ id: `m${i + 1}`, seq: i + 1, status: i === 59 ? "streaming" : "complete" }),
  );
  const newTail = Array.from({ length: 60 }, (_, i) =>
    streamMsg({ id: `m${62 + i}`, seq: 62 + i, status: "complete" }),
  );
  const gapRes = reconcilePagedSnapshot(oldPage, false, newTail, true, { rawSnapshot: newTail });
  assert.equal(gapRes.keptOlder, false);
  assert.equal(gapRes.replaced, true);
  assert.equal(gapRes.hasMore, true);
  assert.equal(gapRes.oldestSeq, 62);
  assert.equal(gapRes.items.length, 60);
  assert.equal(gapRes.items.some((m) => m.status === "streaming"), false);

  // 2. Legal deletion gap inside overlap: seq 59..60 missing from old, but seq 58 overlaps by ID/seq -> keep older.
  const oldWithDeleteGap = [
    streamMsg({ id: "m50", seq: 50, status: "complete" }),
    streamMsg({ id: "m62", seq: 62, status: "complete" }),
  ];
  const rawAfterDelete = [
    streamMsg({ id: "m62", seq: 62, status: "complete" }),
    streamMsg({ id: "m65", seq: 65, status: "complete" }),
  ];
  const deleteRes = reconcilePagedSnapshot(oldWithDeleteGap, true, rawAfterDelete, true, {
    rawSnapshot: rawAfterDelete,
  });
  assert.equal(deleteRes.keptOlder, true);
  assert.equal(deleteRes.replaced, false);
  assert.deepEqual(deleteRes.items.map((m) => m.id), ["m50", "m62", "m65"]);

  // 3. Empty streaming message moved to tail ([2, 3, 1]) still computes maxPositiveSeq=3 cleanly.
  const reorderedBaseline = [
    streamMsg({ id: "m2", seq: 2, status: "complete" }),
    streamMsg({ id: "m3", seq: 3, status: "complete" }),
    streamMsg({ id: "m1", seq: 1, status: "streaming", content: "" }),
  ];
  const rawWindow = [
    streamMsg({ id: "m3", seq: 3, status: "complete" }),
    streamMsg({ id: "m4", seq: 4, status: "complete" }),
  ];
  const reorderRes = reconcilePagedSnapshot(reorderedBaseline, true, rawWindow, true, {
    rawSnapshot: rawWindow,
  });
  assert.equal(reorderRes.keptOlder, false);
  assert.equal(reorderRes.replaced, true, "retained seq 1 is still streaming, must replace with raw tail");
  assert.deepEqual(reorderRes.items.map((m) => m.id), ["m3", "m4"]);

  // 4. Mid-sync SSE event (seq 122) cannot forge overlap when rawSnapshot is 62..121.
  const withMidSyncEvent = [...newTail, streamMsg({ id: "m122", seq: 122, status: "streaming" })];
  const midSyncRes = reconcilePagedSnapshot(oldPage, false, withMidSyncEvent, true, {
    rawSnapshot: newTail,
  });
  assert.equal(midSyncRes.keptOlder, false);
  assert.equal(midSyncRes.replaced, true);
  assert.equal(midSyncRes.oldestSeq, 62);
  assert.equal(midSyncRes.hasMore, true);

  // 5. Empty rawSnapshot drops stale old items and adopts server hasMore.
  const emptyRes = reconcilePagedSnapshot(oldPage, true, [], false, { rawSnapshot: [] });
  assert.equal(emptyRes.replaced, true);
  assert.equal(emptyRes.keptOlder, false);
  assert.equal(emptyRes.hasMore, false);
  assert.equal(emptyRes.items.length, 0);

  // 6. Promoted empty streaming message (m60 seq 60 -> seq 121): must NOT claim overlap or drop 61.
  const promotedTail = [
    ...Array.from({ length: 59 }, (_, i) => streamMsg({ id: `m${62 + i}`, seq: 62 + i, status: "complete" })),
    streamMsg({ id: "m60", seq: 121, status: "complete" }),
  ];
  const promotedRes = reconcilePagedSnapshot(oldPage, false, promotedTail, true, {
    rawSnapshot: promotedTail,
  });
  assert.equal(promotedRes.keptOlder, false);
  assert.equal(promotedRes.replaced, true);
  assert.equal(promotedRes.hasMore, true);
  assert.equal(promotedRes.oldestSeq, 62);
  assert.equal(promotedRes.items.length, 60);

  // 7. Complete server snapshot ([2], hasMore=false) must NOT resurrect deleted #1 from old [1, 2].
  const prevTwo = [
    streamMsg({ id: "m1", seq: 1, status: "complete" }),
    streamMsg({ id: "m2", seq: 2, status: "complete" }),
  ];
  const serverOneComplete = [streamMsg({ id: "m2", seq: 2, status: "complete" })];
  const deletedRes = reconcilePagedSnapshot(prevTwo, false, serverOneComplete, false, {
    rawSnapshot: serverOneComplete,
  });
  assert.equal(deletedRes.keptOlder, false);
  assert.equal(deletedRes.replaced, true);
  assert.equal(deletedRes.hasMore, false);
  assert.deepEqual(deletedRes.items.map((m) => m.id), ["m2"]);
});
