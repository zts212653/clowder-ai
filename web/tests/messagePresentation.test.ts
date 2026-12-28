import { resolveChatMessageSenderLabel } from "../src/lib/selectionQuote.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { CatGroupMember, Message } from "../src/lib/api.ts";
import {
  classifyTimelineMessage,
  formatGroupCatByline,
  groupTimelineItems,
  normalizeGroupMessage,
} from "../src/lib/messagePresentation.ts";
import {
  isApprovalReceiptContent,
  isLongSystemMessage,
  parseApprovalReceipt,
} from "../src/lib/systemMessage.ts";

function makeMsg(overrides: Partial<Message>): Message {
  return {
    id: overrides.id ?? "m1",
    topicId: overrides.topicId ?? "t1",
    seq: overrides.seq ?? 1,
    senderType: overrides.senderType ?? "agent",
    content: overrides.content ?? "",
    status: overrides.status ?? "complete",
    createdAt: overrides.createdAt ?? "2026-12-23T01:00:00Z",
    ...overrides,
  };
}

test("groupTimelineItems groups consecutive DMs, keeps flat friend topic messages ungrouped, and supports optional workRedirects", () => {
  const friendKey = "clowder:friend:dev-alice";
  const messages: Message[] = [
    makeMsg({ id: "u1", seq: 1, senderType: "user", content: "hi" }),
    makeMsg({ id: "dm1", seq: 2, channel: "dm", senderType: "agent", agentId: "a1", content: "psst 1" }),
    makeMsg({ id: "dm2", seq: 3, channel: "dm", senderType: "agent", agentId: "a2", content: "psst 2" }),
    makeMsg({ id: "a1", seq: 4, senderType: "agent", agentId: "a1", content: "public reply" }),
    makeMsg({
      id: "sys-work",
      seq: 5,
      senderType: "system",
      content: "",
      workRef: { workId: "w1", slug: "demo", title: "Demo", version: 1, kind: "html", action: "created" },
    }),
    makeMsg({
      id: "a2",
      seq: 6,
      senderType: "agent",
      agentId: "a1",
      content: "published work",
      workRef: { workId: "w1", slug: "demo", title: "Demo", version: 2, kind: "html", action: "updated" },
    }),
    makeMsg({ id: "dm3", seq: 7, channel: "dm", senderType: "agent", agentId: "a1", content: "after" }),
  ];

  // Desktop mode: withWorkRedirects attaches newest workRef to owning reply and hides standalone system row
  const desktop = groupTimelineItems(messages, { withWorkRedirects: true });
  assert.deepEqual(
    desktop.items.map((item) => (item.kind === "dm_group" ? item.id : item.message.id)),
    ["u1", "dm-dm1", "a1", "a2", "dm-dm3"],
  );
  assert.equal(desktop.items[1].kind, "dm_group");
  if (desktop.items[1].kind === "dm_group") {
    assert.deepEqual(desktop.items[1].messages.map((m) => m.id), ["dm1", "dm2"]);
  }
  const a2Item = desktop.items[3];
  assert.equal(a2Item.kind, "message");
  if (a2Item.kind === "message") {
    assert.equal(a2Item.workRefs?.length, 1);
    assert.equal(a2Item.workRefs?.[0].version, 2);
  }
  assert.equal(desktop.redirects.get("sys-work"), "a2");

  // Mobile mode: without workRedirects keeps standalone system row inline and redirects empty
  const mobile = groupTimelineItems(messages);
  assert.deepEqual(
    mobile.items.map((item) => (item.kind === "dm_group" ? item.id : item.message.id)),
    ["u1", "dm-dm1", "a1", "sys-work", "a2", "dm-dm3"],
  );
  assert.equal(mobile.redirects.size, 0);

  // Dedicated friend topic: matching peer DMs stay flat as individual messages instead of folding into dm_group
  const friendMsgs: Message[] = [
    makeMsg({ id: "fdm1", seq: 1, channel: "dm", peerTopicId: "friend:dev-alice", peerDirection: "out", content: "ask" }),
    makeMsg({ id: "fdm2", seq: 2, channel: "dm", peerTopicId: "friend:dev-alice", peerDirection: "in", content: "reply" }),
    makeMsg({ id: "other-dm", seq: 3, channel: "dm", peerTopicId: "friend:dev-bob", content: "other" }),
  ];
  const flat = groupTimelineItems(friendMsgs, { topicExternalKey: friendKey });
  assert.deepEqual(
    flat.items.map((item) => (item.kind === "dm_group" ? item.id : item.message.id)),
    ["fdm1", "fdm2", "dm-other-dm"],
  );
});

test("groupTimelineItems anchors mid-stream subtopic returns above target reply without revoking on later triggers or interjections", () => {
  const ids = (list: Message[]) =>
    groupTimelineItems(list).items.map((it) => (it.kind === "dm_group" ? it.id : it.message.id));
  const ret = (id: string, seq: number, anchor?: string) =>
    makeMsg({
      id, seq, senderType: "system", senderName: "子话题回传",
      content: `子话题 [${id}](clowder://topic/${id}) 已完成收口：\n\n摘要`,
      createdAt: `2026-12-28T08:0${seq}:00Z`,
      ...(anchor ? { eventMeta: { sourceId: "subtopic", eventType: "subtopic_return", externalId: anchor, local: true } } : {}),
    });

  const u1 = makeMsg({ id: "u1", seq: 1, senderType: "user", content: "开始" });
  const a1Live = makeMsg({ id: "a1", seq: 2, agentId: "a", status: "streaming", content: "持续输出" });
  const r1 = ret("r1", 3, "a1");
  const r2 = ret("r2", 4, "a1");

  // Streaming arrival -> done keeps exact order and preserves card timestamps.
  assert.deepEqual(ids([u1, a1Live, r1]), ["u1", "r1", "a1"]);
  assert.deepEqual(ids([u1, a1Live, r1, r2]), ["u1", "r1", "r2", "a1"]);
  const doneItems = groupTimelineItems([u1, { ...a1Live, status: "complete" }, r1, r2]).items;
  assert.deepEqual(doneItems.map((it) => (it.kind === "message" ? it.message.id : it.id)), ["u1", "r1", "r2", "a1"]);
  assert.equal(doneItems[1].kind === "message" ? doneItems[1].message.createdAt : "", r1.createdAt);

  // Third return waking an idle member B stays adjacent to B without revoking r1/r2 above a1.
  const r3 = ret("r3", 5);
  const b1 = makeMsg({ id: "b1", seq: 6, agentId: "b", triggerMessageId: "r3", content: "B 回复" });
  assert.deepEqual(ids([u1, a1Live, r1, r2, r3, b1]), ["u1", "r1", "r2", "a1", "r3", "b1"]);

  // User interjection splitting a1 keeps r1/r2 anchored above sealed a1.
  const u2 = makeMsg({ id: "u2", seq: 5, senderType: "user", content: "插话" });
  const a2 = makeMsg({ id: "a2", seq: 6, agentId: "a", status: "streaming", triggerMessageId: "u2", content: "续答" });
  assert.deepEqual(ids([u1, { ...a1Live, status: "complete" }, r1, r2, u2, a2]), ["u1", "r1", "r2", "a1", "u2", "a2"]);

  // Plain system notice mentioning a topic link (e.g. schedule failure) is never reordered.
  const sysErr = makeMsg({ id: "sys", seq: 3, senderType: "system", content: "失败 clowder://topic/test" });
  assert.deepEqual(ids([u1, a1Live, sysErr]), ["u1", "a1", "sys"]);

  // Earlier seq return before promoted target stays chronologically above interjection; missing anchor stays in place.
  assert.deepEqual(ids([u1, r1, u2, { ...a1Live, seq: 6 }, ret("r4", 7, "a1")]), ["u1", "r1", "u2", "r4", "a1"]);
  assert.deepEqual(ids([u1, r1]), ["u1", "r1"]);
});

test("classifyTimelineMessage routes user, agent, event, schedule, system, friend_glass, and group messages consistently", () => {
  const friendKey = "clowder:friend:dev-alice";

  assert.equal(classifyTimelineMessage(makeMsg({ senderType: "user" })).kind, "user");
  assert.equal(classifyTimelineMessage(makeMsg({ senderType: "agent" })).kind, "agent");
  assert.equal(classifyTimelineMessage(makeMsg({ senderType: "schedule" })).kind, "schedule");
  assert.equal(classifyTimelineMessage(makeMsg({ senderType: "system" })).kind, "system");
  assert.equal(
    classifyTimelineMessage(makeMsg({ senderType: "event", eventMeta: { eventType: "webhook" } })).kind,
    "event",
  );

  // Dedicated friend topic: friend event and matching DM become friend_glass, while human outbound user stays user
  assert.equal(
    classifyTimelineMessage(
      makeMsg({ senderType: "event", eventMeta: { eventType: "friend_message" } }),
      { topicExternalKey: friendKey },
    ).kind,
    "friend_glass",
  );
  assert.equal(
    classifyTimelineMessage(
      makeMsg({ channel: "dm", senderType: "agent", peerTopicId: "friend:dev-alice" }),
      { topicExternalKey: friendKey },
    ).kind,
    "friend_glass",
  );
  assert.equal(
    classifyTimelineMessage(
      makeMsg({ senderType: "user", eventMeta: { eventType: "friend_message" } }),
      { topicExternalKey: friendKey },
    ).kind,
    "user",
  );

  // Outside dedicated friend topic, friend_message stays a normal event row
  assert.equal(
    classifyTimelineMessage(
      makeMsg({ senderType: "event", eventMeta: { eventType: "friend_message" } }),
    ).kind,
    "event",
  );

  // Cat group messages split cleanly into group_human and group_cat
  const groupHuman = classifyTimelineMessage(
    makeMsg({
      senderType: "event",
      senderName: "Fallback",
      eventMeta: { eventType: "group_message", title: "kind=human|owner=林溪|dev=dev-linxi" },
    }),
  );
  assert.equal(groupHuman.kind, "group_human");
  if (groupHuman.kind === "group_human") {
    assert.equal(groupHuman.group.ownerName, "林溪");
    assert.equal(groupHuman.group.deviceId, "dev-linxi");
  }

  const groupCat = classifyTimelineMessage(
    makeMsg({
      senderType: "event",
      eventMeta: {
        eventType: "group_message",
        title: "kind=cat|owner=老王|cat=小橘|color=#D97757|adapter=claude|replyTo=政东|dev=dev-wang",
      },
    }),
  );
  assert.equal(groupCat.kind, "group_cat");
  if (groupCat.kind === "group_cat") {
    assert.equal(groupCat.group.catName, "小橘");
    assert.equal(groupCat.group.ownerName, "老王");
    assert.equal(groupCat.group.replyTo, "政东");
    assert.equal(groupCat.group.catAgent.adapter, "claude");
  }
});

test("normalizeGroupMessage resolves live groupMembers avatars/names and falls back cleanly when unmatched", () => {
  const members: CatGroupMember[] = [
    {
      groupId: "g1",
      deviceId: "dev-wang",
      displayName: "王大拿",
      avatar: "emoji:🦊",
      online: true,
      joinedAt: "2026-12-20T00:00:00Z",
      cats: [
        {
          id: "cat-orange",
          name: "小橘",
          avatar: "cat-orange.svg",
          color: "#ff8800",
          adapter: "codex",
          model: "gpt-5",
        },
      ],
    },
  ];

  // Matched group human prefers live displayName and HumanAvatar over stale eventMeta title
  const matchedHuman = normalizeGroupMessage(
    makeMsg({
      senderType: "event",
      senderName: "旧昵称",
      eventMeta: { eventType: "group_message", title: "kind=human|owner=老王|dev=dev-wang" },
    }),
    members,
  );
  assert.equal(matchedHuman.kind, "human");
  assert.equal(matchedHuman.ownerName, "王大拿");
  assert.equal(matchedHuman.ownerAvatar, "emoji:🦊");

  // Matched group cat prefers live cat avatar/color/adapter/id (case-insensitive name match)
  const matchedCat = normalizeGroupMessage(
    makeMsg({
      senderType: "event",
      eventMeta: {
        eventType: "group_message",
        title: "kind=cat|owner=老王|cat=小橘|color=#111111|adapter=mock|replyTo=政东|dev=dev-wang",
      },
    }),
    members,
  );
  assert.equal(matchedCat.kind, "cat");
  if (matchedCat.kind === "cat") {
    assert.equal(matchedCat.ownerName, "王大拿");
    assert.equal(matchedCat.catName, "小橘");
    assert.equal(matchedCat.replyTo, "政东");
    assert.equal(matchedCat.catAgent.id, "cat-orange");
    assert.equal(matchedCat.catAgent.avatar, "cat-orange.svg");
    assert.equal(matchedCat.catAgent.color, "#ff8800");
    assert.equal(matchedCat.catAgent.adapter, "codex");
    assert.equal(matchedCat.catAgent.model, "gpt-5");
  }

  // Unmatched / empty metadata falls back to localized labels and safe defaults
  const fallbackHuman = normalizeGroupMessage(
    makeMsg({ senderType: "event", senderName: "", eventMeta: { eventType: "group_message", title: "" } }),
    members,
    "en",
  );
  assert.equal(fallbackHuman.kind, "human");
  assert.equal(fallbackHuman.ownerName, "Member");
  assert.equal(fallbackHuman.ownerAvatar, undefined);

  const fallbackCat = normalizeGroupMessage(
    makeMsg({ senderType: "event", senderName: "", eventMeta: { eventType: "group_message", title: "kind=cat" } }),
    undefined,
    "zh-CN",
  );
  assert.equal(fallbackCat.kind, "cat");
  if (fallbackCat.kind === "cat") {
    assert.equal(fallbackCat.ownerName, "群友");
    assert.equal(fallbackCat.catName, "群友猫");
    assert.equal(fallbackCat.catAgent.color, "#D97757");
    assert.equal(fallbackCat.catAgent.adapter, "mock");
    assert.equal(fallbackCat.catAgent.id, "remote--群友猫");
    assert.equal(formatGroupCatByline(fallbackCat, "zh-CN"), "群友的猫");
    assert.equal(formatGroupCatByline({ ownerName: "Alice", replyTo: "Bob" }, "en"), "Alice's cat · re: Bob");
    assert.equal(formatGroupCatByline({ ownerName: "老王", replyTo: "政东" }, "zh-CN"), "老王的猫 · 回复 政东");
  }
});

test("dispatch keeps the original public byline without guessing a member from its name", () => {
  const msg = makeMsg({ channel: "public", senderType: "user", senderName: "Lead（派生任务）", content: "-" });
  for (const agentId of [undefined, "deleted"]) {
    const row = classifyTimelineMessage({ ...msg, agentId });
    assert.equal(row.kind, "dispatch");
  }
  for (const senderName of ["你", "You"]) {
    const anonymous = { ...msg, senderName, agentId: "system:agent-spawn" };
    assert.equal(classifyTimelineMessage(anonymous).kind, "dispatch");
    assert.doesNotMatch(resolveChatMessageSenderLabel(anonymous, new Map(), "Me"), /你|You|Me|system:/);
  }
  assert.equal(resolveChatMessageSenderLabel(msg, new Map(), "Me"), msg.senderName);
  assert.equal(classifyTimelineMessage({ ...msg, senderName: "Lead (Companion handoff)" }).kind, "dispatch");
  assert.equal(classifyTimelineMessage({ ...msg, channel: "dm" }).kind, "user");
  assert.equal(classifyTimelineMessage({ ...msg, seq: 2 }).kind, "user");
  assert.equal(classifyTimelineMessage({ ...msg, senderName: "You" }).kind, "user");
});

test("groupTimelineItems folds adjacent approval receipts onto their card and keeps delayed or rich receipts visible", () => {
  const messages: Message[] = [
    makeMsg({ id: "card-1", seq: 1, senderType: "system", approvalId: "apr-1", content: "" }),
    makeMsg({
      id: "rcpt-adj",
      seq: 2,
      senderType: "system",
      triggerMessageId: "card-1",
      content: "【拍板回执】已选定「方案 A」（针对「收敛方向？」）",
    }),
    makeMsg({ id: "a1", seq: 3, senderType: "agent", content: "按方案 A 继续" }),
    makeMsg({ id: "card-2", seq: 4, senderType: "system", approvalId: "apr-2", content: "" }),
    makeMsg({ id: "u2", seq: 5, senderType: "user", content: "插一句" }),
    makeMsg({
      id: "rcpt-delayed",
      seq: 6,
      senderType: "system",
      triggerMessageId: "card-2",
      content: "[Decision Receipt] Selected \"Plan B\" (for \"Layout\") · Note: mobile too",
    }),
    makeMsg({ id: "card-3", seq: 7, senderType: "system", approvalId: "apr-3", content: "" }),
    makeMsg({
      id: "rcpt-with-work",
      seq: 8,
      senderType: "system",
      triggerMessageId: "card-3",
      content: "【审批回执】已批准「交稿」（work.publish）",
      workRef: { workId: "w9", slug: "s", title: "T", version: 1, kind: "html", action: "created" },
    }),
  ];

  const plan = groupTimelineItems(messages);
  assert.deepEqual(
    plan.items.map((item) => (item.kind === "dm_group" ? item.id : item.message.id)),
    ["card-1", "a1", "card-2", "u2", "rcpt-delayed", "card-3", "rcpt-with-work"],
  );
  assert.equal(plan.redirects.get("rcpt-adj"), "card-1");
  assert.equal(plan.redirects.has("rcpt-delayed"), false);
  assert.equal(plan.redirects.has("rcpt-with-work"), false);
});

test("parseApprovalReceipt and isLongSystemMessage classify ZH/EN receipts and plain notices", () => {
  const cases: Array<[string, ReturnType<typeof parseApprovalReceipt>]> = [
    [
      "【拍板回执】已选定「方案 A（推荐）：纯 1v1 私聊」（针对「方向收敛？」） · 附言：手机端同步",
      {
        kind: "decision",
        status: "decided",
        primary: "方案 A（推荐）：纯 1v1 私聊",
        context: "方向收敛？",
        detail: "手机端同步",
        detailKind: "note",
      },
    ],
    [
      "【拍板回执】自定义回复（针对「方向收敛？」）：先看原型\n再决定",
      {
        kind: "decision",
        status: "responded",
        primary: "先看原型\n再决定",
        context: "方向收敛？",
      },
    ],
    [
      "【拍板回执】已跳过「顺手加埋点？」",
      { kind: "decision", status: "skipped", primary: "顺手加埋点？" },
    ],
    [
      "【审批回执】已批准「早 9 点巡检」（schedule.create） · 执行失败：cron 格式无效",
      { kind: "approval", status: "failed", primary: "早 9 点巡检", detail: "cron 格式无效" },
    ],
    [
      "【审批回执】已批准「早 9 点巡检」（schedule.create） · 服务端已执行完成",
      { kind: "approval", status: "approved", primary: "早 9 点巡检", detail: undefined },
    ],
    [
      "[Approval Receipt] Rejected \"Delete task\" (schedule.delete) · Reason: keep it",
      {
        kind: "approval",
        status: "rejected",
        primary: "Delete task",
        detail: "keep it",
        detailKind: "reason",
      },
    ],
    [
      "[Decision Receipt] Selected \"Option A (recommended)\" (for \"UI choice\")",
      {
        kind: "decision",
        status: "decided",
        primary: "Option A",
        context: "UI choice",
        detail: undefined,
        detailKind: undefined,
      },
    ],
  ];

  for (const [raw, expected] of cases) {
    assert.equal(isApprovalReceiptContent(raw), true);
    assert.deepEqual(parseApprovalReceipt(raw), expected);
  }
  assert.equal(isApprovalReceiptContent("已切换为并行派发模式"), false);
  assert.equal(parseApprovalReceipt("已切换为并行派发模式"), null);
  assert.equal(isLongSystemMessage("已切换为并行派发模式"), false);
  assert.equal(isLongSystemMessage("Parallel mode enabled"), false);
  assert.equal(
    isLongSystemMessage("收到群内 @ 唤醒请求（来自 泽丰），生成审批卡失败，请手动放行。"),
    true,
  );
  assert.equal(isLongSystemMessage("第一行\n第二行"), true);
});
