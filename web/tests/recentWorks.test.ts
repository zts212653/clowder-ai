import assert from "node:assert/strict";
import test from "node:test";
import type { Message, WorkCardRef } from "../src/lib/api.ts";
import { collectTimelineWorkRefs } from "../src/lib/works.ts";

const doc: WorkCardRef = {
  workId: "wk-report", slug: "report", title: "报告", kind: "doc", version: 1, fileName: "report.docx",
};

function row(id: string, fields: Partial<Message>): Message {
  return {
    id, topicId: "topic", seq: Number(id), senderType: "agent", agentId: "codex",
    content: "", status: "complete", createdAt: "2026-12-18T08:00:00Z", ...fields,
  };
}

test("timeline keeps the newest snapshot under the reply in either publication order", () => {
  const latest = { ...doc, version: 3, note: "修订" };
  const other = { ...doc, workId: "wk-other", fileName: "other.docx" };
  const reply = row("2", { content: "已交稿", workRefs: [doc, other] });
  const system = row("1", { senderType: "system", workRef: latest });
  for (const rows of [[reply, system], [system, reply]]) {
    const { byMessage, redirects } = collectTimelineWorkRefs(rows);
    assert.deepEqual(byMessage, new Map([["2", [latest, other]]]));
    assert.equal(redirects.get(system.id), reply.id);
  }
  assert.deepEqual(reply.workRefs, [doc, other]);
});

test("continuations share a card but private messages and later turns stay separate", () => {
  const latest = { ...doc, version: 2 };
  const { byMessage: cards } = collectTimelineWorkRefs([
    row("1", { workRefs: [doc], content: "第一段" }),
    row("2", { channel: "dm", workRefs: [latest] }),
    row("3", { triggerMessageId: "1", workRefs: [doc], content: "结论" }),
    row("4", { senderType: "user", content: "修改" }),
    row("5", { senderType: "system", workRef: latest }),
    row("6", { senderType: "system", workRef: latest }),
  ]);
  assert.deepEqual([...cards.values()], [[doc], [latest]]);
  assert.deepEqual(cards.get("3"), [doc]);
});

test("only bare system cards redirect, preserving independent system content and actions", () => {
  const { byMessage, redirects } = collectTimelineWorkRefs([
    row("1", { senderType: "system", workRef: doc, content: "已发布" }),
    row("2", { senderType: "system", workRef: doc, approvalId: "a1" }),
    row("3", { workRefs: [doc], content: "交稿" }),
  ]);
  assert.deepEqual([...byMessage], [["3", [doc]]]);
  assert.equal(redirects.size, 0);
});
