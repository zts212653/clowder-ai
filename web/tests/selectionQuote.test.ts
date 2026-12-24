import assert from "node:assert/strict";
import test from "node:test";
import {
  getTopicDraft,
  insertDraftQuoteBlock,
  registerDraftQuoteInserter,
  resetDraftStoreForTest,
  updateTopicDraft,
} from "../src/lib/draftStore.ts";
import {
  appendQuoteBlockToDraftText,
  computeQuotePopoverPosition,
  formatCodeSelectionFileRef,
  formatQuoteBlockAppendText,
  formatSelectionQuote,
  normalizeSelectedQuoteText,
  resolveChatMessageSenderLabel,
  resolveCodeLineRange,
} from "../src/lib/selectionQuote.ts";

test("normalizeSelectedQuoteText trims outer blank lines and preserves internal structure", () => {
  assert.equal(normalizeSelectedQuoteText("   \r\n\t \n  "), "");
  assert.equal(
    normalizeSelectedQuoteText("\r\n\n  first line  \r\n\r\n  second line\t\n\n"),
    "  first line\n\n  second line",
  );
});

test("formatSelectionQuote formats message, file, work, and plain quotes consistently", () => {
  const msgQuote = formatSelectionQuote("第一行\n\n第二行", {
    kind: "message",
    topicId: "topic-1",
    messageId: "msg-12",
    senderLabel: "斑斑",
    seq: 12,
  });
  assert.equal(
    msgQuote,
    "> [斑斑 #12](clowder://topic/topic-1#msg-12)\n> 第一行\n>\n> 第二行\n\n",
  );

  const escapedSender = formatSelectionQuote("hello", {
    kind: "message",
    topicId: "topic-1",
    messageId: "msg-3",
    senderLabel: "Dev [Bot]",
    seq: 3,
  });
  assert.equal(
    escapedSender,
    "> [Dev \\[Bot\\] #3](clowder://topic/topic-1#msg-3)\n> hello\n\n",
  );

  const fileQuote = formatSelectionQuote("const x = 1;", {
    kind: "file",
    fileRef: "web/src/App.tsx:10-12",
  });
  assert.equal(fileQuote, "> `web/src/App.tsx:10-12`\n> const x = 1;\n\n");

  const workQuoteText = formatSelectionQuote("核心结论", {
    kind: "work",
    workToken: "`work:arch-doc@v2`",
  });
  assert.equal(workQuoteText, "> `work:arch-doc@v2`\n> 核心结论\n\n");

  const plainQuote = formatSelectionQuote("跨消息段落", { kind: "plain" });
  assert.equal(plainQuote, "> 跨消息段落\n\n");

  assert.equal(formatSelectionQuote("   \n  ", { kind: "plain" }), "");
});

test("appendQuoteBlockToDraftText and formatQuoteBlockAppendText maintain clean paragraph spacing", () => {
  const q1 = "> [斑斑 #1](clowder://topic/t#m1)\n> 第一段\n\n";
  const q2 = "> [斑斑 #2](clowder://topic/t#m2)\n> 第二段\n\n";

  assert.equal(appendQuoteBlockToDraftText("", q1), q1);
  assert.equal(appendQuoteBlockToDraftText("先说一句", q1), `先说一句\n\n${q1}`);
  assert.equal(appendQuoteBlockToDraftText("先说一句\n", q1), `先说一句\n\n${q1}`);
  assert.equal(appendQuoteBlockToDraftText(q1, q2), `${q1}${q2}`);
  assert.equal(formatQuoteBlockAppendText("已有内容", q1), `\n\n${q1}`);
});

test("computeQuotePopoverPosition flips below near topbar and clamps within viewport", () => {
  const above = computeQuotePopoverPosition(
    { top: 240, bottom: 264, left: 300, right: 420, width: 120, height: 24 },
    { width: 1200, height: 800 },
  );
  assert.equal(above.placement, "above");
  assert.equal(above.left, 360);
  assert.equal(above.top, 232);

  const below = computeQuotePopoverPosition(
    { top: 52, bottom: 72, left: 20, right: 40, width: 20, height: 20 },
    { width: 400, height: 800 },
  );
  assert.equal(below.placement, "below");
  assert.equal(below.top, 80);
  assert.equal(below.left, 52);

  const rightClamped = computeQuotePopoverPosition(
    { top: 200, bottom: 220, left: 380, right: 398, width: 18, height: 20 },
    { width: 400, height: 800 },
  );
  assert.equal(rightClamped.left, 348);
});

test("resolveChatMessageSenderLabel and code selection line range helpers handle all variants", () => {
  const agentMap = new Map([
    ["ag-1", { displayName: "斑斑", name: "antigravity" }],
  ]);
  assert.equal(resolveChatMessageSenderLabel({ senderType: "user" }, agentMap, "Alex"), "Alex");
  assert.equal(
    resolveChatMessageSenderLabel({ senderType: "agent", agentId: "ag-1" }, agentMap),
    "斑斑",
  );
  assert.equal(
    resolveChatMessageSenderLabel(
      { senderType: "event", eventMeta: { sourceName: "GitHub" } },
      agentMap,
    ),
    "GitHub",
  );
  assert.equal(
    resolveChatMessageSenderLabel(
      { senderType: "schedule", scheduleMeta: { scheduleName: "早报" } },
      agentMap,
    ),
    "早报",
  );

  assert.deepEqual(resolveCodeLineRange(18, 12), { start: 12, end: 18 });
  assert.deepEqual(resolveCodeLineRange(7, null), { start: 7, end: 7 });
  assert.equal(resolveCodeLineRange(null, 0), null);
  assert.equal(formatCodeSelectionFileRef("src/a.ts", { start: 12, end: 18 }), "src/a.ts:12-18");
  assert.equal(formatCodeSelectionFileRef("src/a.ts", { start: 7, end: 7 }), "src/a.ts:7");
  assert.equal(formatCodeSelectionFileRef("src/a.ts", null), "src/a.ts");
});

test("insertDraftQuoteBlock routes through live composer inserter and falls back to draft store", () => {
  resetDraftStoreForTest();
  const q1 = "> [斑斑 #4](clowder://topic/t-9#m-4)\n> 引用内容\n\n";

  // Fallback when no composer is mounted.
  updateTopicDraft("t-9", { text: "草稿开头", attachments: [] });
  assert.equal(insertDraftQuoteBlock("t-9", q1), false);
  assert.equal(getTopicDraft("t-9").text, `草稿开头\n\n${q1}`);

  // Routed synchronously when a live composer registers an inserter.
  const received: string[] = [];
  const unregister = registerDraftQuoteInserter("t-9", (block) => {
    received.push(block);
  });
  assert.equal(insertDraftQuoteBlock("t-9", q1), true);
  assert.deepEqual(received, [q1]);

  unregister();
  assert.equal(insertDraftQuoteBlock("t-9", q1), false);
  resetDraftStoreForTest();
});
