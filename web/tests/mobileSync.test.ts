import assert from "node:assert/strict";
import test from "node:test";
import type { TopicQueueSnapshot } from "../src/lib/api/topicsTypes.ts";
import { loadMobileHostAppearance } from "../src/lib/mobileHostAppearance.ts";
import {
  buildSafeDownloadHref,
  isLocalGroupFile,
  isRelayTunneledMediaPath,
  isStalePostSendEcho,
} from "../src/lib/mobileSheet.ts";
import { MobileStartupStream } from "../src/lib/mobileStartupStream.ts";
import {
  mergeMobileReconciledSnapshot,
  mergeMonotonicTopicQueue,
  reconcileHostTopicsSnapshot,
  reconcileTopicActiveAgentsSnapshot,
  reconcileTopicApprovalsSnapshot,
  reconcileTopicQueueSnapshot,
} from "../src/lib/mobileSyncReconcile.ts";
import { makeApproval, makeMessage, makeTopic } from "./_helpers.ts";

const seqMsg = (seq: number, overrides: Parameters<typeof makeMessage>[0] = {}) =>
  makeMessage({ id: `m-${seq}`, topicId: "tp-1", seq, content: `msg-${seq}`, ...overrides });

test("MobileStartupStream requires uninterrupted subscription and invalidates on disconnect, reorder, or profile edit", async () => {
  const stream = new MobileStartupStream("a");
  const pending = stream.beforeRead();
  stream.setReady(true);
  const rev = await pending;
  assert.equal(stream.coversRead(rev, stream, 1), true);
  assert.equal(stream.coversRead(rev, stream, 2), false);
  assert.equal(stream.coversRead(rev, new MobileStartupStream("a"), 1), false);

  // Disconnect mid-read invalidates snapshot even after reconnect.
  stream.setReady(false);
  stream.setReady(true);
  assert.equal(stream.coversRead(rev, stream, 1), false);

  // Reorder, profile edit, and resync invalidate active startup read.
  let resyncs = 0;
  const events = stream.handlers(() => {
    resyncs += 1;
  });
  events.onReady();
  for (const update of [events.onTopicsReordered, events.onUserProfileUpdated, events.onResync]) {
    const r = await stream.beforeRead();
    update();
    assert.equal(stream.coversRead(r, stream, 1), false);
  }
  events.onDisconnect();
  events.onReconnect();
  assert.equal(resyncs, 2);

  // Missing/timed-out ready event never suppresses recovery.
  const cold = new MobileStartupStream("b");
  assert.equal(await cold.beforeRead(1), null);
  cold.setReady(true);
  assert.equal(cold.coversRead(null, cold, 1), false);
});

test("mergeMobileReconciledSnapshot prevents gaps across page boundaries, mid-fetch arrivals, and stale streaming", () => {
  // 1. Disconnected past page boundary (cached 1..30, reconnect 36..50): drop older prefix to prevent 31..35 gap.
  const cached = Array.from({ length: 30 }, (_, i) => seqMsg(i + 1, i === 29 ? { status: "streaming", content: "half" } : {}));
  const gapLatest = Array.from({ length: 15 }, (_, i) => seqMsg(36 + i));
  const outGap = mergeMobileReconciledSnapshot(cached, "tp-1", gapLatest, true);
  assert.equal(outGap.keptOlder, false);
  assert.deepEqual([outGap.merged[0].seq, outGap.merged.at(-1)?.seq], [36, 50]);

  // 2. New message@51 arrives during reconnect fetch: overlap must check against raw 36..50, not 36..51.
  const baseline = Array.from({ length: 30 }, (_, i) => seqMsg(i + 1));
  const reconciledLatest = [...gapLatest, seqMsg(51, { status: "streaming", content: "new" })];
  const outMidFetch = mergeMobileReconciledSnapshot(baseline, "tp-1", reconciledLatest, true, gapLatest);
  assert.equal(outMidFetch.keptOlder, false);
  assert.deepEqual([outMidFetch.merged[0].seq, outMidFetch.merged.at(-1)?.seq], [36, 51]);

  // 3. Overlapping window without stale streaming retains older pages and updates seq 30.
  const overlap = Array.from({ length: 15 }, (_, i) => seqMsg(21 + i, 21 + i === 30 ? { status: "complete", content: "done" } : {}));
  const outOverlap = mergeMobileReconciledSnapshot(cached, "tp-1", overlap, true);
  assert.equal(outOverlap.keptOlder, true);
  assert.equal(outOverlap.merged.length, 35);
  assert.equal(outOverlap.merged[29].status, "complete");

  // 4. Retained older message still marked streaming forces drop of older prefix.
  const stuckOld = Array.from({ length: 30 }, (_, i) => seqMsg(i + 1, i === 9 ? { status: "streaming" } : {}));
  const outStuck = mergeMobileReconciledSnapshot(stuckOld, "tp-1", overlap, true);
  assert.equal(outStuck.keptOlder, false);
  assert.equal(outStuck.merged[0].seq, 21);

  // 5. Full window (latestHasMore=false) never resurrects server-deleted leading messages.
  const afterDelete = cached.slice(1);
  const outFull = mergeMobileReconciledSnapshot(cached, "tp-1", afterDelete, true, afterDelete, false);
  assert.equal(outFull.keptOlder, false);
  assert.equal(outFull.merged[0].seq, 2);
});

test("SSE-over-slow-HTTP reconciliation preserves newer agents, queue, approvals, and topic status", () => {
  const agentsRes = reconcileTopicActiveAgentsSnapshot(
    ["claude"],
    { claude: { agentId: "claude", messageId: "m1", lastEventAt: "2026-12-21T00:00:01Z" } },
    [{ type: "agent_status", status: { agentId: "claude", status: "idle" } }],
  );
  assert.deepEqual(agentsRes.activeAgents, []);
  assert.deepEqual(agentsRes.activeStates, {});

  // Buffered earlier working timestamp for same message must not regress newer snapshot lastEventAt.
  const monoAgents = reconcileTopicActiveAgentsSnapshot(
    ["claude"],
    { claude: { agentId: "claude", messageId: "m1", startedAt: "2026-12-21T03:15:00Z", lastEventAt: "2026-12-21T03:15:30Z" } },
    [{ type: "agent_status", status: { agentId: "claude", status: "working", messageId: "m1", lastEventAt: "2026-12-21T03:15:10Z" } }],
  );
  assert.equal(monoAgents.activeStates.claude?.lastEventAt, "2026-12-21T03:15:30Z");

  const staleQ: TopicQueueSnapshot = { topicId: "tp-1", revision: 1, paused: false, items: [], activeAgentIds: ["claude"] };
  const newerQ: TopicQueueSnapshot = { topicId: "tp-1", revision: 2, paused: true, items: [], activeAgentIds: [] };
  const qOut = reconcileTopicQueueSnapshot(staleQ, newerQ);
  assert.equal(qOut?.revision, 2);
  assert.equal(qOut?.paused, true);
  assert.equal(mergeMonotonicTopicQueue(newerQ, staleQ), newerQ);
  assert.equal(mergeMonotonicTopicQueue(newerQ, null), null);
  const otherTopicQ: TopicQueueSnapshot = { topicId: "tp-2", revision: 1, paused: false, items: [], activeAgentIds: [] };
  assert.equal(mergeMonotonicTopicQueue(newerQ, otherTopicQ), otherTopicQ);

  const staleApr = makeApproval({ id: "apr-1", topicId: "tp-1", kind: "decision", updatedAt: "2026-12-21T00:00:01.000000000Z" });
  const newerApr = makeApproval({ id: "apr-1", topicId: "tp-1", kind: "decision", status: "approved", chosenOption: "A", updatedAt: "2026-12-21T00:00:02.000000000Z" });
  const aprMap = reconcileTopicApprovalsSnapshot([staleApr], [newerApr]);
  assert.equal(aprMap["apr-1"].status, "approved");

  const staleTopic = makeTopic({ id: "tp-1", status: "working", updatedAt: "2026-12-21T00:00:01.000000000Z" });
  const newerTopic = makeTopic({ id: "tp-1", status: "idle", updatedAt: "2026-12-21T00:00:02.000000000Z" });
  const topicsOut = reconcileHostTopicsSnapshot([staleTopic], new Map([["tp-1", newerTopic]]), new Set());
  assert.equal(topicsOut[0].status, "idle");
});

test("mobile relay media URL safety, local group file isolation, and IME post-send echo guard", () => {
  assert.equal(isRelayTunneledMediaPath("/api/v1/attachments/abc"), true);
  assert.equal(isRelayTunneledMediaPath("blob:https://clowder.example/123"), false);
  assert.equal(isRelayTunneledMediaPath("data:image/png;base64,abc"), false);

  assert.equal(buildSafeDownloadHref("/api/v1/attachments/abc"), "/api/v1/attachments/abc?download=1");
  assert.equal(buildSafeDownloadHref("/api/v1/topics/t1/file?path=a.png&raw=1"), "/api/v1/topics/t1/file?path=a.png&raw=1&download=1");
  assert.equal(buildSafeDownloadHref("blob:https://clowder.example/uuid-1"), "blob:https://clowder.example/uuid-1");
  assert.equal(buildSafeDownloadHref("data:image/png;base64,AAAA"), "data:image/png;base64,AAAA");

  assert.equal(isLocalGroupFile("/api/v1/groups/g/files/p?download=1"), true);
  assert.equal(isLocalGroupFile("/api/v1/topics/t/attachments/p"), false);
  assert.equal(isLocalGroupFile(undefined), false);

  // Voice dictation trailing punctuation rebound vs genuine follow-up edits.
  assert.equal(isStalePostSendEcho("手机端发送还是有一个问题。", "手机端发送还是有一个问题", 1400, 1900), true);
  assert.equal(isStalePostSendEcho("真的吗？！", "真的吗", 1400, 1900), true);
  assert.equal(isStalePostSendEcho("再补一句", "你好世界", 1050, 1900), false);
  assert.equal(isStalePostSendEcho("你好世界2", "你好世界", 1050, 1900), false);
  assert.equal(isStalePostSendEcho("。", "！", 1050, 1900), false);
  assert.equal(isStalePostSendEcho("你好世界", "你好世界", 1901, 1900), false);
});

test("loadMobileHostAppearance skips fallback listAgents after host switch", async () => {
  let stale = false;
  let listCalls = 0;
  const styleDeferred = Promise.withResolvers<null>();
  const pending = loadMobileHostAppearance(
    {
      getUIStyle: () => styleDeferred.promise as never,
      listAgents: async () => {
        listCalls += 1;
        return [];
      },
    },
    () => stale,
  );
  stale = true;
  styleDeferred.resolve(null);
  const res = await pending;
  assert.equal(listCalls, 0);
  assert.equal(res.agents, null);
});
