import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent, TopicSpeaker } from "../src/lib/api/topicsTypes.ts";
import type { WindowableItem } from "../src/lib/historyWindow.ts";
import {
  buildFinderSenderChips,
  formatFinderDayGroup,
  isAttachmentOnlySnippet,
  isSameSenderFilter,
  resolveLoadedTimelineTarget,
  shouldHandleFinderNavKey,
} from "../src/lib/messageFinder.ts";

function makeAgent(id: string, displayName: string): Agent {
  return {
    id,
    name: id,
    displayName,
    customName: false,
    avatar: "",
    color: "#3b82f6",
    adapter: "mock",
    accountId: "",
    model: "",
    reasoningEffort: "",
    aliases: [],
    available: true,
    sortOrder: 0,
    createdAt: "2026-12-25T00:00:00Z",
    updatedAt: "2026-12-25T00:00:00Z",
  } as Agent;
}

test("buildFinderSenderChips: no lead creates no placeholder chip and ignores DM-only participants", () => {
  const chips = buildFinderSenderChips({
    leadAgentId: "",
    agents: [makeAgent("a1", "宪宪"), makeAgent("a2", "砚砚"), makeAgent("dm-only", "私聊猫")],
    speakers: [{ agentId: "a2", senderName: "砚砚", lastSeq: 12 }],
    labelAll: "全部",
    labelMe: "只看我",
  });
  assert.deepEqual(
    chips.map((c) => c.key),
    ["all", "user", "agent:a2"],
  );
  assert.equal(chips.some((c) => c.isLead), false);
});

test("buildFinderSenderChips: single cat and lead pinning + dedupe", () => {
  const chips = buildFinderSenderChips({
    leadAgentId: "a2",
    agents: [makeAgent("a1", "鲸鲸"), makeAgent("a2", "宪宪")],
    speakers: [
      { agentId: "a1", senderName: "鲸鲸", lastSeq: 20 },
      { agentId: "a2", senderName: "宪宪", lastSeq: 10 },
    ],
    labelAll: "全部",
    labelMe: "只看我",
  });
  assert.deepEqual(
    chips.map((c) => c.key),
    ["all", "user", "agent:a2", "agent:a1"],
  );
  assert.equal(chips[2].isLead, true);
  assert.equal(chips[2].label, "宪宪");
  assert.equal(chips[3].isLead, undefined);
});

test("buildFinderSenderChips: switching lead updates pinned chip dynamically", () => {
  const agents = [makeAgent("a1", "鲸鲸"), makeAgent("a2", "宪宪")];
  const speakers: TopicSpeaker[] = [
    { agentId: "a1", senderName: "鲸鲸", lastSeq: 5 },
    { agentId: "a2", senderName: "宪宪", lastSeq: 4 },
  ];
  const first = buildFinderSenderChips({ leadAgentId: "a1", agents, speakers, labelAll: "All", labelMe: "Me" });
  const second = buildFinderSenderChips({ leadAgentId: "a2", agents, speakers, labelAll: "All", labelMe: "Me" });
  assert.equal(first[2].key, "agent:a1");
  assert.equal(first[2].isLead, true);
  assert.equal(second[2].key, "agent:a2");
  assert.equal(second[2].isLead, true);
});

test("buildFinderSenderChips: removed historical agent keeps fallback name", () => {
  const chips = buildFinderSenderChips({
    agents: [makeAgent("live", "在职猫")],
    speakers: [
      { agentId: "gone", senderName: "已离职猫", lastSeq: 3 },
      { agentId: "live", senderName: "在职猫", lastSeq: 9 },
    ],
    labelAll: "全部",
    labelMe: "只看我",
  });
  const removed = chips.find((c) => c.key === "agent:gone");
  assert.ok(removed);
  assert.equal(removed.isRemoved, true);
  assert.equal(removed.label, "已离职猫");
  assert.equal(removed.agent, undefined);
});

test("resolveLoadedTimelineTarget respects redirects and timelineItems membership", () => {
  const items: WindowableItem[] = [
    { kind: "message", message: { id: "m-visible" } as never },
    { kind: "folded-work", id: "fold-1", messages: [{ id: "m-folded" } as never] } as unknown as WindowableItem,
  ];
  const redirects = new Map<string, string>([
    ["m-work-card", "m-visible"],
    ["m-dangling", "m-missing"],
  ]);
  assert.equal(resolveLoadedTimelineTarget(items, redirects, "m-visible"), "m-visible");
  assert.equal(resolveLoadedTimelineTarget(items, redirects, "m-work-card"), "m-visible");
  assert.equal(resolveLoadedTimelineTarget(items, redirects, "m-folded"), "m-folded");
  assert.equal(resolveLoadedTimelineTarget(items, redirects, "m-dangling"), null);
  assert.equal(resolveLoadedTimelineTarget(items, redirects, "m-deep"), null);
  assert.equal(resolveLoadedTimelineTarget(items, redirects, ""), null);
});

test("shouldHandleFinderNavKey ignores regular buttons and lets option Enter click natively", () => {
  assert.equal(shouldHandleFinderNavKey("Enter", "INPUT", null), true);
  assert.equal(shouldHandleFinderNavKey("ArrowDown", "INPUT", null), true);
  assert.equal(shouldHandleFinderNavKey("ArrowUp", "INPUT", null), true);
  assert.equal(shouldHandleFinderNavKey("Enter", "BUTTON", "option"), false);
  assert.equal(shouldHandleFinderNavKey("ArrowDown", "BUTTON", "option"), true);
  assert.equal(shouldHandleFinderNavKey("ArrowUp", "BUTTON", "option"), true);
  assert.equal(shouldHandleFinderNavKey("Enter", "BUTTON", "tab"), false);
  assert.equal(shouldHandleFinderNavKey("Enter", "BUTTON", null), false);
  assert.equal(shouldHandleFinderNavKey("Escape", "INPUT", null), false);
});

test("isSameSenderFilter, isAttachmentOnlySnippet, and formatFinderDayGroup", () => {
  assert.equal(isSameSenderFilter({ kind: "all" }, { kind: "all" }), true);
  assert.equal(isSameSenderFilter({ kind: "user" }, { kind: "all" }), false);
  assert.equal(isSameSenderFilter({ kind: "agent", agentId: "a" }, { kind: "agent", agentId: "a" }), true);
  assert.equal(isSameSenderFilter({ kind: "agent", agentId: "a" }, { kind: "agent", agentId: "b" }), false);

  assert.equal(isAttachmentOnlySnippet("[图片: a.png]", true), true);
  assert.equal(isAttachmentOnlySnippet("[附件: report.pdf]", true), true);
  assert.equal(isAttachmentOnlySnippet("看下这张图 [图片: a.png]", true), false);
  assert.equal(isAttachmentOnlySnippet("[图片: a.png]", false), false);

  const now = new Date("2026-12-25T15:00:00+08:00");
  const labels = { today: "今天", yesterday: "昨天" };
  assert.equal(formatFinderDayGroup("2026-12-25T08:00:00+08:00", now, "zh-CN", labels), "今天");
  assert.equal(formatFinderDayGroup("2026-12-24T22:00:00+08:00", now, "zh-CN", labels), "昨天");
  const olderSameYear = formatFinderDayGroup("2026-11-03T10:00:00+08:00", now, "zh-CN", labels);
  assert.ok(olderSameYear.includes("11") && olderSameYear.includes("3"));
  const olderPrevYear = formatFinderDayGroup("2025-11-03T10:00:00+08:00", now, "zh-CN", labels);
  assert.ok(olderPrevYear.includes("2025"));
});
