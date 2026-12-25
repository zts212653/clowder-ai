import assert from "node:assert/strict";
import test from "node:test";
import type { CatGroupView, FriendView, Topic } from "../src/lib/api.ts";
import {
  buildSidebarSocialItems,
  summarizePinnedSection,
  summarizeSocialSection,
} from "../src/lib/sidebarCatGroups.ts";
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
