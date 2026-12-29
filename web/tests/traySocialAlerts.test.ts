import assert from "node:assert/strict";
import test from "node:test";
import type { CatGroupView, FriendView, Topic } from "../src/lib/api.ts";
import { setDesktopBridgeForTest, supportsDesktopTraySocial } from "../src/lib/desktopBridge.ts";
import { countUnreadBadgeTopics } from "../src/lib/inbox.ts";
import { normalizeNotificationPrefs } from "../src/lib/notifications.ts";
import { buildSidebarSocialBuckets } from "../src/lib/sidebarCatGroups.ts";
import {
  advanceTraySocialFlashKey,
  buildDesktopTraySocialPayload,
  buildTraySocialAlertDrafts,
  createTraySocialFlashTracker,
} from "../src/lib/traySocialAlerts.ts";
import { makeApproval, makeTopic } from "./_helpers.ts";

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

test("buildTraySocialAlertDrafts collects real unread social chats and keeps approvals on numeric badge", () => {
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
    makeTopic({ id: "t-work", title: "重构工作台", unreadCount: 2, updatedAt: "2026-12-29T10:25:00Z" }),
    makeTopic({
      id: "t-friend-a",
      externalKey: "clowder:friend:dev-a",
      title: "好友 · 小满",
      unreadCount: 2,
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

  assert.deepEqual(
    built.items.map((it) => it.topicId),
    ["t-friend-a", "t-grp", "t-device"],
  );
  assert.equal(built.totalUnread, 6);
  assert.equal(countUnreadBadgeTopics([], topics, { excludeTopicIds: built.topicIds }), 1);

  // Active viewed friend chat with 0 unread messages and 1 pending approval:
  // must NOT fabricate a fake unread tray alert, and must KEEP the approval on the numeric badge.
  const approval = makeApproval({ id: "apr-1", topicId: "t-friend-a", status: "pending" });
  const topicPendingCounts = new Map([["t-friend-a", 1]]);
  const viewedTopics = [
    makeTopic({
      id: "t-friend-a",
      externalKey: "clowder:friend:dev-a",
      title: "好友 · 小满",
      unreadCount: 0,
      lastMessagePreview: "旧正文",
      updatedAt: "2026-12-29T10:24:00Z",
    }),
  ];
  const viewedSocial = buildSidebarSocialBuckets({
    groups: [],
    topics: viewedTopics,
    myDeviceId: "me",
    friendsByDeviceId,
    topicPendingCounts,
    activeTopicId: "t-friend-a",
    activeViewedTopicId: "t-friend-a",
    isTopicSelectionAllowed: true,
  }).socialItems;
  const viewedBuilt = buildTraySocialAlertDrafts({
    socialItems: viewedSocial,
    topics: viewedTopics,
    friendsByDeviceId,
    activeViewedTopicId: "t-friend-a",
    resolvedLocale: "zh-CN",
    nowMs: Date.parse("2026-12-29T10:30:00Z"),
  });
  assert.equal(viewedBuilt.items.length, 0);
  assert.equal(viewedBuilt.totalUnread, 0);
  assert.equal(
    countUnreadBadgeTopics([approval], viewedTopics, {
      activeViewedTopicId: "t-friend-a",
      excludeTopicIds: viewedBuilt.topicIds,
    }),
    1,
  );
  // Even when a friend chat has BOTH unread messages and a pending approval, approval stays counted.
  assert.equal(
    countUnreadBadgeTopics([approval], topics, { excludeTopicIds: built.topicIds }),
    2,
  );
});

test("advanceTraySocialFlashKey handles startup loading, mute, and >8 overflow promotion without false flashes", async () => {
  const tracker = createTraySocialFlashTracker();

  // Before initial topics load, empty renders must not mark tracker initialized.
  assert.equal(advanceTraySocialFlashKey(tracker, [], { ready: false }), "");
  assert.equal(tracker.initialized, false);

  // Initial snapshot arrives with 9 unread chats -> establishes baseline without flashing.
  const nine = Array.from({ length: 9 }, (_, i) => ({
    topicId: `f-${i}`,
    unread: 1,
    activityAt: `2026-12-29T10:${String(20 - i).padStart(2, "0")}:00Z`,
  }));
  assert.equal(advanceTraySocialFlashKey(tracker, nine, { ready: true, allowFlash: true }), "");
  assert.equal(tracker.initialized, true);

  // Reading the top chat promotes f-8 into the top-8 popover window -> must NOT flash.
  assert.equal(advanceTraySocialFlashKey(tracker, nine.slice(1), { ready: true, allowFlash: true }), "");

  // New message arrives while muted -> updates baseline silently, must NOT flash.
  const whileMuted = [
    { topicId: "f-1", unread: 2, activityAt: "2026-12-29T10:25:00Z" },
    ...nine.slice(2),
  ];
  assert.equal(advanceTraySocialFlashKey(tracker, whileMuted, { ready: true, allowFlash: false }), "");

  // Unmuting without new traffic still does NOT retroactively flash.
  assert.equal(advanceTraySocialFlashKey(tracker, whileMuted, { ready: true, allowFlash: true }), "");

  // Genuine new arrival while unmuted triggers flash.
  const incoming = [{ topicId: "f-new", unread: 1, activityAt: "2026-12-29T10:26:00Z" }, ...whileMuted];
  const k1 = advanceTraySocialFlashKey(tracker, incoming);
  assert.notEqual(k1, "");

  // Turning alerts back on must not replay a flash that the desktop has already shown.
  advanceTraySocialFlashKey(tracker, incoming, { allowFlash: false });
  assert.equal(advanceTraySocialFlashKey(tracker, incoming), "");

  // Popover payload still caps rendered rows at 8 while keeping full totalUnread.
  const payload = await buildDesktopTraySocialPayload({
    mode: "dot",
    hidePreview: false,
    dark: false,
    drafts: nine.map((it) => ({
      ...it,
      name: it.topicId,
      preview: "hi",
      time: "10:20",
      kind: "friend" as const,
      avatar: { kind: "mono" as const, key: `mo:${it.topicId}`, initial: "F", tone: "blue" as const },
    })),
    totalUnread: 9,
    flashKey: k1,
  });
  assert.equal(payload.items?.length, 8);
  assert.equal(payload.totalUnread, 9);
});

test("supportsDesktopTraySocial enables darwin/windows and falls back on linux", () => {
  try {
    setDesktopBridgeForTest({ bridgeUrl: "http://127.0.0.1:9999", token: "t", platform: "linux", canOpenSettings: false });
    assert.equal(supportsDesktopTraySocial(), false);
    setDesktopBridgeForTest({ bridgeUrl: "http://127.0.0.1:9999", token: "t", platform: "darwin", canOpenSettings: true });
    assert.equal(supportsDesktopTraySocial(), true);
    setDesktopBridgeForTest({ bridgeUrl: "http://127.0.0.1:9999", token: "t", platform: "windows", canOpenSettings: true });
    assert.equal(supportsDesktopTraySocial(), true);
  } finally {
    setDesktopBridgeForTest(null);
  }
});

test("normalizeNotificationPrefs preserves tray friend style and privacy defaults", () => {
  const def = normalizeNotificationPrefs(null);
  assert.equal(def.trayFriendStyle, "avatar");
  assert.equal(def.trayFriendHidePreview, false);

  const custom = normalizeNotificationPrefs({ trayFriendStyle: "dot", trayFriendHidePreview: true });
  assert.equal(custom.trayFriendStyle, "dot");
  assert.equal(custom.trayFriendHidePreview, true);

  assert.equal(normalizeNotificationPrefs({ trayFriendStyle: "invalid" }).trayFriendStyle, "avatar");
});
