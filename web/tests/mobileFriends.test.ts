import assert from "node:assert/strict";
import test from "node:test";
import type { CatGroupSnapshot, CatGroupView, FriendView } from "../src/lib/api.ts";
import {
  applyGroupWorkingUpdate,
  buildMobileFriendSections,
  computeMobileFriendsBadge,
  filterMobileConversations,
  filterMobileFriends,
  filterSocialConversations,
  formatSocialConversationSubtitle,
  formatWeChatTime,
  reconcileMobileFriendsSubTab,
  reconcileSocialChatFilterOnFocus,
} from "../src/lib/mobileFriends.ts";
import {
  buildFriendsNavTitle,
  buildWorkspaceNavTitle,
  getFriendsNavBadgeCount,
  shouldShowFriendsNavDot,
} from "../src/lib/navRail.ts";
import { makeTopic } from "./_helpers.ts";

function makeFriend(overrides: Partial<FriendView> = {}): FriendView {
  return {
    deviceId: "dev-f1",
    friendId: "AAAA-BBBB-CCCC-DDDD",
    fingerprint: "aaaa:bbbb",
    name: "Felix",
    lanAddrs: [],
    manualLanAddrs: [],
    replyPolicy: "ask_before_send",
    cats: [{ id: "cat-1", name: "Antigravity PM", isDefault: true }],
    addedAt: "2026-12-20T00:00:00Z",
    status: "relay",
    ...overrides,
  };
}

function makeGroup(overrides: Partial<CatGroupView> = {}): CatGroupView {
  return {
    id: "grp-1",
    topicId: "tp-grp-1",
    hubUrl: "https://relay.example",
    name: "猫猫观察局",
    epoch: 1,
    lastSyncedSeq: 10,
    myCatIds: ["antigravity"],
    wakePolicy: "confirm",
    members: [
      {
        groupId: "grp-1",
        deviceId: "dev-me",
        displayName: "刘政东",
        cats: [{ id: "antigravity", name: "斑斑" }],
        online: true,
        joinedAt: "2026-12-20T00:00:00Z",
      },
    ],
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-26T10:00:00Z",
    ...overrides,
  };
}

test("buildMobileFriendSections separates groups/1v1 chats from friend-thread matters and anchors pinned items", () => {
  const g1 = makeGroup({ id: "g1", topicId: "tp-g1", name: "猫猫观察局" });
  const g2 = makeGroup({ id: "g2", topicId: "tp-g2", name: "猫猫临时群" });
  const f1 = makeFriend({ deviceId: "dev-felix", name: "Felix 备注" });
  const f2 = makeFriend({ deviceId: "dev-lang", name: "lang" });

  const topics = [
    makeTopic({
      id: "tp-g1",
      externalKey: "clowder:group:g1",
      title: "猫猫观察局",
      pinned: true,
      lastActivityAt: "2026-12-26T08:00:00Z",
      unreadCount: 2,
    }),
    makeTopic({
      id: "tp-g2",
      externalKey: "clowder:group:g2",
      title: "猫猫临时群",
      pinned: false,
      lastActivityAt: "2026-12-27T09:00:00Z",
    }),
    makeTopic({
      id: "tp-f1",
      externalKey: "clowder:friend:dev-felix",
      title: "好友 · Felix",
      pinned: false,
      lastActivityAt: "2026-12-27T11:30:00Z",
      unreadCount: 1,
    }),
    makeTopic({
      id: "tp-f2-archived",
      externalKey: "clowder:friend:dev-lang",
      title: "好友 · lang",
      archived: true,
      lastActivityAt: "2026-12-27T12:00:00Z",
    }),
    makeTopic({
      id: "tp-regular",
      title: "普通工作话题",
      lastActivityAt: "2026-12-27T13:00:00Z",
    }),
  ];

  const { conversations: list } = buildMobileFriendSections({
    groups: [g1, g2],
    topics,
    friends: [f1, f2],
    topicPendingCounts: new Map([["tp-g2", 1]]),
  });

  // Archived friend topic and regular topics are excluded.
  assert.deepEqual(
    list.map((x) => x.topicId),
    ["tp-g1", "tp-f1", "tp-g2"],
  );
  assert.equal(list[1].name, "Felix 备注");
  assert.equal(list[1].friendDeviceId, "dev-felix");
  assert.equal(list[2].pendingApprovals, 1);
  assert.equal(list[2].hasAttention, true);

  // Activity bump floats tp-g2 above tp-f1 while pinned tp-g1 stays on top.
  const bumpedTopics = topics.map((t) =>
    t.id === "tp-g2" ? { ...t, lastActivityAt: "2026-12-27T14:00:00Z", unreadCount: 1 } : t,
  );
  const { conversations: afterActivity } = buildMobileFriendSections({
    groups: [g1, g2],
    topics: bumpedTopics,
    friends: [f1, f2],
  });
  assert.deepEqual(
    afterActivity.map((x) => x.topicId),
    ["tp-g1", "tp-g2", "tp-f1"],
  );

  // Direct 1:1 E2EE rooms resolve to peer remark and attach friend metadata.
  const gDirect = makeGroup({
    id: "g-direct",
    topicId: "tp-direct",
    name: "政东 的好友对话",
    isDirect: true,
    members: [
      { groupId: "g-direct", deviceId: "dev-me", displayName: "政东", cats: [], online: true, joinedAt: "" },
      { groupId: "g-direct", deviceId: "dev-felix", displayName: "Felix", cats: [], online: true, joinedAt: "" },
    ],
  });
  const { conversations: directConvs } = buildMobileFriendSections({
    groups: [gDirect, g1],
    topics: [
      ...topics,
      makeTopic({ id: "tp-direct", externalKey: "clowder:group:g-direct", title: "政东 的好友对话", lastActivityAt: "2026-12-27T15:00:00Z" }),
    ],
    friends: [f1],
    myDeviceId: "dev-me",
  });
  const directItem = directConvs.find((c) => c.topicId === "tp-direct");
  assert.equal(directItem?.isDirect, true);
  assert.equal(directItem?.name, "Felix 备注");
  assert.equal(directItem?.friendDeviceId, "dev-felix");
  assert.equal(directItem?.friend?.name, "Felix 备注");

  // Mixed input: unassigned friend-threads land exclusively in `matters`; bound & archived threads are dropped.
  const mailUnassigned = makeTopic({
    id: "tp-mail-1",
    externalKey: "clowder:friend-thread:dev-felix:ft_abc",
    title: "PR #2741 移动拍照录像复核",
    lastActivityAt: "2026-12-27T16:00:00Z",
    unreadCount: 2,
    status: "needs_reply",
  });
  const mailBound = makeTopic({
    id: "tp-mail-2",
    externalKey: "clowder:friend-thread:dev-lang:ft_def",
    title: "已关联项目的来信",
    lastActivityAt: "2026-12-27T17:00:00Z",
    projects: [{ id: "p-1", name: "clowder-ai", path: "/repo", createdAt: "" }],
  });
  const mailArchived = makeTopic({
    id: "tp-mail-3",
    externalKey: "clowder:friend-thread:dev-felix:ft_ghi",
    title: "已归档事项",
    archived: true,
  });
  const mixed = buildMobileFriendSections({
    groups: [g1],
    topics: [...topics, mailUnassigned, mailBound, mailArchived],
    friends: [f1, f2],
  });
  assert.deepEqual(mixed.conversations.map((x) => x.topicId), ["tp-g1", "tp-f1"]);
  assert.deepEqual(mixed.matters.map((x) => x.topicId), ["tp-mail-1"]);
  assert.equal(mixed.matters[0].kind, "mail");
  assert.equal(mixed.matters[0].name, "PR #2741 移动拍照录像复核");
  assert.equal(mixed.matters[0].friendDeviceId, "dev-felix");
  assert.equal(mixed.matters[0].friend?.name, "Felix 备注");
  assert.equal(filterMobileConversations(mixed.matters, "Felix 备注").some((c) => c.topicId === "tp-mail-1"), true);
  assert.equal(computeMobileFriendsBadge([...mixed.conversations, ...mixed.matters], 0).unreadMessages, 5);
});

test("reconcileMobileFriendsSubTab resets tab and query when last matter leaves so later mail cannot hijack", () => {
  const afterEmpty = reconcileMobileFriendsSubTab("matters", "专案", 0);
  assert.deepEqual(afterEmpty, { subTab: "chats", query: "" });
  // Once settled on "chats", a newly arriving matter keeps user on "chats" instead of hijacking back.
  assert.deepEqual(reconcileMobileFriendsSubTab(afterEmpty.subTab, afterEmpty.query, 1), {
    subTab: "chats",
    query: "",
  });
  // Active "matters" tab with remaining items preserves both tab and query.
  assert.deepEqual(reconcileMobileFriendsSubTab("matters", "专案", 2), {
    subTab: "matters",
    query: "专案",
  });
});

test("computeMobileFriendsBadge aggregates unread chats and incoming requests without inflating pending-only items", () => {
  const badge = computeMobileFriendsBadge(
    [
      { unread: 3, hasAttention: false },
      { unread: 0, hasAttention: true },
      { unread: -2, hasAttention: false },
    ],
    2,
  );
  assert.deepEqual(badge, {
    total: 5,
    unreadMessages: 3,
    incomingRequests: 2,
    hasAttention: true,
  });
  // Pending approval with zero unread keeps total=0 while flagging hasAttention=true.
  assert.deepEqual(computeMobileFriendsBadge([{ unread: 0, hasAttention: true }], 0), {
    total: 0,
    unreadMessages: 0,
    incomingRequests: 0,
    hasAttention: true,
  });
  assert.deepEqual(computeMobileFriendsBadge([], 0), {
    total: 0,
    unreadMessages: 0,
    incomingRequests: 0,
    hasAttention: false,
  });
});

test("formatWeChatTime formats today, yesterday, same-year, cross-year, and invalid inputs", () => {
  const now = new Date(2026, 11, 27, 18, 30, 0).getTime();
  const todayIso = new Date(2026, 11, 27, 9, 5, 0).toISOString();
  const yesterdayIso = new Date(2026, 11, 26, 22, 15, 0).toISOString();
  const sameYearIso = new Date(2026, 4, 8, 12, 0, 0).toISOString();
  const prevYearIso = new Date(2025, 10, 3, 12, 0, 0).toISOString();

  assert.equal(formatWeChatTime(todayIso, "zh-CN", now), "09:05");
  assert.equal(formatWeChatTime(yesterdayIso, "zh-CN", now), "昨天");
  assert.equal(formatWeChatTime(yesterdayIso, "en", now), "Yesterday");
  assert.equal(formatWeChatTime(sameYearIso, "zh-CN", now), "5/8");
  assert.equal(formatWeChatTime(prevYearIso, "zh-CN", now), "2025/11/3");
  assert.equal(formatWeChatTime("", "zh-CN", now), "");
  assert.equal(formatWeChatTime("not-a-date", "zh-CN", now), "");
});

test("filterMobileConversations and filterMobileFriends match names, cats, and auto policy", () => {
  const g1 = makeGroup({ id: "g1", topicId: "tp-g1", name: "猫猫观察局" });
  const f1 = makeFriend({
    deviceId: "dev-1",
    name: "Landy",
    replyPolicy: "auto",
    cats: [{ id: "c1", name: "海盐·烁烁" }],
  });
  const f2 = makeFriend({
    deviceId: "dev-2",
    name: "wolverine",
    replyPolicy: "ask_before_send",
    cats: [{ id: "c2", name: "Codex" }],
  });
  const { conversations: convs } = buildMobileFriendSections({
    groups: [g1],
    topics: [
      makeTopic({ id: "tp-g1", externalKey: "clowder:group:g1", title: "猫猫观察局" }),
      makeTopic({ id: "tp-f1", externalKey: "clowder:friend:dev-1", title: "好友 · Landy" }),
    ],
    friends: [f1, f2],
  });

  assert.equal(filterMobileConversations(convs, "烁烁").length, 1);
  assert.equal(filterMobileConversations(convs, "斑斑").length, 1);
  assert.equal(filterMobileConversations(convs, "不存在").length, 0);

  assert.deepEqual(
    filterMobileFriends([f1, f2], "", true).map((f) => f.deviceId),
    ["dev-1"],
  );
  assert.deepEqual(
    filterMobileFriends([f1, f2], "codex", false).map((f) => f.deviceId),
    ["dev-2"],
  );
});

test("applyGroupWorkingUpdate updates only the target group and handles null snapshot", () => {
  assert.equal(applyGroupWorkingUpdate(null, { groupId: "g1", working: [] }), null);
  const snap: CatGroupSnapshot = {
    myDeviceId: "dev-me",
    groups: [makeGroup({ id: "g1" }), makeGroup({ id: "g2", name: "另一群" })],
  };
  const next = applyGroupWorkingUpdate(snap, {
    groupId: "g1",
    working: [{ deviceId: "dev-f1", ownerName: "Landy", catName: "海盐·烁烁", working: true }],
  });
  assert.ok(next);
  assert.equal(next.groups[0].working?.length, 1);
  assert.equal(next.groups[1].working, undefined);
});

test("filterSocialConversations and NavRail badge helpers align desktop Friends & Groups hub contracts", () => {
  const f1 = makeFriend({ deviceId: "dev-f1", name: "Felix", status: "lan" });
  const gMulti = makeGroup({
    id: "g-multi",
    topicId: "tp-multi",
    name: "核心群",
    members: [
      { groupId: "g-multi", deviceId: "dev-me", displayName: "我", cats: [{ id: "c1", name: "斑斑" }], online: true, joinedAt: "" },
      { groupId: "g-multi", deviceId: "dev-f1", displayName: "Felix", cats: [{ id: "c2", name: "海盐" }], online: true, joinedAt: "" },
      { groupId: "g-multi", deviceId: "dev-f2", displayName: "Landy", cats: [], online: false, joinedAt: "" },
    ],
  });
  const gDirect = makeGroup({
    id: "g-direct",
    topicId: "tp-direct",
    name: "好友对话",
    isDirect: true,
    members: [
      { groupId: "g-direct", deviceId: "dev-me", displayName: "我", cats: [], online: true, joinedAt: "" },
      { groupId: "g-direct", deviceId: "dev-f1", displayName: "Felix", cats: [], online: true, joinedAt: "" },
    ],
  });
  const { conversations } = buildMobileFriendSections({
    groups: [gMulti, gDirect],
    topics: [
      makeTopic({ id: "tp-multi", externalKey: "clowder:group:g-multi", unreadCount: 2, statusNote: "审 diff" }),
      makeTopic({ id: "tp-direct", externalKey: "clowder:group:g-direct", unreadCount: 0 }),
    ],
    friends: [f1],
    myDeviceId: "dev-me",
  });

  assert.equal(filterSocialConversations(conversations, "all", "").length, 2);
  assert.deepEqual(filterSocialConversations(conversations, "unread", "").map((x) => x.topicId), ["tp-multi"]);
  assert.deepEqual(filterSocialConversations(conversations, "group", "").map((x) => x.topicId), ["tp-multi"]);
  assert.deepEqual(filterSocialConversations(conversations, "direct", "").map((x) => x.topicId), ["tp-direct"]);
  assert.equal(
    formatSocialConversationSubtitle(conversations.find((c) => c.topicId === "tp-multi")!, (zh) => zh),
    "3 人 · 审 diff",
  );

  // Real last-message previews take priority over member-count fallback and search matches them too.
  const { conversations: withPreviews } = buildMobileFriendSections({
    groups: [gMulti, gDirect],
    topics: [
      makeTopic({
        id: "tp-multi",
        externalKey: "clowder:group:g-multi",
        lastMessageSender: "Felix",
        lastMessagePreview: "把 240 行补丁删了",
      }),
      makeTopic({
        id: "tp-direct",
        externalKey: "clowder:group:g-direct",
        lastMessageSender: "Felix",
        lastMessagePreview: "明早看真机结果",
      }),
    ],
    friends: [f1],
    myDeviceId: "dev-me",
  });
  assert.equal(
    formatSocialConversationSubtitle(withPreviews.find((c) => c.topicId === "tp-multi")!, (zh) => zh),
    "Felix：把 240 行补丁删了",
  );
  // 1:1 direct chat omits redundant peer name prefix when sender equals peer label.
  assert.equal(
    formatSocialConversationSubtitle(withPreviews.find((c) => c.topicId === "tp-direct")!, (zh) => zh),
    "明早看真机结果",
  );
  assert.deepEqual(
    filterMobileConversations(withPreviews, "240 行").map((x) => x.topicId),
    ["tp-multi"],
  );

  // External focus into a conversation hidden by active filter or search query relaxes only what hides it.
  assert.deepEqual(
    reconcileSocialChatFilterOnFocus({
      items: withPreviews,
      activeTopicId: "tp-direct",
      filter: "group",
      query: "",
    }),
    { filter: "all", query: "" },
  );
  assert.deepEqual(
    reconcileSocialChatFilterOnFocus({
      items: withPreviews,
      activeTopicId: "tp-direct",
      filter: "all",
      query: "核心群",
    }),
    { filter: "all", query: "" },
  );
  assert.deepEqual(
    reconcileSocialChatFilterOnFocus({
      items: withPreviews,
      activeTopicId: "tp-multi",
      filter: "group",
      query: "",
    }),
    { filter: "group", query: "" },
  );

  assert.equal(getFriendsNavBadgeCount({ friendsUnreadCount: 3, friendsPendingCount: 2 }), 5);
  assert.equal(shouldShowFriendsNavDot({ friendsUnreadCount: 0, friendsPendingCount: 0, friendsHasAttention: true }), true);
  assert.equal(shouldShowFriendsNavDot({ friendsUnreadCount: 0, friendsPendingCount: 0, friendsOnlineCount: 4 }), false);
  assert.match(buildFriendsNavTitle({ friendsUnreadCount: 2, friendsPendingCount: 1 }, false), /2 条未读 · 1 条待同意申请/);
  assert.match(buildWorkspaceNavTitle(3, false), /3 项待处理/);
  assert.match(buildWorkspaceNavTitle(0, true), /Workspace/);
});
