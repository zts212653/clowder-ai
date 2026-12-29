import assert from "node:assert/strict";
import test from "node:test";
import type { CatGroupView, FriendView } from "../src/lib/api.ts";
import {
  buildSidebarSocialBuckets,
  computeSocialVisibleWindow,
  isDirectFriendGroup,
  resolveCatGroupDisplayName,
  resolveDirectFriendPeer,
  SOCIAL_EXPAND_STEP,
  SOCIAL_INITIAL_LIMIT,
  SOCIAL_TAIL_GRACE,
  stripFriendTitlePrefix,
  summarizePinnedSection,
  summarizeSocialSection,
} from "../src/lib/sidebarCatGroups.ts";
import { computeFolderVisibleWindow } from "../src/lib/sidebarView.ts";
import {
  extractFriendDeviceIdFromFriendThreadTopic,
  isSocialChatTopic,
  isSocialFriendMailTopic,
  isSocialSidebarTopic,
} from "../src/lib/friendPrivacy.ts";
import { pickDefaultWorkspaceTopicId, selectionAfterDelete } from "../src/lib/topicFilter.ts";
import { computeMobileFriendsBadge } from "../src/lib/mobileFriends.ts";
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

test("buildSidebarSocialBuckets cleanly partitions mixed groups, 1v1 friends, and friend-thread matters", () => {
  const g1Topic = makeTopic({ id: "t-g1", externalKey: "clowder:group:g1", lastActivityAt: "2026-12-24T10:00:00Z" });
  const g2Topic = makeTopic({ id: "t-g2", externalKey: "clowder:group:g2", lastActivityAt: "2026-12-24T08:00:00Z", pinned: true });
  const f1Topic = makeTopic({ id: "t-f1", title: "好友 · Landy", externalKey: "clowder:friend:dev-landy", lastActivityAt: "2026-12-24T12:00:00Z" });
  const dupFriendTopic = makeTopic({ id: "t-g1", title: "好友 · Dup", externalKey: "clowder:friend:dev-dup", lastActivityAt: "2026-12-24T15:00:00Z" });
  const mailUnread = makeTopic({
    id: "t-m1",
    title: "Felix来信：beta.6发版与云端解绑",
    externalKey: "clowder:friend-thread:dev-felix:ft_1",
    lastActivityAt: "2026-12-28T12:00:00Z",
    unreadCount: 2,
    status: "needs_reply",
  });
  const mailPinned = makeTopic({
    id: "t-m-pin",
    title: "已置顶事项",
    externalKey: "clowder:friend-thread:dev-felix:ft_pin",
    lastActivityAt: "2026-12-28T09:00:00Z",
    pinned: true,
  });
  const mailBound = makeTopic({
    id: "t-m2",
    title: "PR #2741 移动拍照录像复核",
    externalKey: "clowder:friend-thread:dev-yuki:ft_2",
    lastActivityAt: "2026-12-28T13:00:00Z",
    projects: [{ id: "p-1", name: "clowder-ai", path: "/repo", createdAt: "" }],
  });
  const mailArchived = makeTopic({
    id: "t-m3",
    title: "已归档事项",
    externalKey: "clowder:friend-thread:dev-felix:ft_3",
    archived: true,
  });
  const regularTopic = makeTopic({ id: "t-reg", title: "常规话题", lastActivityAt: "2026-12-28T14:00:00Z" });

  assert.equal(isSocialFriendMailTopic(mailUnread), true);
  assert.equal(isSocialSidebarTopic(mailUnread), true);
  assert.equal(isSocialFriendMailTopic(mailBound), false);
  assert.equal(isSocialSidebarTopic(mailBound), false);
  assert.equal(extractFriendDeviceIdFromFriendThreadTopic(mailUnread), "dev-felix");
  assert.equal(extractFriendDeviceIdFromFriendThreadTopic(makeTopic({ id: "bad", externalKey: "clowder:friend-thread:missingcolon" })), "");
  assert.equal(stripFriendTitlePrefix("好友 · Felix"), "Felix");
  assert.equal(stripFriendTitlePrefix("Friend · Bob"), "Bob");

  const groups = [
    makeGroup({ id: "g1", topicId: "t-g1", name: "猫猫观察局" }),
    makeGroup({ id: "g2", topicId: "t-g2", name: "猫猫临时群" }),
  ];
  const friendsByDeviceId = new Map<string, FriendView>([
    ["dev-landy", { friendId: "f-landy", deviceId: "dev-landy", name: "Landy", status: "relay" } as FriendView],
    ["dev-felix", { friendId: "f-felix", deviceId: "dev-felix", name: "Felix", avatar: "emoji:🦊", status: "lan" } as FriendView],
  ]);

  const { socialItems, matterItems } = buildSidebarSocialBuckets({
    groups,
    topics: [g1Topic, g2Topic, f1Topic, dupFriendTopic, mailUnread, mailPinned, mailBound, mailArchived, regularTopic],
    friendsByDeviceId,
    activeTopicId: "t-f1",
    isTopicSelectionAllowed: true,
  });

  // Mutual exclusion from the same mixed input: socialItems has only groups + 1v1 friends; matterItems has only unarchived unassigned friend-threads.
  assert.deepEqual(socialItems.map((x) => x.key), ["group:g2", "friend:t-f1", "group:g1"]);
  assert.equal(socialItems[0].pinned, true);
  assert.equal(socialItems[1].isSelected, true);
  assert.equal(socialItems[1].friend?.name, "Landy");
  assert.equal(socialItems[1].name, "Landy");

  assert.deepEqual(matterItems.map((x) => x.key), ["mail:t-m-pin", "mail:t-m1"]);
  assert.equal(matterItems[1].kind, "mail");
  assert.equal(matterItems[1].friend?.name, "Felix");
  assert.equal(matterItems[1].friendDeviceId, "dev-felix");
  assert.equal(matterItems[1].unread, 2);
  assert.equal(matterItems[1].isNeedsReply, true);
});

test("computeSocialVisibleWindow paginates cleanly and caps unread bursts when pinUnread is false", () => {
  const topics = Array.from({ length: 16 }, (_, i) =>
    makeTopic({
      id: `tm-${i}`,
      title: `事项 ${i}`,
      externalKey: `clowder:friend-thread:dev-1:ft_${i}`,
      lastActivityAt: `2026-12-${String(28 - i).padStart(2, "0")}T10:00:00Z`,
      unreadCount: 1,
      status: i === 12 ? "needs_reply" : "idle",
    }),
  );
  const { matterItems } = buildSidebarSocialBuckets({
    groups: [],
    topics,
    activeTopicId: "tm-14",
    isTopicSelectionAllowed: true,
  });

  // With pinUnread=false (Friend Threads), 16 unread items stay bounded to top 3 + selected item (tm-14),
  // while hiddenSummary aggregates all 12 hidden unreads + needs_reply.
  const w0 = computeSocialVisibleWindow(matterItems, { pinUnread: false });
  assert.equal(w0.visibleItems.map((x) => x.topicId).join(","), "tm-0,tm-1,tm-2,tm-14");
  assert.equal(w0.hiddenCount, 12);
  assert.equal(w0.canCollapse, false);
  assert.equal(w0.nextStepCount, 10);
  assert.equal(w0.hiddenSummary.totalUnread, 12);
  assert.equal(w0.hiddenSummary.hasNeedsReply, true);

  // One step (+10 -> visibleLimit 13) shows 14 items, leaving 2 hidden and enabling collapse.
  const w1 = computeSocialVisibleWindow(matterItems, { visibleLimit: 13, pinUnread: false });
  assert.equal(w1.visibleItems.length, 14);
  assert.equal(w1.hiddenCount, 2);
  assert.equal(w1.canCollapse, true);
  assert.equal(w1.nextStepCount, 2);
  assert.equal(w1.hiddenSummary.totalUnread, 2);

  // Next step reveals all remaining items; tail grace absorbs a single leftover (15/16 -> all 16).
  const w2 = computeSocialVisibleWindow(matterItems, { visibleLimit: 23, pinUnread: false });
  assert.equal(w2.visibleItems.length, 16);
  assert.equal(w2.hiddenCount, 0);
  assert.equal(w2.canCollapse, true);
  assert.equal(computeSocialVisibleWindow(matterItems, { visibleLimit: 14, pinUnread: false }).hiddenCount, 0);

  // Default pinUnread=true (Friends & Groups) keeps unread items visible above the fold.
  const socialTopics = Array.from({ length: 6 }, (_, i) =>
    makeTopic({
      id: `f-${i}`,
      title: `好友 ${i}`,
      externalKey: `clowder:friend:dev-${i}`,
      lastActivityAt: `2026-12-${String(28 - i).padStart(2, "0")}T10:00:00Z`,
      unreadCount: i === 5 ? 1 : 0,
    }),
  );
  const { socialItems } = buildSidebarSocialBuckets({
    groups: [],
    topics: socialTopics,
    activeTopicId: null,
    isTopicSelectionAllowed: true,
  });
  const ws = computeSocialVisibleWindow(socialItems);
  assert.deepEqual(ws.visibleItems.map((x) => x.topicId), ["f-0", "f-1", "f-2", "f-5"]);
  assert.equal(ws.hiddenCount, 2);

  // Bounded mobile mixed-tab preview folds 200 unread matters to 3 -> 13 -> collapse cleanly.
  const burst200 = Array.from({ length: 200 }, (_, i) => makeTopic({ id: `m-${i}`, unreadCount: 1 }));
  const m0 = computeFolderVisibleWindow(burst200, {
    initialLimit: SOCIAL_INITIAL_LIMIT,
    expandStep: SOCIAL_EXPAND_STEP,
    tailGrace: SOCIAL_TAIL_GRACE,
  });
  assert.equal(m0.items.length, 3);
  assert.equal(m0.hiddenItemCount, 197);
  assert.equal(m0.canCollapse, false);
  const m1 = computeFolderVisibleWindow(burst200, {
    expandedLimit: 13,
    initialLimit: SOCIAL_INITIAL_LIMIT,
    expandStep: SOCIAL_EXPAND_STEP,
    tailGrace: SOCIAL_TAIL_GRACE,
  });
  assert.equal(m1.items.length, 13);
  assert.equal(m1.hiddenItemCount, 187);
  assert.equal(m1.canCollapse, true);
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

  const { socialItems } = buildSidebarSocialBuckets({
    groups: [makeGroup({ id: "g1", topicId: "p1", name: "群" })],
    topics: [t1, { ...t2, externalKey: "clowder:friend:dev-2" }],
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

  const g1 = makeGroup({ id: "g1", topicId: "t1", name: "Alice 的好友对话", members: [me, peerNamed] });
  assert.equal(resolveCatGroupDisplayName(g1, "dev-me", friends), "Bob");
  assert.equal(resolveCatGroupDisplayName(g1, "dev-me", friends, "好友 · "), "好友 · Bob");

  const g2 = makeGroup({ id: "g2", topicId: "t2", name: "好友对话", members: [me, peerBlank] });
  assert.equal(resolveCatGroupDisplayName(g2, "dev-me", friends), "LocalRemark");

  const g3 = makeGroup({ id: "g3", topicId: "t3", name: "Alice 的好友对话", members: [me, peerGeneric] });
  assert.equal(resolveCatGroupDisplayName(g3, "dev-me", friends), "dev-gen-");

  const gCustom = makeGroup({ id: "g4", topicId: "t4", name: "周会碰头", members: [me, peerNamed] });
  assert.equal(resolveCatGroupDisplayName(gCustom, "dev-me", friends), "周会碰头");
  const gThree = makeGroup({ id: "g5", topicId: "t5", name: "Alice 的好友对话", members: [me, peerNamed, third] });
  assert.equal(resolveCatGroupDisplayName(gThree, "dev-me", friends), "Alice 的好友对话");

  const gMarkedDirect = makeGroup({ id: "g6", topicId: "t6", name: "自定义同步名", isDirect: true, members: [me, peerNamed] });
  const gMarkedDirectThree = makeGroup({ id: "g7", topicId: "t7", name: "好友对话", isDirect: true, members: [me, peerNamed, third] });
  assert.equal(isDirectFriendGroup(gMarkedDirect, "dev-me"), true);
  assert.equal(resolveDirectFriendPeer(gMarkedDirect, "dev-me", friends)?.label, "Bob");
  assert.equal(isDirectFriendGroup(gCustom, "dev-me"), false);
  assert.equal(isDirectFriendGroup(gMarkedDirectThree, "dev-me"), false);

  const { socialItems: items } = buildSidebarSocialBuckets({
    groups: [g1, g2, gCustom],
    topics: [],
    myDeviceId: "dev-me",
    friendsByDeviceId: friends,
    activeTopicId: null,
    isTopicSelectionAllowed: true,
  });
  const byKey = new Map(items.map((x) => [x.key, x]));
  assert.equal(byKey.get("group:g1")?.name, "Bob");
  assert.equal(byKey.get("group:g1")?.isDirect, true);
  assert.equal(byKey.get("group:g2")?.name, "LocalRemark");
  assert.equal(byKey.get("group:g2")?.friend?.name, "LocalRemark");
  assert.equal(byKey.get("group:g4")?.isDirect, false);

  // Legacy P2P friend topic deduplicates out when an active 2-person direct group exists for the same peer,
  // unless the legacy topic itself has unread messages or is currently selected.
  const legacyBob = makeTopic({ id: "leg-bob", title: "好友 · Bob", externalKey: "clowder:friend:dev-bob", unreadCount: 0 });
  const legacyOther = makeTopic({ id: "leg-other", title: "好友 · Other", externalKey: "clowder:friend:dev-other", unreadCount: 0 });
  const { socialItems: deduped } = buildSidebarSocialBuckets({
    groups: [g1],
    topics: [legacyBob, legacyOther],
    myDeviceId: "dev-me",
    friendPrefix: "好友 · ",
    friendsByDeviceId: friends,
    activeTopicId: null,
    isTopicSelectionAllowed: true,
  });
  assert.equal(deduped.some((x) => x.key === "friend:leg-bob"), false);
  assert.equal(deduped.some((x) => x.key === "friend:leg-other"), true);

  const unreadLegacyBob = { ...legacyBob, unreadCount: 1 };
  const { socialItems: withUnread } = buildSidebarSocialBuckets({
    groups: [g1],
    topics: [unreadLegacyBob],
    myDeviceId: "dev-me",
    friendPrefix: "好友 · ",
    friendsByDeviceId: friends,
    activeTopicId: null,
    isTopicSelectionAllowed: true,
  });
  assert.equal(withUnread.some((x) => x.key === "friend:leg-bob"), true);
});

test("workspace/social routing separates friend/group chats from regular topics and friend threads", () => {
  const groupT = makeTopic({ id: "t-grp", externalKey: "clowder:group:g1" });
  const friendT = makeTopic({ id: "t-fr", externalKey: "clowder:friend:dev-1" });
  const matterT = makeTopic({ id: "t-mat", externalKey: "clowder:friend-thread:dev-1:th1" });
  const workT = makeTopic({ id: "t-work" });
  const workT2 = makeTopic({ id: "t-work-2" });

  assert.equal(isSocialChatTopic(groupT), true);
  assert.equal(isSocialChatTopic(friendT), true);
  assert.equal(isSocialChatTopic(matterT), false);
  assert.equal(isSocialChatTopic(workT), false);

  const mixed = [groupT, friendT, matterT, workT, workT2];
  assert.equal(pickDefaultWorkspaceTopicId(mixed), "t-mat");
  assert.equal(pickDefaultWorkspaceTopicId([groupT, friendT]), null);

  // Deleting a workspace topic picks the next workspace topic (never jumps into social chats).
  assert.equal(selectionAfterDelete(mixed, "t-mat"), "t-work");
  assert.equal(selectionAfterDelete([groupT, workT], "t-work"), null);

  // Deleting a social chat stays in social chats (or null when empty, never jumps to workspace),
  // even when the deleted topic was already pruned from topics before the event arrives.
  assert.equal(selectionAfterDelete(mixed, "t-grp"), "t-fr");
  assert.equal(selectionAfterDelete([groupT, workT], "t-grp"), null);
  assert.equal(selectionAfterDelete([workT, workT2], "t-grp-already-pruned", true), null);

  // Manual mark-unread keeps list row unread and NavRail/tab badge counts strictly identical,
  // even while the group is actively viewed.
  const openGroup = makeGroup({ id: "g-open", topicId: "t-grp" });
  const { socialItems: manualItems } = buildSidebarSocialBuckets({
    groups: [openGroup],
    topics: [{ ...groupT, unreadCount: 0 }],
    activeTopicId: "t-grp",
    activeViewedTopicId: "t-grp",
    isTopicSelectionAllowed: true,
    manuallyUnreadTopicId: "t-grp",
  });
  assert.equal(manualItems[0].unread, 1);
  assert.equal(computeMobileFriendsBadge(manualItems, 0).unreadMessages, 1);

  // Actively viewing a group suppresses incoming unread and @-mention badges across list/tab/NavRail,
  // while keeping errors, pending approvals, and unfocused/unmounted views visible.
  const { socialItems: viewedGroup } = buildSidebarSocialBuckets({
    groups: [openGroup],
    topics: [{ ...groupT, unreadCount: 3, status: "needs_reply" }],
    activeTopicId: "t-grp",
    activeViewedTopicId: "t-grp",
    isTopicSelectionAllowed: true,
  });
  assert.equal(viewedGroup[0].unread, 0);
  assert.equal(viewedGroup[0].isNeedsReply, false);
  assert.equal(viewedGroup[0].hasAttention, false);
  assert.equal(computeMobileFriendsBadge(viewedGroup, 0).total, 0);

  const { socialItems: viewedWithApproval } = buildSidebarSocialBuckets({
    groups: [openGroup],
    topics: [{ ...groupT, unreadCount: 2, status: "error" }],
    topicPendingCounts: new Map([["t-grp", 1]]),
    activeTopicId: "t-grp",
    activeViewedTopicId: "t-grp",
    isTopicSelectionAllowed: true,
  });
  assert.equal(viewedWithApproval[0].unread, 0);
  assert.equal(viewedWithApproval[0].isError, true);
  assert.equal(viewedWithApproval[0].pendingApprovals, 1);
  assert.equal(viewedWithApproval[0].hasAttention, true);

  const { socialItems: unfocusedGroup } = buildSidebarSocialBuckets({
    groups: [openGroup],
    topics: [{ ...groupT, unreadCount: 2, status: "needs_reply" }],
    activeTopicId: "t-grp",
    activeViewedTopicId: null,
    isTopicSelectionAllowed: true,
  });
  assert.equal(unfocusedGroup[0].unread, 2);
  assert.equal(unfocusedGroup[0].isNeedsReply, true);
  assert.equal(computeMobileFriendsBadge(unfocusedGroup, 0).total, 2);

  // Active friend-thread (好友事项) suppresses plain unread while keeping needs_reply visible.
  const { matterItems: viewedMatter } = buildSidebarSocialBuckets({
    groups: [],
    topics: [{ ...matterT, unreadCount: 2, status: "needs_reply" }],
    activeTopicId: "t-mat",
    activeViewedTopicId: "t-mat",
    isTopicSelectionAllowed: true,
  });
  assert.equal(viewedMatter[0].unread, 0);
  assert.equal(viewedMatter[0].isNeedsReply, true);
});
