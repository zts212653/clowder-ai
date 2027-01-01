import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { FriendView } from "../src/lib/api.ts";
import {
  computeFlatSidebarWindow,
  findFlatListTopicIndex,
  FLAT_TOPIC_EXPAND_STEP,
  FLAT_TOPIC_INITIAL_LIMIT,
} from "../src/lib/sidebarFolderWindow.ts";
import {
  applyProjectGroupToTopics,
  freeTopicProject,
  beginReorderAttempt,
  buildSidebarProjectGroups,
  canDragCrossGroupInProject,
  canDragUnitInZone,
  collectReorderedTopicIdsForZone,
  createReorderRollbackTracker,
  DEFAULT_SIDEBAR_VIEW_PREFS,
  findActiveFolderEntry,
  findFolderUnreadSummary,
  getPrimaryProjectId,
  mergeReorderedProjectOrder,
  NO_PROJECT_GROUP_ID,
  restoreTopicSortOrders,
  revealSelection,
  sidebarLocateTarget,
  selectedGroupTopics,
  settleReorderFailure,
  settleReorderSuccess,
  shouldAutoRevealSelection,
  type LocateSidebarTopic,
  splitPinnedTopics,
} from "../src/lib/sidebarView.ts";
import { projectTopicsForDisplay } from "../src/lib/inbox.ts";
import { computeOverlayScrollMetrics } from "../src/lib/paneWidth.ts";
import { applyManualTopicOrder, compareTopicsBySort } from "../src/lib/topicFilter.ts";
import { buildSidebarTreeRows, collectAttachedHiddenSubtopicIds, sidebarAnchorId } from "../src/lib/topicTree.ts";
import { createMinimalReactDom, makeTopic, withViteSSR } from "./_helpers.ts";

const P_A = { id: "p-clowder", name: "clowder-ai-air", path: "/repos/clowder", createdAt: "" };
const P_B = { id: "p-heinote", name: "heinote", path: "/repos/heinote", createdAt: "" };

test("primary project grouping places M:N topics once under projects[0] and ranks free topics by activity", () => {
  const multi = makeTopic({
    id: "t-multi",
    projects: [P_A, P_B],
    lastActivityAt: "2026-12-19T08:00:00Z",
  });
  const onlyB = makeTopic({
    id: "t-b",
    projects: [P_B],
    lastActivityAt: "2026-12-19T07:00:00Z",
  });
  const solo = makeTopic({
    id: "t-none",
    projects: [],
    lastActivityAt: "2026-12-19T09:00:00Z",
  });

  assert.equal(getPrimaryProjectId(multi), "p-clowder");
  assert.equal(getPrimaryProjectId(solo), NO_PROJECT_GROUP_ID);

  const groups = buildSidebarProjectGroups([multi, onlyB, solo], {
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: {},
    collapsedParentIds: {},
  });

  assert.deepEqual(
    groups.map((g) => g.id),
    [NO_PROJECT_GROUP_ID, "p-clowder", "p-heinote"],
  );
  // Multi-project topic appears only once (in p-clowder, NOT duplicated in p-heinote).
  assert.deepEqual(
    groups[1].tree.units.map((u) => u.topic?.id),
    ["t-multi"],
  );
  assert.deepEqual(
    groups[2].tree.units.map((u) => u.topic?.id),
    ["t-b"],
  );
});

test("project groups exclude extracted pinned topics from counts and cap nested tree depth at 1", () => {
  const root = makeTopic({
    id: "a-root",
    projects: [P_A],
    pinned: false,
    lastActivityAt: "2026-12-19T08:00:00Z",
  });
  const mid = makeTopic({
    id: "a-mid",
    projects: [P_A],
    sourceTopicId: "a-root",
    pinned: false,
    lastActivityAt: "2026-12-19T08:10:00Z",
  });
  const deepChild = makeTopic({
    id: "a-deep",
    projects: [P_A],
    sourceTopicId: "a-mid",
    status: "working",
    pinned: false,
    lastActivityAt: "2026-12-19T08:30:00Z",
  });
  const pinnedInA = makeTopic({
    id: "a-pin",
    projects: [P_A],
    pinned: true,
    sortOrder: 1,
    lastActivityAt: "2026-12-18T00:00:00Z",
  });
  const pinnedInB = makeTopic({
    id: "b-pin",
    projects: [P_B],
    pinned: true,
    sortOrder: 2,
    status: "needs_reply",
    lastActivityAt: "2026-12-17T00:00:00Z",
  });

  const { pinnedItems, regularItems } = splitPinnedTopics(
    [root, mid, deepChild, pinnedInA, pinnedInB],
    "activity",
  );
  assert.deepEqual(
    pinnedItems.map((t) => t.id),
    ["a-pin", "b-pin"],
  );

  const groups = buildSidebarProjectGroups(regularItems, {
    projects: [P_A, P_B],
    pinnedTopics: pinnedItems,
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: { "p-heinote": true },
    collapsedParentIds: {},
  });

  const groupA = groups.find((g) => g.id === "p-clowder")!;
  const groupB = groups.find((g) => g.id === "p-heinote")!;

  // Pinned topics are extracted into the global Pinned section; project counts remain exclusive.
  assert.equal(groupA.count, 3);
  assert.equal(groupA.pinnedCount, 1);
  assert.equal(groupA.tree.units[0].kind, "branch");
  assert.equal(groupA.hasWorking, true);

  // Visual depth inside project group is strictly capped at 1 even for multi-level subtopics.
  const deepRow = groupA.tree.rows.find((r) => r.topic.id === "a-deep");
  assert.ok(deepRow);
  assert.equal(deepRow.visualDepth, 1);

  // All-pinned project B stays visible in normal mode with count=0, pinnedCount=1, and no leaked urgent dot.
  assert.equal(groupB.collapsed, true);
  assert.equal(groupB.count, 0);
  assert.equal(groupB.pinnedCount, 1);
  assert.equal(groupB.hasUrgent, false);
  assert.equal(groupB.tree.units.length, 0);

  // During search/filter (hideEmpty: true), project B with 0 unpinned matches is hidden.
  const filteredGroups = buildSidebarProjectGroups(regularItems, {
    projects: [P_A, P_B],
    pinnedTopics: pinnedItems,
    hideEmpty: true,
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: {},
    collapsedParentIds: {},
  });
  assert.equal(filteredGroups.some((g) => g.id === "p-heinote"), false);
});

test("manual sort freezes unpinned topic order on new activity and honors projectOrder", () => {
  const u1 = makeTopic({
    id: "u1",
    projects: [P_A],
    sortOrder: 2,
    createdAt: "2026-12-10T00:00:00Z",
    lastActivityAt: "2026-12-19T09:00:00Z", // newer message
  });
  const u2 = makeTopic({
    id: "u2",
    projects: [P_A],
    sortOrder: 1,
    createdAt: "2026-12-12T00:00:00Z",
    lastActivityAt: "2026-12-18T00:00:00Z", // older message
  });
  const fresh = makeTopic({
    id: "u-fresh",
    projects: [P_A],
    sortOrder: 0, // brand new topic
    createdAt: "2026-12-19T10:00:00Z",
    lastActivityAt: "2026-12-19T10:00:00Z",
  });
  const b1 = makeTopic({
    id: "b1",
    projects: [P_B],
    sortOrder: 3,
    createdAt: "2026-12-11T00:00:00Z",
    lastActivityAt: "2026-12-15T00:00:00Z",
  });

  // In manual mode: fresh(0) -> u2(1) -> u1(2), incoming message on u1 does NOT jump above u2!
  const manualSorted = [u1, u2, fresh].sort((a, b) => compareTopicsBySort(a, b, "manual"));
  assert.deepEqual(
    manualSorted.map((t) => t.id),
    ["u-fresh", "u2", "u1"],
  );

  // In created mode: fresh(19) -> u2(12) -> u1(10)
  const createdSorted = [u1, u2, fresh].sort((a, b) => compareTopicsBySort(a, b, "created"));
  assert.deepEqual(
    createdSorted.map((t) => t.id),
    ["u-fresh", "u2", "u1"],
  );

  // In project + manual mode: projectOrder pins p-heinote above p-clowder despite older activity.
  const groups = buildSidebarProjectGroups([u1, u2, b1], {
    sortBy: "manual",
    projectOrder: ["p-heinote", "p-clowder"],
    collapsedProjectIds: {},
    collapsedParentIds: {},
  });
  assert.deepEqual(
    groups.map((g) => g.id),
    ["p-heinote", "p-clowder"],
  );
  assert.deepEqual(
    groups[1].tree.units.map((u) => u.topic?.id),
    ["u2", "u1"],
  );
});

test("applyManualTopicOrder preserves manual order in other projects when reordering one project subset", () => {
  // Topics arrive from backend in activity order, NOT manual sortOrder!
  const a1 = makeTopic({ id: "a1", projects: [P_A], sortOrder: 1, lastActivityAt: "2026-12-10T00:00:00Z" });
  const a2 = makeTopic({ id: "a2", projects: [P_A], sortOrder: 2, lastActivityAt: "2026-12-19T00:00:00Z" });
  const b1 = makeTopic({ id: "b1", projects: [P_B], sortOrder: 3, lastActivityAt: "2026-12-11T00:00:00Z" });
  const b2 = makeTopic({ id: "b2", projects: [P_B], sortOrder: 4, lastActivityAt: "2026-12-18T00:00:00Z" });

  // Backend activity-ordered array has b2 before b1, a2 before a1.
  const backendOrder = [a2, b2, b1, a1];

  // User drags a2 above a1 inside Project A. Project B MUST keep [b1, b2] (sortOrder 3 < 4)!
  const fullOrder = applyManualTopicOrder(backendOrder, ["a2", "a1"]);
  assert.deepEqual(fullOrder, ["a2", "a1", "b1", "b2"]);
});

test("collectReorderedTopicIdsForZone collects branch families cleanly and mergeReorderedProjectOrder preserves hidden projects", () => {
  const root = makeTopic({ id: "t-root", sortOrder: 1 });
  const child = makeTopic({ id: "t-child", sourceTopicId: "t-root", sortOrder: 2 });
  const tree = buildSidebarTreeRows([root, child], {}, null, { sortBy: "manual" });
  const ids = collectReorderedTopicIdsForZone(tree.units, false);
  assert.deepEqual(ids, ["t-root", "t-child"]);

  const merged = mergeReorderedProjectOrder(
    ["p-hidden", "p-a", "p-b", "p-c"],
    ["p-c", "p-a"],
  );
  assert.deepEqual(merged, ["p-hidden", "p-c", "p-b", "p-a"]);
});

test("free groups survive reorder and group updates without attaching a project", () => {
  const free = freeTopicProject(["Notes"]);
  const projectOrder = mergeReorderedProjectOrder([P_A.id, free.id], [free.id, P_A.id]);
  const opts = { projects: [P_A, free], projectOrder, collapsedProjectIds: {}, collapsedParentIds: {}, sortBy: "activity" as const };
  const rows = [makeTopic({ id: "free", projects: [] }), makeTopic({ id: "repo", projects: [P_A] })];
  const updated = applyProjectGroupToTopics(rows, free, new Map([["free", "Notes"]]));
  assert.deepEqual(updated[0].projects, []);
  assert.deepEqual(selectedGroupTopics(updated, free.id, ["free", "repo"]), [updated[0]]);
  const groups = buildSidebarProjectGroups(updated, opts);
  assert.deepEqual(groups.map((g) => g.id), [free.id, P_A.id]);
  assert.deepEqual(groups[0].sections[0].topics, [updated[0]]);
  assert.equal(buildSidebarProjectGroups([], opts)[0].sections[0].name, "Notes");
});

test("manual groups keep empty and single-topic sections without duplicating rows", () => {
  const project = {...P_A, topicGroups: ["Empty", "One"]};
  const topic = {...makeTopic({id:"t", projects:[project]}), groupName:"One"};
  const opts = {sortBy:"activity" as const, projectOrder:[], collapsedProjectIds:{}, collapsedParentIds:{}};
  const [group] = buildSidebarProjectGroups([topic], opts);
  assert.deepEqual(group.sections.map(g=>[g.name,g.topics.length]), [["Empty",0],["One",1]]);
  assert.equal(group.tree.units.length,0);
  assert.equal(group.count,1);
  assert.equal(buildSidebarProjectGroups([topic], {...opts,hideEmpty:true})[0].sections.length,1);
});

test("manual sections track pinnedCount separately from unpinned members and honor selected sort", () => {
  const project = { ...P_A, topicGroups: ["PinnedOnly", "Mixed", "Empty"] };
  const pool = [
    makeTopic({ id: "first", projects: [project], groupName: "Mixed", sortOrder: 1, createdAt: "2026-12-01T00:00:00Z" }),
    makeTopic({ id: "new", projects: [project], groupName: "Mixed", sortOrder: 2, createdAt: "2026-12-02T00:00:00Z" }),
    makeTopic({ id: "pin-only", projects: [project], groupName: "PinnedOnly", pinned: true, sortOrder: 0, createdAt: "2026-12-03T00:00:00Z" }),
    makeTopic({ id: "pin-mixed", projects: [project], groupName: "Mixed", pinned: true, sortOrder: 1, createdAt: "2026-12-04T00:00:00Z" }),
  ];
  const { pinnedItems, regularItems } = splitPinnedTopics(pool, "activity");
  const build = (sortBy: "manual" | "created") =>
    buildSidebarProjectGroups(regularItems, {
      projects: [project],
      pinnedTopics: pinnedItems,
      sortBy,
      projectOrder: [],
      collapsedProjectIds: {},
      collapsedParentIds: {},
    })[0];

  assert.deepEqual(build("created").sections.find((s) => s.name === "Mixed")?.topics.map((t) => t.id), ["new", "first"]);
  assert.deepEqual(build("manual").sections.find((s) => s.name === "Mixed")?.topics.map((t) => t.id), ["first", "new"]);
  assert.equal(build("manual").sections.find((s) => s.name === "PinnedOnly")?.topics.length, 0);
  assert.equal(build("manual").sections.find((s) => s.name === "PinnedOnly")?.pinnedCount, 1);
  assert.equal(build("manual").sections.find((s) => s.name === "Empty")?.pinnedCount, 0);
  assert.equal(build("manual").count, 2);
  assert.equal(build("manual").pinnedCount, 2);
});

test("splitPinnedTopics excludes archived items and keeps pinned items in global sortOrder ASC without duplicates", () => {
  const p2 = makeTopic({ id: "p2", pinned: true, sortOrder: 2, status: "working", lastActivityAt: "2026-12-19T12:00:00Z" });
  const p1 = makeTopic({ id: "p1", pinned: true, sortOrder: 1, status: "idle", lastActivityAt: "2026-12-10T00:00:00Z" });
  const arch = makeTopic({ id: "arch", pinned: true, archived: true, sortOrder: 0 });
  const reg = makeTopic({ id: "reg", pinned: false, status: "working" });

  const { pinnedItems, regularItems } = splitPinnedTopics([p2, arch, reg, p1], "activity");
  assert.deepEqual(pinnedItems.map((t) => t.id), ["p1", "p2"]);
  assert.deepEqual(regularItems.map((t) => t.id), ["arch", "reg"]);
  assert.equal(regularItems.some((t) => t.pinned && !t.archived), false);
});

test("restoreTopicSortOrders reverts only sortOrder and preserves concurrent SSE field updates", () => {
  const snapshot = new Map([
    ["p1", 1],
    ["p2", 2],
  ]);
  const liveTopics = [
    makeTopic({ id: "p2", title: "Renamed via SSE", status: "working", pinned: true, sortOrder: 1 }),
    makeTopic({ id: "p1", unreadCount: 5, pinned: true, sortOrder: 2 }),
  ];
  const reverted = restoreTopicSortOrders(liveTopics, snapshot);
  assert.deepEqual(reverted.map((t) => [t.id, t.sortOrder]), [["p1", 1], ["p2", 2]]);
  assert.equal(reverted.find((t) => t.id === "p2")?.title, "Renamed via SSE");
  assert.equal(reverted.find((t) => t.id === "p2")?.status, "working");
  assert.equal(reverted.find((t) => t.id === "p1")?.unreadCount, 5);
});

test("reorder rollback tracker reverts consecutive failures to last confirmed order", () => {
  const initial = [
    makeTopic({ id: "A", pinned: true, sortOrder: 1 }),
    makeTopic({ id: "B", pinned: true, sortOrder: 2 }),
    makeTopic({ id: "C", pinned: true, sortOrder: 3 }),
  ];
  const bac = [
    makeTopic({ id: "B", pinned: true, sortOrder: 1 }),
    makeTopic({ id: "A", pinned: true, sortOrder: 2 }),
    makeTopic({ id: "C", pinned: true, sortOrder: 3 }),
  ];
  const bca = [
    makeTopic({ id: "B", pinned: true, sortOrder: 1 }),
    makeTopic({ id: "C", pinned: true, sortOrder: 2 }),
    makeTopic({ id: "A", pinned: true, sortOrder: 3 }),
  ];

  // Case 1: ABC -> BAC -> BCA, both fail => rollback to ABC.
  const t1 = createReorderRollbackTracker();
  const s1 = beginReorderAttempt(t1, initial);
  const s2 = beginReorderAttempt(t1, bac);
  assert.equal(settleReorderFailure(t1, s1), null);
  const rollback1 = settleReorderFailure(t1, s2)!;
  assert.deepEqual(
    restoreTopicSortOrders(bca, rollback1).map((t) => t.id),
    ["A", "B", "C"],
  );

  // Case 2: ABC -> BAC (succeeds) -> BCA (fails) => rollback to confirmed BAC.
  const t2 = createReorderRollbackTracker();
  const a1 = beginReorderAttempt(t2, initial);
  const a2 = beginReorderAttempt(t2, bac);
  assert.equal(settleReorderSuccess(t2, a1, bac), false);
  const rollback2 = settleReorderFailure(t2, a2)!;
  assert.deepEqual(
    restoreTopicSortOrders(bca, rollback2).map((t) => t.id),
    ["B", "A", "C"],
  );

  // Case 3: ABC -> BAC (fails) -> BCA (succeeds) => keep BCA.
  const t3 = createReorderRollbackTracker();
  const b1 = beginReorderAttempt(t3, initial);
  const b2 = beginReorderAttempt(t3, bac);
  assert.equal(settleReorderFailure(t3, b1), null);
  assert.equal(settleReorderSuccess(t3, b2, bca), true);
  assert.equal(t3.baseline, null);

  // Case 4: req2 confirms BCA -> req3 starts -> late req1 success ignored -> req3 fails => rollback to BCA.
  const cba = [
    makeTopic({ id: "C", pinned: true, sortOrder: 1 }),
    makeTopic({ id: "B", pinned: true, sortOrder: 2 }),
    makeTopic({ id: "A", pinned: true, sortOrder: 3 }),
  ];
  const t4 = createReorderRollbackTracker();
  const c1 = beginReorderAttempt(t4, initial);
  const c2 = beginReorderAttempt(t4, bac);
  assert.equal(settleReorderSuccess(t4, c2, bca), true);
  const c3 = beginReorderAttempt(t4, bca);
  assert.equal(settleReorderSuccess(t4, c1, bac), false);
  const rollback4 = settleReorderFailure(t4, c3)!;
  assert.deepEqual(
    restoreTopicSortOrders(cba, rollback4).map((t) => t.id),
    ["B", "C", "A"],
  );
});

test("pinned parent owns its hidden subtopics exclusively while independently visible children stay partitioned", () => {
  const parent = makeTopic({ id: "parent", projects: [P_A], pinned: true, sortOrder: 1 });
  const hiddenChild = makeTopic({ id: "child", projects: [P_A], sourceTopicId: "parent", isSubtopic: true, pinned: false });
  const { pinnedItems, regularItems } = splitPinnedTopics([parent, hiddenChild], "activity");
  const attachedIds = collectAttachedHiddenSubtopicIds(pinnedItems, [hiddenChild]);
  const pinTree = buildSidebarTreeRows(pinnedItems, {}, "child", {
    flatRoots: true,
    hiddenSubtopics: [hiddenChild],
    defaultCollapsedHidden: false,
  });
  const mainTree = buildSidebarTreeRows(
    regularItems.filter((t) => !attachedIds.has(t.id)),
    {},
    "child",
    { hiddenSubtopics: [hiddenChild], defaultCollapsedHidden: false },
  );
  assert.deepEqual(pinTree.rows.map((r) => [r.topic.id, r.depth]), [["parent", 0], ["child", 1]]);
  assert.deepEqual(mainTree.rows, []);

  const parent2 = makeTopic({ id: "parent2", projects: [P_A], pinned: false });
  const child2 = makeTopic({ id: "child2", projects: [P_A], sourceTopicId: "parent2", isSubtopic: true, pinned: true, sortOrder: 1 });
  const { regularItems: afterChildPin } = splitPinnedTopics([parent2, child2], "activity");
  const treeWithPinnedChild = buildSidebarTreeRows(afterChildPin, {}, null, { sortBy: "activity" });
  assert.deepEqual(treeWithPinnedChild.rows.map((r) => [r.topic.id, r.hasChildren]), [["parent2", false]]);
});

test("buildSidebarProjectGroups aggregates unread and status indicators for projects, manual sections, and unassigned", () => {
  const project = { ...P_A, topicGroups: ["Active", "Quiet"] };
  const s1 = makeTopic({
    id: "s1",
    projects: [project],
    groupName: "Active",
    status: "working",
    unreadCount: 2,
  });
  const s2 = makeTopic({
    id: "s2",
    projects: [project],
    groupName: "Active",
    status: "needs_reply",
    unreadCount: 3,
  });
  const sArch = makeTopic({
    id: "s-arch",
    projects: [project],
    groupName: "Quiet",
    archived: true,
    unreadCount: 5,
  });
  const ungrouped = makeTopic({
    id: "u1",
    projects: [project],
    unreadCount: 1,
  });
  const noProj = makeTopic({
    id: "n1",
    projects: [],
    unreadCount: 4,
  });

  // Default behavior excludes activeTopicId (s2) from unread counts.
  const groupsDefault = buildSidebarProjectGroups([s1, s2, sArch, ungrouped, noProj], {
    projects: [project],
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: { [project.id]: true, [NO_PROJECT_GROUP_ID]: true },
    collapsedParentIds: {},
    activeTopicId: "s2",
  });
  const projGroup = groupsDefault.find((g) => g.id === project.id)!;
  const activeSec = projGroup.sections.find((s) => s.name === "Active")!;
  const quietSec = projGroup.sections.find((s) => s.name === "Quiet")!;
  const noneGroup = groupsDefault.find((g) => g.id === NO_PROJECT_GROUP_ID)!;

  assert.equal(projGroup.hasActiveTopic, true);
  assert.equal(projGroup.hasWorking, true);
  assert.equal(projGroup.hasUrgent, true);
  assert.equal(projGroup.unreadCount, 3); // s1(2) + ungrouped(1); s2 excluded, sArch excluded
  assert.equal(projGroup.unreadTopicCount, 2);
  assert.deepEqual(projGroup.unreadTopicIds, ["s1", "u1"]);
  assert.equal(activeSec.hasWorking, true);
  assert.equal(activeSec.hasUrgent, true);
  assert.equal(activeSec.unreadCount, 2);
  assert.equal(activeSec.unreadTopicCount, 1);
  assert.deepEqual(activeSec.unreadTopicIds, ["s1"]);
  assert.equal(quietSec.unreadCount, 0);
  assert.equal(quietSec.unreadTopicCount, 0);
  assert.deepEqual(quietSec.unreadTopicIds, []);
  assert.equal(noneGroup.unreadCount, 4);
  assert.equal(noneGroup.unreadTopicCount, 1);
  assert.deepEqual(noneGroup.unreadTopicIds, ["n1"]);

  // findFolderUnreadSummary resolves project folders, manual sections, and unassigned folders.
  assert.deepEqual(findFolderUnreadSummary(groupsDefault, project.id), {
    unreadCount: 3,
    unreadTopicCount: 2,
    unreadTopicIds: ["s1", "u1"],
  });
  assert.deepEqual(findFolderUnreadSummary(groupsDefault, project.id, "Active"), {
    unreadCount: 2,
    unreadTopicCount: 1,
    unreadTopicIds: ["s1"],
  });
  assert.deepEqual(findFolderUnreadSummary(groupsDefault, project.id, "Quiet"), {
    unreadCount: 0,
    unreadTopicCount: 0,
    unreadTopicIds: [],
  });
  assert.deepEqual(findFolderUnreadSummary(groupsDefault, undefined), {
    unreadCount: 4,
    unreadTopicCount: 1,
    unreadTopicIds: ["n1"],
  });
  assert.deepEqual(findFolderUnreadSummary(groupsDefault, "missing-project"), {
    unreadCount: 0,
    unreadTopicCount: 0,
    unreadTopicIds: [],
  });

  // Explicit unreadExcludeTopicId: null (e.g., viewing Companion or manually marked unread)
  // keeps hasActiveTopic true while including s2's unread count.
  const groupsIncludeActive = buildSidebarProjectGroups([s1, s2, ungrouped], {
    projects: [project],
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: { [project.id]: true },
    collapsedParentIds: {},
    activeTopicId: "s2",
    unreadExcludeTopicId: null,
  });
  const projInc = groupsIncludeActive[0];
  assert.equal(projInc.hasActiveTopic, true);
  assert.equal(projInc.unreadCount, 6); // s1(2) + s2(3) + ungrouped(1)
  assert.equal(projInc.unreadTopicCount, 3);
  assert.deepEqual(projInc.unreadTopicIds, ["s1", "s2", "u1"]);
  assert.equal(projInc.sections.find((s) => s.name === "Active")?.unreadCount, 5);
  assert.equal(projInc.sections.find((s) => s.name === "Active")?.unreadTopicCount, 2);
  assert.deepEqual(projInc.sections.find((s) => s.name === "Active")?.unreadTopicIds, ["s1", "s2"]);
});

test("batch moves stay within target project and drag guards lock during search, filter, or archive", () => {
  const inA = makeTopic({ id: "a1", projects: [P_A] });
  const hiddenInA = makeTopic({ id: "a2", projects: [P_A] });
  const inB = makeTopic({ id: "b1", projects: [P_B] });
  assert.deepEqual(
    selectedGroupTopics([inA, hiddenInA, inB], P_A.id, ["a1", "a2", "b1"]).map((t) => t.id),
    ["a1", "a2"],
  );

  const manual = { groupBy: "project" as const, sortBy: "manual" as const };
  const activity = { groupBy: "project" as const, sortBy: "activity" as const };
  assert.equal(canDragUnitInZone(false, manual, { filterActive: false, query: "", archivedOnly: false }), true);
  assert.equal(canDragUnitInZone(false, activity, { filterActive: false, query: "", archivedOnly: false }), false);
  assert.equal(canDragUnitInZone(true, activity, { filterActive: false, query: "", archivedOnly: false }), true);
  assert.equal(canDragUnitInZone(false, manual, { filterActive: false, query: "search", archivedOnly: false }), false);
  assert.equal(canDragUnitInZone(false, manual, { filterActive: true, query: "", archivedOnly: false }), false);
  assert.equal(canDragUnitInZone(false, manual, { filterActive: false, query: "", archivedOnly: true }), false);

  assert.equal(canDragCrossGroupInProject(activity, { filterActive: false, query: "", archivedOnly: false }), true);
  assert.equal(canDragCrossGroupInProject(activity, { filterActive: false, query: "kw", archivedOnly: false }), false);
  assert.equal(canDragCrossGroupInProject(activity, { filterActive: true, query: "", archivedOnly: false }), false);
  assert.equal(canDragCrossGroupInProject(activity, { filterActive: false, query: "", archivedOnly: true }), false);
});

test("shouldAutoRevealSelection skips pin/anchor churn on same topic and triggers on navigation or groupBy change", () => {
  assert.equal(shouldAutoRevealSelection(null, { selectedId: null, useProjectGroups: true }), false);
  assert.equal(shouldAutoRevealSelection(null, { selectedId: "t1", useProjectGroups: true }), true);
  assert.equal(
    shouldAutoRevealSelection({ selectedId: "t1", useProjectGroups: true }, { selectedId: "t1", useProjectGroups: true }),
    false,
  );
  assert.equal(
    shouldAutoRevealSelection({ selectedId: "t1", useProjectGroups: true }, { selectedId: "t2", useProjectGroups: true }),
    true,
  );
  assert.equal(
    shouldAutoRevealSelection({ selectedId: "t1", useProjectGroups: true }, { selectedId: "t1", useProjectGroups: false }),
    true,
  );

  // Unpinning a hidden subtopic switches the sidebar anchor to its main topic while selectedId stays unchanged.
  const main = makeTopic({ id: "main-1", isSubtopic: false, pinned: false });
  const subPinned = makeTopic({ id: "sub-1", isSubtopic: true, sourceTopicId: "main-1", pinned: true });
  const subUnpinned = makeTopic({ id: "sub-1", isSubtopic: true, sourceTopicId: "main-1", pinned: false });
  assert.equal(sidebarAnchorId("sub-1", [main, subPinned]), "sub-1");
  assert.equal(sidebarAnchorId("sub-1", [main, subUnpinned]), "main-1");
  assert.equal(
    shouldAutoRevealSelection({ selectedId: "sub-1", useProjectGroups: true }, { selectedId: "sub-1", useProjectGroups: true }),
    false,
  );

  // Switching groupBy from flat to project on the same topic must expand its collapsed project.
  const prev = { selectedId: "t1", useProjectGroups: false };
  const next = { selectedId: "t1", useProjectGroups: true };
  assert.equal(shouldAutoRevealSelection(prev, next), true);
  assert.deepEqual(
    revealSelection({ "p-clowder": true }, "p-clowder", ""),
    { "p-clowder": false },
  );
});

test("locating hidden and pinned/pending subtopics stops at the nearest independently visible row", () => {
  const pinParent = makeTopic({ id: "root", pinned: true });
  const quietChild = makeTopic({ id: "child", sourceTopicId: pinParent.id, isSubtopic: true, pinned: false });
  assert.equal(sidebarLocateTarget(quietChild.id, [pinParent, quietChild]), pinParent);
  assert.equal(sidebarLocateTarget(quietChild.id, [pinParent, quietChild], undefined, { expandedHiddenParentIds: { root: true } }), quietChild);
  assert.equal(sidebarLocateTarget(quietChild.id, [pinParent, quietChild], undefined, { showHiddenSubtopics: true }), quietChild);
  assert.equal(sidebarLocateTarget(quietChild.id, [quietChild]), undefined);

  // Pending-approval unpinned child under pinned parent locates itself; pinned child under regular parent locates itself and owns its quiet child.
  const pending = new Map([[quietChild.id, 1]]);
  assert.equal(sidebarLocateTarget(quietChild.id, [pinParent, quietChild], pending), quietChild);

  const regParent = makeTopic({ id: "reg", pinned: false });
  const pinChild = makeTopic({ id: "pin-c", sourceTopicId: regParent.id, isSubtopic: true, pinned: true });
  const grandQuiet = makeTopic({ id: "grand-q", sourceTopicId: pinChild.id, isSubtopic: true, pinned: false });
  const nested = [regParent, pinChild, grandQuiet];
  assert.equal(sidebarLocateTarget(pinChild.id, nested), pinChild);
  assert.equal(sidebarLocateTarget(grandQuiet.id, nested), pinChild);
  assert.equal(sidebarLocateTarget(grandQuiet.id, nested, undefined, { expandedHiddenParentIds: { "pin-c": true } }), grandQuiet);
});

test("project groups attach hidden subtopics under both manual sections and ungrouped parents", () => {
  assert.equal(DEFAULT_SIDEBAR_VIEW_PREFS.showHiddenSubtopics, false);
  const project = { ...P_A, topicGroups: ["Core"] };
  const secParent = makeTopic({ id: "sec-p", projects: [project], groupName: "Core" });
  const secSub = makeTopic({
    id: "sec-sub",
    projects: [project],
    sourceTopicId: "sec-p",
    isSubtopic: true,
    status: "working",
    unreadCount: 3,
  });
  const ungroupedParent = makeTopic({ id: "ug-p", projects: [project] });
  const ungroupedSub = makeTopic({
    id: "ug-sub",
    projects: [project],
    sourceTopicId: "ug-p",
    isSubtopic: true,
  });
  const baseOpts = {
    projects: [project],
    sortBy: "activity" as const,
    projectOrder: [],
    collapsedParentIds: {},
    hiddenSubtopics: [secSub, ungroupedSub],
    activeTopicId: "sec-sub",
  };

  // Quiet collapsed mode: parents show collapsed subtopic count without leaking unread or inflating group count.
  const [quietGroup] = buildSidebarProjectGroups([secParent, ungroupedParent], {
    ...baseOpts,
    collapsedProjectIds: { [project.id]: true },
    defaultCollapsedHidden: true,
  });
  assert.equal(quietGroup.count, 2);
  assert.equal(quietGroup.unreadCount, 0);
  assert.equal(quietGroup.hasActiveTopic, true);
  assert.equal(quietGroup.sections[0].tree.rows[0].collapsed, true);
  assert.equal(quietGroup.sections[0].tree.rows[0].descendantCount, 1);
  assert.equal(quietGroup.sections[0].tree.rows[0].descendantWorking, true);
  assert.equal(quietGroup.tree.rows[0].collapsed, true);
  assert.equal(quietGroup.tree.rows[0].descendantCount, 1);
  assert.deepEqual(findActiveFolderEntry([quietGroup], "sec-sub"), {
    folderKey: `section:${project.id}::Core`,
    index: 0,
  });

  // Show-hidden mode: expands both trees and includes attached subtopics in folder/section counts.
  const [shownGroup] = buildSidebarProjectGroups([secParent, ungroupedParent], {
    ...baseOpts,
    collapsedProjectIds: {},
    defaultCollapsedHidden: false,
  });
  assert.equal(shownGroup.count, 4);
  assert.equal(shownGroup.sections[0].topics.length, 2);
  assert.deepEqual(shownGroup.sections[0].tree.rows.map((r) => r.topic.id), ["sec-p", "sec-sub"]);
  assert.deepEqual(shownGroup.tree.rows.map((r) => r.topic.id), ["ug-p", "ug-sub"]);
});

test("friend threads merge into free topics or bound projects and render right-side friend badge", async () => {
  const freeRegular = makeTopic({ id: "t-free", title: "日常随手聊", lastActivityAt: "2026-12-28T10:00:00Z" });
  const friendFree = makeTopic({
    id: "t-mail-free",
    title: "Felix来信：减法体检",
    externalKey: "clowder:friend-thread:dev-felix:ft_1",
    lastActivityAt: "2026-12-28T12:00:00Z",
  });
  const friendBound = makeTopic({
    id: "t-mail-proj",
    title: "讨论 #2634 方案",
    externalKey: "clowder:friend-thread:dev-felix:ft_2",
    projects: [P_A],
    lastActivityAt: "2026-12-28T11:00:00Z",
  });

  const groups = buildSidebarProjectGroups([freeRegular, friendFree, friendBound], {
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: {},
    collapsedParentIds: {},
  });
  // Unassigned friend thread lands inside Free Topics (ranked first by latest activity); bound thread lands in P_A.
  assert.deepEqual(groups.map((g) => g.id), [NO_PROJECT_GROUP_ID, P_A.id]);
  assert.deepEqual(groups[0].tree.rows.map((r) => r.topic.id), ["t-mail-free", "t-free"]);
  assert.deepEqual(groups[1].tree.rows.map((r) => r.topic.id), ["t-mail-proj"]);

  await withViteSSR(async (vite) => {
    const { SidebarTopicRow } = await vite.ssrLoadModule("/src/components/sidebar/SidebarTopicRows.tsx");
    const ctx = {
      activeTopicId: null,
      isTopicSelectionAllowed: true,
      manuallyUnreadTopicId: null,
      ctxMenuTopicId: null,
      friendsByDeviceId: new Map([["dev-felix", { deviceId: "dev-felix", name: "Felix" } as FriendView]]),
      renamingTopicId: null,
      renameDraft: "",
      renameInputRef: { current: null },
      onRenameDraftChange() {},
      onCommitRename() {},
      onCancelRename() {},
      draggingKey: null,
      draggingZone: null,
      draggingProjectId: null,
      draggingSourceGroup: null,
      dropSlot: null,
      dropTargetGroup: null,
      dragStateRef: { current: null },
      suppressClickRef: { current: false },
      startZonePointerDrag() {},
      onReorderTopicsRef: { current: undefined },
      viewPrefs: DEFAULT_SIDEBAR_VIEW_PREFS,
      dragGuard: { filterActive: false, query: "", archivedOnly: false },
      onSelectTopic() {},
      onOpenContextMenu() {},
      onOpenContextMenuAt() {},
      onTogglePin() {},
      onToggleParentCollapsed() {},
    };

    const friendHtml = renderToStaticMarkup(
      React.createElement(SidebarTopicRow, { topic: friendFree, urgentStyle: false, ctx }),
    );
    assert.match(friendHtml, /class="topic-row-friend"[^>]*title="好友来信 · 来自 Felix"><span class="human-avatar-wrap"[^>]*width:16px/);
    assert.match(friendHtml, /border-radius:50%[^>]*><span>F<\/span>/);
    assert.ok(friendHtml.indexOf("topic-row-friend") < friendHtml.indexOf("topic-row-title"));

    const urgentFriendHtml = renderToStaticMarkup(
      React.createElement(SidebarTopicRow, {
        topic: { ...friendFree, status: "needs_reply" },
        urgentStyle: false,
        ctx,
      }),
    );
    assert.match(urgentFriendHtml, /class="topic-row-friend"/);
    assert.match(urgentFriendHtml, /class="topic-row-status-dot is-attention"/);

    // Working state keeps the friend avatar on the left and puts the kneading paw on the far right.
    const workingFriendHtml = renderToStaticMarkup(
      React.createElement(SidebarTopicRow, {
        topic: { ...friendFree, status: "working", unreadCount: 2 },
        urgentStyle: false,
        ctx,
      }),
    );
    assert.match(workingFriendHtml, /class="topic-row-friend"/);
    assert.ok(
      workingFriendHtml.indexOf("topic-row-unread") < workingFriendHtml.indexOf("working-ring"),
      "single-slot badge must sit to the left of the far-right working paw",
    );

    const regularHtml = renderToStaticMarkup(
      React.createElement(SidebarTopicRow, { topic: freeRegular, urgentStyle: false, ctx }),
    );
    assert.doesNotMatch(regularHtml, /topic-row-friend/);

    // Right-hand single slot priority: pending > needs_reply (unless muted) > error > unread (unless muted) > collapsed sub-count.
    // Static switches (muted/schedule/RSI/pin) stay off the sidebar row; muted rows use quiet title styling without grey dots.
    const slotCases: [
      status: Topic["status"],
      unread: number,
      pending: number,
      archived: boolean,
      muted: boolean,
      expected: string[],
    ][] = [
      ["idle", 0, 0, false, false, []],
      ["idle", 3, 0, false, false, ['topic-row-unread" title="3 条未读消息">3']],
      ["needs_reply", 0, 0, false, false, ['topic-row-status-dot is-attention" title="等你回复" aria-label="等你回复">']],
      ["needs_reply", 3, 0, false, false, ['topic-row-status-dot is-attention" title="等你回复" aria-label="等你回复">']],
      ["error", 3, 0, false, false, ['topic-row-status-dot is-error" title="出错了" aria-label="出错了">']],
      ["error", 0, 0, false, true, ['topic-row-status-dot is-error" title="出错了" aria-label="出错了">']],
      ["needs_reply", 0, 2, false, false, ['topic-row-unread is-attention" title="2 项待审批/拍板">2']],
      ["needs_reply", 3, 1, false, false, ['topic-row-unread is-attention" title="1 项待审批/拍板 · 3 条未读消息">1']],
      ["needs_reply", 0, 2, true, false, []],
      ["needs_reply", 4, 0, false, true, []],
      ["idle", 4, 0, false, true, []],
      ["needs_reply", 4, 1, false, true, ['topic-row-unread is-attention" title="1 项待审批/拍板">1']],
    ];
    for (const [status, unreadCount, pending, archived, muted, expected] of slotCases) {
      const urgentModes = status === "needs_reply" || status === "error" ? [false, true] : [false];
      for (const urgentStyle of urgentModes) {
        const html = renderToStaticMarkup(
          React.createElement(SidebarTopicRow, {
            topic: { ...freeRegular, status, unreadCount, archived, muted, pinned: true, endlessMode: true },
            urgentStyle,
            ctx: {
              ...ctx,
              activeScheduleTopicIds: new Set([freeRegular.id]),
              topicPendingCounts: new Map([[freeRegular.id, pending]]),
            },
          }),
        );
        assert.equal(html.includes("topic-row-sub"), urgentStyle);
        assert.equal(html.includes("is-muted"), muted && !archived);
        assert.doesNotMatch(html, /muted-ico|muted-unread-dot|topic-row-clock|topic-row-endless|topic-row-pin/);
        if (muted) assert.doesNotMatch(html, /is-unread/);
        const badges = [
          ...html.matchAll(/<span class="((?:topic-row-(?:unread|status-dot))[^<]*)</g),
        ].map((m) => m[1]);
        assert.deepEqual(badges, expected, JSON.stringify({ status, unreadCount, pending, archived, muted, urgentStyle }));
      }
    }

    // Hanging-chevron indentation aligns sibling titles and caps 3-level nesting width.
    const { computeTopicRowIndent } = await vite.ssrLoadModule("/src/components/sidebar/SidebarTopicRows.tsx");
    assert.deepEqual(computeTopicRowIndent(undefined, false, 0), { padLeft: 8, twistyLeft: 0, guides: [] });
    assert.deepEqual(computeTopicRowIndent(undefined, false, 1), { padLeft: 22, twistyLeft: 0, guides: [] });
    assert.deepEqual(computeTopicRowIndent(undefined, false, 2), { padLeft: 30, twistyLeft: 0, guides: [] });
    assert.deepEqual(computeTopicRowIndent(undefined, true, 0), { padLeft: 22, twistyLeft: 2, guides: [] });
    assert.deepEqual(
      computeTopicRowIndent({ visualDepth: 1 } as never, true, 1),
      { padLeft: 42, twistyLeft: 22, guides: [18] },
    );
    assert.deepEqual(
      computeTopicRowIndent({ visualDepth: 3 } as never, true, 2),
      { padLeft: 60, twistyLeft: 40, guides: [24, 38] },
    );
  });
});

test("flat sidebar windowing keeps active/shifted topics visible and releases auto-expansion on return", () => {
  const topics = Array.from({ length: 120 }, (_, i) => makeTopic({ id: `t-${i}` }));
  const base = computeFlatSidebarWindow(topics, { activeIndex: 0 });
  assert.equal(base.items.length, FLAT_TOPIC_INITIAL_LIMIT);
  assert.equal(base.hiddenTopicCount, 120 - FLAT_TOPIC_INITIAL_LIMIT);
  assert.equal(base.nextStepCount, FLAT_TOPIC_EXPAND_STEP);
  assert.equal(base.canCollapse, false);

  // Active topic beyond initial limit stays visible without mutating manual expand state,
  // follows rank shifts (84 -> 85), and collapses back to 40 when switching back to topic 0.
  const at84 = computeFlatSidebarWindow(topics, { activeIndex: 83 });
  assert.equal(at84.items.length, 84);
  assert.equal(at84.canCollapse, false);
  const shifted85 = computeFlatSidebarWindow(topics, { activeIndex: 84 });
  assert.equal(shifted85.items.length, 85);
  const backToTop = computeFlatSidebarWindow(topics, { activeIndex: 0 });
  assert.equal(backToTop.items.length, FLAT_TOPIC_INITIAL_LIMIT);

  // Manual expand beyond active topic enables collapse back to effectiveBaseLimit.
  const manualFrom85 = computeFlatSidebarWindow(topics, {
    activeIndex: 84,
    manualLimit: shifted85.effectiveBaseLimit + FLAT_TOPIC_EXPAND_STEP,
  });
  assert.equal(manualFrom85.items.length, 120);
  assert.equal(manualFrom85.canCollapse, true);
  assert.equal(computeFlatSidebarWindow(topics, { disabled: true, manualLimit: 100 }).canCollapse, false);
  assert.equal(computeFlatSidebarWindow(topics.slice(0, 20), { manualLimit: 100 }).canCollapse, false);

  const units = [
    { allTopicIds: ["parent-0", "child-0"] },
    { allTopicIds: ["parent-1"] },
  ];
  assert.equal(findFlatListTopicIndex(units, topics, true, "child-0"), 0);
  assert.equal(findFlatListTopicIndex(units, topics, true, "missing"), -1);
  assert.equal(findFlatListTopicIndex(units, topics, false, "t-75"), 75);
});

test("computeOverlayScrollMetrics handles overflow, fade thresholds, min thumb, and degenerate inputs", () => {
  const cases = [
    { args: [0, 400, 400] as const, expected: { scrollable: false, showTopFade: false, showBottomFade: false, thumbHeight: 0, thumbTop: 0 } },
    { args: [0, 401, 400] as const, expected: { scrollable: false, showTopFade: false, showBottomFade: false, thumbHeight: 0, thumbTop: 0 } },
    { args: [Number.NaN, 800, 400] as const, expected: { scrollable: false, showTopFade: false, showBottomFade: false, thumbHeight: 0, thumbTop: 0 } },
    { args: [0, 800, 0] as const, expected: { scrollable: false, showTopFade: false, showBottomFade: false, thumbHeight: 0, thumbTop: 0 } },
    { args: [0, 800, 400] as const, expected: { scrollable: true, showTopFade: false, showBottomFade: true, thumbHeight: 196, thumbTop: 4 } },
    { args: [200, 800, 400] as const, expected: { scrollable: true, showTopFade: true, showBottomFade: true, thumbHeight: 196, thumbTop: 102 } },
    { args: [400, 800, 400] as const, expected: { scrollable: true, showTopFade: true, showBottomFade: false, thumbHeight: 196, thumbTop: 200 } },
    { args: [-20, 4000, 200] as const, expected: { scrollable: true, showTopFade: false, showBottomFade: true, thumbHeight: 32, thumbTop: 4 } },
    { args: [9999, 4000, 200] as const, expected: { scrollable: true, showTopFade: true, showBottomFade: false, thumbHeight: 32, thumbTop: 164 } },
    { args: [10, 100, 20] as const, expected: { scrollable: true, showTopFade: true, showBottomFade: true, thumbHeight: 12, thumbTop: 4 } },
  ];
  for (const { args, expected } of cases) {
    assert.deepEqual(computeOverlayScrollMetrics(...args), expected, JSON.stringify(args));
  }
});

test("explicit reveal reaches the selected child while pin feedback keeps its nearest visible anchor", async () => {
  const dom = createMinimalReactDom();
  const restore = dom.install();
  const root = createRoot(dom.container as unknown as Element);
  try {
    await withViteSSR(async (vite) => {
      const { useSidebarState } = await vite.ssrLoadModule(
        "/src/components/sidebar/useSidebarState.ts",
      ) as typeof import("../src/components/sidebar/useSidebarState.ts");
      const parent = makeTopic({ id: "p", sourceTopicId: "root" });
      const hidden = makeTopic({ id: "h", isSubtopic: true, sourceTopicId: "p" });
      const child = makeTopic({ id: "child", isSubtopic: true, sourceTopicId: "h" });
      const orphan = makeTopic({ id: "other", isSubtopic: true, sourceTopicId: "missing" });
      const archived = makeTopic({ id: "old", archived: true });
      const current = makeTopic({ id: "root", unreadCount: 1 });
      const topics = [current, parent, hidden, child, orphan];
      let state!: ReturnType<typeof useSidebarState>;
      function Harness({ id, manual }: { id: string; manual: boolean }) {
        const manuallyUnreadTopicId = manual ? id : null;
        state = useSidebarState({
          topics: projectTopicsForDisplay(topics, { activeViewedTopicId: id, manuallyUnreadTopicId }),
          archivedTopics: [archived], activeTopicId: id, manuallyUnreadTopicId, projects: [], agents: [], companionTopicId: "",
        });
        return null;
      }
      const select = (id: string, manual = false) =>
        act(async () => { root.render(React.createElement(Harness, { id, manual })); });
      await select(child.id);
      await act(async () => { state.requestLocateTopic(child); });
      assert.equal(state.locateTargetId, parent.id);
      await act(async () => { state.toggleParentCollapsed("root"); state.setQuery("no match"); });
      await act(async () => { state.requestLocateTopic(child, "exact"); });
      assert.equal(state.query, "");
      assert.equal(state.target?.id, child.id);
      await act(async () => { state.revealTopic(state.target!, true); });
      assert.deepEqual(state.builtTree.rows.map((r) => r.topic.id), ["root", "p", "h", "child"]);
      assert.equal(state.viewPrefs.showHiddenSubtopics, false);

      await select(orphan.id);
      await act(async () => { state.requestLocateTopic(orphan, "exact"); });
      assert.ok(state.regularItems.includes(orphan));
      await act(async () => { state.setQuery("Topic"); state.toggleStatus("working"); });
      await act(async () => { state.requestLocateTopic(archived, "exact"); });
      assert.equal(state.filter.status, "working", "a late archive response cannot change the new selection");
      await select(archived.id);
      await act(async () => { state.requestLocateTopic({ ...archived, title: "stale" }, "exact"); });
      assert.equal(state.query, "Topic");
      assert.equal(state.archivedOnly, true);
      assert.deepEqual(state.regularItems, [archived]);
      await select(parent.id);
      await act(async () => { state.setQuery(""); });
      await act(async () => { state.requestLocateTopic(parent, "exact"); });
      assert.equal(state.archivedOnly, false);
      assert.ok(!state.regularItems.includes(orphan));

      // The active topic may still be unread on the server while the sidebar already shows it as read.
      await select(current.id);
      await act(async () => { state.toggleStatus("unread"); });
      assert.ok(!state.regularItems.some((t) => t.id === current.id));
      await act(async () => { state.requestLocateTopic(current, "exact"); });
      assert.equal(state.filter.status, "");
      assert.ok(state.regularItems.some((t) => t.id === current.id && t.unreadCount === 0));

      // An explicit mark-unread has the opposite projection and must keep a matching filter.
      await select(parent.id, true);
      await act(async () => { state.toggleStatus("unread"); });
      await act(async () => { state.requestLocateTopic(parent, "exact"); });
      assert.equal(state.filter.status, "unread");
      assert.ok(state.regularItems.some((t) => t.id === parent.id));
    });
  } finally {
    await act(async () => root.unmount());
    restore();
  }
});

test("revealing a hidden child under a pinned parent scrolls only the sidebar, and only when out of view", async () => {
  const dom = createMinimalReactDom();
  const restore = dom.install();
  const root = createRoot(dom.container as unknown as Element);
  try {
    await withViteSSR(async (vite) => {
      const { useSidebarState } = await vite.ssrLoadModule("/src/components/sidebar/useSidebarState.ts");
      const { useSidebarNavigation } = await vite.ssrLoadModule("/src/components/sidebar/useSidebarFeedback.ts");
      const parent = makeTopic({ id: "p", pinned: true });
      const child = makeTopic({ id: "c", isSubtopic: true, sourceTopicId: parent.id });
      const locate = { current: null as LocateSidebarTopic | null };
      const classes = new Set<string>();
      const list = Object.assign(dom.makeNode("div"), {
        querySelector: (selector: string) => selector === '.sb-pinned-section .topic-row[data-topic-id="c"]' ? {
          getBoundingClientRect: () => ({ top, bottom: top + 30, height: 30 }),
          classList: { add: (v: string) => classes.add(v), remove: (v: string) => classes.delete(v) },
        } : null,
      });
      let top = 600;
      let frame: FrameRequestCallback | undefined;
      dom.win.requestAnimationFrame = (cb: FrameRequestCallback) => { frame = cb; return 1; };
      dom.win.cancelAnimationFrame = () => { frame = undefined; };
      function Harness({ hidden }: { hidden: boolean }) {
        const state = useSidebarState({
          topics: [parent, child], archivedTopics: [], activeTopicId: child.id, projects: [], agents: [], companionTopicId: "",
        });
        useSidebarNavigation(state, { current: list }, locate, true, hidden);
        return null;
      }
      const render = (hidden: boolean) => act(async () => { root.render(React.createElement(Harness, { hidden })); });
      await render(true);
      await act(async () => { locate.current!(child, "exact"); });
      assert.equal(frame, undefined, "do not scroll the hidden sidebar");
      await render(false);
      const flushReveal = async () => {
        assert.ok(frame);
        await act(async () => { frame!(0); });
      };
      await flushReveal();
      assert.equal(list.scrollTop, 415);
      assert.ok(classes.has("is-located"));
      top = 40;
      await act(async () => { locate.current!(child, "exact"); });
      await flushReveal();
      assert.equal(list.scrollTop, 415, "keep the list still when the row is visible");
    });
  } finally {
    await act(async () => root.unmount());
    restore();
  }
});
