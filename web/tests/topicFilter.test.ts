import assert from "node:assert/strict";
import test from "node:test";
import type { Topic } from "../src/lib/api.ts";
import {
  applyArchivedTopicDeleted,
  applyArchivedTopicUpdated,
  applyMainTopicOrder,
  collectFilterProjects,
  compareActivityTimestampsAsc,
  compareActivityTimestampsDesc,
  compareTopics,
  computeTopicStatusCounts,
  EMPTY_TOPIC_FILTER,
  filterTopics,
  getTopicAgentIds,
  hasActiveTopicFilter,
  isTopicSnapshotStale,
  mergeTopicListByRead,
  mergeTopicSnapshot,
  mergeTopicsReorder,
  mergeTopicsSnapshotList,
  movePinnedUnit,
  moveTopicInMainList,
  NO_PROJECT_FILTER,
  syncKnownTopicsSortOrder,
  upsertActiveTopic,
} from "../src/lib/topicFilter.ts";
import { reconcileHostTopicsSnapshot } from "../src/lib/mobileSyncReconcile.ts";

function makeTopic(overrides: Partial<Topic>): Topic {
  return {
    id: overrides.id ?? "t-default",
    title: overrides.title ?? "测试话题",
    status: overrides.status ?? "idle",
    statusNote: overrides.statusNote ?? "",
    needsReplyNote: overrides.needsReplyNote,
    lastReadSeq: overrides.lastReadSeq ?? 0,
    unreadCount: overrides.unreadCount ?? 0,
    leadAgentId: overrides.leadAgentId ?? "",
    projects: overrides.projects ?? [],
    preferredAgentIds: overrides.preferredAgentIds ?? [],
    participantAgentIds: overrides.participantAgentIds,
    pinned: overrides.pinned ?? false,
    sortOrder: overrides.sortOrder,
    archived: overrides.archived ?? false,
    createdAt: overrides.createdAt ?? "2026-12-15T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-15T00:00:00Z",
    lastActivityAt: overrides.lastActivityAt,
  };
}

const P_CLOWDER = { id: "p1", name: "clowder-ai", path: "/repos/clowder-ai", createdAt: "" };
const P_HEINOTE = { id: "p2", name: "heinote", path: "/repos/heinote", createdAt: "" };

const ACTIVE: Topic[] = [
  makeTopic({
    id: "t1",
    title: "筛选方案拍板",
    status: "needs_reply",
    needsReplyNote: "请选方案",
    projects: [P_CLOWDER],
    leadAgentId: "claude",
    participantAgentIds: ["claude", "antigravity"],
    pinned: true,
  }),
  makeTopic({
    id: "t2",
    title: "字体构建报错",
    status: "error",
    statusNote: "exit 1",
    projects: [P_HEINOTE],
    leadAgentId: "codex",
  }),
  makeTopic({
    id: "t3",
    title: "双仓联调",
    status: "working",
    projects: [P_CLOWDER, P_HEINOTE],
    participantAgentIds: ["codex", "deepseek"],
    unreadCount: 3,
  }),
  makeTopic({
    id: "t4",
    title: "自由闲聊",
    status: "idle",
    projects: [],
    preferredAgentIds: ["antigravity"],
    unreadCount: 1,
  }),
];

const ARCHIVED: Topic[] = [
  makeTopic({
    id: "t5",
    title: "旧架构归档",
    status: "idle",
    projects: [P_CLOWDER],
    participantAgentIds: ["claude"],
    archived: true,
  }),
];

test("hasActiveTopicFilter and getTopicAgentIds handle empty and duplicate inputs", () => {
  assert.equal(hasActiveTopicFilter(EMPTY_TOPIC_FILTER), false);
  assert.equal(hasActiveTopicFilter({ ...EMPTY_TOPIC_FILTER, status: "working" }), true);
  assert.equal(hasActiveTopicFilter({ ...EMPTY_TOPIC_FILTER, projectIds: [NO_PROJECT_FILTER] }), true);
  assert.equal(hasActiveTopicFilter({ ...EMPTY_TOPIC_FILTER, agentIds: ["claude"] }), true);

  const ids = getTopicAgentIds(
    makeTopic({
      leadAgentId: " claude ",
      preferredAgentIds: ["claude", "codex", ""],
      participantAgentIds: ["deepseek", "claude"],
    }),
  );
  assert.deepEqual(ids, ["deepseek", "claude", "codex"]);
});

test("filterTopics supports status, multi-project, unassigned, multi-agent, query and archived pool", () => {
  // Needs reply includes both needs_reply and error
  const urgent = filterTopics(ACTIVE, ARCHIVED, "", {
    ...EMPTY_TOPIC_FILTER,
    status: "needs_reply",
  });
  assert.deepEqual(urgent.items.map((t) => t.id), ["t1", "t2"]);

  // Working + clowder-ai + codex intersection
  const combo = filterTopics(ACTIVE, ARCHIVED, "", {
    status: "working",
    projectIds: ["p1"],
    agentIds: ["codex"],
  });
  assert.deepEqual(combo.items.map((t) => t.id), ["t3"]);

  // Unassigned projects + unread
  const unassigned = filterTopics(ACTIVE, ARCHIVED, "", {
    status: "unread",
    projectIds: [NO_PROJECT_FILTER],
    agentIds: [],
  });
  assert.deepEqual(unassigned.items.map((t) => t.id), ["t4"]);

  // Query matches needsReplyNote too
  const byNote = filterTopics(ACTIVE, ARCHIVED, "请选方案", EMPTY_TOPIC_FILTER);
  assert.deepEqual(byNote.items.map((t) => t.id), ["t1"]);

  // Archived switches pool cleanly and respects project/agent filters
  const archivedHit = filterTopics(ACTIVE, ARCHIVED, "", {
    status: "archived",
    projectIds: ["p1"],
    agentIds: ["claude"],
  });
  assert.equal(archivedHit.pool.length, 1);
  assert.deepEqual(archivedHit.items.map((t) => t.id), ["t5"]);

  const archivedMiss = filterTopics(ACTIVE, ARCHIVED, "", {
    status: "archived",
    projectIds: ["p2"],
    agentIds: [],
  });
  assert.deepEqual(archivedMiss.items, []);
});

test("collectFilterProjects and computeTopicStatusCounts report accurate counts", () => {
  const { projects, unassignedCount } = collectFilterProjects(ACTIVE);
  assert.equal(unassignedCount, 1);
  assert.deepEqual(projects, [
    { id: "p1", name: "clowder-ai", count: 2 },
    { id: "p2", name: "heinote", count: 2 },
  ]);

  const counts = computeTopicStatusCounts(ACTIVE, ARCHIVED);
  assert.deepEqual(counts, {
    working: 1,
    unread: 2,
    needsReply: 2,
    pinned: 1,
    archived: 1,
  });
});

test("topic drag reorder helpers restrict dragging to pinned zone and float unpinned by lastActivityAt", () => {
  const p1 = makeTopic({
    id: "p1",
    pinned: true,
    sortOrder: 1,
    lastActivityAt: "2026-12-15T08:00:00Z",
  });
  const p2 = makeTopic({
    id: "p2",
    pinned: true,
    sortOrder: 2,
    lastActivityAt: "2026-12-15T12:00:00Z",
  });
  const u1 = makeTopic({
    id: "u1",
    pinned: false,
    sortOrder: 1,
    lastActivityAt: "2026-12-15T10:00:00Z",
  });
  const u2 = makeTopic({
    id: "u2",
    pinned: false,
    sortOrder: 2,
    lastActivityAt: "2026-12-15T09:00:00Z",
  });
  const u3 = makeTopic({
    id: "u3",
    pinned: false,
    sortOrder: 3,
    lastActivityAt: "2026-12-15T07:00:00Z",
  });
  const mainList = [p1, p2, u1, u2, u3];

  // Unpinned items cannot be manually dragged (they float automatically on interaction).
  assert.equal(moveTopicInMainList(mainList, 2, 4), null);
  assert.equal(moveTopicInMainList(mainList, 4, 0), null);

  // Adjacent pinned slots are no-ops.
  assert.equal(moveTopicInMainList(mainList, 0, 0), null);
  assert.equal(moveTopicInMainList(mainList, 0, 1), null);

  // Dragging pinned p1 down past unpinned clamps to end of pinned group (slot 2).
  const clampedDown = moveTopicInMainList(mainList, 0, 5);
  assert.deepEqual(
    clampedDown?.map((t) => t.id),
    ["p2", "p1", "u1", "u2", "u3"],
  );

  // movePinnedUnit reorders any pinned unit slice cleanly.
  assert.equal(movePinnedUnit(["a", "b", "c"], 1, 1), null);
  assert.equal(movePinnedUnit(["a", "b", "c"], 1, 2), null);
  assert.deepEqual(movePinnedUnit(["a", "b", "c"], 0, 3), ["b", "c", "a"]);
  assert.deepEqual(movePinnedUnit(["a", "b", "c"], 2, 0), ["c", "a", "b"]);

  // applyMainTopicOrder keeps urgent/unmentioned topics in their relative slots.
  const urg1 = makeTopic({ id: "urg1", status: "needs_reply", sortOrder: 1 });
  const urg2 = makeTopic({ id: "urg2", status: "error", sortOrder: 4 });
  const all = [urg1, u1, u2, urg2, u3];
  assert.deepEqual(applyMainTopicOrder(all, ["u3", "u1", "u2"]), [
    "urg1",
    "u3",
    "u1",
    "urg2",
    "u2",
  ]);

  // Pinned topics stay ordered by sortOrder ASC even when p2 has newer lastActivityAt.
  assert.ok(compareTopics(p1, p2) < 0);

  // Metadata-only update on u3 (updatedAt changes, lastActivityAt unchanged) must NOT float u3.
  const u3Renamed = makeTopic({
    ...u3,
    title: "仅改标题",
    updatedAt: "2026-12-15T15:00:00Z",
    lastActivityAt: u3.lastActivityAt,
  });
  const afterMetaUpdate = upsertActiveTopic([p1, p2, u1, u2, u3], u3Renamed);
  assert.deepEqual(
    afterMetaUpdate.map((t) => t.id),
    ["p1", "p2", "u1", "u2", "u3"],
  );

  // Real interaction on u3 (lastActivityAt bumps) floats u3 directly below pinned [p1, p2],
  // ignoring its higher legacy sortOrder.
  const u3Active = makeTopic({
    ...u3,
    updatedAt: "2026-12-15T16:00:00Z",
    lastActivityAt: "2026-12-15T16:00:00Z",
  });
  const afterInteract = upsertActiveTopic(afterMetaUpdate, u3Active);
  assert.deepEqual(
    afterInteract.map((t) => t.id),
    ["p1", "p2", "u3", "u1", "u2"],
  );

  // Sub-millisecond tie-break uses fixed-width timestamp string ordering.
  const subA = makeTopic({
    id: "sub-a",
    pinned: false,
    lastActivityAt: "2026-12-15T16:00:00.000000100Z",
  });
  const subB = makeTopic({
    id: "sub-b",
    pinned: false,
    lastActivityAt: "2026-12-15T16:00:00.000000900Z",
  });
  assert.ok(compareTopics(subB, subA) < 0);
});

test("unassigned counts and results exclude the companion in both scopes", () => {
  const companion = makeTopic({ id: "daily", projects: [] });
  const visible = makeTopic({ id: "visible", projects: [] });
  for (const status of ["", "archived"] as const) {
    for (const topics of [[companion], [visible], [companion, visible]]) {
      const { pool, items } = filterTopics(
        status ? [] : topics,
        status ? topics : [],
        "",
        { ...EMPTY_TOPIC_FILTER, status, projectIds: [NO_PROJECT_FILTER] },
        companion.id,
      );
      assert.deepEqual(items, topics.includes(visible) ? [visible] : []);
      assert.equal(collectFilterProjects(pool).unassignedCount, items.length);
    }
  }
});

test("group search respects archive scope and companion exclusion", () => {
  const topic = {...makeTopic({id:"t"}),groupName:"Release"};
  const daily = {...topic,id:"daily"};
  assert.deepEqual(filterTopics([topic,daily], [], "release", EMPTY_TOPIC_FILTER, "daily").items, [topic]);
  const dailyByKey = {...topic,id:"daily-key",externalKey:"clowder:companion:daily"};
  assert.deepEqual(filterTopics([topic,dailyByKey], [], "release", EMPTY_TOPIC_FILTER).items, [topic]);
  const archived = {...topic,archived:true};
  assert.deepEqual(filterTopics([], [archived], "release", {...EMPTY_TOPIC_FILTER,status:"archived"}).items, [archived]);
});

test("compareActivityTimestampsAsc/Desc handle variable RFC3339Nano fractional widths", () => {
  assert.ok(compareActivityTimestampsAsc("2026-12-24T09:53:56Z", "2026-12-24T09:53:56.000000001Z") < 0);
  assert.ok(compareActivityTimestampsAsc("2026-12-24T09:53:56.5Z", "2026-12-24T09:53:56.500000100Z") < 0);
  assert.ok(compareActivityTimestampsAsc("2026-12-24T09:53:56.1234Z", "2026-12-24T09:53:56.12305Z") > 0);
  assert.ok(compareActivityTimestampsAsc("2026-12-24T09:53:56.123456789Z", "2026-12-24T09:53:56.12345679Z") < 0);
  assert.equal(compareActivityTimestampsAsc("2026-12-24T09:53:56.5Z", "2026-12-24T09:53:56.500000000Z"), 0);
  assert.ok(compareActivityTimestampsDesc("2026-12-24T09:53:56.477188200Z", "2026-12-24T09:53:56.464491500Z") < 0);
});

test("stale snapshot merge blocks idle->working and working->idle regressions across all paths", () => {
  const idleNewer = makeTopic({
    id: "t-race",
    status: "idle",
    statusNote: "",
    lastReadSeq: 559,
    unreadCount: 0,
    updatedAt: "2026-12-24T09:53:56.4771882Z",
  });
  const workingOlder = makeTopic({
    id: "t-race",
    status: "working",
    statusNote: "codex 干活中",
    lastReadSeq: 559,
    unreadCount: 0,
    updatedAt: "2026-12-24T09:53:56.4644915Z",
  });

  // Positive stale overwrite: newer idle must beat older working across every merge helper.
  assert.equal(isTopicSnapshotStale(idleNewer, workingOlder), true);
  assert.equal(mergeTopicSnapshot(idleNewer, workingOlder), idleNewer);
  assert.equal(upsertActiveTopic([idleNewer], workingOlder)[0].status, "idle");
  assert.equal(mergeTopicListByRead([idleNewer], workingOlder)[0].status, "idle");
  assert.equal(mergeTopicListByRead([idleNewer], [workingOlder])[0].status, "idle");
  assert.equal(mergeTopicsSnapshotList([idleNewer], [workingOlder])[0].status, "idle");
  assert.equal(
    reconcileHostTopicsSnapshot([idleNewer], new Map([[workingOlder.id, workingOlder]]), new Set())[0].status,
    "idle",
  );

  // Reorder merge updates sortOrder only and never regresses status.
  const other = makeTopic({
    id: "t-other",
    pinned: true,
    sortOrder: 1,
    updatedAt: "2026-12-24T09:53:50Z",
  });
  const reordered = mergeTopicsReorder(
    [{ ...idleNewer, pinned: true, sortOrder: 2 }, other],
    [{ ...workingOlder, pinned: true, sortOrder: 1 }, { ...other, sortOrder: 2 }],
  );
  assert.deepEqual(
    reordered.map((t) => ({ id: t.id, status: t.status, sortOrder: t.sortOrder })),
    [
      { id: "t-race", status: "idle", sortOrder: 1 },
      { id: "t-other", status: "idle", sortOrder: 2 },
    ],
  );

  // Reverse anti-clobber: newer round working must NOT be overwritten by delayed previous round idle.
  const nextRoundWorking = makeTopic({
    id: "t-race",
    status: "working",
    statusNote: "新一轮干活中",
    updatedAt: "2026-12-24T09:54:00.000000100Z",
  });
  const delayedPrevIdle = makeTopic({
    id: "t-race",
    status: "idle",
    statusNote: "",
    updatedAt: "2026-12-24T09:53:59.999999999Z",
  });
  assert.equal(isTopicSnapshotStale(nextRoundWorking, delayedPrevIdle), true);
  assert.equal(upsertActiveTopic([nextRoundWorking], delayedPrevIdle)[0].status, "working");
  assert.equal(mergeTopicsSnapshotList([nextRoundWorking], [delayedPrevIdle])[0].status, "working");
});

test("equal updatedAt preserves legitimate quiet mutations", () => {
  const baseTs = "2026-12-24T10:00:00.123456789Z";
  const base = makeTopic({
    id: "t-quiet",
    status: "needs_reply",
    statusNote: "群提醒",
    needsReplyNote: "请查看",
    attentionMessageId: "m1",
    attentionAgentId: "codex",
    lastReadSeq: 10,
    unreadCount: 0,
    updatedAt: baseTs,
  });

  // Cat-group / friend ClearTopicAttentionQuiet clears status & attention notes without bumping updatedAt.
  const clearedAttention: Topic = {
    ...base,
    status: "idle",
    statusNote: "",
    needsReplyNote: "",
    attentionMessageId: "",
    attentionAgentId: "",
    lastReadSeq: 10,
    unreadCount: 0,
  };
  assert.equal(isTopicSnapshotStale(base, clearedAttention), false);
  const afterClear = mergeTopicListByRead([base], clearedAttention)[0];
  assert.equal(afterClear.status, "idle");
  assert.equal(afterClear.needsReplyNote, "");
  assert.equal(afterClear.attentionMessageId, "");

  // Manual unread with equal updatedAt applies cleanly.
  const manualUnread: Topic = { ...clearedAttention, lastReadSeq: 9, unreadCount: 1 };
  const afterUnread = mergeTopicListByRead([afterClear], manualUnread)[0];
  assert.equal(afterUnread.lastReadSeq, 9);
  assert.equal(afterUnread.unreadCount, 1);

  // Batch read with equal updatedAt clears unread cleanly.
  const batchRead: Topic = { ...afterUnread, lastReadSeq: 10, unreadCount: 0 };
  const afterBatch = mergeTopicListByRead([afterUnread], [batchRead])[0];
  assert.equal(afterBatch.lastReadSeq, 10);
  assert.equal(afterBatch.unreadCount, 0);

  // Equal updatedAt with readRev: pre-read refresh/SSE and older concurrent POST /read
  // never resurrect unreadCount or cleared attention, while newer manual unread still applies.
  const preReadSnap: Topic = {
    ...base,
    lastReadSeq: 10,
    unreadCount: 1,
    readRev: 100,
    status: "needs_reply",
    needsReplyNote: "有人@我",
  };
  const postReadResp: Topic = {
    ...preReadSnap,
    lastReadSeq: 11,
    unreadCount: 0,
    readRev: 102,
    status: "idle",
    needsReplyNote: "",
  };
  const mergedRead = mergeTopicListByRead([preReadSnap], postReadResp)[0];
  assert.equal(mergedRead.readRev, 102);
  assert.equal(mergedRead.unreadCount, 0);
  assert.equal(mergedRead.status, "idle");

  // Delayed GET /topics or Global SSE (readRev 100 < 102) must be rejected as stale.
  assert.equal(isTopicSnapshotStale(mergedRead, preReadSnap), true);
  assert.equal(mergeTopicsSnapshotList([mergedRead], [preReadSnap])[0].unreadCount, 0);
  assert.equal(mergeTopicsSnapshotList([mergedRead], [preReadSnap])[0].status, "idle");
  // Out-of-order older POST /read (readRev 101 < 102) must not regress lastReadSeq.
  const olderReadResp: Topic = { ...preReadSnap, lastReadSeq: 10, unreadCount: 1, readRev: 101 };
  assert.equal(mergeTopicListByRead([mergedRead], olderReadResp)[0].lastReadSeq, 11);
  // Newer manual unread (readRev 103 > 102) applies cleanly, and subsequent read (104) rejects delayed 103.
  const nextManualUnread: Topic = { ...postReadResp, lastReadSeq: 10, unreadCount: 1, readRev: 103 };
  assert.equal(isTopicSnapshotStale(mergedRead, nextManualUnread), false);
  const afterNextUnread = mergeTopicListByRead([mergedRead], nextManualUnread)[0];
  assert.equal(afterNextUnread.unreadCount, 1);
  const afterReRead = mergeTopicListByRead([afterNextUnread], { ...postReadResp, readRev: 104 })[0];
  assert.equal(afterReRead.unreadCount, 0);
  assert.equal(isTopicSnapshotStale(afterReRead, nextManualUnread), true);
});

test("three-step out-of-order read/refresh sequences preserve updatedAt and prevent regressions", () => {
  // Forward: .100 working -> .300 idle (read response) -> .200 working (late refresh)
  const w100 = makeTopic({
    id: "t-seq",
    status: "working",
    statusNote: "codex working",
    title: "原题",
    updatedAt: "2026-12-24T10:00:00.100Z",
  });
  const idle300 = makeTopic({
    id: "t-seq",
    status: "idle",
    statusNote: "",
    title: "新题",
    lastReadSeq: 12,
    unreadCount: 0,
    updatedAt: "2026-12-24T10:00:00.300Z",
  });
  const w200 = makeTopic({
    id: "t-seq",
    status: "working",
    statusNote: "late refresh",
    updatedAt: "2026-12-24T10:00:00.200Z",
  });
  const afterRead = mergeTopicListByRead([w100], idle300)[0];
  assert.equal(afterRead.status, "idle");
  assert.equal(afterRead.updatedAt, "2026-12-24T10:00:00.300Z");
  assert.equal(afterRead.title, "新题");
  const afterLateRefresh = mergeTopicsSnapshotList([afterRead], [w200])[0];
  assert.equal(afterLateRefresh.status, "idle");
  assert.equal(afterLateRefresh.updatedAt, "2026-12-24T10:00:00.300Z");

  // Reverse: .100 idle -> .300 working (read response) -> .200 idle (late refresh)
  const i100 = makeTopic({ id: "t-rev", status: "idle", updatedAt: "2026-12-24T10:00:00.100Z" });
  const w300 = makeTopic({ id: "t-rev", status: "working", updatedAt: "2026-12-24T10:00:00.300Z" });
  const i200 = makeTopic({ id: "t-rev", status: "idle", updatedAt: "2026-12-24T10:00:00.200Z" });
  const revRead = mergeTopicListByRead([i100], w300)[0];
  assert.equal(revRead.status, "working");
  assert.equal(revRead.updatedAt, "2026-12-24T10:00:00.300Z");
  assert.equal(mergeTopicsSnapshotList([revRead], [i200])[0].status, "working");
});

test("archive/unarchive stale guards, reorder cache sync, and mobile multi-add order", () => {
  // Active list refresh must never resurrect a topic whose newer known snapshot is archived.
  const staleActive = makeTopic({ id: "t-arch", archived: false, updatedAt: "2026-12-24T10:00:00.100Z" });
  const newerArchived = makeTopic({ id: "t-arch", archived: true, updatedAt: "2026-12-24T10:00:00.300Z" });
  const known = new Map<string, Topic>([[newerArchived.id, newerArchived]]);
  const mergedActive = [staleActive]
    .map((t) => mergeTopicSnapshot(known.get(t.id), t))
    .filter((t) => !t.archived);
  assert.deepEqual(mergedActive, []);
  assert.equal(known.get("t-arch")?.archived, true);

  // Stale archived event must not remove a newer restored active topic.
  const restored = makeTopic({ id: "t-arch", archived: false, updatedAt: "2026-12-24T10:00:00.500Z" });
  assert.equal(isTopicSnapshotStale(restored, newerArchived), true);
  assert.deepEqual(
    [restored].filter((t) => t.id !== newerArchived.id || isTopicSnapshotStale(t, newerArchived)),
    [restored],
  );

  // syncKnownTopicsSortOrder updates only sortOrder and never regresses newer status/updatedAt.
  const latestWorking = makeTopic({
    id: "t-ord",
    status: "working",
    sortOrder: 3,
    updatedAt: "2026-12-24T10:00:05.000Z",
  });
  const ordKnown = new Map<string, Topic>([[latestWorking.id, latestWorking]]);
  syncKnownTopicsSortOrder(ordKnown, [
    makeTopic({ id: "t-ord", status: "idle", sortOrder: 1, updatedAt: "2026-12-24T10:00:01.000Z" }),
  ]);
  assert.equal(ordKnown.get("t-ord")?.status, "working");
  assert.equal(ordKnown.get("t-ord")?.sortOrder, 1);
  assert.equal(ordKnown.get("t-ord")?.updatedAt, "2026-12-24T10:00:05.000Z");

  // Mobile reconcileHostTopicsSnapshot preserves reverse-insertion order for multiple new topics.
  const existing = makeTopic({ id: "t-old", updatedAt: "2026-12-24T10:00:00Z" });
  const n1 = makeTopic({ id: "t-n1", updatedAt: "2026-12-24T10:00:01Z" });
  const n2 = makeTopic({ id: "t-n2", updatedAt: "2026-12-24T10:00:02Z" });
  const reconciled = reconcileHostTopicsSnapshot(
    [existing],
    new Map([[n1.id, n1], [n2.id, n2]]),
    new Set(),
  );
  assert.deepEqual(reconciled.map((t) => t.id), ["t-n2", "t-n1", "t-old"]);

  // Mobile dismiss/efforts stale HTTP response must not overwrite newer idle state.
  const newerIdle = makeTopic({ id: "t-mob", status: "idle", updatedAt: "2026-12-24T10:01:00Z" });
  const staleEffortResp = makeTopic({ id: "t-mob", status: "working", updatedAt: "2026-12-24T10:00:59Z" });
  assert.equal(mergeTopicSnapshot(newerIdle, staleEffortResp), newerIdle);
});

test("archived cache transitions keep counts accurate both before and after lazy load", () => {
  const activeT = makeTopic({ id: "t1", title: "活跃话题", archived: false });
  const archivedT = makeTopic({ id: "t1", title: "活跃话题", archived: true });
  const renamedArchivedT = makeTopic({ id: "t1", title: "改名后的归档", archived: true });
  const existingArchived = makeTopic({ id: "t2", title: "旧归档", archived: true });

  assert.equal(computeTopicStatusCounts([activeT], [], 14).archived, 14);

  let state = { archivedTopics: [] as Topic[], archivedCount: 5, archivedLoaded: false };
  state = applyArchivedTopicUpdated(state, activeT, archivedT);
  assert.deepEqual([state.archivedTopics.length, state.archivedCount], [0, 6]);
  state = applyArchivedTopicUpdated(state, archivedT, renamedArchivedT);
  assert.equal(state.archivedCount, 6);
  state = applyArchivedTopicUpdated(state, renamedArchivedT, activeT);
  assert.equal(state.archivedCount, 5);
  state = applyArchivedTopicDeleted(state, existingArchived, existingArchived.id);
  assert.equal(state.archivedCount, 4);
  assert.equal(applyArchivedTopicDeleted({ archivedTopics: [], archivedCount: 0, archivedLoaded: false }, existingArchived, existingArchived.id).archivedCount, 0);

  let loaded = { archivedTopics: [existingArchived], archivedCount: 1, archivedLoaded: true };
  loaded = applyArchivedTopicUpdated(loaded, activeT, archivedT);
  assert.deepEqual(loaded.archivedTopics.map((t) => t.id), ["t1", "t2"]);
  loaded = applyArchivedTopicUpdated(loaded, archivedT, renamedArchivedT);
  assert.equal(loaded.archivedTopics[0].title, "改名后的归档");
  loaded = applyArchivedTopicUpdated(loaded, renamedArchivedT, activeT);
  assert.deepEqual(loaded.archivedTopics.map((t) => t.id), ["t2"]);
  loaded = applyArchivedTopicDeleted(loaded, existingArchived, existingArchived.id);
  assert.deepEqual([loaded.archivedTopics.length, loaded.archivedCount], [0, 0]);
});
