import assert from "node:assert/strict";
import test from "node:test";
import type { CatGroupView, FriendView, Topic } from "../src/lib/api.ts";
import { countUnreadBadgeTopics } from "../src/lib/inbox.ts";
import { normalizeNotificationPrefs } from "../src/lib/notifications.ts";
import { buildSidebarSocialBuckets } from "../src/lib/sidebarCatGroups.ts";
import {
  advanceTraySocialFlashKey,
  buildTraySocialAlertDrafts,
  createTraySocialFlashTracker,
} from "../src/lib/traySocialAlerts.ts";

function makeTopic(overrides: Partial<Topic>): Topic {
  return {
    id: overrides.id ?? "t-1",
    title: overrides.title ?? "Topic",
    status: overrides.status ?? "idle",
    statusNote: overrides.statusNote ?? "",
    lastReadSeq: overrides.lastReadSeq ?? 0,
    unreadCount: overrides.unreadCount ?? 0,
    leadAgentId: "",
    projects: [],
    preferredAgentIds: [],
    pinned: Boolean(overrides.pinned),
    archived: Boolean(overrides.archived),
    muted: Boolean(overrides.muted),
    createdAt: overrides.createdAt ?? "2026-12-29T09:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-29T10:00:00Z",
    ...overrides,
  };
}

function makeFriend(overrides: Partial<FriendView>): FriendView {
  return {
    deviceId: overrides.deviceId ?? "dev-a",
    friendId: overrides.friendId ?? "f-a",
    fingerprint: "fp",
    name: overrides.name ?? "小满",
    avatar: overrides.avatar ?? "emoji:🐱",
    lanAddrs: [],
    manualLanAddrs: [],
    cats: overrides.cats ?? [],
    addedAt: "2026-12-20T00:00:00Z",
    status: "relay",
    ...overrides,
  };
}

test("buildTraySocialAlertDrafts collects friend, group, and device chats by recency and excludes muted/viewed", () => {
  const friendA = makeFriend({ deviceId: "dev-a", name: "小满", avatar: "mono:rose" });
  const friendB = makeFriend({ deviceId: "dev-b", name: "北北", avatar: "emoji:🦊" });
  const friendsByDeviceId = new Map<string, FriendView>([
    [friendA.deviceId, friendA],
    [friendB.deviceId, friendB],
  ]);

  const group: CatGroupView = {
    id: "grp-1",
    topicId: "t-grp",
    hubUrl: "",
    name: "周末摄影群",
    epoch: 1,
    lastSyncedSeq: 1,
    myCatIds: [],
    wakePolicy: "friends",
    isDirect: false,
    members: [
      {
        groupId: "grp-1",
        deviceId: "me",
        displayName: "Me",
        cats: [{ id: "c1", name: "斑斑", avatar: "/avatars/cats/tabby.png" }],
        online: true,
        joinedAt: "2026-12-20T00:00:00Z",
      },
      {
        groupId: "grp-1",
        deviceId: "dev-a",
        displayName: "小满",
        cats: [{ id: "c2", name: "阿禾", adapter: "claude" }],
        online: true,
        joinedAt: "2026-12-20T00:00:00Z",
      },
    ],
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-29T10:21:00Z",
  };

  const topics: Topic[] = [
    makeTopic({
      id: "t-work",
      title: "重构工作台",
      unreadCount: 2,
      updatedAt: "2026-12-29T10:25:00Z",
    }),
    makeTopic({
      id: "t-friend-a",
      externalKey: "clowder:friend:dev-a",
      title: "好友 · 小满",
      unreadCount: 2,
      pinned: false,
      lastMessagePreview: "明天一起去拍日出吗？",
      lastMessageSender: "小满",
      updatedAt: "2026-12-29T10:24:00Z",
    }),
    makeTopic({
      id: "t-grp",
      externalKey: "clowder:group:grp-1",
      title: "周末摄影群",
      unreadCount: 3,
      pinned: true,
      lastMessagePreview: "发来了 3 张照片",
      lastMessageSender: "阿禾",
      updatedAt: "2026-12-29T10:21:00Z",
    }),
    makeTopic({
      id: "t-friend-muted",
      externalKey: "clowder:friend:dev-b",
      title: "好友 · 北北",
      unreadCount: 5,
      muted: true,
      updatedAt: "2026-12-29T10:26:00Z",
    }),
    makeTopic({
      id: "t-device",
      externalKey: "clowder:device:mac-air",
      title: "MacBook Air",
      unreadCount: 1,
      lastMessagePreview: "构建完成了",
      updatedAt: "2026-12-29T10:19:00Z",
    }),
  ];

  const { socialItems } = buildSidebarSocialBuckets({
    groups: [group],
    topics,
    myDeviceId: "me",
    friendsByDeviceId,
    activeTopicId: null,
    activeViewedTopicId: null,
    isTopicSelectionAllowed: false,
  });

  const built = buildTraySocialAlertDrafts({
    socialItems,
    topics,
    friendsByDeviceId,
    activeViewedTopicId: null,
    resolvedLocale: "zh-CN",
    presetAvatarByAdapter: new Map([["claude", "/avatars/cats/calico.png"]]),
    nowMs: Date.parse("2026-12-29T10:30:00Z"),
  });

  // Sorted strictly by recency (friend A > group > device), ignoring pinned.
  assert.deepEqual(
    built.items.map((it) => it.topicId),
    ["t-friend-a", "t-grp", "t-device"],
  );
  assert.equal(built.totalUnread, 6);
  assert.equal(built.items[0].kind, "friend");
  assert.equal(built.items[0].avatar.kind, "mono");
  assert.equal(built.items[1].kind, "group");
  assert.equal(built.items[1].avatar.kind, "group");
  assert.equal(built.items[2].kind, "device");
  assert.equal(built.items[2].avatar.kind, "device");

  // Work badge count cleanly separates work topics from tray social topics.
  assert.equal(countUnreadBadgeTopics([], topics), 4);
  assert.equal(countUnreadBadgeTopics([], topics, { excludeTopicIds: built.topicIds }), 1);

  // Actively viewed chat is excluded from tray alerts.
  const builtViewed = buildTraySocialAlertDrafts({
    socialItems: buildSidebarSocialBuckets({
      groups: [group],
      topics,
      myDeviceId: "me",
      friendsByDeviceId,
      activeTopicId: "t-friend-a",
      activeViewedTopicId: "t-friend-a",
      isTopicSelectionAllowed: true,
    }).socialItems,
    topics,
    friendsByDeviceId,
    activeViewedTopicId: "t-friend-a",
    resolvedLocale: "zh-CN",
    nowMs: Date.parse("2026-12-29T10:30:00Z"),
  });
  assert.deepEqual(
    builtViewed.items.map((it) => it.topicId),
    ["t-grp", "t-device"],
  );
});

test("advanceTraySocialFlashKey skips initial snapshot, fires on new arrivals, ignores reads", () => {
  const tracker = createTraySocialFlashTracker();

  // Cold start snapshot should not flash historical unread items.
  const initial = advanceTraySocialFlashKey(tracker, [
    { topicId: "t-1", unread: 2, activityAt: "2026-12-29T10:00:00Z" },
  ]);
  assert.equal(initial, "");

  // New unread count on existing conversation triggers flash.
  const k1 = advanceTraySocialFlashKey(tracker, [
    { topicId: "t-1", unread: 3, activityAt: "2026-12-29T10:01:00Z" },
  ]);
  assert.notEqual(k1, "");

  // No-op update keeps the same flashKey.
  const k1Repeat = advanceTraySocialFlashKey(tracker, [
    { topicId: "t-1", unread: 3, activityAt: "2026-12-29T10:01:00Z" },
  ]);
  assert.equal(k1Repeat, k1);

  // New conversation arriving triggers a fresh flashKey.
  const k2 = advanceTraySocialFlashKey(tracker, [
    { topicId: "t-2", unread: 1, activityAt: "2026-12-29T10:02:00Z" },
    { topicId: "t-1", unread: 3, activityAt: "2026-12-29T10:01:00Z" },
  ]);
  assert.notEqual(k2, k1);

  // Reading one conversation does not re-trigger flash.
  const kAfterRead = advanceTraySocialFlashKey(tracker, [
    { topicId: "t-1", unread: 3, activityAt: "2026-12-29T10:01:00Z" },
  ]);
  assert.equal(kAfterRead, k2);

  // Clearing all unread resets flashKey so next message flashes cleanly.
  assert.equal(advanceTraySocialFlashKey(tracker, []), "");
  const k3 = advanceTraySocialFlashKey(tracker, [
    { topicId: "t-3", unread: 1, activityAt: "2026-12-29T10:05:00Z" },
  ]);
  assert.notEqual(k3, "");
});

test("normalizeNotificationPrefs preserves tray friend style and privacy defaults", () => {
  const def = normalizeNotificationPrefs(null);
  assert.equal(def.trayFriendStyle, "avatar");
  assert.equal(def.trayFriendHidePreview, false);

  const custom = normalizeNotificationPrefs({
    trayFriendStyle: "dot",
    trayFriendHidePreview: true,
  });
  assert.equal(custom.trayFriendStyle, "dot");
  assert.equal(custom.trayFriendHidePreview, true);

  const fallback = normalizeNotificationPrefs({ trayFriendStyle: "invalid" });
  assert.equal(fallback.trayFriendStyle, "avatar");
});
