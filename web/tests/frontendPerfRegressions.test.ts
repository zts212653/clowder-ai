import assert from "node:assert/strict";
import test from "node:test";
import type { Message } from "../src/lib/api.ts";
import { mergePrependedMessages, reconcilePagedSnapshot } from "../src/lib/historyWindow.ts";
import {
  applyTopicStreamEvent,
  reconcileTopicMessagesSnapshot,
  type TopicStreamEvent,
} from "../src/lib/topicStream.ts";
import { createTopicStreamBatcher, type StreamAgentTouch } from "../src/lib/topicStreamBatcher.ts";
import { makeMessage } from "./_helpers.ts";

const streamMsg = (overrides: Parameters<typeof makeMessage>[0] = {}) =>
  makeMessage({ agentId: "antigravity", status: "streaming", ...overrides });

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

test("desktop message pagination merges prepended pages without duplicates and preserves loaded history across reconnect snapshots", () => {
  const older = [makeMessage({ id: "m1", seq: 1 }), makeMessage({ id: "m2", seq: 2 }), makeMessage({ id: "m3", seq: 3 })];
  const current = [makeMessage({ id: "m3", seq: 3 }), makeMessage({ id: "m4", seq: 4 }), makeMessage({ id: "m5", seq: 5 })];
  const merged = mergePrependedMessages(older, current);
  assert.deepEqual(merged.map((m) => m.id), ["m1", "m2", "m3", "m4", "m5"]);

  const latestPage = [makeMessage({ id: "m4", seq: 4 }), makeMessage({ id: "m5", seq: 5 }), makeMessage({ id: "m6", seq: 6 })];
  const rec = reconcilePagedSnapshot(merged, false, latestPage, true);
  assert.deepEqual(rec.items.map((m) => m.id), ["m1", "m2", "m3", "m4", "m5", "m6"]);
  assert.equal(rec.hasMore, false);
  assert.equal(rec.oldestSeq, 1);

  const fresh = reconcilePagedSnapshot([], false, latestPage, true);
  assert.deepEqual(fresh.items.map((m) => m.id), ["m4", "m5", "m6"]);
  assert.equal(fresh.hasMore, true);
  assert.equal(fresh.oldestSeq, 4);
});
