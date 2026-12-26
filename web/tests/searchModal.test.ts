import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { MessageSearchHit, SearchResult, Topic, WorkSearchHit } from "../src/lib/api/topicsTypes.ts";
import {
  buildSearchDisplayItems,
  buildSearchScopeKey,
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

test("buildSearchDisplayItems separates global grouped mode, drill mode, and archived browse", () => {
  const result: SearchResult = {
    query: "表情包",
    topics: [
      {
        topicId: "t1",
        title: "作品库图集实施",
        matchedOldTitle: "猫咖Q版动态表情包制作",
        status: "idle",
        updatedAt: "2026-12-26T10:00:00Z",
      },
    ],
    messages: [makeMsg("m1", 1)],
    works: [makeWork("w1")],
    hasMoreMessages: true,
  };
  const global = buildSearchDisplayItems("表情包", false, [], result, false);
  assert.equal(global.displayTopics.length, 1);
  assert.equal(global.messages.length, 1);
  assert.equal(global.works.length, 1);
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
  assert.equal(browsed.messages.length, 0);
  assert.equal(browsed.works.length, 0);
});

test("resolveSearchKeyAction protects IME, hit-chip Enter, and drill-down Esc", () => {
  assert.equal(
    resolveSearchKeyAction({
      key: "Enter",
      composing: true,
      hasItems: true,
      inDrillMode: false,
      targetIsInteractive: false,
    }),
    "ignore",
  );
  assert.equal(
    resolveSearchKeyAction({
      key: "Enter",
      composing: false,
      hasItems: true,
      inDrillMode: false,
      targetIsInteractive: true,
    }),
    "ignore",
  );
  assert.equal(
    resolveSearchKeyAction({
      key: "Enter",
      composing: false,
      hasItems: true,
      inDrillMode: false,
      targetIsInteractive: false,
    }),
    "open",
  );
  assert.equal(
    resolveSearchKeyAction({
      key: "Escape",
      composing: false,
      hasItems: true,
      inDrillMode: true,
      targetIsInteractive: false,
    }),
    "drill_back",
  );
  assert.equal(
    resolveSearchKeyAction({
      key: "Escape",
      composing: false,
      hasItems: true,
      inDrillMode: false,
      targetIsInteractive: false,
    }),
    "close",
  );
  assert.equal(
    resolveSearchKeyAction({
      key: "ArrowDown",
      composing: false,
      hasItems: true,
      inDrillMode: false,
      targetIsInteractive: false,
    }),
    "next",
  );
  assert.equal(
    resolveSearchKeyAction({
      key: "ArrowUp",
      composing: false,
      hasItems: true,
      inDrillMode: false,
      targetIsInteractive: false,
    }),
    "prev",
  );
});

test("search entrypoints enforce ref-only sidebar query and IME shortcut protection", () => {
  const modalsSrc = readFileSync(new URL("../src/hooks/useAppModals.ts", import.meta.url), "utf8");
  assert.doesNotMatch(modalsSrc, /useState\s*<[^>]*>?\([^)]*sidebarQuery|setSidebarQuery\]\s*=\s*useState/);
  assert.match(modalsSrc, /sidebarQueryRef\s*=\s*useRef/);
  assert.doesNotMatch(modalsSrc, /setSearchOpen\(\(prev\)/);

  const winSrc = readFileSync(
    new URL("../src/hooks/useDesktopWindowAndBadges.ts", import.meta.url),
    "utf8",
  );
  assert.match(winSrc, /if\s*\(isImeComposing\(e\)\)\s*return;/);

  const chipSrc = readFileSync(
    new URL("../src/components/sidebar/SidebarFilterChips.tsx", import.meta.url),
    "utf8",
  );
  assert.match(chipSrc, /onClick=\{\(\)\s*=>\s*onOpenSearch\(query\.trim\(\)\)\}/);

  const partsSrc = readFileSync(new URL("../src/components/SidebarParts.tsx", import.meta.url), "utf8");
  assert.match(partsSrc, /在全部对话与作品中搜索/);
});
