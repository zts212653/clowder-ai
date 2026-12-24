import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPANION_TOPIC_EXTERNAL_KEY,
  isCompanionDailyTopic,
  type Topic,
} from "../src/lib/api/topicsTypes.ts";
import {
  ancestorTopicIdsForTopic,
  buildSidebarTreeRows,
  computeTopicRelations,
  MAX_VISUAL_TREE_DEPTH,
  resolveLineageSpawnTarget,
} from "../src/lib/topicTree.ts";

function makeTopic(overrides: Partial<Topic> & { id: string }): Topic {
  return {
    title: overrides.title ?? overrides.id,
    status: overrides.status ?? "idle",
    statusNote: overrides.statusNote ?? "",
    lastReadSeq: overrides.lastReadSeq ?? 0,
    unreadCount: overrides.unreadCount ?? 0,
    leadAgentId: overrides.leadAgentId ?? "",
    projects: overrides.projects ?? [],
    preferredAgentIds: overrides.preferredAgentIds ?? [],
    pinned: overrides.pinned ?? false,
    sortOrder: overrides.sortOrder ?? 0,
    archived: overrides.archived ?? false,
    createdAt: overrides.createdAt ?? "2026-12-01T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-01T00:00:00Z",
    lastActivityAt: overrides.lastActivityAt ?? "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

test("same-titled subtopics nest directly under parent with zero virtual folder rows", () => {
  const parent = makeTopic({
    id: "p1",
    title: "复杂度重构压至 1.8 以下",
    lastActivityAt: "2026-12-20T10:00:00Z",
  });
  const c1 = makeTopic({
    id: "c1",
    title: "新子话题",
    sourceTopicId: "p1",
    status: "working",
    lastActivityAt: "2026-12-20T10:05:00Z",
  });
  const c2 = makeTopic({
    id: "c2",
    title: "新子话题",
    sourceTopicId: "p1",
    lastActivityAt: "2026-12-20T10:02:00Z",
  });
  const solo = makeTopic({
    id: "solo",
    title: "独立话题",
    lastActivityAt: "2026-12-20T10:01:00Z",
  });

  const tree = buildSidebarTreeRows([parent, c1, c2, solo], {}, "c1");
  assert.equal(tree.hasTreeBranches, true);

  // Branch floats above solo because c1 has the newest activity (10:05 > 10:01).
  assert.deepEqual(
    tree.units.map((u) => u.key),
    ["branch:p1", "topic::solo"],
  );
  // Strictly 4 real topic rows: parent -> c1 -> c2 -> solo (never a 3-level virtual folder!).
  assert.deepEqual(
    tree.rows.map((r) => [r.topic.id, r.depth]),
    [
      ["p1", 0],
      ["c1", 1],
      ["c2", 1],
      ["solo", 0],
    ],
  );
  assert.equal(tree.rows[0].hasChildren, true);
  assert.equal(tree.rows[0].descendantCount, 2);
  assert.equal(tree.rows[0].descendantWorking, true);
  assert.equal(tree.rows[0].descendantActive, true);
});

test("collapsing a parent hides descendants while preserving aggregated status and count", () => {
  const parent = makeTopic({ id: "p1", title: "父话题" });
  const c1 = makeTopic({ id: "c1", sourceTopicId: "p1", status: "needs_reply", unreadCount: 3 });
  const g1 = makeTopic({ id: "g1", sourceTopicId: "c1", status: "working", unreadCount: 2 });

  const tree = buildSidebarTreeRows([parent, c1, g1], { p1: true }, "g1");
  assert.equal(tree.rows.length, 1);
  assert.equal(tree.rows[0].topic.id, "p1");
  assert.equal(tree.rows[0].collapsed, true);
  assert.equal(tree.rows[0].descendantCount, 2);
  assert.equal(tree.rows[0].descendantUrgent, true);
  assert.equal(tree.rows[0].descendantWorking, true);
  assert.equal(tree.rows[0].descendantActive, true);
  // Active topic g1's unread is excluded; c1's 3 unread remains counted.
  assert.equal(tree.rows[0].descendantUnread, 3);

  // Explicit unreadExcludeTopicId: null includes g1's unread while preserving descendantActive.
  const treeWithActiveUnread = buildSidebarTreeRows([parent, c1, g1], { p1: true }, "g1", {
    unreadExcludeTopicId: null,
  });
  assert.equal(treeWithActiveUnread.rows[0].descendantActive, true);
  assert.equal(treeWithActiveUnread.rows[0].descendantUnread, 5);
});

test("deep nesting caps visualDepth and orphan/cycle topics safely promote to roots", () => {
  const n0 = makeTopic({ id: "n0" });
  const n1 = makeTopic({ id: "n1", sourceTopicId: "n0" });
  const n2 = makeTopic({ id: "n2", sourceTopicId: "n1" });
  const n3 = makeTopic({ id: "n3", sourceTopicId: "n2" });
  const n4 = makeTopic({ id: "n4", sourceTopicId: "n3" });
  const orphan = makeTopic({ id: "orphan", sourceTopicId: "missing-parent" });
  const cycA = makeTopic({ id: "cycA", sourceTopicId: "cycB" });
  const cycB = makeTopic({ id: "cycB", sourceTopicId: "cycA" });

  const tree = buildSidebarTreeRows([n0, n1, n2, n3, n4, orphan, cycA, cycB], {});
  const rowN4 = tree.rows.find((r) => r.topic.id === "n4");
  assert.ok(rowN4);
  assert.equal(rowN4.depth, 4);
  assert.equal(rowN4.visualDepth, MAX_VISUAL_TREE_DEPTH);

  const orphanRow = tree.rows.find((r) => r.topic.id === "orphan");
  assert.ok(orphanRow);
  assert.equal(orphanRow.depth, 0);

  // Cycle nodes never loop infinitely and remain reachable at root.
  assert.equal(tree.rows.some((r) => r.topic.id === "cycA"), true);
  assert.equal(tree.rows.some((r) => r.topic.id === "cycB"), true);
});

test("computeTopicRelations and ancestorTopicIdsForTopic use native sourceTopicId only", () => {
  const root = makeTopic({ id: "root", title: "主线" });
  const c1 = makeTopic({ id: "c1", sourceTopicId: "root" });
  const c2 = makeTopic({ id: "c2", sourceTopicId: "root" });
  const grand = makeTopic({ id: "grand", sourceTopicId: "c1" });
  const archivedChild = makeTopic({ id: "arch", sourceTopicId: "c1", archived: true });
  const solo = makeTopic({ id: "solo" });
  const all = [root, c1, c2, grand, archivedChild, solo];

  const rels = computeTopicRelations(c1, all);
  assert.deepEqual(
    rels.map((r) => [r.role, r.topic.id]),
    [
      ["parent", "root"],
      ["child", "grand"],
      ["sibling", "c2"],
    ],
  );
  assert.deepEqual(computeTopicRelations(solo, all), []);
  assert.deepEqual(ancestorTopicIdsForTopic(grand, all), ["c1", "root"]);
});

test("isCompanionDailyTopic identifies companion by externalKey or fallback topic ID", () => {
  const dailyByKey = makeTopic({
    id: "topic-daily-1",
    externalKey: COMPANION_TOPIC_EXTERNAL_KEY,
  });
  const dailyById = makeTopic({ id: "topic-daily-2" });
  const regular = makeTopic({ id: "topic-regular" });

  assert.equal(isCompanionDailyTopic(dailyByKey), true);
  assert.equal(isCompanionDailyTopic(dailyById), false);
  assert.equal(isCompanionDailyTopic(dailyById, "topic-daily-2"), true);
  assert.equal(isCompanionDailyTopic(regular, "topic-daily-2"), false);
  assert.equal(isCompanionDailyTopic(null, "topic-daily-2"), false);
});

test("resolveLineageSpawnTarget degrades to current-topic child when parent is the companion daily topic", () => {
  const companion = makeTopic({
    id: "daily",
    title: "伙伴",
    externalKey: COMPANION_TOPIC_EXTERNAL_KEY,
    projects: [],
  });
  const projectParent = makeTopic({
    id: "proj-parent",
    title: "项目主线",
    projects: [{ id: "p1", name: "clowder", path: "/repo", createdAt: "2026-12-01T00:00:00Z" }],
  });
  const spawnedFromCompanion = makeTopic({
    id: "proj-from-companion",
    title: "修复 #173",
    sourceTopicId: companion.id,
    projects: [{ id: "p1", name: "clowder", path: "/repo", createdAt: "2026-12-01T00:00:00Z" }],
  });
  const subtopicOfProject = makeTopic({
    id: "proj-child",
    title: "子任务",
    sourceTopicId: projectParent.id,
    projects: [{ id: "p1", name: "clowder", path: "/repo", createdAt: "2026-12-01T00:00:00Z" }],
  });

  const companionParentRel =
    computeTopicRelations(spawnedFromCompanion, [companion, spawnedFromCompanion]).find(
      (r) => r.role === "parent",
    ) ?? null;
  assert.ok(companionParentRel);
  // Must NOT spawn with companion as parent (which would create an unassigned topic).
  assert.deepEqual(resolveLineageSpawnTarget(companionParentRel), { mode: "child" });

  const regularParentRel =
    computeTopicRelations(subtopicOfProject, [projectParent, subtopicOfProject]).find(
      (r) => r.role === "parent",
    ) ?? null;
  assert.ok(regularParentRel);
  assert.deepEqual(resolveLineageSpawnTarget(regularParentRel), {
    mode: "sibling",
    parentTopic: projectParent,
  });

  assert.deepEqual(resolveLineageSpawnTarget(null), { mode: "child" });
});
