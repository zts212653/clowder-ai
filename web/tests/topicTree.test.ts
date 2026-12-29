import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPANION_TOPIC_EXTERNAL_KEY,
  isCompanionDailyTopic,
} from "../src/lib/api/topicsTypes.ts";
import {
  ancestorTopicIdsForTopic,
  buildSidebarTreeRows,
  computeTopicRelations,
  MAX_VISUAL_TREE_DEPTH,
  resolveHiddenSubtopicAttachment,
  resolveLineageSpawnTarget,
  sidebarAnchorId,
} from "../src/lib/topicTree.ts";
import { makeTopic } from "./_helpers.ts";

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

test("hidden subtopics attach default-collapsed, stay quiet, sort when expanded, and respect flatRoots/showAll", () => {
  const solo = makeTopic({ id: "solo", lastActivityAt: "2026-12-20T10:05:00Z" });
  const parent = makeTopic({ id: "p1", lastActivityAt: "2026-12-20T10:00:00Z" });
  const sOld = makeTopic({
    id: "s-old",
    sourceTopicId: "p1",
    isSubtopic: true,
    status: "error",
    unreadCount: 4,
    lastActivityAt: "2026-12-20T10:01:00Z",
  });
  const sNew = makeTopic({
    id: "s-new",
    sourceTopicId: "p1",
    isSubtopic: true,
    status: "working",
    unreadCount: 2,
    lastActivityAt: "2026-12-20T10:10:00Z",
  });
  const grand = makeTopic({
    id: "s-grand",
    sourceTopicId: "s-new",
    isSubtopic: true,
    lastActivityAt: "2026-12-20T10:12:00Z",
  });
  const hidden = [sOld, sNew, grand];

  // Default mode: parent stays below solo (quiet child activity doesn't float parent),
  // defaults to collapsed, reports count/working/active, and suppresses quiet unread/urgent.
  const collapsed = buildSidebarTreeRows([parent, solo], {}, "s-grand", {
    hiddenSubtopics: hidden,
    defaultCollapsedHidden: true,
  });
  assert.deepEqual(collapsed.units.map((u) => u.key), ["topic::solo", "branch:p1"]);
  const pRow = collapsed.rows.find((r) => r.topic.id === "p1")!;
  assert.equal(pRow.collapsed, true);
  assert.equal(pRow.defaultCollapsed, true);
  assert.equal(pRow.descendantCount, 3);
  assert.equal(pRow.descendantWorking, true);
  assert.equal(pRow.descendantActive, true);
  assert.equal(pRow.descendantUrgent, false);
  assert.equal(pRow.descendantUnread, 0);

  // Expanding parent sorts hidden children by activity (s-new before s-old), keeps grandchild collapsed.
  const expanded = buildSidebarTreeRows([parent, solo], {}, "s-grand", {
    hiddenSubtopics: hidden,
    defaultCollapsedHidden: true,
    expandedHiddenParentIds: { p1: true },
  });
  assert.deepEqual(
    expanded.rows.map((r) => [r.topic.id, r.depth, r.collapsed, r.quiet]),
    [
      ["solo", 0, false, false],
      ["p1", 0, false, false],
      ["s-new", 1, true, true],
      ["s-old", 1, false, true],
    ],
  );
  assert.equal(expanded.rows[2].descendantActive, true);

  // sidebarAnchorId stops at nearest collapsed ancestor and resolves to self once expanded or shown all.
  const all = [parent, solo, ...hidden];
  assert.equal(sidebarAnchorId("s-grand", all), "p1");
  assert.equal(sidebarAnchorId("s-grand", all, undefined, { expandedHiddenParentIds: { p1: true } }), "s-new");
  assert.equal(sidebarAnchorId("s-grand", all, undefined, { expandedHiddenParentIds: { p1: true, "s-new": true } }), "s-grand");
  assert.equal(sidebarAnchorId("s-grand", all, undefined, { showHiddenSubtopics: true }), "s-grand");

  // Show-all mode expands by default and honors explicit collapsedParentIds.
  const shownAll = buildSidebarTreeRows([parent], { "s-new": true }, "s-grand", {
    hiddenSubtopics: hidden,
    defaultCollapsedHidden: false,
  });
  assert.deepEqual(shownAll.rows.map((r) => [r.topic.id, r.collapsed]), [["p1", false], ["s-new", true], ["s-old", false]]);

  // flatRoots keeps pinned parent + pinned child independent while attaching unpinned hidden sibling to parent.
  const pinParent = makeTopic({ id: "pp", pinned: true, sortOrder: 1 });
  const pinChild = makeTopic({ id: "pc", sourceTopicId: "pp", isSubtopic: true, pinned: true, sortOrder: 2 });
  const hiddenSibling = makeTopic({ id: "hs", sourceTopicId: "pp", isSubtopic: true, pinned: false });
  const pinTree = buildSidebarTreeRows([pinParent, pinChild], {}, "hs", {
    flatRoots: true,
    hiddenSubtopics: [hiddenSibling],
    defaultCollapsedHidden: true,
  });
  assert.deepEqual(pinTree.units.map((u) => u.key), ["branch:pp", "topic::pc"]);
  assert.deepEqual(pinTree.units[0].pinTopicIds, ["pp"]);
  assert.equal(pinTree.rows[0].descendantCount, 1);
  assert.equal(pinTree.rows[0].descendantActive, true);

  // Pending-approval subtopic stays independently visible without auto-expanding quiet siblings.
  const pendingSub = makeTopic({ id: "s-pending", sourceTopicId: "p1", isSubtopic: true, lastActivityAt: "2026-12-20T10:08:00Z" });
  const mixedQuiet = buildSidebarTreeRows([parent, pendingSub], {}, null, {
    hiddenSubtopics: [sOld],
    defaultCollapsedHidden: true,
  });
  assert.deepEqual(mixedQuiet.rows.map((r) => [r.topic.id, r.collapsed, r.descendantCount]), [
    ["s-pending", false, 0],
    ["p1", true, 1],
  ]);
  const mixedShown = buildSidebarTreeRows([parent, pendingSub], {}, null, {
    hiddenSubtopics: [sOld],
    defaultCollapsedHidden: false,
  });
  assert.deepEqual(mixedShown.rows.map((r) => [r.topic.id, r.depth]), [
    ["p1", 0],
    ["s-pending", 1],
    ["s-old", 1],
  ]);

  // Attachment chain stops at nearest independently visible ancestor (e.g. pinned child B under regular A).
  const regA = makeTopic({ id: "reg-a" });
  const pinB = makeTopic({ id: "pin-b", sourceTopicId: "reg-a", isSubtopic: true, pinned: true });
  const quietC = makeTopic({ id: "quiet-c", sourceTopicId: "pin-b", isSubtopic: true });
  const chainAll = [regA, pinB, quietC];
  assert.equal(resolveHiddenSubtopicAttachment(pinB, chainAll), null);
  assert.equal(resolveHiddenSubtopicAttachment(quietC, chainAll)?.owner.id, "pin-b");
  assert.equal(sidebarAnchorId("quiet-c", chainAll), "pin-b");
  assert.equal(sidebarAnchorId("quiet-c", chainAll, undefined, { expandedHiddenParentIds: { "pin-b": true } }), "quiet-c");
});
