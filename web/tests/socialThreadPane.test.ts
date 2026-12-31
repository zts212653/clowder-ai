import assert from "node:assert/strict";
import test from "node:test";
import { makeTopic } from "./_helpers.ts";
import {
  SOCIAL_THREAD_COLLAPSE_RAIL_BREAKPOINT_PX,
  SOCIAL_THREAD_WIDTH_SPEC,
  appendBringBackDraftText,
  buildSpawnedThreadTitle,
  collectDerivedPrivateTopics,
  countDerivedPrivateTopicsBySocialId,
  formatSourceMessageSnippet,
  getSocialThreadMaxWidth,
  resolveActiveThreadTopicId,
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
