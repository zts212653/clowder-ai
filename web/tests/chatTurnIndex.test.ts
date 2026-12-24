import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "../src/lib/api.ts";
import {
  buildChatTurnAnchors,
  findActiveTurnIndex,
  resolveRailGutterMode,
  summarizeUserTurn,
  type TurnTimelineItem,
} from "../src/lib/chatTurnIndex.ts";

function makeMsg(overrides: Partial<Message> & { id: string; senderType: Message["senderType"] }): Message {
  return {
    topicId: "t1",
    seq: 1,
    content: "",
    status: "complete",
    createdAt: "2026-12-21T06:00:00Z",
    ...overrides,
  };
}

test("buildChatTurnAnchors indexes public user turns with unique responder agents and heavy markers", () => {
  const items: TurnTimelineItem[] = [
    { kind: "message", message: makeMsg({ id: "u1", senderType: "user", content: "第一轮提问" }) },
    { kind: "message", message: makeMsg({ id: "a1", senderType: "agent", agentId: "banban", content: "简短回复" }) },
    { kind: "dm_group", id: "dm-1", messages: [makeMsg({ id: "dm1", senderType: "agent", channel: "dm", agentId: "yanyan", content: "私聊" })] },
    { kind: "message", message: makeMsg({ id: "u2", senderType: "user", content: "第二轮提问\n带换行" }) },
    { kind: "message", message: makeMsg({ id: "a2", senderType: "agent", agentId: "banban", content: "```ts\nconst x = 1;\n```" }) },
    { kind: "message", message: makeMsg({ id: "a3", senderType: "agent", agentId: "yanyan", content: "复核通过" }) },
    { kind: "message", message: makeMsg({ id: "a4", senderType: "agent", agentId: "banban", content: "再次补充" }) },
    { kind: "message", message: makeMsg({ id: "u3", senderType: "user", content: "", attachments: [{ id: "att1", name: "shot.png", mimeType: "image/png", size: 100, url: "/a" }] }) },
  ];

  const turns = buildChatTurnAnchors(items);
  assert.equal(turns.length, 3);
  assert.deepEqual(turns[0], {
    index: 1,
    messageId: "u1",
    summary: "第一轮提问",
    responderAgentIds: ["banban"],
    isHeavy: false,
  });
  assert.deepEqual(turns[1], {
    index: 2,
    messageId: "u2",
    summary: "第二轮提问 带换行",
    responderAgentIds: ["banban", "yanyan"],
    isHeavy: true,
  });
  assert.equal(turns[2].summary, "[Image]");
  assert.deepEqual(turns[2].responderAgentIds, []);
});

test("summarizeUserTurn handles code fences, truncation, and attachment fallbacks", () => {
  assert.equal(
    summarizeUserTurn({ content: "看这段代码\n```go\nfmt.Println(1)\n```\n有没有问题" }),
    "看这段代码 有没有问题",
  );
  const longText = "一二三四五六七八九十".repeat(10);
  const summarized = summarizeUserTurn({ content: longText });
  assert.ok(summarized.endsWith("…"));
  assert.equal(summarized.length, 73);
  assert.equal(
    summarizeUserTurn({
      content: "",
      attachments: [
        { id: "1", name: "spec.md", mimeType: "text/markdown", size: 12, url: "/1" },
        { id: "2", name: "a.png", mimeType: "image/png", size: 12, url: "/2" },
      ],
    }),
    "[Attachment] spec.md +1",
  );
});

test("resolveRailGutterMode adapts cleanly across normal, compact, and hidden widths", () => {
  assert.equal(resolveRailGutterMode(64, 1280), "normal");
  assert.equal(resolveRailGutterMode(40, 1024), "normal");
  assert.equal(resolveRailGutterMode(24, 1024), "compact");
  assert.equal(resolveRailGutterMode(12, 1024), "hidden");
  assert.equal(resolveRailGutterMode(64, 640), "hidden");
});

test("findActiveTurnIndex handles bottom pin, unmounted prefix window, and binary search probe", () => {
  const tops: Array<number | null> = [null, null, -320, -40, 20, 480, 920];
  const getTop = (i: number) => tops[i] ?? null;

  assert.equal(findActiveTurnIndex(tops.length, getTop, 88, false), 4);
  assert.equal(findActiveTurnIndex(tops.length, getTop, 500, false), 5);
  assert.equal(findActiveTurnIndex(tops.length, getTop, -500, false), 2);
  assert.equal(findActiveTurnIndex(tops.length, getTop, 0, true), 6);
  assert.equal(findActiveTurnIndex(0, getTop, 88, false), -1);
});
