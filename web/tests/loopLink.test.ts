import test from "node:test";
import assert from "node:assert/strict";
import {
  buildLoopDeepLink,
  buildLoopMarkdownLink,
  extractPastedLoopLinks,
  parseLoopDeepLink,
} from "../src/lib/loopLink.ts";
import {
  appendInlineTokensToDraftText,
  buildMentionAliasTable,
  findInlineTokensInText,
  tokenizeComposerHighlights,
} from "../src/lib/composerHighlight.ts";
import { classifyMarkdownHref, markdownUrlTransform } from "../src/lib/fileRef.ts";

test("loopLink builds, escapes, and parses bare and markdown follow-up deep links", () => {
  const id = "loop_9f2a4c1b";
  const url = buildLoopDeepLink(id);
  assert.equal(url, `clowder://loop/${id}`);

  const md = buildLoopMarkdownLink(id, "爷爷 [复查] 进展");
  assert.equal(md, `[爷爷 \\[复查\\] 进展](clowder://loop/${id})`);

  assert.deepEqual(parseLoopDeepLink(url), { loopId: id, raw: url });
  assert.deepEqual(parseLoopDeepLink(md), {
    loopId: id,
    raw: url,
    label: "爷爷 [复查] 进展",
  });
  assert.equal(parseLoopDeepLink("clowder://topic/abc"), null);
  assert.equal(parseLoopDeepLink("javascript:alert(1)"), null);
});

test("extractPastedLoopLinks preserves embedded labels and leaves mixed prose alone", () => {
  assert.deepEqual(
    extractPastedLoopLinks("  clowder://loop/loop_1  "),
    ["clowder://loop/loop_1"],
  );
  assert.deepEqual(
    extractPastedLoopLinks("[爷爷就医评估进展](clowder://loop/loop_2)"),
    ["[爷爷就医评估进展](clowder://loop/loop_2)"],
  );
  assert.deepEqual(
    extractPastedLoopLinks("clowder://loop/loop_1\n[第二条](clowder://loop/loop_2)"),
    ["clowder://loop/loop_1", "[第二条](clowder://loop/loop_2)"],
  );
  assert.equal(
    extractPastedLoopLinks("聊聊 clowder://loop/loop_1 的最新进展"),
    null,
  );
});

test("tokenizeComposerHighlights folds loop deep links into atomic pills with live/fallback titles", () => {
  const loopTitles = new Map<string, string>([
    ["loop_live", "爷爷股骨头坏死就医评估进展"],
  ]);
  const text =
    "先看 [旧标题](clowder://loop/loop_live) 再看 [已删除的挂念](clowder://loop/loop_deleted) 及 clowder://loop/loop_abcdef123456 忽略 `clowder://loop/loop_code`";
  const segs = tokenizeComposerHighlights(text, [], [], undefined, [], undefined, loopTitles);
  const loopChips = segs.filter((s) => s.kind === "loop");

  assert.equal(loopChips.length, 3);
  assert.equal(loopChips[0].isChip, true);
  assert.equal(loopChips[0].loopRef?.loopId, "loop_live");
  assert.equal(loopChips[0].loopLabel, "爷爷股骨头坏死就医评估进展");
  assert.equal(loopChips[1].loopRef?.loopId, "loop_deleted");
  assert.equal(loopChips[1].loopLabel, "已删除的挂念");
  assert.equal(loopChips[2].loopRef?.loopId, "loop_abcdef123456");
  assert.equal(loopChips[2].loopLabel, "挂念 loop_abc");

  // Inserted via "现在聊" (with trailing space and caret right after the token or space) folds immediately.
  const token = buildLoopMarkdownLink("loop_live", "爷爷股骨头坏死就医评估进展");
  const inserted = appendInlineTokensToDraftText("", [token]);
  assert.equal(inserted, `${token} `);
  const atBoundary = tokenizeComposerHighlights(
    token,
    [],
    [],
    token.length,
    [],
    undefined,
    loopTitles,
  );
  assert.equal(atBoundary.length, 1);
  assert.equal(atBoundary[0].kind, "loop");
  assert.equal(atBoundary[0].isChip, true);
});

test("findInlineTokensInText, markdownUrlTransform, and classifyMarkdownHref handle clowder://loop links safely", () => {
  const aliases = buildMentionAliasTable([], []);
  const inline = findInlineTokensInText("刚拍完片子 clowder://loop/loop_42. 一起看看", aliases);
  assert.equal(inline.length, 1);
  assert.equal(inline[0].kind, "loop");
  assert.equal(inline[0].loopRef?.loopId, "loop_42");

  assert.equal(markdownUrlTransform("clowder://loop/loop_42"), "clowder://loop/loop_42");
  assert.equal(markdownUrlTransform("clowder://evil/abc"), "");
  assert.deepEqual(classifyMarkdownHref("clowder://loop/loop_42"), {
    kind: "loop",
    loopId: "loop_42",
  });
});
