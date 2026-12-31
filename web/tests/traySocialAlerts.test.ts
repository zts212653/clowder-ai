import assert from "node:assert/strict";
import test from "node:test";
import type { CatGroupView, FriendView, Topic } from "../src/lib/api.ts";
import {
  setDesktopBridgeForTest,
  supportsDesktopTraySocial,
  type DesktopWindowState,
} from "../src/lib/desktopBridge.ts";
import { subscribeSyncedDesktopWindowState } from "../src/lib/desktopSystem.ts";
import {
  countUnreadBadgeTopics,
  isAutoReadableIncomingMessage,
  projectTopicsForDisplay,
  resolveTopicReadWatermarks,
} from "../src/lib/inbox.ts";
import { normalizeNotificationPrefs } from "../src/lib/notifications.ts";
import { buildSidebarSocialBuckets } from "../src/lib/sidebarCatGroups.ts";
import {
  buildDesktopTraySocialPayload,
  buildTraySocialAlertDrafts,
  createDesktopBadgeSyncQueue,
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
      id: "t-friend-thread",
      externalKey: "clowder:friend-thread:dev-a:thr-1",
      title: "小满的猫发来的自由话题",
      unreadCount: 2,
      lastMessagePreview: "帮我查一下接口文档",
      updatedAt: "2026-12-29T10:25:30Z",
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
    resolvedLocale: "zh-CN",
    presetAvatarByAdapter: new Map([["claude", "/avatars/cats/calico.png"]]),
    nowMs: Date.parse("2026-12-29T10:30:00Z"),
  });

  // Only 1v1 friend and cat-group chats enter the tray alert; workbench free topics
  // (including incoming cat friend-threads and owned-device topics) stay on the numeric badge.
  assert.deepEqual(
    built.items.map((it) => it.topicId),
    ["t-friend-a", "t-grp"],
  );
  assert.equal(built.totalUnread, 5);
  assert.equal(countUnreadBadgeTopics([], topics, { excludeTopicIds: built.topicIds }), 3);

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
    4,
  );
});

test("buildDesktopTraySocialPayload caps rendered rows at 8 while preserving totalUnread and flashKey", async () => {
  const nine = Array.from({ length: 9 }, (_, i) => ({
    topicId: `f-${i}`,
    unread: 1,
    activityAt: `2026-12-29T10:${String(20 - i).padStart(2, "0")}:00Z`,
  }));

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
    flashKey: "active",
  });
  assert.equal(payload.items?.length, 8);
  assert.equal(payload.totalUnread, 9);
  assert.equal(payload.flashKey, "active");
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

test("createDesktopBadgeSyncQueue serializes POST /badge and skips stale renders before clear", async () => {
  const sent: string[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  const firstSendGate = Promise.withResolvers<boolean>();
  const slowRenderGate = Promise.withResolvers<void>();
  let buildCalls = 0;

  const queue = createDesktopBadgeSyncQueue<{ id: string; slowBuild?: boolean }>({
    build: async (snap) => {
      buildCalls += 1;
      if (snap.slowBuild) await slowRenderGate.promise;
      return { mode: "avatar", hidePreview: false, dark: false, totalUnread: snap.id === "clear" ? 0 : 1, items: [] };
    },
    send: async (snap) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      sent.push(snap.id);
      try {
        if (snap.id === "unread-1") return await firstSendGate.promise;
        return true;
      } finally {
        inFlight -= 1;
      }
    },
  });

  // 1. Clear arrives while unread-1 POST is still in flight -> strictly serialized, clear runs last.
  queue.enqueue({ id: "unread-1" });
  await new Promise((r) => setTimeout(r, 0));
  queue.enqueue({ id: "unread-2" });
  queue.enqueue({ id: "clear" });
  assert.deepEqual(sent, ["unread-1"]);
  firstSendGate.resolve(true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(sent, ["unread-1", "clear"]);

  // 2. Clear arrives while slow unread avatar render is still in flight -> stale unread POST is skipped.
  sent.length = 0;
  buildCalls = 0;
  queue.enqueue({ id: "slow-unread", slowBuild: true });
  await new Promise((r) => setTimeout(r, 0));
  queue.enqueue({ id: "clear" });
  slowRenderGate.resolve();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(buildCalls, 2);
  assert.deepEqual(sent, ["clear"]);
  queue.dispose();
});

test("subscribeSyncedDesktopWindowState ignores stale GET responses superseded by live SSE", async () => {
  const received: DesktopWindowState[] = [];
  let emitSSE: ((st: DesktopWindowState) => void) | null = null;
  const fetches: Array<ReturnType<typeof Promise.withResolvers<DesktopWindowState | null>>> = [];

  const sub = subscribeSyncedDesktopWindowState(
    (st) => received.push(st),
    {
      fetchState: () => {
        const d = Promise.withResolvers<DesktopWindowState | null>();
        fetches.push(d);
        return d.promise;
      },
      subscribeState: (cb) => {
        emitSSE = cb;
        return () => { emitSSE = null; };
      },
    },
  );

  // Live SSE focused=true arrives before initial GET (focused=false) resolves.
  emitSSE?.({ maximised: false, fullscreen: false, focused: true });
  fetches[0].resolve({ maximised: false, fullscreen: false, focused: false });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(received.map((s) => s.focused), [true]);

  // Overlapping refresh() supersedes an older in-flight GET.
  sub.refresh();
  sub.refresh();
  fetches[2].resolve({ maximised: true, fullscreen: false, focused: true });
  fetches[1].resolve({ maximised: false, fullscreen: false, focused: false });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(received, [
    { maximised: false, fullscreen: false, focused: true },
    { maximised: true, fullscreen: false, focused: true },
  ]);
  sub.unsubscribe();
});

test("projectTopicsForDisplay and resolveTopicReadWatermarks unify unread projection and read rules", () => {
  const groupAttn = makeTopic({
    id: "t-grp-1",
    externalKey: "clowder:group:g1",
    unreadCount: 2,
    status: "needs_reply",
    needsReplyNote: "@me",
  });
  const devTopic = makeTopic({
    id: "t-dev-1",
    externalKey: "clowder:device:mac-air",
    unreadCount: 0,
  });
  const clean = [makeTopic({ id: "t-clean", unreadCount: 0 })];

  // Referentially stable when nothing needs projection.
  assert.equal(projectTopicsForDisplay(clean, { activeViewedTopicId: "t-clean" }), clean);

  // Active viewed social chat suppresses transient unread + @me; idempotent when re-applied.
  const projected = projectTopicsForDisplay([groupAttn, devTopic], {
    activeViewedTopicId: "t-grp-1",
    manuallyUnreadTopicId: "t-dev-1",
  });
  assert.equal(projected[0].unreadCount, 0);
  assert.equal(projected[0].status, "idle");
  assert.equal(projected[1].unreadCount, 1);
  assert.equal(
    projectTopicsForDisplay(projected, { activeViewedTopicId: "t-grp-1", manuallyUnreadTopicId: "t-dev-1" }),
    projected,
  );

  // Manual unread on active device/friend-thread topics stays on the numeric badge, never social tray flash.
  const devSocial = buildSidebarSocialBuckets({
    groups: [],
    topics: [devTopic],
    activeTopicId: "t-dev-1",
    activeViewedTopicId: "t-dev-1",
    isTopicSelectionAllowed: false,
    manuallyUnreadTopicId: "t-dev-1",
  }).socialItems;
  const devTray = buildTraySocialAlertDrafts({
    socialItems: devSocial,
    resolvedLocale: "zh-CN",
  });
  assert.equal(devTray.items.length, 0);
  assert.equal(
    countUnreadBadgeTopics([], [devTopic], { activeViewedTopicId: "t-dev-1", manuallyUnreadTopicId: "t-dev-1" }),
    1,
  );

  // Shared desktop/mobile read-watermark eligibility excludes streaming, user, and DM messages.
  assert.equal(isAutoReadableIncomingMessage({ seq: 5, status: "complete", channel: "public", senderType: "event" }), true);
  assert.equal(isAutoReadableIncomingMessage({ seq: 6, status: "streaming", channel: "public", senderType: "agent" }), false);
  assert.equal(isAutoReadableIncomingMessage({ seq: 7, status: "complete", channel: "dm", senderType: "event" }), false);
  assert.equal(isAutoReadableIncomingMessage({ seq: 8, status: "complete", channel: "public", senderType: "user" }), false);
  assert.deepEqual(
    resolveTopicReadWatermarks([
      { seq: 5, status: "complete", channel: "public", senderType: "event" },
      { seq: 6, status: "streaming", channel: "public", senderType: "agent" },
      { seq: 7, status: "complete", channel: "dm", senderType: "event" },
      { seq: 8, status: "complete", channel: "public", senderType: "user" },
    ]),
    { maxNonStreaming: 8, maxIncoming: 5 },
  );
});
