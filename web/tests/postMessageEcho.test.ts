import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createServer } from "vite";
import type { Message, TopicQueueSnapshot } from "../src/lib/api.ts";
import { applyTopicStreamEvent } from "../src/lib/topicStream.ts";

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

function makeMessage(id: string, seq: number, content: string, topicId = "topic-a"): Message {
  return {
    id,
    topicId,
    seq,
    senderType: "user",
    senderName: "Felix",
    content,
    status: "complete",
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
  };
}

async function loadEchoModule(t: TestContext) {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  t.after(() => vite.close());
  const mod = await vite.ssrLoadModule("/src/hooks/topicStreamEcho.ts");
  const cacheMod = await vite.ssrLoadModule("/src/lib/viewCache.ts");
  return {
    cache: cacheMod as {
      VIEW_CACHE_KEYS: { topicMessagesPrefix: string };
      getCached: <T>(key: string) => T | undefined;
      setCached: <T>(key: string, value: T) => void;
      deleteCached: (key: string) => void;
    },
    applyPostMessageEcho: mod.applyPostMessageEcho as (
      prev: TopicMessagesState,
      topicId: string,
      res: { message?: Message; queued?: boolean },
    ) => TopicMessagesState,
    applySentMessageResult: mod.applySentMessageResult as (params: {
      topicId: string;
      res: { message?: Message; queued?: boolean; queue?: TopicQueueSnapshot };
      activeTopicId: string | null;
      setTopicQueue: (value: TopicQueueSnapshot | null | ((prev: TopicQueueSnapshot | null) => TopicQueueSnapshot | null)) => void;
      setTopicMessages: (value: TopicMessagesState | ((prev: TopicMessagesState) => TopicMessagesState)) => void;
    }) => void,
    refreshTopicMessagesAndQueue: mod.refreshTopicMessagesAndQueue as (params: {
      topicId: string;
      pageLimit: number;
      activeTopicIdRef: { current: string | null };
      syncActiveMessages: (() => Promise<boolean>) | null;
      setTopicQueue: (value: TopicQueueSnapshot | null | ((prev: TopicQueueSnapshot | null) => TopicQueueSnapshot | null)) => void;
    }) => Promise<boolean>,
  };
}

test("applyPostMessageEcho deduplicates POST-first and SSE-first delivery by message id", async (t) => {
  const { applyPostMessageEcho } = await loadEchoModule(t);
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

test("applyPostMessageEcho isolates topic switches, mismatched topicId, and keeps queued entries out of timeline", async (t) => {
  const { applyPostMessageEcho } = await loadEchoModule(t);
  const sent = makeMessage("m-2", 2, "second", "topic-a");
  const topicBState: TopicMessagesState = {
    topicId: "topic-b",
    items: [makeMessage("b-1", 1, "other", "topic-b")],
    loaded: true,
    hasMore: false,
    oldestSeq: 1,
    loadingOlder: false,
  };

  // Switching to topic-b before topic-a's POST returns must leave topic-b untouched.
  assert.equal(applyPostMessageEcho(topicBState, "topic-a", { message: sent }), topicBState);

  const topicAState: TopicMessagesState = { ...topicBState, topicId: "topic-a" };
  // Mismatched message.topicId is ignored.
  assert.equal(
    applyPostMessageEcho(topicAState, "topic-a", { message: makeMessage("x-1", 2, "wrong", "topic-b") }),
    topicAState,
  );
  // ADR 017b: queued responses never enter the message timeline.
  assert.equal(
    applyPostMessageEcho(topicAState, "topic-a", { message: sent, queued: true }),
    topicAState,
  );
  assert.equal(applyPostMessageEcho(topicAState, "topic-a", {}), topicAState);
});

test("applySentMessageResult handles active/loaded/inactive cache writes and queue isolation", async (t) => {
  const { applySentMessageResult, cache } = await loadEchoModule(t);
  const { VIEW_CACHE_KEYS, getCached, setCached, deleteCached } = cache;
  const keyA = `${VIEW_CACHE_KEYS.topicMessagesPrefix}topic-a`;
  const keyB = `${VIEW_CACHE_KEYS.topicMessagesPrefix}topic-b`;
  deleteCached(keyA);
  deleteCached(keyB);
  t.after(() => {
    deleteCached(keyA);
    deleteCached(keyB);
  });

  const queueSnap = { topicId: "topic-a", revision: 1, paused: false, items: [] } as unknown as TopicQueueSnapshot;
  let lastQueue: TopicQueueSnapshot | null = null;
  let state: TopicMessagesState = {
    topicId: "topic-a",
    items: [makeMessage("m-1", 1, "first", "topic-a")],
    loaded: false,
    hasMore: false,
    oldestSeq: 1,
    loadingOlder: false,
  };

  // Active topic with loaded=false updates state without writing cache.
  applySentMessageResult({
    topicId: "topic-a",
    res: { message: makeMessage("m-2", 2, "second", "topic-a"), queue: queueSnap },
    activeTopicId: "topic-a",
    setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
    setTopicMessages: (v) => { state = typeof v === "function" ? v(state) : v; },
  });
  assert.deepEqual(state.items.map((m) => m.id), ["m-1", "m-2"]);
  assert.equal(lastQueue, queueSnap);
  assert.equal(getCached<CachedTopicData>(keyA), undefined);

  // Active topic with loaded=true writes cache.
  state = { ...state, loaded: true };
  applySentMessageResult({
    topicId: "topic-a",
    res: { message: makeMessage("m-3", 3, "third", "topic-a") },
    activeTopicId: "topic-a",
    setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
    setTopicMessages: (v) => { state = typeof v === "function" ? v(state) : v; },
  });
  assert.deepEqual(getCached<CachedTopicData>(keyA)?.items.map((m) => m.id), ["m-1", "m-2", "m-3"]);

  // Inactive topic leaves active state & queue untouched, writes original topic cache only.
  setCached<CachedTopicData>(keyB, { items: [makeMessage("b-1", 1, "b1", "topic-b")], activeAgents: [] });
  lastQueue = null;
  const beforeSwitch = state;
  applySentMessageResult({
    topicId: "topic-b",
    res: {
      message: makeMessage("b-2", 2, "b2", "topic-b"),
      queue: { topicId: "topic-b", revision: 2, paused: false, items: [] } as unknown as TopicQueueSnapshot,
    },
    activeTopicId: "topic-a",
    setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
    setTopicMessages: (v) => { state = typeof v === "function" ? v(state) : v; },
  });
  assert.equal(state, beforeSwitch);
  assert.equal(lastQueue, null);
  assert.deepEqual(getCached<CachedTopicData>(keyB)?.items.map((m) => m.id), ["b-1", "b-2"]);

  // Mismatched message.topicId is ignored even for active topic.
  applySentMessageResult({
    topicId: "topic-a",
    res: { message: makeMessage("x-1", 9, "wrong", "topic-b") },
    activeTopicId: "topic-a",
    setTopicQueue: () => {},
    setTopicMessages: (v) => { state = typeof v === "function" ? v(state) : v; },
  });
  assert.deepEqual(state.items.map((m) => m.id), ["m-1", "m-2", "m-3"]);
});

test("refreshTopicMessagesAndQueue handles success, queue failure, and inactive topic isolation", async (t) => {
  const { refreshTopicMessagesAndQueue } = await loadEchoModule(t);
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const queueSnap = { topicId: "topic-a", revision: 3, paused: false, items: [] } as unknown as TopicQueueSnapshot;
  let lastQueue: TopicQueueSnapshot | null = null;
  let synced = 0;
  const requestedUrls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes("/queue")) {
      return new Response(JSON.stringify(queueSnap), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ messages: [], hasMore: false }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  // Active success: syncs active messages and updates queue.
  const ok = await refreshTopicMessagesAndQueue({
    topicId: "topic-a",
    pageLimit: 50,
    activeTopicIdRef: { current: "topic-a" },
    syncActiveMessages: async () => {
      synced += 1;
      return true;
    },
    setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
  });
  assert.equal(ok, true);
  assert.equal(synced, 1);
  assert.deepEqual(lastQueue, queueSnap);

  // Inactive topic: does not call active sync or overwrite active queue.
  lastQueue = null;
  requestedUrls.length = 0;
  const inactiveOk = await refreshTopicMessagesAndQueue({
    topicId: "topic-b",
    pageLimit: 50,
    activeTopicIdRef: { current: "topic-a" },
    syncActiveMessages: async () => {
      synced += 1;
      return true;
    },
    setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
  });
  assert.equal(inactiveOk, true);
  assert.equal(synced, 1);
  assert.equal(lastQueue, null);
  assert.ok(requestedUrls.some((u) => u.includes("/topics/topic-b/messages")));

  // Queue failure returns false even when messages refresh succeeds.
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/queue")) {
      return new Response(JSON.stringify({ error: "boom" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ messages: [], hasMore: false }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const failOk = await refreshTopicMessagesAndQueue({
    topicId: "topic-a",
    pageLimit: 50,
    activeTopicIdRef: { current: "topic-a" },
    syncActiveMessages: async () => true,
    setTopicQueue: (v) => { lastQueue = typeof v === "function" ? v(lastQueue) : v; },
  });
  assert.equal(failOk, false);
});
