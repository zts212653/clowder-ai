import assert from "node:assert/strict";
import test from "node:test";
import type { MessageSearchHit, SearchResult, Topic, WorkSearchHit } from "../src/lib/api/topicsTypes.ts";
import {
  buildSearchDisplayItems,
  buildSearchScopeKey,
  formatDrillCountLabel,
  mergePaginatedMessages,
  resolveSearchKeyAction,
} from "../src/lib/searchModal.ts";

function makeMsg(id: string, seq: number, topicId = "t1"): MessageSearchHit {
  return {
    topicId,
    topicTitle: "话题",
    messageId: id,
    seq,
    senderType: "user",
    snippet: `命中 ${id}`,
    createdAt: "2026-12-26T10:00:00Z",
  };
}

function makeWork(id: string): WorkSearchHit {
  return {
    workId: id,
    slug: `slug-${id}`,
    title: `作品 ${id}`,
    kind: "html",
    version: 2,
    topicId: "t1",
    topicTitle: "话题",
    projectName: "clowder-ai",
    updatedAt: "2026-12-26T10:00:00Z",
  };
}

test("buildSearchScopeKey isolates query, project, archived, and drill changes", () => {
  const base = buildSearchScopeKey("表情包", "", false, "");
  assert.equal(base, buildSearchScopeKey(" 表情包 ", "", false, ""));
  assert.notEqual(base, buildSearchScopeKey("表情包", "p1", false, ""));
  assert.notEqual(base, buildSearchScopeKey("表情包", "", true, ""));
  assert.notEqual(base, buildSearchScopeKey("表情包", "", false, "t1"));
  assert.notEqual(buildSearchScopeKey("", "p1", true, ""), buildSearchScopeKey("", "p2", true, ""));
});

test("mergePaginatedMessages appends 100+ hits without duplicates and keeps order", () => {
  const page1 = Array.from({ length: 50 }, (_, i) => makeMsg(`m-${i + 1}`, i + 1));
  const page2 = [
    makeMsg("m-50", 50),
    ...Array.from({ length: 50 }, (_, i) => makeMsg(`m-${i + 51}`, i + 51)),
  ];
  const page3 = Array.from({ length: 5 }, (_, i) => makeMsg(`m-${i + 101}`, i + 101));

  const merged = mergePaginatedMessages(mergePaginatedMessages(page1, page2), page3);
  assert.equal(merged.length, 105);
  assert.equal(merged[0].messageId, "m-1");
  assert.equal(merged[49].messageId, "m-50");
  assert.equal(merged[50].messageId, "m-51");
  assert.equal(merged[104].messageId, "m-105");
});

test("formatDrillCountLabel invalidates stale hitCount when query changes", () => {
  const drill = { id: "t1", title: "作品库", hitCount: 105, hitCountQuery: "表情包" };
  assert.equal(formatDrillCountLabel(drill, "表情包", 50, true), "50/105");
  assert.equal(formatDrillCountLabel(drill, "表情包", 105, false), "105");
  assert.equal(formatDrillCountLabel(drill, "无穷模式", 2, false), "2");
  assert.equal(formatDrillCountLabel(drill, "无穷模式", 50, true), "50+");
});

test("buildSearchDisplayItems separates global grouped, drill, and scoped archived browse", () => {
  const result: SearchResult = {
    query: "表情包",
    topics: [
      {
        topicId: "t1",
        title: "作品库图集实施",
        matchedOldTitle: "猫咖Q版动态表情包制作",
        status: "needs_reply",
        updatedAt: "2026-12-26T10:00:00Z",
      },
    ],
    messages: [makeMsg("m1", 1)],
    works: [makeWork("w1")],
    hasMoreMessages: true,
  };
  const global = buildSearchDisplayItems("表情包", false, [], result, false);
  assert.deepEqual(
    global.items.map((x) => x.kind),
    ["topic", "message", "work"],
  );

  const drilled = buildSearchDisplayItems("表情包", false, [], result, true);
  assert.equal(drilled.displayTopics.length, 0);
  assert.equal(drilled.works.length, 0);
  assert.equal(drilled.messages.length, 1);

  const archivedList = [
    {
      id: "arch-1",
      title: "归档会话",
      status: "idle",
      archived: true,
      archivedAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-19T00:00:00Z",
      projects: [],
    },
  ] as unknown as Topic[];
  const browsed = buildSearchDisplayItems("", true, archivedList, result, false);
  assert.equal(browsed.displayTopics.length, 1);
  assert.equal(browsed.displayTopics[0].topicId, "arch-1");

  const clearedOnScopeSwitch = buildSearchDisplayItems("", true, [], { query: "", topics: [], messages: [] }, false);
  assert.equal(clearedOnScopeSwitch.items.length, 0);

  const recentPool = [
    { id: "r-old", title: "旧话题", status: "idle", archived: false, updatedAt: "2026-12-20T00:00:00Z", projects: [{ id: "p1", name: "P1" }] },
    { id: "r-arch", title: "已归档", status: "idle", archived: true, updatedAt: "2026-12-28T00:00:00Z", projects: [{ id: "p1", name: "P1" }] },
    { id: "r-new", title: "最新话题", status: "working", archived: false, updatedAt: "2026-12-27T10:00:00Z", projects: [{ id: "p2", name: "P2" }] },
  ] as unknown as Topic[];
  const recentAll = buildSearchDisplayItems("", false, [], { query: "", topics: [], messages: [] }, false, recentPool);
  assert.deepEqual(
    recentAll.displayTopics.map((t) => t.topicId),
    ["r-new", "r-old"],
  );
  const recentScoped = buildSearchDisplayItems("", false, [], { query: "", topics: [], messages: [] }, false, recentPool, "p1");
  assert.deepEqual(
    recentScoped.displayTopics.map((t) => t.topicId),
    ["r-old"],
  );
});

test("resolveSearchKeyAction protects IME, interactive Enter, and drill-down Esc/Backspace", () => {
  assert.equal(
    resolveSearchKeyAction({ key: "Enter", composing: true, hasItems: true, inDrillMode: false, targetIsInteractive: false }),
    "ignore",
  );
  assert.equal(
    resolveSearchKeyAction({ key: "Enter", composing: false, hasItems: true, inDrillMode: false, targetIsInteractive: true }),
    "ignore",
  );
  assert.equal(
    resolveSearchKeyAction({ key: "Enter", composing: false, hasItems: true, inDrillMode: false, targetIsInteractive: false }),
    "open",
  );
  assert.equal(
    resolveSearchKeyAction({ key: "Escape", composing: false, hasItems: true, inDrillMode: true, targetIsInteractive: false }),
    "drill_back",
  );
  assert.equal(
    resolveSearchKeyAction({
      key: "Backspace",
      composing: false,
      hasItems: true,
      inDrillMode: true,
      targetIsInteractive: false,
      queryEmpty: true,
      targetIsInput: true,
    }),
    "drill_back",
  );
  assert.equal(
    resolveSearchKeyAction({
      key: "Backspace",
      composing: false,
      hasItems: true,
      inDrillMode: true,
      targetIsInteractive: false,
      queryEmpty: false,
      targetIsInput: true,
    }),
    "ignore",
  );
  assert.equal(
    resolveSearchKeyAction({ key: "Escape", composing: false, hasItems: true, inDrillMode: false, targetIsInteractive: false }),
    "close",
  );
  assert.equal(
    resolveSearchKeyAction({ key: "ArrowDown", composing: false, hasItems: true, inDrillMode: false, targetIsInteractive: true }),
    "next",
  );
  assert.equal(
    resolveSearchKeyAction({ key: "ArrowUp", composing: false, hasItems: true, inDrillMode: false, targetIsInteractive: true }),
    "prev",
  );
});
