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
