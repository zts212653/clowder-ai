import assert from "node:assert/strict";
import test from "node:test";
import type { Message, Work, WorkCardRef } from "../src/lib/api.ts";
import { collectMessageWorkRefs, collectTimelineWorkRefs, pickRecentWorks } from "../src/lib/works.ts";

function makeWork(overrides: Partial<Work> = {}): Work {
  return {
    id: overrides.id ?? "work-1",
    slug: overrides.slug ?? "work-1",
    title: overrides.title ?? "作品",
    kind: overrides.kind ?? "html",
    latestVersion: overrides.latestVersion ?? 1,
    createdAt: overrides.createdAt ?? "2026-12-15T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-15T00:00:00Z",
    ...overrides,
  };
}

test("pickRecentWorks handles empty, under-limit, and over-limit lists sorted by updatedAt desc", () => {
  assert.deepEqual(pickRecentWorks([]), []);

  const oldest = makeWork({ id: "w1", updatedAt: "2026-12-12T10:00:00Z" });
  const middle = makeWork({ id: "w2", updatedAt: "2026-12-14T10:00:00Z" });
  const newest = makeWork({ id: "w3", updatedAt: "2026-12-15T10:00:00Z" });
  const secondNewest = makeWork({ id: "w4", updatedAt: "2026-12-15T09:00:00Z" });

  const input = [oldest, middle, newest, secondNewest];
  const recent = pickRecentWorks(input, 3);

  assert.deepEqual(
    recent.map((w) => w.id),
    ["w3", "w4", "w2"],
  );
  // Original array order must remain intact.
  assert.deepEqual(
    input.map((w) => w.id),
    ["w1", "w2", "w3", "w4"],
  );
});

test("pickRecentWorks breaks updatedAt ties by createdAt desc and handles invalid timestamps", () => {
  const olderCreated = makeWork({
    id: "tie-old",
    updatedAt: "2026-12-15T08:00:00Z",
    createdAt: "2026-12-10T08:00:00Z",
  });
  const newerCreated = makeWork({
    id: "tie-new",
    updatedAt: "2026-12-15T08:00:00Z",
    createdAt: "2026-12-14T08:00:00Z",
  });
  const badDate = makeWork({
    id: "bad-date",
    updatedAt: "not-a-date",
    createdAt: "",
  });

  assert.deepEqual(
    pickRecentWorks([badDate, olderCreated, newerCreated], 3).map((w) => w.id),
    ["tie-new", "tie-old", "bad-date"],
  );
  assert.deepEqual(pickRecentWorks([newerCreated], 0), []);
});

test("collectMessageWorkRefs prefers workRefs, falls back to workRef, and deduplicates by workId", () => {
  const refV2: WorkCardRef = {
    workId: "wk-1",
    slug: "arch",
    title: "架构全景",
    kind: "html",
    version: 2,
    fileName: "arch.html",
  };
  const refOther: WorkCardRef = {
    workId: "wk-2",
    slug: "notes",
    title: "笔记",
    kind: "doc",
    version: 1,
    fileName: "notes.md",
  };
  const refLegacy: WorkCardRef = {
    ...refV2,
    version: 1,
  };

  assert.deepEqual(collectMessageWorkRefs({ workRefs: [refLegacy, refOther, refV2] }), [refV2, refOther]);
  assert.deepEqual(collectMessageWorkRefs({}), []);
  assert.deepEqual(collectMessageWorkRefs({ workRef: refLegacy }), [refLegacy]);
  assert.deepEqual(
    collectMessageWorkRefs({ workRefs: [refV2, refOther], workRef: refLegacy }),
    [refV2, refOther],
  );
});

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
