import assert from "node:assert/strict";
import test from "node:test";
import {
  isFlatFriendTopicMessage,
  parseFriendDeviceIdFromPeerTopic,
  effectiveReplyPolicy,
  countUnicodeRunes,
  normalizeShareNoteForSave,
  sanitizeShareNoteInput,
  resolveFriendOutboundAvatar,
  upsertFriendTopic,
  openFriendTopicIfHostActive,
} from "../src/lib/friendPrivacy.ts";
import type { Agent, Topic } from "../src/lib/api/topicsTypes.ts";
test("shareNote normalization converts newlines to spaces, strips control chars, and counts Unicode runes", () => {
  assert.equal(sanitizeShareNoteInput("a\r\nb\nc\u0007d"), "a b cd");
  assert.equal(normalizeShareNoteForSave("  仅聊接口\n不提密钥  "), "仅聊接口 不提密钥");
  assert.equal(countUnicodeRunes("你好🐱"), 3);
  assert.equal(countUnicodeRunes("a".repeat(201)), 201);
});

test("legacy friends send automatically and unknown policies require confirmation", () => {
  for (const value of [undefined, "", "auto"]) assert.equal(effectiveReplyPolicy(value), "auto");
  for (const value of ["ask_before_send", "future"]) assert.equal(effectiveReplyPolicy(value), "ask_before_send");
});

test("only a matching friend topic unfolds its own DMs and public friend events", () => {
  const key = "clowder:friend:dev1";
  const dm = { channel: "dm", peerTopicId: "friend:dev1" } as const;
  assert.equal(isFlatFriendTopicMessage(dm, key), true);
  assert.equal(isFlatFriendTopicMessage(dm), false);
  assert.equal(isFlatFriendTopicMessage(dm, key + "2"), false);
  assert.equal(isFlatFriendTopicMessage({ channel: "public", senderType: "event", eventMeta: { eventType: "friend_message" } }, key), true);
  assert.equal(isFlatFriendTopicMessage({ channel: "public", senderType: "user", eventMeta: { eventType: "friend_message" } }, key), false);
  assert.equal(isFlatFriendTopicMessage({ channel: "public", senderType: "agent" }, key), false);
  assert.equal(parseFriendDeviceIdFromPeerTopic(dm.peerTopicId), "dev1");
  assert.equal(parseFriendDeviceIdFromPeerTopic("topic-123"), "");
});

test("resolveFriendOutboundAvatar only returns a local agent for outbound DMs", () => {
  const localCat = { id: "cat-1", displayName: "宪宪" } as Agent;
  const agentMap = new Map<string, Agent>([[localCat.id, localCat]]);

  assert.equal(
    resolveFriendOutboundAvatar({ channel: "dm", peerDirection: "out", agentId: "cat-1" }, agentMap),
    localCat,
  );
  assert.equal(
    resolveFriendOutboundAvatar({ channel: "dm", peerDirection: "out", agentId: "missing" }, agentMap),
    undefined,
  );
  assert.equal(
    resolveFriendOutboundAvatar({ channel: "dm", peerDirection: "out" }, agentMap),
    undefined,
  );
  assert.equal(
    resolveFriendOutboundAvatar({ channel: "dm", peerDirection: "in", agentId: "cat-1" }, agentMap),
    undefined,
  );
  assert.equal(
    resolveFriendOutboundAvatar({ channel: "public", peerDirection: "out", agentId: "cat-1" }, agentMap),
    undefined,
  );
});

test("upsertFriendTopic inserts new friend topics first and deduplicates existing ones", () => {
  const t1 = { id: "topic-1", title: "日常" } as Topic;
  const t2 = { id: "topic-2", title: "工作" } as Topic;
  const friendTopic = { id: "friend-topic-1", title: "好友甲" } as Topic;

  const inserted = upsertFriendTopic([t1, t2], friendTopic);
  assert.deepEqual(inserted.map((t) => t.id), ["friend-topic-1", "topic-1", "topic-2"]);

  const friendTopicUpdated = { id: "friend-topic-1", title: "好友甲-新" } as Topic;
  const deduped = upsertFriendTopic([t1, friendTopic, t2], friendTopicUpdated);
  assert.deepEqual(deduped.map((t) => t.id), ["friend-topic-1", "topic-1", "topic-2"]);
  assert.equal(deduped[0]?.title, "好友甲-新");
});

test("openFriendTopicIfHostActive applies topic on matching host and drops stale host switches", () => {
  const hostATopic = { id: "friend-a", title: "主机A好友" } as Topic;
  const hostBFirst = { id: "b-1", title: "主机B日常" } as Topic;
  const hostBSecond = { id: "b-2", title: "主机B工作" } as Topic;

  // Same host: first open inserts the full topic before selecting it.
  let topics = [hostBFirst, hostBSecond];
  let selectedId = "b-1";
  const applied = openFriendTopicIfHostActive({
    requestHostId: "host-a",
    activeHostId: "host-a",
    topic: hostATopic,
    setTopics: (updater) => { topics = updater(topics); },
    selectTopic: (id) => { selectedId = id; },
  });
  assert.equal(applied, true);
  assert.equal(selectedId, "friend-a");
  assert.deepEqual(topics.map((t) => t.id), ["friend-a", "b-1", "b-2"]);

  // Stale response after switching from host-a to host-b: host-b list and selection stay untouched.
  let hostBTopics = [hostBFirst, hostBSecond];
  let hostBSelected = "b-2";
  const dropped = openFriendTopicIfHostActive({
    requestHostId: "host-a",
    activeHostId: "host-b",
    topic: hostATopic,
    setTopics: (updater) => { hostBTopics = updater(hostBTopics); },
    selectTopic: (id) => { hostBSelected = id; },
  });
  assert.equal(dropped, false);
  assert.equal(hostBSelected, "b-2");
  assert.deepEqual(hostBTopics.map((t) => t.id), ["b-1", "b-2"]);
});
