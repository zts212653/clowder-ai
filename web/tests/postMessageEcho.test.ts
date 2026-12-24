import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer } from "vite";
import type { Message } from "../src/lib/api.ts";
import { applyTopicStreamEvent } from "../src/lib/topicStream.ts";

interface TopicMessagesState {
  topicId: string | null;
  items: Message[];
  loaded: boolean;
  hasMore: boolean;
  oldestSeq: number;
  loadingOlder: boolean;
}

function makeMessage(id: string, seq: number, content: string): Message {
  return {
    id,
    topicId: "topic-a",
    seq,
    senderType: "user",
    senderName: "Felix",
    content,
    status: "complete",
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
  };
}

async function loadApplyPostMessageEcho(t: TestContext) {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  t.after(() => vite.close());
  const mod = await vite.ssrLoadModule("/src/hooks/topicStreamEcho.ts");
  return mod.applyPostMessageEcho as (
    prev: TopicMessagesState,
    topicId: string,
    res: { message?: Message; queued?: boolean },
  ) => TopicMessagesState;
}

test("applyPostMessageEcho deduplicates POST-first and SSE-first delivery by message id", async (t) => {
  const applyPostMessageEcho = await loadApplyPostMessageEcho(t);
  const existing = makeMessage("m-1", 1, "first");
  const sent = makeMessage("m-2", 2, "second");
  const initial: TopicMessagesState = {
    topicId: "topic-a",
    items: [existing],
    loaded: true,
    hasMore: false,
    oldestSeq: 1,
    loadingOlder: false,
  };

  // POST arrives first, then SSE message_created arrives with same id.
  const afterPost = applyPostMessageEcho(initial, "topic-a", { message: sent });
  assert.deepEqual(afterPost.items.map((m) => m.id), ["m-1", "m-2"]);
  const afterSse = applyTopicStreamEvent(afterPost.items, { type: "message_created", message: sent });
  assert.deepEqual(afterSse.map((m) => m.id), ["m-1", "m-2"]);

  // SSE arrives first, then POST arrives with same id.
  const sseFirstItems = applyTopicStreamEvent(initial.items, { type: "message_created", message: sent });
  const afterLatePost = applyPostMessageEcho(
    { ...initial, items: sseFirstItems },
    "topic-a",
    { message: sent },
  );
  assert.deepEqual(afterLatePost.items.map((m) => m.id), ["m-1", "m-2"]);
});

test("applyPostMessageEcho isolates topic switches and keeps queued entries out of timeline", async (t) => {
  const applyPostMessageEcho = await loadApplyPostMessageEcho(t);
  const sent = makeMessage("m-2", 2, "second");
  const topicBState: TopicMessagesState = {
    topicId: "topic-b",
    items: [makeMessage("b-1", 1, "other")],
    loaded: true,
    hasMore: false,
    oldestSeq: 1,
    loadingOlder: false,
  };

  // Switching to topic-b before topic-a's POST returns must leave topic-b untouched.
  assert.equal(applyPostMessageEcho(topicBState, "topic-a", { message: sent }), topicBState);

  // ADR 017b: queued responses never enter the message timeline.
  const topicAState: TopicMessagesState = { ...topicBState, topicId: "topic-a" };
  assert.equal(
    applyPostMessageEcho(topicAState, "topic-a", { message: sent, queued: true }),
    topicAState,
  );
  assert.equal(applyPostMessageEcho(topicAState, "topic-a", {}), topicAState);
});
