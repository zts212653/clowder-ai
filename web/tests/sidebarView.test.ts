import assert from "node:assert/strict";
import test from "node:test";
import type { Topic } from "../src/lib/api.ts";
import {
  beginReorderAttempt,
  buildSidebarProjectGroups,
  buildBatchTopicSections,
  clearFolderDisplayLimitsForKey,
  computeFolderVisibleWindow,
  computeNextFolderDisplayLimit,
  selectedGroupTopics,
  canDragCrossGroupInProject,
  canDragProjectGroups,
  canDragUnitInZone,
  collectDuplicatePinnedTitleIds,
  collectReorderedTopicIdsForZone,
  computeSidebarViewMenuPosition,
  createReorderRollbackTracker,
  findActiveFolderEntry,
  findFolderUnreadSummary,
  revealSelection,
  FOLDER_TOPIC_EXPAND_STEP,
  FOLDER_TOPIC_INITIAL_LIMIT,
  FOLDER_TOPIC_TAIL_GRACE,
  formatPinnedOriginInfo,
  getPrimaryProjectId,
  mergeReorderedProjectOrder,
  NO_PROJECT_GROUP_ID,
  projectFolderLimitKey,
  restoreTopicSortOrders,
  sectionFolderLimitKey,
  settleReorderFailure,
  settleReorderSuccess,
  SIDEBAR_VIEW_MENU_WIDTH,
  splitPinnedTopics,
} from "../src/lib/sidebarView.ts";
import { applyManualTopicOrder, compareTopicsBySort } from "../src/lib/topicFilter.ts";
import { buildSidebarTreeRows } from "../src/lib/topicTree.ts";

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

const P_A = { id: "p-clowder", name: "clowder-ai-air", path: "/repos/clowder", createdAt: "" };
const P_B = { id: "p-heinote", name: "heinote", path: "/repos/heinote", createdAt: "" };

test("primary project grouping places M:N topics once under projects[0] and unassigned last", () => {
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

  // Even though solo has the newest timestamp, unassigned bucket always stays last.
  assert.deepEqual(
    groups.map((g) => g.id),
    ["p-clowder", "p-heinote", NO_PROJECT_GROUP_ID],
  );
  // Multi-project topic appears only once (in p-clowder, NOT duplicated in p-heinote).
  assert.deepEqual(
    groups[0].tree.units.map((u) => u.topic?.id),
    ["t-multi"],
  );
  assert.deepEqual(
    groups[1].tree.units.map((u) => u.topic?.id),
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

test("drag guards lock dragging during search/filter/archived and unlock unpinned only in manual mode", () => {
  const clean = { filterActive: false, query: "", archivedOnly: false };

  assert.equal(canDragProjectGroups({ groupBy: "project", sortBy: "manual" }, clean), true);
  assert.equal(canDragProjectGroups({ groupBy: "project", sortBy: "activity" }, clean), true);
  assert.equal(canDragProjectGroups({ groupBy: "project", sortBy: "created" }, clean), true);
  assert.equal(canDragProjectGroups({ groupBy: "none", sortBy: "manual" }, clean), false);
  assert.equal(
    canDragProjectGroups({ groupBy: "project", sortBy: "manual" }, { ...clean, filterActive: true }),
    false,
  );
  assert.equal(
    canDragProjectGroups({ groupBy: "project", sortBy: "activity" }, { ...clean, archivedOnly: true }),
    false,
  );
  assert.equal(
    canDragProjectGroups({ groupBy: "project", sortBy: "manual" }, { ...clean, query: "abc" }),
    false,
  );

  // Cross-group drag in project view works under every sort mode when unfiltered.
  assert.equal(canDragCrossGroupInProject({ groupBy: "project", sortBy: "activity" }, clean), true);
  assert.equal(canDragCrossGroupInProject({ groupBy: "project", sortBy: "created" }, clean), true);
  assert.equal(canDragCrossGroupInProject({ groupBy: "project", sortBy: "manual" }, clean), true);
  assert.equal(canDragCrossGroupInProject({ groupBy: "none", sortBy: "activity" }, clean), false);
  assert.equal(
    canDragCrossGroupInProject({ groupBy: "project", sortBy: "activity" }, { ...clean, filterActive: true }),
    false,
  );

  // Unpinned dragging only allowed in manual mode without active filters
  assert.equal(canDragUnitInZone(false, { groupBy: "none", sortBy: "activity" }, clean), false);
  assert.equal(canDragUnitInZone(true, { groupBy: "none", sortBy: "activity" }, clean), true);
  assert.equal(canDragUnitInZone(false, { groupBy: "none", sortBy: "created" }, clean), false);
  assert.equal(canDragUnitInZone(false, { groupBy: "none", sortBy: "manual" }, clean), true);
  assert.equal(
    canDragUnitInZone(false, { groupBy: "none", sortBy: "manual" }, { ...clean, archivedOnly: true }),
    false,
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

test("buildSidebarProjectGroups tracks hasActiveTopic for collapsed project indicators", () => {
  const a1 = makeTopic({ id: "a1", projects: [P_A], lastActivityAt: "2026-12-19T10:00:00Z" });
  const b1 = makeTopic({ id: "b1", projects: [P_B], lastActivityAt: "2026-12-19T09:00:00Z" });

  const withActive = buildSidebarProjectGroups([a1, b1], {
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: { [P_A.id]: true },
    collapsedParentIds: {},
    activeTopicId: "a1",
  });
  const groupA = withActive.find((g) => g.id === P_A.id);
  const groupB = withActive.find((g) => g.id === P_B.id);
  assert.equal(groupA?.hasActiveTopic, true);
  assert.equal(groupA?.collapsed, true);
  assert.equal(groupB?.hasActiveTopic, false);

  const withoutActive = buildSidebarProjectGroups([a1, b1], {
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: {},
    collapsedParentIds: {},
    activeTopicId: null,
  });
  assert.equal(withoutActive.every((g) => !g.hasActiveTopic), true);
});

test("computeSidebarViewMenuPosition right-aligns beneath the trigger on wide sidebars", () => {
  // Wide sidebar (360px, left=56): trigger button sits near right edge at 382..404.
  const pos = computeSidebarViewMenuPosition(
    { left: 382, right: 404, top: 200, bottom: 222 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 168,
      sidebarLeft: 56,
      viewportWidth: 1440,
      viewportHeight: 900,
    },
  );
  assert.equal(pos.left + SIDEBAR_VIEW_MENU_WIDTH, 404);
  assert.equal(pos.left, 160);
  assert.equal(pos.top, 228);
  assert.equal(pos.flipSubLeft, false);
  assert.equal(pos.subBelow, false);
});

test("computeSidebarViewMenuPosition keeps NavRail clear on narrow sidebars while staying beneath trigger", () => {
  // Default 232px sidebar (left=56): trigger button sits at 254..276.
  const defaultPos = computeSidebarViewMenuPosition(
    { left: 254, right: 276, top: 200, bottom: 222 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 168,
      sidebarLeft: 56,
      viewportWidth: 1440,
      viewportHeight: 900,
    },
  );
  assert.equal(defaultPos.left, 56);
  assert.ok(defaultPos.left <= 254 && defaultPos.left + SIDEBAR_VIEW_MENU_WIDTH >= 276);

  // Min 188px sidebar (left=56): trigger button sits at 210..232.
  const narrowPos = computeSidebarViewMenuPosition(
    { left: 210, right: 232, top: 200, bottom: 222 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 168,
      sidebarLeft: 56,
      viewportWidth: 1440,
      viewportHeight: 900,
    },
  );
  assert.equal(narrowPos.left, 56);
  assert.ok(narrowPos.left <= 210 && narrowPos.left + SIDEBAR_VIEW_MENU_WIDTH >= 232);
});

test("computeSidebarViewMenuPosition clamps vertical bounds and flips submenu only when left side has room", () => {
  // Expanding the filter drawer near the bottom clamps top upward within viewport.
  const bottomClamped = computeSidebarViewMenuPosition(
    { left: 382, right: 404, top: 560, bottom: 582 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 420,
      sidebarLeft: 56,
      viewportWidth: 1440,
      viewportHeight: 700,
    },
  );
  assert.equal(bottomClamped.top, 700 - 420 - 12);

  // Scrolled-off trigger above viewport top clamps to top margin.
  const topClamped = computeSidebarViewMenuPosition(
    { left: 382, right: 404, top: -40, bottom: -18 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 168,
      sidebarLeft: 56,
      viewportWidth: 1440,
      viewportHeight: 700,
    },
  );
  assert.equal(topClamped.top, 12);

  // Narrow mobile viewport (375px): stays flush with trigger and does NOT flip submenu off left edge.
  const mobilePos = computeSidebarViewMenuPosition(
    { left: 246, right: 268, top: 180, bottom: 202 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 168,
      sidebarLeft: 0,
      viewportWidth: 375,
      viewportHeight: 700,
    },
  );
  assert.equal(mobilePos.left, 24);
  assert.equal(mobilePos.flipSubLeft, false);
  assert.equal(mobilePos.subBelow, true);

  // When trigger is near right edge of a wider window, submenu flips left cleanly.
  const rightEdgePos = computeSidebarViewMenuPosition(
    { left: 600, right: 622, top: 180, bottom: 202 },
    {
      menuWidth: SIDEBAR_VIEW_MENU_WIDTH,
      menuHeight: 168,
      sidebarLeft: 56,
      viewportWidth: 700,
      viewportHeight: 700,
    },
  );
  assert.equal(rightEdgePos.left, 378);
  assert.equal(rightEdgePos.flipSubLeft, true);
  assert.equal(rightEdgePos.subBelow, false);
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

test("pinned duplicate title disambiguator marks only colliding titles and formats origin info", () => {
  const a1 = makeTopic({ id: "a1", title: "Alpha", projects: [P_A], pinned: true, groupName: "Main" });
  const a2 = makeTopic({ id: "a2", title: "Beta", projects: [P_A], pinned: true });
  const dup = makeTopic({ id: "a3", title: "  alpha ", projects: [P_B], pinned: true });
  const b1 = makeTopic({ id: "b1", title: "Gamma", projects: [P_B], pinned: true });
  const emptyTitle = makeTopic({ id: "e1", title: "   ", projects: [P_A], pinned: true });
  const emptyTitle2 = makeTopic({ id: "e2", title: "", projects: [P_B], pinned: true });
  const solo = makeTopic({ id: "s1", title: "Solo", projects: [], pinned: true });
  const multi = makeTopic({ id: "m1", title: "Multi", projects: [P_A, P_B], pinned: true });

  assert.deepEqual([...collectDuplicatePinnedTitleIds([a1, a2, b1, solo])], []);
  assert.deepEqual([...collectDuplicatePinnedTitleIds([a1, a2, dup, b1])].sort(), ["a1", "a3"]);
  assert.deepEqual([...collectDuplicatePinnedTitleIds([emptyTitle, emptyTitle2])], []);

  const originA1 = formatPinnedOriginInfo(a1);
  assert.equal(originA1.shortLabel, "clowder-ai-air");
  assert.equal(originA1.extraCount, 0);
  assert.ok(originA1.label.includes("clowder-ai-air") && originA1.label.includes("Main"));
  assert.ok(originA1.tooltip.includes("clowder-ai-air") && originA1.tooltip.includes("Main"));

  const originMulti = formatPinnedOriginInfo(multi);
  assert.equal(originMulti.shortLabel, "clowder-ai-air");
  assert.equal(originMulti.extraCount, 1);
  assert.ok(originMulti.tooltip.includes("clowder-ai-air") && originMulti.tooltip.includes("heinote"));

  const originSolo = formatPinnedOriginInfo(solo);
  assert.equal(originSolo.shortLabel, originSolo.label);
  assert.equal(originSolo.extraCount, 0);
  assert.ok(originSolo.label.length > 0 && originSolo.tooltip === originSolo.label);
});

test("all-pinned project with empty manual group still exposes ungrouped pinned target", () => {
  const project = { ...P_A, topicGroups: ["EmptyManual"] };
  const pin1 = makeTopic({ id: "u-pin-1", projects: [project], pinned: true, sortOrder: 1 });
  const pin2 = makeTopic({ id: "u-pin-2", projects: [project], pinned: true, sortOrder: 2 });
  const [group] = buildSidebarProjectGroups([], {
    projects: [project],
    pinnedTopics: [pin1, pin2],
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: {},
    collapsedParentIds: {},
  });
  assert.equal(group.count, 0);
  assert.equal(group.pinnedCount, 2);
  assert.equal(group.ungroupedPinnedCount, 2);
  assert.equal(group.firstUngroupedPinnedTopicId, "u-pin-1");
  assert.equal(group.firstPinnedTopicId, "u-pin-1");
  assert.equal(group.sections[0].pinnedCount, 0);
  assert.equal(group.sections[0].firstPinnedTopicId, undefined);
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

test("native parent-child tree degrades cleanly when parent or child is extracted as pinned", () => {
  const parent = makeTopic({ id: "parent", projects: [P_A], pinned: true, sortOrder: 1 });
  const child = makeTopic({ id: "child", projects: [P_A], sourceTopicId: "parent", pinned: false });
  const { regularItems: afterParentPin } = splitPinnedTopics([parent, child], "activity");
  const treeWithPinnedParent = buildSidebarTreeRows(afterParentPin, {}, null, { sortBy: "activity" });
  assert.deepEqual(treeWithPinnedParent.rows.map((r) => [r.topic.id, r.hasChildren]), [["child", false]]);

  const parent2 = makeTopic({ id: "parent2", projects: [P_A], pinned: false });
  const child2 = makeTopic({ id: "child2", projects: [P_A], sourceTopicId: "parent2", pinned: true, sortOrder: 1 });
  const { regularItems: afterChildPin } = splitPinnedTopics([parent2, child2], "activity");
  const treeWithPinnedChild = buildSidebarTreeRows(afterChildPin, {}, null, { sortBy: "activity" });
  assert.deepEqual(treeWithPinnedChild.rows.map((r) => [r.topic.id, r.hasChildren]), [["parent2", false]]);
});

test("batch moves include selections hidden by search and exclude other projects", () => {
  const a = makeTopic({ id: "a", projects: [P_A] });
  const b = makeTopic({ id: "b", projects: [P_A] });
  const other = makeTopic({ id: "c", projects: [P_B] });
  assert.deepEqual(selectedGroupTopics([a, b, other], P_A.id, ["a", "b", "c"]), [a, b]);
});

test("projectOrder applies independently of sortBy and clearing restores default order", () => {
  const a1 = makeTopic({
    id: "a1",
    projects: [P_A],
    createdAt: "2026-12-10T00:00:00Z",
    lastActivityAt: "2026-12-20T00:00:00Z",
  });
  const b1 = makeTopic({
    id: "b1",
    projects: [P_B],
    createdAt: "2026-12-15T00:00:00Z",
    lastActivityAt: "2026-12-10T00:00:00Z",
  });
  const none = makeTopic({
    id: "n1",
    projects: [],
    lastActivityAt: "2026-12-25T00:00:00Z",
  });

  // In activity mode, saved projectOrder still places P_B above P_A and unassigned stays last.
  const activityCustom = buildSidebarProjectGroups([a1, b1, none], {
    sortBy: "activity",
    projectOrder: [P_B.id, P_A.id],
    collapsedProjectIds: {},
    collapsedParentIds: {},
  });
  assert.deepEqual(activityCustom.map((g) => g.id), [P_B.id, P_A.id, NO_PROJECT_GROUP_ID]);

  // Resetting projectOrder to [] restores default activity order (P_A before P_B).
  const activityDefault = buildSidebarProjectGroups([a1, b1, none], {
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: {},
    collapsedParentIds: {},
  });
  assert.deepEqual(activityDefault.map((g) => g.id), [P_A.id, P_B.id, NO_PROJECT_GROUP_ID]);

  // In created mode, saved projectOrder still wins.
  const createdCustom = buildSidebarProjectGroups([a1, b1], {
    sortBy: "created",
    projectOrder: [P_A.id, P_B.id],
    collapsedProjectIds: {},
    collapsedParentIds: {},
  });
  assert.deepEqual(createdCustom.map((g) => g.id), [P_A.id, P_B.id]);
});

test("buildBatchTopicSections puts ungrouped and unknown groups first and preserves group order", () => {
  const ungrouped = makeTopic({ id: "u1", projects: [P_A], groupName: "" });
  const stale = makeTopic({ id: "u2", projects: [P_A], groupName: "DeletedGroup" });
  const g1 = makeTopic({ id: "g1", projects: [P_A], groupName: "Alpha" });
  const g2 = makeTopic({ id: "g2", projects: [P_A], groupName: "Beta" });

  const mixed = buildBatchTopicSections([g2, ungrouped, g1, stale], ["Alpha", "Beta"], "未分组");
  assert.equal(mixed.hasMixed, true);
  assert.equal(mixed.ungroupedCount, 2);
  assert.equal(mixed.groupedCount, 2);
  assert.deepEqual(
    mixed.sections.map((s) => [s.key, s.isUngrouped, s.topics.map((t) => t.id)]),
    [
      ["", true, ["u1", "u2"]],
      ["Alpha", false, ["g1"]],
      ["Beta", false, ["g2"]],
    ],
  );

  // Target group exclusion filters out topics already in target group from derived selection.
  const selected = selectedGroupTopics(
    [ungrouped, g1, g2],
    P_A.id,
    new Set(["u1", "g1", "g2"]),
    "Alpha",
  );
  assert.deepEqual(selected.map((t) => t.id), ["u1", "g2"]);

  const onlyGrouped = buildBatchTopicSections([g1, g2], ["Alpha", "Beta"], "未分组");
  assert.equal(onlyGrouped.hasMixed, false);
  assert.equal(onlyGrouped.ungroupedCount, 0);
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

test("computeFolderVisibleWindow enforces initial 10-item limit, tail grace, +20 step, and disabled bypass", () => {
  assert.equal(FOLDER_TOPIC_INITIAL_LIMIT, 10);
  assert.equal(FOLDER_TOPIC_EXPAND_STEP, 20);
  assert.equal(FOLDER_TOPIC_TAIL_GRACE, 2);

  // <= 12 items (10 + 2 tail grace) render in full with no truncation or collapse button.
  const twelve = Array.from({ length: 12 }, (_, i) => `t-${i}`);
  const win12 = computeFolderVisibleWindow(twelve);
  assert.equal(win12.items.length, 12);
  assert.equal(win12.hiddenItemCount, 0);
  assert.equal(win12.hiddenTopicCount, 0);
  assert.equal(win12.canCollapse, false);

  // 13 items truncate to 10 with 3 hidden.
  const thirteen = Array.from({ length: 13 }, (_, i) => `t-${i}`);
  const win13 = computeFolderVisibleWindow(thirteen);
  assert.equal(win13.items.length, 10);
  assert.equal(win13.hiddenItemCount, 3);
  assert.equal(win13.hiddenTopicCount, 3);
  assert.equal(win13.nextStepCount, 3);
  assert.equal(win13.canCollapse, false);

  // 32 items: default 10 -> click +20 reaches 30, tail of 2 is absorbed into full 32, and canCollapse flips true.
  const thirtyTwo = Array.from({ length: 32 }, (_, i) => `t-${i}`);
  const win32Init = computeFolderVisibleWindow(thirtyTwo);
  assert.equal(win32Init.items.length, 10);
  assert.equal(win32Init.hiddenTopicCount, 22);
  assert.equal(win32Init.nextStepCount, 22);
  assert.equal(win32Init.canCollapse, false);

  const nextLimit = computeNextFolderDisplayLimit(undefined);
  assert.equal(nextLimit, 30);
  const win32Expanded = computeFolderVisibleWindow(thirtyTwo, { expandedLimit: nextLimit });
  assert.equal(win32Expanded.items.length, 32);
  assert.equal(win32Expanded.hiddenItemCount, 0);
  assert.equal(win32Expanded.hiddenTopicCount, 0);
  assert.equal(win32Expanded.canCollapse, true);

  // 55 items: 10 -> 30 (25 hidden, nextStep 20) -> 50 (5 hidden, nextStep 5) -> 70 (all 55).
  const fiftyFive = Array.from({ length: 55 }, (_, i) => `t-${i}`);
  const step1 = computeFolderVisibleWindow(fiftyFive, { expandedLimit: 30 });
  assert.equal(step1.items.length, 30);
  assert.equal(step1.hiddenTopicCount, 25);
  assert.equal(step1.nextStepCount, 20);
  assert.equal(step1.canCollapse, true);

  // Search / filter disables truncation completely.
  const bypassed = computeFolderVisibleWindow(fiftyFive, { disabled: true });
  assert.equal(bypassed.items.length, 55);
  assert.equal(bypassed.hiddenTopicCount, 0);
  assert.equal(bypassed.canCollapse, false);
});

test("computeFolderVisibleWindow counts nested branch topics accurately via countItem", () => {
  const units = Array.from({ length: 15 }, (_, i) => ({
    id: `u-${i}`,
    topicCount: i === 12 ? 3 : 1,
  }));
  const win = computeFolderVisibleWindow(units, { countItem: (u) => u.topicCount });
  assert.equal(win.items.length, 10);
  assert.equal(win.hiddenItemCount, 5);
  // Units 10, 11, 12(3), 13, 14 => 1+1+3+1+1 = 7 topics hidden, all revealed on next step.
  assert.equal(win.hiddenTopicCount, 7);
  assert.equal(win.nextStepCount, 7);
});

test("clearFolderDisplayLimitsForKey resets collapsed section or whole project tree without touching siblings", () => {
  const projA = projectFolderLimitKey("p-a");
  const secA1 = sectionFolderLimitKey("p-a", "Alpha");
  const secA2 = sectionFolderLimitKey("p-a", "Beta");
  const projB = projectFolderLimitKey("p-b");
  const initial = { [projA]: 30, [secA1]: 30, [secA2]: 50, [projB]: 30 };

  // Collapsing one section only resets that section.
  const afterSecCollapse = clearFolderDisplayLimitsForKey(initial, "p-a::Alpha");
  assert.deepEqual(afterSecCollapse, { [projA]: 30, [secA2]: 50, [projB]: 30 });

  // Collapsing the whole project resets its ungrouped list and all child sections, keeping p-b intact.
  const afterProjCollapse = clearFolderDisplayLimitsForKey(initial, "p-a");
  assert.deepEqual(afterProjCollapse, { [projB]: 30 });

  // No matching keys returns the exact same reference.
  const unchanged = clearFolderDisplayLimitsForKey(initial, "p-c");
  assert.equal(unchanged, initial);
});

test("regrouping and undo preserve collapse until another conversation is selected", () => {
  const closed = { "p::Dev": true };
  assert.deepEqual(revealSelection(closed, "a", "a", "p", "Dev"), closed);
  assert.deepEqual(revealSelection(closed, "a", "a", "p", ""), closed);
  assert.equal(revealSelection(closed, "a", "b", "p", "Dev")["p::Dev"], false);
});

test("findActiveFolderEntry locates older topics in manual sections, ungrouped lists, and subtopic branches", () => {
  const project = { ...P_A, topicGroups: ["Deep"] };
  const sectionTopics = Array.from({ length: 15 }, (_, i) =>
    makeTopic({
      id: `sec-${i}`,
      projects: [project],
      groupName: "Deep",
      lastActivityAt: `2026-12-${String(20 - i).padStart(2, "0")}T00:00:00Z`,
    }),
  );
  const ungroupedTopics = Array.from({ length: 15 }, (_, i) =>
    makeTopic({
      id: `ung-${i}`,
      projects: [project],
      lastActivityAt: `2026-12-${String(20 - i).padStart(2, "0")}T00:00:00Z`,
    }),
  );
  const subChild = makeTopic({
    id: "ung-13-child",
    projects: [project],
    sourceTopicId: "ung-13",
    lastActivityAt: "2026-12-07T00:00:00Z",
  });

  const groups = buildSidebarProjectGroups([...sectionTopics, ...ungroupedTopics, subChild], {
    projects: [project],
    sortBy: "activity",
    projectOrder: [],
    collapsedProjectIds: {},
    collapsedParentIds: {},
  });

  assert.deepEqual(findActiveFolderEntry(groups, "sec-14"), {
    folderKey: sectionFolderLimitKey(project.id, "Deep"),
    index: 14,
  });
  assert.deepEqual(findActiveFolderEntry(groups, "ung-14"), {
    folderKey: projectFolderLimitKey(project.id),
    index: 14,
  });
  // Subtopic resolves to its parent branch unit index so the whole family is revealed.
  assert.deepEqual(findActiveFolderEntry(groups, "ung-13-child"), {
    folderKey: projectFolderLimitKey(project.id),
    index: 13,
  });
  assert.equal(findActiveFolderEntry(groups, "non-existent"), null);
});
