import assert from "node:assert/strict";
import test from "node:test";
import { makeTopic } from "./_helpers.ts";
import {
  SOCIAL_THREAD_COLLAPSE_RAIL_BREAKPOINT_PX,
  SOCIAL_THREAD_WIDTH_SPEC,
  appendBringBackDraftText,
  buildSpawnedThreadTitle,
  canMobileBackToTopic,
  collectDerivedPrivateTopics,
  countDerivedPrivateTopicsBySocialId,
  formatSourceMessageSnippet,
  getSocialThreadMaxWidth,
  pushMobileTopicPath,
  resolveActiveThreadTopicId,
  resolveDirectSocialPeerDeviceId,
  resolvePinnedThreadTopic,
  shouldCollapseSocialRailForThread,
} from "../src/lib/socialThreadPane.ts";

test("collectDerivedPrivateTopics filters archived/social topics and sorts working & recent first", () => {
  const socialId = "tp-group-1";
  const topics = [
    makeTopic({ id: socialId, externalKey: "clowder:group:g1", title: "群聊" }),
    makeTopic({
      id: "tp-old",
      sourceTopicId: socialId,
      status: "idle",
      lastActivityAt: "2026-12-30T10:00:00.000Z",
    }),
    makeTopic({
      id: "tp-recent",
      sourceTopicId: socialId,
      status: "idle",
      lastActivityAt: "2026-12-31T10:00:00.000Z",
    }),
    makeTopic({
      id: "tp-working",
      sourceTopicId: socialId,
      status: "working",
      lastActivityAt: "2026-12-29T10:00:00.000Z",
    }),
    makeTopic({
      id: "tp-archived",
      sourceTopicId: socialId,
      archived: true,
    }),
    makeTopic({
      id: "tp-social-child",
      sourceTopicId: socialId,
      externalKey: "clowder:friend:peer-1",
    }),
    makeTopic({
      id: "tp-other",
      sourceTopicId: "tp-group-2",
    }),
  ];

  const derived = collectDerivedPrivateTopics(topics, socialId);
  assert.deepEqual(
    derived.map((t) => t.id),
    ["tp-working", "tp-recent", "tp-old"],
  );
  assert.deepEqual(collectDerivedPrivateTopics(topics, "   "), []);

  const counts = countDerivedPrivateTopicsBySocialId(topics);
  assert.deepEqual(counts.get(socialId), { count: 3, working: true });
  assert.deepEqual(counts.get("tp-group-2"), { count: 1, working: false });
});

test("1v1 direct chats unify friend-thread topics into derived private topics and mobile back stack", () => {
  const directGroup = {
    id: "grp-direct-felix",
    topicId: "tp-1v1-felix",
    name: "好友对话",
    isDirect: true,
    members: [
      { groupId: "grp-direct-felix", deviceId: "dev-me", displayName: "政东", cats: [], online: true, joinedAt: "" },
      { groupId: "grp-direct-felix", deviceId: "dev-felix", displayName: "Felix", cats: [], online: true, joinedAt: "" },
    ],
  };
  const namedGroup = {
    id: "grp-team",
    topicId: "tp-group-team",
    name: "三人讨论组",
    isDirect: false,
    members: [
      ...directGroup.members,
      { groupId: "grp-team", deviceId: "dev-yuki", displayName: "Yuki", cats: [], online: true, joinedAt: "" },
    ],
  };
  const directTopic = makeTopic({ id: "tp-1v1-felix", externalKey: "clowder:group:grp-direct-felix" });
  const p2pTopic = makeTopic({ id: "tp-p2p-felix", externalKey: "clowder:friend:dev-felix" });
  const groupTopic = makeTopic({ id: "tp-group-team", externalKey: "clowder:group:grp-team" });

  assert.equal(resolveDirectSocialPeerDeviceId(directTopic, directGroup, "dev-me"), "dev-felix");
  assert.equal(resolveDirectSocialPeerDeviceId(p2pTopic, null, "dev-me"), "dev-felix");
  assert.equal(resolveDirectSocialPeerDeviceId(groupTopic, namedGroup, "dev-me"), "");
  assert.equal(resolveDirectSocialPeerDeviceId(makeTopic({ id: "tp-work" }), null, "dev-me"), "");

  const felixThread = makeTopic({
    id: "tp-ft-felix",
    title: "内源优选PPT v5审阅",
    externalKey: "clowder:friend-thread:dev-felix:ft_1",
    status: "working",
    lastActivityAt: "2027-01-01T11:00:00.000Z",
  });
  const felixArchivedThread = makeTopic({
    id: "tp-ft-felix-old",
    externalKey: "clowder:friend-thread:dev-felix:ft_old",
    archived: true,
  });
  const yukiThread = makeTopic({
    id: "tp-ft-yuki",
    externalKey: "clowder:friend-thread:dev-yuki:ft_2",
  });
  const forkedSubtopic = makeTopic({
    id: "tp-fork",
    sourceTopicId: "tp-1v1-felix",
    status: "idle",
    lastActivityAt: "2027-01-01T12:00:00.000Z",
  });
  const bothMatched = makeTopic({
    id: "tp-both",
    sourceTopicId: "tp-1v1-felix",
    externalKey: "clowder:friend-thread:dev-felix:ft_both",
    status: "idle",
    lastActivityAt: "2027-01-01T11:30:00.000Z",
  });

  const unified = collectDerivedPrivateTopics(
    [directTopic, felixThread, felixArchivedThread, yukiThread, forkedSubtopic, bothMatched],
    directTopic.id,
    "dev-felix",
  );
  assert.deepEqual(
    unified.map((t) => t.id),
    ["tp-ft-felix", "tp-fork", "tp-both"],
  );
  // Multi-person groups without directFriendDeviceId do not pull in friend-thread topics.
  assert.deepEqual(
    collectDerivedPrivateTopics([groupTopic, felixThread, yukiThread], groupTopic.id, ""),
    [],
  );

  // Mobile back-stack permits bidirectional return between 1v1 chat and its peer's friend-threads.
  assert.equal(canMobileBackToTopic(directTopic, felixThread, [directGroup], "dev-me"), true);
  assert.equal(canMobileBackToTopic(felixThread, directTopic, [directGroup], "dev-me"), true);
  assert.equal(canMobileBackToTopic(p2pTopic, felixThread, [], "dev-me"), true);
  assert.equal(canMobileBackToTopic(directTopic, yukiThread, [directGroup], "dev-me"), false);
  assert.equal(canMobileBackToTopic(directTopic, felixArchivedThread, [directGroup], "dev-me"), false);
  assert.equal(canMobileBackToTopic(forkedSubtopic, directTopic, [directGroup], "dev-me"), true);

  // Mobile path stack preserves return stack from current topic without creating ping-pong loops.
  assert.deepEqual(pushMobileTopicPath(["tp-ft-felix"], "tp-1v1-felix", "tp-ft-felix"), ["tp-ft-felix", "tp-1v1-felix"]);
  assert.deepEqual(pushMobileTopicPath(["tp-ft-felix", "tp-1v1-felix"], "tp-ft-felix", "tp-1v1-felix"), ["tp-ft-felix"]);
  assert.deepEqual(pushMobileTopicPath(["tp-other"], "tp-1v1-felix", "tp-ft-felix"), ["tp-1v1-felix"]);
  assert.deepEqual(pushMobileTopicPath(["tp-ft-felix"], "tp-1v1-felix"), ["tp-1v1-felix"]);
});

test("resolveActiveThreadTopicId prefers valid remembered topic and falls back to first derived", () => {
  const derived = [
    makeTopic({ id: "tp-a", sourceTopicId: "g1" }),
    makeTopic({ id: "tp-b", sourceTopicId: "g1" }),
  ];
  const externalWork = makeTopic({ id: "tp-ext", sourceTopicId: "other" });
  const archived = makeTopic({ id: "tp-arch", archived: true });
  const social = makeTopic({ id: "tp-soc", externalKey: "clowder:friend:p1" });
  const all = [...derived, externalWork, archived, social];

  assert.equal(resolveActiveThreadTopicId({ derivedTopics: derived, rememberedId: "tp-b", allTopics: all }), "tp-b");
  assert.equal(resolveActiveThreadTopicId({ derivedTopics: derived, rememberedId: "tp-ext", allTopics: all }), "tp-ext");
  assert.equal(resolveActiveThreadTopicId({ derivedTopics: derived, rememberedId: "tp-arch", allTopics: all }), "tp-a");
  assert.equal(resolveActiveThreadTopicId({ derivedTopics: derived, rememberedId: "tp-soc", allTopics: all }), "tp-a");
  assert.equal(resolveActiveThreadTopicId({ derivedTopics: [], rememberedId: null, allTopics: all }), null);
});

test("resolvePinnedThreadTopic keeps open detail pinned when sibling becomes working and never silently jumps on disappearance", () => {
  const socialId = "tp-group-1";
  const topicA = makeTopic({
    id: "tp-a",
    sourceTopicId: socialId,
    status: "idle",
    lastActivityAt: "2026-12-31T10:00:00.000Z",
  });
  const topicBWorking = makeTopic({
    id: "tp-b",
    sourceTopicId: socialId,
    status: "working",
    lastActivityAt: "2026-12-31T09:00:00.000Z",
  });
  // B sorts ahead of A because it is working.
  const derived = collectDerivedPrivateTopics([topicA, topicBWorking], socialId);
  assert.deepEqual(
    derived.map((t) => t.id),
    ["tp-b", "tp-a"],
  );
  // Pinned A must stay on A despite B sorting first.
  assert.equal(
    resolvePinnedThreadTopic({ pinnedId: "tp-a", derivedTopics: derived, allTopics: derived })?.id,
    "tp-a",
  );
  // If pinned A is archived/deleted, return null (list fallback) rather than silently jumping to B.
  assert.equal(
    resolvePinnedThreadTopic({ pinnedId: "tp-a", derivedTopics: [topicBWorking], allTopics: [topicBWorking] }),
    null,
  );
  // Unpinned state never silently grabs derivedTopics[0].
  assert.equal(
    resolvePinnedThreadTopic({ pinnedId: null, derivedTopics: derived, allTopics: derived }),
    null,
  );
});

test("narrow viewport rail collapse and width clamping respect bounds", () => {
  assert.equal(shouldCollapseSocialRailForThread(1280, true, false), false);
  assert.equal(shouldCollapseSocialRailForThread(SOCIAL_THREAD_COLLAPSE_RAIL_BREAKPOINT_PX, true, false), true);
  assert.equal(shouldCollapseSocialRailForThread(960, true, true), false);
  assert.equal(shouldCollapseSocialRailForThread(960, false, false), false);

  assert.ok(getSocialThreadMaxWidth(1440, true) <= SOCIAL_THREAD_WIDTH_SPEC.maxWidth);
  assert.ok(getSocialThreadMaxWidth(1440, false) >= getSocialThreadMaxWidth(1440, true));
  assert.equal(getSocialThreadMaxWidth(500, true), SOCIAL_THREAD_WIDTH_SPEC.minWidth);
  assert.equal(getSocialThreadMaxWidth(0, true), SOCIAL_THREAD_WIDTH_SPEC.maxWidth);
});

test("title, source snippet, and bring-back draft formatting handle edge inputs", () => {
  assert.equal(buildSpawnedThreadTitle("```go\nfmt.Println()\n```\n排查 worktree 慢请求", "默认"), "排查 worktree 慢请求");
  assert.equal(buildSpawnedThreadTitle("   ", "私有工作话题"), "私有工作话题");

  assert.equal(formatSourceMessageSnippet({ content: "  hello\n\nworld  " }, 20), "hello world");
  assert.equal(formatSourceMessageSnippet({ content: "a".repeat(50) }, 10), "aaaaaaaaaa…");
  assert.equal(
    formatSourceMessageSnippet({
      content: "",
      attachments: [{ id: "a1", name: "trace.log", size: 10, mimeType: "text/plain", url: "" }],
    }),
    "[trace.log]",
  );
  assert.equal(formatSourceMessageSnippet(null), "");

  assert.equal(appendBringBackDraftText("", "  查完了  "), "查完了");
  assert.equal(appendBringBackDraftText("先说结论：", "查完了"), "先说结论：\n\n查完了");
  assert.equal(appendBringBackDraftText("原草稿", "   "), "原草稿");
});
