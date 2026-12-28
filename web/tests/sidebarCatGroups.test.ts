import assert from "node:assert/strict";
import test from "node:test";
import type { CatGroupView, FriendView, Topic } from "../src/lib/api.ts";
import {
  buildSidebarSocialItems,
  computeSocialVisibleWindow,
  isDirectFriendGroup,
  resolveCatGroupDisplayName,
  resolveDirectFriendPeer,
  stripFriendTitlePrefix,
  summarizePinnedSection,
  summarizeSocialSection,
} from "../src/lib/sidebarCatGroups.ts";
import {
  extractFriendDeviceIdFromFriendThreadTopic,
  isSocialFriendMailTopic,
  isSocialSidebarTopic,
} from "../src/lib/friendPrivacy.ts";
import { makeTopic } from "./_helpers.ts";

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
  const g1Topic = makeTopic({ id: "t-g1", externalKey: "clowder:group:g1", lastActivityAt: "2026-12-24T10:00:00Z" });
  const g2Topic = makeTopic({ id: "t-g2", externalKey: "clowder:group:g2", lastActivityAt: "2026-12-24T08:00:00Z", pinned: true });
  const f1Topic = makeTopic({ id: "t-f1", title: "好友 · Landy", externalKey: "clowder:friend:dev-landy", lastActivityAt: "2026-12-24T12:00:00Z" });
  const dupFriendTopic = makeTopic({ id: "t-g1", title: "好友 · Dup", externalKey: "clowder:friend:dev-dup", lastActivityAt: "2026-12-24T15:00:00Z" });

  const groups = [
    makeGroup({ id: "g1", topicId: "t-g1", name: "猫猫观察局" }),
    makeGroup({ id: "g2", topicId: "t-g2", name: "猫猫临时群" }),
  ];
  const friendsByDeviceId = new Map<string, FriendView>([
    ["dev-landy", { friendId: "f-landy", deviceId: "dev-landy", name: "Landy", status: "relay" } as FriendView],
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

  assert.deepEqual(items.map((x) => x.key), ["group:g2", "friend:t-f1", "group:g1"]);
  assert.equal(items[0].pinned, true);
  assert.equal(items[1].isSelected, true);
  assert.equal(items[1].friend?.name, "Landy");
  assert.equal(items[1].name, "Landy");
});

test("buildSidebarSocialItems flattens unassigned friend-thread mails with sender metadata and drops project-bound mails", () => {
  const g1 = makeGroup({ id: "g1", topicId: "t-g1", name: "猫猫观察局" });
  const g1Topic = makeTopic({ id: "t-g1", externalKey: "clowder:group:g1", lastActivityAt: "2026-12-28T10:00:00Z" });
  const mailUnread = makeTopic({
    id: "t-m1",
    title: "Felix来信：beta.6发版与云端解绑",
    externalKey: "clowder:friend-thread:dev-felix:ft_1",
    lastActivityAt: "2026-12-28T12:00:00Z",
    unreadCount: 2,
    status: "needs_reply",
  });
  const mailBound = makeTopic({
    id: "t-m2",
    title: "PR #2741 移动拍照录像复核",
    externalKey: "clowder:friend-thread:dev-yuki:ft_2",
    lastActivityAt: "2026-12-28T13:00:00Z",
    projects: [{ id: "p-1", name: "clowder-ai", path: "/repo", createdAt: "" }],
  });
  const friendsByDeviceId = new Map<string, FriendView>([
    ["dev-felix", { friendId: "f-felix", deviceId: "dev-felix", name: "Felix", avatar: "emoji:🦊", status: "lan" } as FriendView],
  ]);

  assert.equal(isSocialFriendMailTopic(mailUnread), true);
  assert.equal(isSocialSidebarTopic(mailUnread), true);
  assert.equal(isSocialFriendMailTopic(mailBound), false);
  assert.equal(isSocialSidebarTopic(mailBound), false);
  assert.equal(extractFriendDeviceIdFromFriendThreadTopic(mailUnread), "dev-felix");
  assert.equal(extractFriendDeviceIdFromFriendThreadTopic(makeTopic({ id: "bad", externalKey: "clowder:friend-thread:missingcolon" })), "");
  assert.equal(stripFriendTitlePrefix("好友 · Felix"), "Felix");
  assert.equal(stripFriendTitlePrefix("Friend · Bob"), "Bob");

  const items = buildSidebarSocialItems({
    groups: [g1],
    friendTopics: [],
    friendMailTopics: [mailUnread, mailBound],
    friendsByDeviceId,
    topicsById: new Map([[g1Topic.id, g1Topic]]),
    activeTopicId: null,
    isTopicSelectionAllowed: true,
  });

  assert.deepEqual(items.map((x) => x.key), ["mail:t-m1", "group:g1"]);
  assert.equal(items[0].kind, "mail");
  assert.equal(items[0].friend?.name, "Felix");
  assert.equal(items[0].friendDeviceId, "dev-felix");
  assert.equal(items[0].unread, 2);
  assert.equal(items[0].isNeedsReply, true);
});

test("computeSocialVisibleWindow paginates incrementally with show-more, tail grace, priority pinning, and collapse", () => {
  const topics = Array.from({ length: 16 }, (_, i) =>
    makeTopic({
      id: `tm-${i}`,
      title: `来信 ${i}`,
      externalKey: `clowder:friend-thread:dev-1:ft_${i}`,
      lastActivityAt: `2026-12-${String(28 - i).padStart(2, "0")}T10:00:00Z`,
      unreadCount: i === 12 ? 1 : 0,
    }),
  );
  const items = buildSidebarSocialItems({
    groups: [],
    friendTopics: [],
    friendMailTopics: topics,
    topicsById: new Map(),
    activeTopicId: null,
    isTopicSelectionAllowed: true,
  });

  // Initial window shows top 3 + priority unread item at index 12 (4 visible, 12 hidden).
  const w0 = computeSocialVisibleWindow(items);
  assert.equal(w0.visibleItems.length, 4);
  assert.equal(w0.hiddenCount, 12);
  assert.equal(w0.canCollapse, false);
  assert.equal(w0.nextStepCount, 9);

  // One step (+10 -> visibleLimit 13) shows 13 items, leaving 3 hidden and enabling collapse.
  const w1 = computeSocialVisibleWindow(items, { visibleLimit: 13 });
  assert.equal(w1.visibleItems.length, 13);
  assert.equal(w1.hiddenCount, 3);
  assert.equal(w1.canCollapse, true);
  assert.equal(w1.nextStepCount, 3);

  // Next step reveals all remaining items and keeps collapse available.
  const w2 = computeSocialVisibleWindow(items, { visibleLimit: 23 });
  assert.equal(w2.visibleItems.length, 16);
  assert.equal(w2.hiddenCount, 0);
  assert.equal(w2.canCollapse, true);

  // Tail grace absorbs a single leftover item (15/16 -> all 16).
  const wTail = computeSocialVisibleWindow(items, { visibleLimit: 15 });
  assert.equal(wTail.visibleItems.length, 16);
  assert.equal(wTail.hiddenCount, 0);
  assert.equal(wTail.canCollapse, true);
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
  assert.equal(pinnedSummary.totalUnread, 7);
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

test("resolveCatGroupDisplayName disambiguates 2-person default direct groups per viewer without altering custom or multi-person groups", () => {
  const me = { deviceId: "dev-me", displayName: "Alice", cats: [], online: true };
  const peerNamed = { deviceId: "dev-bob", displayName: "Bob", cats: [], online: false };
  const peerBlank = { deviceId: "dev-anon-12345678", displayName: "", cats: [], online: false };
  const peerGeneric = { deviceId: "dev-gen-9999", displayName: "我的猫咖", cats: [], online: false };
  const third = { deviceId: "dev-3", displayName: "Carol", cats: [], online: true };

  const friends = new Map<string, FriendView>([
    ["dev-anon-12345678", { friendId: "f-anon", deviceId: "dev-anon-12345678", name: "LocalRemark", status: "relay" } as FriendView],
  ]);

  // 1. Default creator-named 2-person direct group shows peer public displayName (no redundant prefix by default).
  const g1 = makeGroup({ id: "g1", topicId: "t1", name: "Alice 的好友对话", members: [me, peerNamed] });
  assert.equal(resolveCatGroupDisplayName(g1, "dev-me", friends), "Bob");
  assert.equal(resolveCatGroupDisplayName(g1, "dev-me", friends, "好友 · "), "好友 · Bob");

  // 2. Peer with blank displayName falls back to local friend remark (never leaks remotely).
  const g2 = makeGroup({ id: "g2", topicId: "t2", name: "好友对话", members: [me, peerBlank] });
  assert.equal(resolveCatGroupDisplayName(g2, "dev-me", friends), "LocalRemark");

  // 3. Peer with generic default name ("我的猫咖") and no local remark falls back to short deviceId.
  const g3 = makeGroup({ id: "g3", topicId: "t3", name: "Alice 的好友对话", members: [me, peerGeneric] });
  assert.equal(resolveCatGroupDisplayName(g3, "dev-me", friends), "dev-gen-");

  // 4. Custom-named 2-person group and 3-person group stay untouched.
  const gCustom = makeGroup({ id: "g4", topicId: "t4", name: "周会碰头", members: [me, peerNamed] });
  assert.equal(resolveCatGroupDisplayName(gCustom, "dev-me", friends), "周会碰头");
  const gThree = makeGroup({ id: "g5", topicId: "t5", name: "Alice 的好友对话", members: [me, peerNamed, third] });
  assert.equal(resolveCatGroupDisplayName(gThree, "dev-me", friends), "Alice 的好友对话");

  // 5. buildSidebarSocialItems applies per-viewer display name and marks direct chats automatically.
  const gMarkedDirect = makeGroup({ id: "g6", topicId: "t6", name: "自定义同步名", isDirect: true, members: [me, peerNamed] });
  const gMarkedDirectThree = makeGroup({ id: "g7", topicId: "t7", name: "好友对话", isDirect: true, members: [me, peerNamed, third] });
  assert.equal(isDirectFriendGroup(gMarkedDirect, "dev-me"), true);
  assert.equal(resolveDirectFriendPeer(gMarkedDirect, "dev-me", friends)?.label, "Bob");
  assert.equal(isDirectFriendGroup(gCustom, "dev-me"), false);
  assert.equal(isDirectFriendGroup(gMarkedDirectThree, "dev-me"), false);

  const items = buildSidebarSocialItems({
    groups: [g1, g2, gCustom],
    friendTopics: [],
    myDeviceId: "dev-me",
    friendsByDeviceId: friends,
    topicsById: new Map(),
    activeTopicId: null,
    isTopicSelectionAllowed: true,
  });
  const byKey = new Map(items.map((x) => [x.key, x]));
  assert.equal(byKey.get("group:g1")?.name, "Bob");
  assert.equal(byKey.get("group:g1")?.isDirect, true);
  assert.equal(byKey.get("group:g2")?.name, "LocalRemark");
  assert.equal(byKey.get("group:g2")?.friend?.name, "LocalRemark");
  assert.equal(byKey.get("group:g4")?.isDirect, false);

  // 6. Legacy P2P friend topic deduplicates out when an active 2-person direct group exists for the same peer,
  //    unless the legacy topic itself has unread messages or is currently selected.
  const legacyBob = makeTopic({ id: "leg-bob", title: "好友 · Bob", externalKey: "clowder:friend:dev-bob", unreadCount: 0 });
  const legacyOther = makeTopic({ id: "leg-other", title: "好友 · Other", externalKey: "clowder:friend:dev-other", unreadCount: 0 });
  const deduped = buildSidebarSocialItems({
    groups: [g1],
    friendTopics: [legacyBob, legacyOther],
    myDeviceId: "dev-me",
    friendPrefix: "好友 · ",
    friendsByDeviceId: friends,
    topicsById: new Map([["leg-bob", legacyBob], ["leg-other", legacyOther]]),
    activeTopicId: null,
    isTopicSelectionAllowed: true,
  });
  assert.equal(deduped.some((x) => x.key === "friend:leg-bob"), false);
  assert.equal(deduped.some((x) => x.key === "friend:leg-other"), true);

  const unreadLegacyBob = { ...legacyBob, unreadCount: 1 };
  const withUnread = buildSidebarSocialItems({
    groups: [g1],
    friendTopics: [unreadLegacyBob],
    myDeviceId: "dev-me",
    friendPrefix: "好友 · ",
    friendsByDeviceId: friends,
    topicsById: new Map([["leg-bob", unreadLegacyBob]]),
    activeTopicId: null,
    isTopicSelectionAllowed: true,
  });
  assert.equal(withUnread.some((x) => x.key === "friend:leg-bob"), true);
});
