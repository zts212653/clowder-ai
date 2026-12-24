import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { CatGroupView, FriendView, Topic } from "../src/lib/api.ts";
import {
  buildSidebarSocialItems,
  computeSocialVisibleWindow,
  readSidebarSectionCollapsed,
  SOCIAL_INITIAL_LIMIT,
  SOCIAL_TAIL_GRACE,
  summarizePinnedSection,
  summarizeSocialSection,
  writeSidebarSectionCollapsed,
} from "../src/lib/sidebarCatGroups.ts";

function makeTopic(overrides: Partial<Topic> & { id: string }): Topic {
  return {
    title: overrides.title ?? overrides.id,
    status: "idle",
    pinned: false,
    archived: false,
    sortOrder: 0,
    unreadCount: 0,
    projects: [],
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    lastActivityAt: "2026-12-20T00:00:00Z",
    ...overrides,
  } as Topic;
}

function makeGroup(overrides: Partial<CatGroupView> & { id: string; topicId: string }): CatGroupView {
  return {
    hubUrl: "https://relay.example.com",
    name: overrides.name ?? overrides.id,
    epoch: 1,
    lastSyncedSeq: 1,
    myCatIds: [],
    wakePolicy: "mention",
    members: [],
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

test("buildSidebarSocialItems merges groups and legacy friends sorted by pinned then recent activity", () => {
  const g1Topic = makeTopic({
    id: "t-g1",
    externalKey: "clowder:group:g1",
    lastActivityAt: "2026-12-24T10:00:00Z",
  });
  const g2Topic = makeTopic({
    id: "t-g2",
    externalKey: "clowder:group:g2",
    lastActivityAt: "2026-12-24T08:00:00Z",
    pinned: true,
  });
  const f1Topic = makeTopic({
    id: "t-f1",
    title: "好友 · Landy",
    externalKey: "clowder:friend:dev-landy",
    lastActivityAt: "2026-12-24T12:00:00Z",
  });
  // Duplicate friend topic sharing g1's topicId must be deduplicated.
  const dupFriendTopic = makeTopic({
    id: "t-g1",
    title: "好友 · Dup",
    externalKey: "clowder:friend:dev-dup",
    lastActivityAt: "2026-12-24T15:00:00Z",
  });

  const groups = [
    makeGroup({ id: "g1", topicId: "t-g1", name: "猫猫观察局" }),
    makeGroup({ id: "g2", topicId: "t-g2", name: "猫猫临时群" }),
  ];
  const friendsByDeviceId = new Map<string, FriendView>([
    [
      "dev-landy",
      {
        friendId: "f-landy",
        deviceId: "dev-landy",
        name: "Landy",
        status: "relay",
      } as FriendView,
    ],
  ]);
  const topicsById = new Map<string, Topic>([
    [g1Topic.id, g1Topic],
    [g2Topic.id, g2Topic],
    [f1Topic.id, f1Topic],
  ]);

  const items = buildSidebarSocialItems({
    groups,
    friendTopics: [f1Topic, dupFriendTopic],
    friendsByDeviceId,
    topicsById,
    activeTopicId: "t-f1",
    isTopicSelectionAllowed: true,
  });

  assert.deepEqual(
    items.map((x) => x.key),
    ["group:g2", "friend:t-f1", "group:g1"],
  );
  assert.equal(items[0].pinned, true);
  assert.equal(items[1].isSelected, true);
  assert.equal(items[1].friend?.name, "Landy");
});

test("computeSocialVisibleWindow folds beyond limit+tailGrace while keeping priority items visible", () => {
  const makeItems = (count: number) =>
    Array.from({ length: count }, (_, i) => {
      const id = `t-${i + 1}`;
      const tp = makeTopic({
        id,
        title: `Chat ${i + 1}`,
        lastActivityAt: `2026-12-24T${String(20 - i).padStart(2, "0")}:00:00Z`,
      });
      return tp;
    });

  // 4 items (= INITIAL_LIMIT 3 + TAIL_GRACE 1) never fold behind a 1-row button.
  const four = buildSidebarSocialItems({
    groups: [],
    friendTopics: makeItems(SOCIAL_INITIAL_LIMIT + SOCIAL_TAIL_GRACE),
    topicsById: new Map(),
    activeTopicId: null,
    isTopicSelectionAllowed: true,
  });
  const w4 = computeSocialVisibleWindow(four);
  assert.equal(w4.visibleItems.length, 4);
  assert.equal(w4.hiddenCount, 0);
  assert.equal(w4.canCollapse, false);

  // 5 items fold to top 3 with 2 hidden; expanding shows all 5 with canCollapse=true.
  const five = buildSidebarSocialItems({
    groups: [],
    friendTopics: makeItems(5),
    topicsById: new Map(),
    activeTopicId: null,
    isTopicSelectionAllowed: true,
  });
  const w5Folded = computeSocialVisibleWindow(five);
  assert.equal(w5Folded.visibleItems.length, 3);
  assert.equal(w5Folded.hiddenCount, 2);
  assert.equal(w5Folded.canCollapse, false);

  const w5Expanded = computeSocialVisibleWindow(five, { expanded: true });
  assert.equal(w5Expanded.visibleItems.length, 5);
  assert.equal(w5Expanded.hiddenCount, 0);
  assert.equal(w5Expanded.canCollapse, true);

  // Unread or selected item further down stays visible without hiding behind fold.
  const sevenTopics = makeItems(7);
  sevenTopics[5] = makeTopic({ ...sevenTopics[5], unreadCount: 3 });
  const seven = buildSidebarSocialItems({
    groups: [],
    friendTopics: sevenTopics,
    topicsById: new Map(),
    activeTopicId: "t-7",
    isTopicSelectionAllowed: true,
  });
  const w7 = computeSocialVisibleWindow(seven);
  assert.deepEqual(
    w7.visibleItems.map((x) => x.topicId),
    ["t-1", "t-2", "t-3", "t-6", "t-7"],
  );
  assert.equal(w7.hiddenCount, 2);
});

test("summarizeSocialSection and summarizePinnedSection aggregate badges for collapsed headers", () => {
  const t1 = makeTopic({ id: "p1", status: "working", unreadCount: 2, pinned: true });
  const t2 = makeTopic({ id: "p2", status: "needs_reply", unreadCount: 5, pinned: true });
  const t3 = makeTopic({ id: "p3", status: "idle", unreadCount: 4, pinned: true });

  const pinnedSummary = summarizePinnedSection({
    pinnedItems: [t1, t2, t3],
    activeTopicId: "p3",
    isTopicSelectionAllowed: true,
    topicPendingCounts: new Map([["p2", 1]]),
  });
  assert.equal(pinnedSummary.totalUnread, 7); // excludes active p3
  assert.equal(pinnedSummary.hasWorking, true);
  assert.equal(pinnedSummary.hasNeedsReply, true);
  assert.equal(pinnedSummary.hasAttention, true);
  assert.equal(pinnedSummary.hasActive, true);
  assert.equal(pinnedSummary.pendingApprovals, 1);

  const socialItems = buildSidebarSocialItems({
    groups: [makeGroup({ id: "g1", topicId: "p1", name: "群" })],
    friendTopics: [t2],
    topicsById: new Map([["p1", t1]]),
    activeTopicId: "p2",
    isTopicSelectionAllowed: true,
  });
  const socialSummary = summarizeSocialSection(socialItems);
  assert.equal(socialSummary.totalUnread, 7);
  assert.equal(socialSummary.hasWorking, true);
  assert.equal(socialSummary.hasNeedsReply, true);
  assert.equal(socialSummary.hasActive, true);
});

test("readSidebarSectionCollapsed and writeSidebarSectionCollapsed round-trip safely", () => {
  const store = new Map<string, string>();
  const origWindow = globalThis.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    },
  });
  try {
    assert.deepEqual(readSidebarSectionCollapsed(), { groups: false, pinned: false });
    writeSidebarSectionCollapsed({ groups: true, pinned: false });
    assert.deepEqual(readSidebarSectionCollapsed(), { groups: true, pinned: false });
    store.set("clowder.sidebarSectionCollapsed.v1", "{bad-json");
    assert.deepEqual(readSidebarSectionCollapsed(), { groups: false, pinned: false });
  } finally {
    Object.defineProperty(globalThis, "window", { configurable: true, value: origWindow });
  }
});

test("TopicContextMenu allows pinning group/friend topics while guarding unsupported group actions", async (t) => {
  const vite = await createServer({
    root: `${import.meta.dirname}/..`,
    logLevel: "error",
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());

  const { TopicContextPrimaryActions } = await vite.ssrLoadModule("/src/ui/TopicContextMenu.tsx");

  const renderPrimary = (topic: Partial<Topic>) =>
    renderToStaticMarkup(
      createElement(TopicContextPrimaryActions, {
        topic: makeTopic({ id: "t-1", ...topic }),
        onClose: () => {},
        onChooseProject: () => {},
        onGroup: () => {},
        onTogglePin: () => {},
        onStartRename: () => {},
        onSpawnSubtopic: () => {},
        onNotify: () => {},
        scheduleCloseSub: () => {},
      }),
    );

  const groupHtml = renderPrimary({ externalKey: "clowder:group:g1" });
  assert.match(groupHtml, /置顶|Pin/);
  assert.doesNotMatch(groupHtml, /重命名|Rename/);
  assert.doesNotMatch(groupHtml, /新建子话题|New subtopic/);
  assert.doesNotMatch(groupHtml, /关联项目|Link project/);

  const friendHtml = renderPrimary({ externalKey: "clowder:friend:dev1", pinned: true });
  assert.match(friendHtml, /取消置顶|Unpin/);
  assert.doesNotMatch(friendHtml, /重命名|Rename/);
  assert.doesNotMatch(friendHtml, /新建子话题|New subtopic/);

  const normalHtml = renderPrimary({});
  assert.match(normalHtml, /置顶|Pin/);
  assert.match(normalHtml, /重命名|Rename/);
  assert.match(normalHtml, /新建子话题|New subtopic/);
});

test("SidebarCatGroupsSection renders folded window and collapsed header summary", async (t) => {
  const vite = await createServer({
    root: `${import.meta.dirname}/..`,
    logLevel: "error",
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());

  const { SidebarCatGroupsSection } = await vite.ssrLoadModule(
    "/src/components/sidebar/SidebarCatGroups.tsx",
  );

  const topics = Array.from({ length: 5 }, (_, i) =>
    makeTopic({
      id: `tf-${i + 1}`,
      title: `好友 · Friend${i + 1}`,
      externalKey: `clowder:friend:dev-${i + 1}`,
      lastActivityAt: `2026-12-24T${String(18 - i).padStart(2, "0")}:00:00Z`,
      unreadCount: i === 0 ? 4 : 0,
    }),
  );
  const topicsById = new Map(topics.map((tp) => [tp.id, tp]));

  const expandedHtml = renderToStaticMarkup(
    createElement(SidebarCatGroupsSection, {
      groups: [],
      friendTopics: topics,
      topicsById,
      activeTopicId: null,
      isTopicSelectionAllowed: true,
      collapsed: false,
      onToggleCollapsed: () => {},
      onSelectTopic: () => {},
      onOpenCreateGroup: () => {},
    }),
  );
  assert.match(expandedHtml, /Friend1/);
  assert.match(expandedHtml, /Friend3/);
  assert.doesNotMatch(expandedHtml, /Friend5/);
  assert.match(expandedHtml, /展开其余 2 个|Show 2 more/);

  const collapsedHtml = renderToStaticMarkup(
    createElement(SidebarCatGroupsSection, {
      groups: [],
      friendTopics: topics,
      topicsById,
      activeTopicId: null,
      isTopicSelectionAllowed: true,
      collapsed: true,
      onToggleCollapsed: () => {},
      onSelectTopic: () => {},
      onOpenCreateGroup: () => {},
    }),
  );
  assert.doesNotMatch(collapsedHtml, /Friend1/);
  assert.match(collapsedHtml, /sb-section-summary/);
  assert.match(collapsedHtml, />4</);
});
