import assert from "node:assert/strict";
import test from "node:test";
import type { Message, TopicQueueSnapshot } from "../src/lib/api.ts";
import { makeMessage, withViteSSR } from "./_helpers.ts";

const msg = (id: string, seq: number, status: Message["status"] = "complete", topicId = "tp-1") =>
  makeMessage({ id, seq, status, topicId, senderType: "agent", senderName: "Agent", content: `c-${seq}` });

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("topicStreamController reconciles gap, pre-ready completion, agent status, queue revision, and stale tokens", async (t) => {
  await withViteSSR(async (vite) => {
    const ctrlMod = await vite.ssrLoadModule("/src/hooks/topicStreamController.ts");
    const { createTopicStreamController } = ctrlMod as typeof import("../src/hooks/topicStreamController.ts");

    const pendingResponses: Array<ReturnType<typeof deferred<Response>>> = [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/messages")) {
        const d = deferred<Response>();
        pendingResponses.push(d);
        return d.promise;
      }
      if (url.includes("/approvals")) {
        return Response.json({ approvals: [] });
      }
      return Response.json({});
    });

    const oldBaseline = Array.from({ length: 60 }, (_, i) =>
      msg(`m${i + 1}`, i + 1, i === 59 ? "streaming" : "complete"),
    );
    let msgState = {
      topicId: "tp-1" as string | null,
      items: oldBaseline,
      loaded: true,
      hasMore: false,
      oldestSeq: 1,
      loadingOlder: false,
    };
    let activeState: { topicId: string | null; agents: string[]; states: Record<string, never> } = {
      topicId: "tp-1",
      agents: ["agent-a"],
      states: {},
    };
    let queueState: TopicQueueSnapshot | null = null;
    let replacedCount = 0;

    const controller = createTopicStreamController({
      topicId: "tp-1",
      topicCacheKey: "topic_messages:tp-1",
      isCancelled: () => false,
      activeTopicIdRef: { current: "tp-1" },
      getBaselineState: () => msgState,
      onSnapshotReplaced: () => {
        replacedCount += 1;
      },
      setTopicMessages: (v) => {
        msgState = typeof v === "function" ? v(msgState) : v;
      },
      setTopicActive: (v) => {
        activeState = (typeof v === "function" ? v(activeState as never) : v) as typeof activeState;
      },
      setTopicQueue: (v) => {
        queueState = typeof v === "function" ? v(queueState) : v;
      },
      setTopicApprovals: () => {},
    });

    try {
      // First sync starts (token 1), second sync supersedes it (token 2) while buffered events arrive.
      const sync1 = controller.syncMessagesSnapshot();
      const sync2 = controller.syncMessagesSnapshot();

      // During sync2: message_done completes seq 121, agent goes idle, queue v2 arrives.
      controller.dispatchStreamEvent({
        type: "message_done",
        message: msg("m121", 121, "complete"),
      });
      controller.recordAgentStatus({
        agentId: "agent-a",
        status: "idle",
      });
      const qV2 = {
        topicId: "tp-1",
        revision: 2,
        paused: true,
        pauseReason: "",
        items: [],
      } as unknown as TopicQueueSnapshot;
      const qV1 = {
        topicId: "tp-1",
        revision: 1,
        paused: false,
        pauseReason: "",
        items: [],
      } as unknown as TopicQueueSnapshot;
      controller.recordQueueUpdate(qV2);

      // Resolve token 2 first with gap 62..121 (121 still streaming on server snapshot, stale queue v1).
      const tail = Array.from({ length: 60 }, (_, i) =>
        msg(`m${62 + i}`, 62 + i, i === 59 ? "streaming" : "complete"),
      );
      pendingResponses[1].resolve(
        Response.json({
          messages: tail,
          hasMore: true,
          oldestSeq: 62,
          activeAgents: ["agent-a"],
          activeAgentStates: {},
          queue: qV1,
        }),
      );
      const res2 = await sync2;
      assert.equal(res2.ok, true);
      assert.equal(res2.replaced, true);
      assert.equal(replacedCount, 1);
      assert.equal(res2.hasMore, true);
      assert.equal(res2.oldestSeq, 62);
      assert.equal(res2.maxSeq, 121);
      assert.equal(msgState.items.length, 60);
      assert.equal(msgState.items.at(-1)?.status, "complete", "buffered message_done must win over snapshot");
      assert.deepEqual(activeState.agents, [], "buffered agent idle must win over snapshot");
      assert.equal((queueState as TopicQueueSnapshot | null)?.revision, 2, "stale queue v1 must not overwrite buffered v2");

      // Late token 1 response arrives with old data: must be completely ignored.
      pendingResponses[0].resolve(
        Response.json({
          messages: oldBaseline,
          hasMore: false,
          oldestSeq: 1,
          activeAgents: ["agent-a"],
          activeAgentStates: {},
          queue: qV1,
        }),
      );
      const res1 = await sync1;
      assert.equal(res1.ok, false);
      assert.equal(msgState.oldestSeq, 62);
      assert.equal(msgState.hasMore, true);
      assert.deepEqual(activeState.agents, []);
      assert.equal((queueState as TopicQueueSnapshot | null)?.revision, 2);

      // 3. Cross-sync isolation: stale streaming/rev0 & working from sync A must NOT replay into sync B.
      const syncA = controller.syncMessagesSnapshot();
      const idxA = pendingResponses.length - 1;
      controller.dispatchStreamEvent({
        type: "message_created",
        message: { ...msg("m121", 121, "streaming"), streamRev: 0 },
      });
      controller.recordAgentStatus({
        agentId: "agent-a",
        status: "working",
      });

      const syncB = controller.syncMessagesSnapshot();
      const idxB = pendingResponses.length - 1;
      const done121 = { ...msg("m121", 121, "complete"), streamRev: 4 };
      pendingResponses[idxB].resolve(
        Response.json({
          messages: [...tail.slice(0, 59), done121],
          hasMore: true,
          oldestSeq: 62,
          activeAgents: [],
          activeAgentStates: {},
          queue: qV2,
        }),
      );
      const resB = await syncB;
      assert.equal(resB.ok, true);
      assert.equal(msgState.items.at(-1)?.status, "complete", "sync A streaming event must not overwrite sync B complete");
      assert.equal(msgState.items.at(-1)?.streamRev, 4, "sync A rev0 must not regress sync B rev4");
      assert.deepEqual(activeState.agents, [], "sync A working status must not overwrite sync B idle");

      // Clean up dangling syncA
      pendingResponses[idxA].resolve(
        Response.json({ messages: tail, hasMore: true, oldestSeq: 62, activeAgents: ["agent-a"], activeAgentStates: {} }),
      );
      assert.equal((await syncA).ok, false);

      // 4. Direct event-guard test: stale message_created(streaming, rev0) never regresses complete/rev4,
      // while terminal message_created(complete, no streamRev) still advances streaming/rev4.
      const topicStreamMod = await vite.ssrLoadModule("/src/lib/topicStream.ts");
      const { applyTopicStreamEvent } = topicStreamMod as typeof import("../src/lib/topicStream.ts");
      const guarded = applyTopicStreamEvent([done121], {
        type: "message_created",
        message: { ...msg("m121", 121, "streaming"), streamRev: 0 },
      });
      assert.equal(guarded[0].status, "complete");
      assert.equal(guarded[0].streamRev, 4);
      const advanced = applyTopicStreamEvent([{ ...msg("m121", 121, "streaming"), streamRev: 4 }], {
        type: "message_created",
        message: { ...msg("m121", 121, "complete") },
      });
      assert.equal(advanced[0].status, "complete");
    } finally {
      controller.disposeStream();
    }
  });
});

test("backfillToScrollAnchor runs on cold start and tokenized lock blocks A->B->A late release", async (t) => {
  await withViteSSR(async (vite) => {
    const streamMod = await vite.ssrLoadModule("/src/hooks/useTopicStream.ts");
    const scrollMod = await vite.ssrLoadModule("/src/lib/scrollMemory.ts");
    const { backfillToScrollAnchor, fetchOlderTopicPage } =
      streamMod as typeof import("../src/hooks/useTopicStream.ts");
    const { setTopicScrollSnapshot, deleteTopicScrollSnapshot } =
      scrollMod as typeof import("../src/lib/scrollMemory.ts");

    const requests: Array<{ url: string; d: ReturnType<typeof deferred<Response>> }> = [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
      const d = deferred<Response>();
      requests.push({ url: String(input), d });
      return d.promise;
    });

    const tid = "tp-anchor";
    setTopicScrollSnapshot(tid, { atBottom: false, scrollTop: 120, anchorId: "m20", anchorOffset: 0 }, false);
    try {
      const tail = Array.from({ length: 60 }, (_, i) => msg(`m${62 + i}`, 62 + i, "complete", tid));
      let msgState = {
        topicId: tid as string | null,
        items: tail,
        loaded: true,
        hasMore: true,
        oldestSeq: 62,
        loadingOlder: false,
      };
      const loadingOlderRef = { current: { topicId: null as string | null, token: 0 } };
      const historyEpochRef = { current: 0 };
      const activeTopicIdRef = { current: tid as string | null };

      // 1. Cold start (replaced=false) still backfills saved non-bottom anchor m20.
      const backfillPromise = backfillToScrollAnchor({
        topicId: tid,
        initial: { ok: true, maxSeq: 121, replaced: false, hasMore: true, oldestSeq: 62, items: tail },
        isCancelled: () => false,
        activeTopicIdRef,
        loadingOlderTopicRef: loadingOlderRef,
        historyEpochRef,
        setTopicMessages: (v) => {
          msgState = typeof v === "function" ? v(msgState) : v;
        },
      });
      assert.equal(requests.length, 1);
      assert.ok(requests[0].url.includes("beforeSeq=62"));
      assert.equal(msgState.loadingOlder, true);

      const pageWithAnchor = Array.from({ length: 61 }, (_, i) => msg(`m${1 + i}`, 1 + i, "complete", tid));
      requests[0].d.resolve(Response.json({ messages: pageWithAnchor, hasMore: false, oldestSeq: 1 }));
      await backfillPromise;
      assert.equal(msgState.items.some((m) => m.id === "m20"), true);
      assert.equal(msgState.hasMore, false);
      assert.equal(msgState.loadingOlder, false);
      assert.equal(loadingOlderRef.current.topicId, null);

      // 2. A->B->A: late fetchOlderTopicPage from visit A1 cannot release visit A2's lock.
      msgState = { ...msgState, hasMore: true, oldestSeq: 62, items: tail };
      const a1 = fetchOlderTopicPage({
        topicMessagesRef: { current: msgState },
        loadingOlderTopicRef: loadingOlderRef,
        activeTopicIdRef,
        historyEpochRef,
        setTopicMessages: (v) => {
          msgState = typeof v === "function" ? v(msgState) : v;
        },
      });
      const tokenA1 = loadingOlderRef.current.token;

      // Simulate effect cleanup (A->B) then returning to A (A2 starts).
      historyEpochRef.current += 1;
      if (loadingOlderRef.current.topicId === tid) {
        loadingOlderRef.current = { topicId: null, token: loadingOlderRef.current.token + 1 };
      }
      const a2 = fetchOlderTopicPage({
        topicMessagesRef: { current: msgState },
        loadingOlderTopicRef: loadingOlderRef,
        activeTopicIdRef,
        historyEpochRef,
        setTopicMessages: (v) => {
          msgState = typeof v === "function" ? v(msgState) : v;
        },
      });
      const tokenA2 = loadingOlderRef.current.token;
      assert.ok(tokenA2 > tokenA1);

      // Late A1 resolves while A2 is still in flight -> must NOT release A2's lock.
      requests[1].d.resolve(Response.json({ messages: [msg("m1", 1, "complete", tid)], hasMore: false, oldestSeq: 1 }));
      await a1;
      assert.equal(loadingOlderRef.current.topicId, tid);
      assert.equal(loadingOlderRef.current.token, tokenA2);

      // Resolving A2 releases lock cleanly.
      requests[2].d.resolve(Response.json({ messages: [msg("m60", 60, "complete", tid)], hasMore: true, oldestSeq: 60 }));
      await a2;
      assert.equal(loadingOlderRef.current.topicId, null);
      assert.equal(msgState.items.some((m) => m.id === "m1"), false);
      assert.equal(msgState.items.some((m) => m.id === "m60"), true);
    } finally {
      deleteTopicScrollSnapshot(tid);
    }
  });
});
