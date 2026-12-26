import assert from "node:assert/strict";
import test from "node:test";
import type { Message, TopicQueueSnapshot } from "../src/lib/api.ts";
import { applyTopicStreamEvent } from "../src/lib/topicStream.ts";
import { makeMessage, withViteSSR } from "./_helpers.ts";

interface TopicMessagesState {
  topicId: string | null;
  items: Message[];
  loaded: boolean;
  hasMore: boolean;
  oldestSeq: number;
  loadingOlder: boolean;
}

interface CachedTopicData {
  items: Message[];
  activeAgents: string[];
  hasMore?: boolean;
  oldestSeq?: number;
}

const msg = (id: string, seq: number, content: string, topicId = "topic-a") =>
  makeMessage({ id, seq, content, topicId, senderType: "user", senderName: "Felix" });

test("postMessageEcho deduplicates POST/SSE races, isolates topic switches/queues, and syncs topic cache", async (t) => {
  await withViteSSR(async (vite) => {
    const mod = await vite.ssrLoadModule("/src/hooks/topicStreamEcho.ts");
    const cache = await vite.ssrLoadModule("/src/lib/viewCache.ts");
    const { applyPostMessageEcho, applySentMessageResult, mergeMonotonicTopicQueue, refreshTopicMessagesAndQueue } = mod as {
      applyPostMessageEcho: (prev: TopicMessagesState, topicId: string, res: { message?: Message; queued?: boolean }) => TopicMessagesState;
      mergeMonotonicTopicQueue: (
        prev: TopicQueueSnapshot | null,
        next: TopicQueueSnapshot | null,
        expectedTopicId?: string | null,
      ) => TopicQueueSnapshot | null;
      applySentMessageResult: (params: {
        topicId: string;
        res: { message?: Message; queued?: boolean; queue?: TopicQueueSnapshot };
        activeTopicId: string | null;
        setTopicQueue: (v: TopicQueueSnapshot | null | ((p: TopicQueueSnapshot | null) => TopicQueueSnapshot | null)) => void;
        setTopicMessages: (v: TopicMessagesState | ((p: TopicMessagesState) => TopicMessagesState)) => void;
      }) => void;
      refreshTopicMessagesAndQueue: (params: {
        topicId: string;
        pageLimit: number;
        activeTopicIdRef: { current: string | null };
        syncActiveMessages: (() => Promise<boolean>) | null;
        setTopicQueue: (v: TopicQueueSnapshot | null | ((p: TopicQueueSnapshot | null) => TopicQueueSnapshot | null)) => void;
      }) => Promise<boolean>;
    };

    // 1. POST-first and SSE-first delivery deduplicate by message id.
    const existing = msg("m-1", 1, "first");
    const sent = msg("m-2", 2, "second");
    const initial: TopicMessagesState = { topicId: "topic-a", items: [existing], loaded: true, hasMore: false, oldestSeq: 1, loadingOlder: false };

    const afterPost = applyPostMessageEcho(initial, "topic-a", { message: sent });
    assert.deepEqual(afterPost.items.map((m) => m.id), ["m-1", "m-2"]);
    assert.deepEqual(applyTopicStreamEvent(afterPost.items, { type: "message_created", message: sent }).map((m) => m.id), ["m-1", "m-2"]);

    const sseFirst = applyTopicStreamEvent(initial.items, { type: "message_created", message: sent });
    assert.deepEqual(applyPostMessageEcho({ ...initial, items: sseFirst }, "topic-a", { message: sent }).items.map((m) => m.id), ["m-1", "m-2"]);

    // 2. Topic switch, mismatched topicId, and ADR 017b queued responses never pollute timeline.
    const topicB: TopicMessagesState = { topicId: "topic-b", items: [msg("b-1", 1, "other", "topic-b")], loaded: true, hasMore: false, oldestSeq: 1, loadingOlder: false };
    assert.equal(applyPostMessageEcho(topicB, "topic-a", { message: sent }), topicB);
    assert.equal(applyPostMessageEcho(initial, "topic-a", { message: msg("x-1", 2, "wrong", "topic-b") }), initial);
    assert.equal(applyPostMessageEcho(initial, "topic-a", { message: sent, queued: true }), initial);

    // 3. applySentMessageResult writes cache only when loaded, and isolates inactive topics.
    const keyA = `${cache.VIEW_CACHE_KEYS.topicMessagesPrefix}topic-a`;
    const keyB = `${cache.VIEW_CACHE_KEYS.topicMessagesPrefix}topic-b`;
    cache.deleteCached(keyA);
    cache.deleteCached(keyB);
    try {
      const queueSnap = { topicId: "topic-a", revision: 1, paused: false, items: [] } as unknown as TopicQueueSnapshot;
      let lastQueue: TopicQueueSnapshot | null = null;
      let state: TopicMessagesState = { ...initial, loaded: false };

      applySentMessageResult({
        topicId: "topic-a",
        res: { message: sent, queue: queueSnap },
        activeTopicId: "topic-a",
        setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
        setTopicMessages: (v) => { state = typeof v === "function" ? v(state) : v; },
      });
      assert.deepEqual(state.items.map((m) => m.id), ["m-1", "m-2"]);
      assert.equal(lastQueue, queueSnap);
      assert.equal(cache.getCached<CachedTopicData>(keyA), undefined);

      state = { ...state, loaded: true };
      applySentMessageResult({
        topicId: "topic-a",
        res: { message: msg("m-3", 3, "third") },
        activeTopicId: "topic-a",
        setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
        setTopicMessages: (v) => { state = typeof v === "function" ? v(state) : v; },
      });
      assert.deepEqual(cache.getCached<CachedTopicData>(keyA)?.items.map((m) => m.id), ["m-1", "m-2", "m-3"]);

      cache.setCached<CachedTopicData>(keyB, { items: [msg("b-1", 1, "b1", "topic-b")], activeAgents: [] });
      lastQueue = null;
      const before = state;
      applySentMessageResult({
        topicId: "topic-b",
        res: { message: msg("b-2", 2, "b2", "topic-b"), queue: { topicId: "topic-b", revision: 2, paused: false, items: [] } as unknown as TopicQueueSnapshot },
        activeTopicId: "topic-a",
        setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
        setTopicMessages: (v) => { state = typeof v === "function" ? v(state) : v; },
      });
      assert.equal(state, before);
      assert.equal(lastQueue, null);
      assert.deepEqual(cache.getCached<CachedTopicData>(keyB)?.items.map((m) => m.id), ["b-1", "b-2"]);

      // 4. refreshTopicMessagesAndQueue updates queue only for active topic and fails on queue error.
      let queueErr = false;
      const qSnap = { topicId: "topic-a", revision: 3, paused: false, items: [] } as unknown as TopicQueueSnapshot;
      t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
        if (String(input).includes("/queue")) {
          return queueErr ? Response.json({ error: "boom" }, { status: 500 }) : Response.json(qSnap);
        }
        return Response.json({ messages: [], hasMore: false });
      });
      lastQueue = null;
      assert.equal(
        await refreshTopicMessagesAndQueue({
          topicId: "topic-b",
          pageLimit: 50,
          activeTopicIdRef: { current: "topic-a" },
          syncActiveMessages: async () => true,
          setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
        }),
        true,
      );
      assert.equal(lastQueue, null, "background topic refresh must not overwrite active topic queue");

      assert.equal(
        await refreshTopicMessagesAndQueue({
          topicId: "topic-a",
          pageLimit: 50,
          activeTopicIdRef: { current: "topic-a" },
          syncActiveMessages: async () => true,
          setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
        }),
        true,
      );
      assert.deepEqual(lastQueue, qSnap);

      queueErr = true;
      assert.equal(
        await refreshTopicMessagesAndQueue({
          topicId: "topic-a",
          pageLimit: 50,
          activeTopicIdRef: { current: "topic-a" },
          syncActiveMessages: async () => true,
          setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
        }),
        false,
      );
      // 5. Monotonic queue guard: v2 SSE arrives first, late v1 snapshot never regresses or crosses topics.
      const qV2 = { topicId: "topic-a", revision: 2, paused: true, pauseReason: "", items: [] } as unknown as TopicQueueSnapshot;
      const qV1 = { topicId: "topic-a", revision: 1, paused: false, pauseReason: "", items: [] } as unknown as TopicQueueSnapshot;
      const qOther = { topicId: "topic-b", revision: 9, paused: false, pauseReason: "", items: [] } as unknown as TopicQueueSnapshot;
      assert.equal(mergeMonotonicTopicQueue(qV2, qV1, "topic-a"), qV2);
      assert.equal(mergeMonotonicTopicQueue(qV2, qOther, "topic-a"), qV2);
      assert.equal(mergeMonotonicTopicQueue(qV1, qV2, "topic-a"), qV2);
      assert.equal(mergeMonotonicTopicQueue(qV2, { ...qV2 }, "topic-a"), qV2);

      // send ack with stale v1 cannot overwrite v2
      lastQueue = qV2;
      applySentMessageResult({
        topicId: "topic-a",
        res: { message: msg("m-4", 4, "fourth"), queue: qV1 },
        activeTopicId: "topic-a",
        setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
        setTopicMessages: (v) => { state = typeof v === "function" ? v(state) : v; },
      });
      assert.equal(lastQueue, qV2);
    } finally {
      cache.deleteCached(keyA);
      cache.deleteCached(keyB);
    }
  });
});
