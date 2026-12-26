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
    } finally {
      controller.disposeStream();
    }
  });
});
