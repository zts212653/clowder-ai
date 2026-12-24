import assert from "node:assert/strict";
import test from "node:test";
import type { Approval, Message, Topic, TopicQueueSnapshot } from "../src/lib/api/topicsTypes.ts";
import {
  mergeMobileReconciledSnapshot,
  reconcileHostTopicsSnapshot,
  reconcileTopicActiveAgentsSnapshot,
  reconcileTopicApprovalsSnapshot,
  reconcileTopicQueueSnapshot,
} from "../src/lib/mobileSyncReconcile.ts";

function makeMsg(seq: number, overrides: Partial<Message> = {}): Message {
  return {
    id: overrides.id ?? `m-${seq}`,
    topicId: overrides.topicId ?? "tp-1",
    seq,
    senderType: overrides.senderType ?? "agent",
    agentId: overrides.agentId ?? "claude",
    content: overrides.content ?? `msg-${seq}`,
    status: overrides.status ?? "complete",
    createdAt: "2026-12-21T00:00:00Z",
    ...overrides,
  };
}

test("mergeMobileReconciledSnapshot resets to fresh latest page when disconnect skipped past a page boundary", () => {
  // Reproduces Codex counterexample: cached 1..30 (with 30 still streaming),
  // reconnect returns latest page 36..50 (missing 31..35 if older prefix were kept).
  const cached = Array.from({ length: 30 }, (_, i) =>
    makeMsg(i + 1, i === 29 ? { status: "streaming", content: "half" } : {}),
  );
  const latest = Array.from({ length: 15 }, (_, i) => makeMsg(36 + i));

  const out = mergeMobileReconciledSnapshot(cached, "tp-1", latest, true);
  assert.equal(out.keptOlder, false);
  assert.equal(out.merged.length, 15);
  assert.equal(out.merged[0].seq, 36);
  assert.equal(out.merged[14].seq, 50);
});

test("mergeMobileReconciledSnapshot does not create a gap when a new message_created arrives during reconnect fetch", () => {
  // Reproduces Codex second-round counterexample: pre-sync baseline is 1..30,
  // server snapshot returns 36..50, and message_created@51 arrives during fetch ->
  // reconciledLatest is 36..51. Overlap must be checked against baseline 1..30 vs raw 36..50.
  const baseline = Array.from({ length: 30 }, (_, i) => makeMsg(i + 1));
  const rawSnapshot = Array.from({ length: 15 }, (_, i) => makeMsg(36 + i));
  const reconciledLatest = [...rawSnapshot, makeMsg(51, { status: "streaming", content: "new" })];

  const out = mergeMobileReconciledSnapshot(baseline, "tp-1", reconciledLatest, true, rawSnapshot);
  assert.equal(out.keptOlder, false);
  assert.equal(out.merged.length, 16);
  assert.equal(out.merged[0].seq, 36);
  assert.equal(out.merged[15].seq, 51);
});

test("mergeMobileReconciledSnapshot retains older loaded pages when reconnect window overlaps and has no stale streaming", () => {
  const cached = Array.from({ length: 30 }, (_, i) =>
    makeMsg(i + 1, i === 29 ? { status: "streaming", content: "half" } : {}),
  );
  const latest = Array.from({ length: 15 }, (_, i) =>
    makeMsg(21 + i, 21 + i === 30 ? { status: "complete", content: "done" } : {}),
  );

  const out = mergeMobileReconciledSnapshot(cached, "tp-1", latest, true);
  assert.equal(out.keptOlder, true);
  assert.equal(out.merged.length, 35);
  assert.equal(out.merged[0].seq, 1);
  assert.equal(out.merged[29].seq, 30);
  assert.equal(out.merged[29].status, "complete");
  assert.equal(out.merged[34].seq, 35);
});

test("mergeMobileReconciledSnapshot drops older prefix if a retained older message is still marked streaming", () => {
  const cached = Array.from({ length: 30 }, (_, i) =>
    makeMsg(i + 1, i === 9 ? { status: "streaming", content: "stuck" } : {}),
  );
  const latest = Array.from({ length: 15 }, (_, i) => makeMsg(21 + i));

  const out = mergeMobileReconciledSnapshot(cached, "tp-1", latest, true);
  assert.equal(out.keptOlder, false);
  assert.equal(out.merged[0].seq, 21);
});

test("reconcileTopicActiveAgentsSnapshot prevents slow snapshot from reverting idle agent back to working", () => {
  const res = reconcileTopicActiveAgentsSnapshot(
    ["claude"],
    { claude: { agentId: "claude", messageId: "m1", lastEventAt: "2026-12-21T00:00:01Z" } },
    [
      {
        type: "agent_status",
        status: { agentId: "claude", status: "idle" },
      },
    ],
  );
  assert.deepEqual(res.activeAgents, []);
  assert.deepEqual(res.activeStates, {});
});

test("reconcileTopicQueueSnapshot preserves newer SSE queue revision over slow HTTP snapshot", () => {
  const staleSnap: TopicQueueSnapshot = {
    topicId: "tp-1",
    revision: 1,
    paused: false,
    items: [],
    activeAgentIds: ["claude"],
  };
  const newerSSE: TopicQueueSnapshot = {
    topicId: "tp-1",
    revision: 2,
    paused: true,
    items: [],
    activeAgentIds: [],
  };
  const out = reconcileTopicQueueSnapshot(staleSnap, newerSSE);
  assert.equal(out?.revision, 2);
  assert.equal(out?.paused, true);
});

test("reconcileTopicApprovalsSnapshot preserves newer SSE approval decision over slow snapshot", () => {
  const stale: Approval = {
    id: "apr-1",
    topicId: "tp-1",
    kind: "decision",
    actionType: "ask",
    title: "Choose",
    allowNote: false,
    status: "pending",
    execStatus: "none",
    wakePolicy: "always",
    createdAt: "2026-12-21T00:00:00.000000000Z",
    updatedAt: "2026-12-21T00:00:01.000000000Z",
  };
  const newer: Approval = {
    ...stale,
    status: "approved",
    chosenOption: "A",
    updatedAt: "2026-12-21T00:00:02.000000000Z",
  };
  const map = reconcileTopicApprovalsSnapshot([stale], [newer]);
  assert.equal(map["apr-1"].status, "approved");
  assert.equal(map["apr-1"].chosenOption, "A");
});

test("reconcileHostTopicsSnapshot prevents slow host fetch from reverting topic idle back to working", () => {
  const baseTopic: Topic = {
    id: "tp-1",
    title: "Test",
    status: "working",
    statusNote: "",
    lastReadSeq: 0,
    unreadCount: 0,
    leadAgentId: "",
    projects: [],
    preferredAgentIds: [],
    pinned: false,
    archived: false,
    createdAt: "2026-12-21T00:00:00.000000000Z",
    updatedAt: "2026-12-21T00:00:01.000000000Z",
  };
  const newerSSE: Topic = {
    ...baseTopic,
    status: "idle",
    updatedAt: "2026-12-21T00:00:02.000000000Z",
  };
  const out = reconcileHostTopicsSnapshot(
    [baseTopic],
    new Map([["tp-1", newerSSE]]),
    new Set(),
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].status, "idle");
});
