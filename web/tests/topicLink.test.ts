import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTopicDeepLink,
  buildTopicMarkdownLink,
  extractPastedTopicLinks,
  extractReferencedTopicIdsFromText,
  parseTopicDeepLink,
} from "../src/lib/topicLink.ts";
import {
  buildMentionAliasTable,
  findInlineTokensInText,
  tokenizeComposerHighlights,
} from "../src/lib/composerHighlight.ts";
import { classifyMarkdownHref, markdownUrlTransform } from "../src/lib/fileRef.ts";

test("topicLink builds, escapes, and parses bare and markdown topic deep links", () => {
  const id = "6e9fb25a-763a-4927-a095-8da4a7f2d72d";
  const url = buildTopicDeepLink(id);
  assert.equal(url, `clowder://topic/${id}`);

  const md = buildTopicMarkdownLink(id, "内置 [长期记忆] MCP");
  assert.equal(md, `[内置 \\[长期记忆\\] MCP](clowder://topic/${id})`);

  assert.deepEqual(parseTopicDeepLink(url), { topicId: id, raw: url });
  assert.deepEqual(parseTopicDeepLink(md), {
    topicId: id,
    raw: url,
    label: "内置 [长期记忆] MCP",
  });
  assert.equal(parseTopicDeepLink("clowder://other/abc"), null);
  assert.equal(parseTopicDeepLink("javascript:alert(1)"), null);
});

test("extractPastedTopicLinks recognizes standalone bare/markdown links and leaves mixed prose alone", () => {
  assert.deepEqual(
    extractPastedTopicLinks("  clowder://topic/topic-a  "),
    ["clowder://topic/topic-a"],
  );
  assert.deepEqual(
    extractPastedTopicLinks("[内置长期记忆 MCP](clowder://topic/topic-mem)"),
    ["clowder://topic/topic-mem"],
  );
  assert.deepEqual(
    extractPastedTopicLinks("clowder://topic/t-1\n[第二个](clowder://topic/t-2)"),
    ["clowder://topic/t-1", "clowder://topic/t-2"],
  );
  assert.equal(
    extractPastedTopicLinks("请看 clowder://topic/t-1 的方案"),
    null,
  );
});

test("tokenizeComposerHighlights folds topic deep links with live title resolution and ignores code spans", () => {
  const titles = new Map<string, string>([
    ["t-mem", "内置长期记忆 MCP"],
  ]);
  const text =
    "对照 clowder://topic/t-mem 和 [旧标题](clowder://topic/t-old) 及 clowder://topic/abcdef123456 忽略 `clowder://topic/t-code`";
  const segs = tokenizeComposerHighlights(text, [], [], undefined, [], titles);
  const topicChips = segs.filter((s) => s.kind === "topic");

  assert.equal(topicChips.length, 3);
  assert.equal(topicChips[0].topicRef?.topicId, "t-mem");
  assert.equal(topicChips[0].topicLabel, "内置长期记忆 MCP");
  assert.equal(topicChips[1].topicRef?.topicId, "t-old");
  assert.equal(topicChips[1].topicLabel, "旧标题");
  assert.equal(topicChips[2].topicRef?.topicId, "abcdef123456");
  assert.equal(topicChips[2].topicLabel, "话题 abcdef12");

  // Caret sitting right at the end of a pasted topic link still folds immediately.
  const single = "clowder://topic/t-mem";
  const atBoundary = tokenizeComposerHighlights(single, [], [], single.length, [], titles);
  assert.equal(atBoundary.length, 1);
  assert.equal(atBoundary[0].kind, "topic");
  assert.equal(atBoundary[0].isChip, true);

  assert.deepEqual(extractReferencedTopicIdsFromText(text), [
    "t-mem",
    "t-old",
    "abcdef123456",
    "t-code",
  ]);
});

test("findInlineTokensInText, markdownUrlTransform, and classifyMarkdownHref handle clowder://topic links safely", () => {
  const aliases = buildMentionAliasTable([], []);
  const inline = findInlineTokensInText("请先看 clowder://topic/topic-42. 再看 #critique", aliases);
  assert.equal(inline.length, 2);
  assert.equal(inline[0].kind, "topic");
  assert.equal(inline[0].topicRef?.topicId, "topic-42");
  assert.equal(inline[1].kind, "mode");

  assert.equal(markdownUrlTransform("clowder://topic/abc-123"), "clowder://topic/abc-123");
  assert.equal(markdownUrlTransform("clowder://topic/abc-123#msg-9"), "clowder://topic/abc-123#msg-9");
  assert.equal(markdownUrlTransform("clowder://evil/abc"), "");
  assert.deepEqual(classifyMarkdownHref("clowder://topic/abc-123"), {
    kind: "topic",
    topicId: "abc-123",
  });
  assert.deepEqual(classifyMarkdownHref("clowder://topic/abc-123#msg-9"), {
    kind: "topic",
    topicId: "abc-123",
    messageId: "msg-9",
  });
});

test("topicLink supports optional #messageId anchors for quote jump-back", () => {
  const tid = "topic-quote-1";
  const mid = "msg-42";
  const url = buildTopicDeepLink(tid, mid);
  assert.equal(url, `clowder://topic/${tid}#${mid}`);

  const md = buildTopicMarkdownLink(tid, "斑斑 #42", mid);
  assert.equal(md, `[斑斑 #42](clowder://topic/${tid}#${mid})`);

  assert.deepEqual(parseTopicDeepLink(url), { topicId: tid, messageId: mid, raw: url });
  assert.deepEqual(parseTopicDeepLink(md), {
    topicId: tid,
    messageId: mid,
    raw: url,
    label: "斑斑 #42",
  });

  // Pasted markdown message quote links preserve their sender/seq label.
  assert.deepEqual(extractPastedTopicLinks(md), [md]);

  // Composer keeps the sender/seq label on message anchors instead of overriding with topic title.
  const titles = new Map<string, string>([[tid, "需求讨论话题"]]);
  const segs = tokenizeComposerHighlights(`> ${md}\n> 正文`, [], [], undefined, [], titles);
  const chip = segs.find((s) => s.kind === "topic");
  assert.ok(chip);
  assert.equal(chip.topicRef?.topicId, tid);
  assert.equal(chip.topicRef?.messageId, mid);
  assert.equal(chip.topicLabel, "斑斑 #42");

  // Bare message anchor falls back cleanly using topic title.
  const bareSegs = tokenizeComposerHighlights(url, [], [], undefined, [], titles);
  assert.equal(bareSegs[0].topicRef?.messageId, mid);
  assert.equal(bareSegs[0].topicLabel, "需求讨论话题 · 原消息");

  assert.deepEqual(extractReferencedTopicIdsFromText(`> ${md}\n> 正文`), [tid]);
});
