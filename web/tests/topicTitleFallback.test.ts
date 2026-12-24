import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { Project, Topic } from "../src/lib/api.ts";
import { setActiveLocale } from "../src/lib/i18n.ts";
import { getTopicDisplayTitle } from "../src/lib/topicTitle.ts";
import type { SidebarRowContext } from "../src/components/sidebar/SidebarTopicRows.tsx";

function makeTopic(overrides: Partial<Topic> & { id: string }): Topic {
  return {
    title: "",
    status: "idle",
    statusNote: "",
    lastReadSeq: 0,
    unreadCount: 0,
    leadAgentId: "",
    projects: [],
    preferredAgentIds: [],
    pinned: false,
    sortOrder: 0,
    archived: false,
    createdAt: "2026-12-22T00:00:00Z",
    updatedAt: "2026-12-22T00:00:00Z",
    lastActivityAt: "2026-12-22T00:00:00Z",
    ...overrides,
  };
}

function makeRowContext(overrides: Partial<SidebarRowContext> = {}): SidebarRowContext {
  return {
    activeTopicId: null,
    isTopicSelectionAllowed: true,
    manuallyUnreadTopicId: null,
    ctxMenuTopicId: null,
    renamingTopicId: null,
    renameDraft: "",
    renameInputRef: { current: null },
    onRenameDraftChange: () => {},
    onCommitRename: () => {},
    onCancelRename: () => {},
    draggingKey: null,
    draggingZone: null,
    draggingProjectId: null,
    draggingSourceGroup: null,
    dropSlot: null,
    dropTargetGroup: null,
    dragStateRef: { current: null },
    suppressClickRef: { current: false },
    startZonePointerDrag: () => {},
    onReorderTopicsRef: { current: undefined },
    viewPrefs: { groupBy: "none", sortBy: "activity" },
    dragGuard: { filterActive: false, query: "", archivedOnly: false },
    onSelectTopic: () => {},
    onOpenContextMenu: () => {},
    onOpenContextMenuAt: () => {},
    onTogglePin: () => {},
    onToggleParentCollapsed: () => {},
    ...overrides,
  };
}

test("getTopicDisplayTitle returns trimmed title or localized fallback for empty/whitespace titles", () => {
  setActiveLocale("zh-CN");
  assert.equal(getTopicDisplayTitle("  正常标题  "), "正常标题");
  assert.equal(getTopicDisplayTitle(""), "未命名话题");
  assert.equal(getTopicDisplayTitle("   \t\n  "), "未命名话题");
  assert.equal(getTopicDisplayTitle(undefined), "未命名话题");
  assert.equal(getTopicDisplayTitle(null), "未命名话题");

  setActiveLocale("en");
  assert.equal(getTopicDisplayTitle(""), "Untitled topic");
  assert.equal(getTopicDisplayTitle("   "), "Untitled topic");

  // Explicit localize callback overrides global active locale.
  assert.equal(
    getTopicDisplayTitle("   ", (zh) => zh),
    "未命名话题",
  );
  assert.equal(
    getTopicDisplayTitle("", (_zh, en) => en),
    "Untitled topic",
  );
  setActiveLocale("zh-CN");
});

test("desktop sidebar rows, pinned section, and batch list render fallback title for empty/whitespace topics", async () => {
  const vite = await createServer({
    configFile: false,
    root: path.resolve(import.meta.dirname, ".."),
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const { SidebarTopicRow, TopicTitleContent, CompactTopicRowActions } = await vite.ssrLoadModule(
      "/src/components/sidebar/SidebarTopicRows.tsx",
    );
    const { SidebarPinnedSection } = await vite.ssrLoadModule(
      "/src/components/sidebar/SidebarPinnedSection.tsx",
    );
    const { TopicGroupBatchList } = await vite.ssrLoadModule(
      "/src/components/sidebar/TopicGroupBatchList.tsx",
    );

    const project: Project = {
      id: "p-1",
      name: "clowder",
      path: "/repos/clowder",
      createdAt: "2026-12-22T00:00:00Z",
    };
    const emptyTopic = makeTopic({ id: "t-empty", title: "", projects: [project] });
    const blankTopic = makeTopic({
      id: "t-blank",
      title: "   ",
      status: "needs_reply",
      pinned: true,
      projects: [project],
    });
    const ctx = makeRowContext();

    // Compact sidebar row renders fallback text instead of an empty span.
    const compactHtml = renderToStaticMarkup(
      createElement(SidebarTopicRow, { topic: emptyTopic, urgentStyle: false, ctx }),
    );
    assert.match(compactHtml, /<span class="topic-row-title">未命名话题<\/span>/);

    // Urgent sidebar row renders fallback text for whitespace-only titles.
    const urgentHtml = renderToStaticMarkup(
      createElement(SidebarTopicRow, { topic: blankTopic, urgentStyle: true, ctx }),
    );
    assert.match(urgentHtml, /<span class="topic-row-title">未命名话题<\/span>/);

    // Pinned section renders fallback text inside pinned rows.
    const pinnedHtml = renderToStaticMarkup(
      createElement(SidebarPinnedSection, {
        pinnedItems: [blankTopic],
        urgentStyle: false,
        enableDrag: false,
        rowCtx: ctx,
      }),
    );
    assert.match(pinnedHtml, /<span class="topic-row-title">未命名话题<\/span>/);

    // Batch organize list renders fallback label text so checkboxes keep an accessible name.
    const batchHtml = renderToStaticMarkup(
      createElement(TopicGroupBatchList, {
        batch: { project, ids: [] },
        project,
        rows: [emptyTopic, blankTopic],
        pool: [emptyTopic, blankTopic],
        busy: false,
        error: "",
        hasPanel: false,
        onChangeIds: () => {},
        onMove: () => {},
        onOpenMove: () => {},
        onClose: () => {},
      }),
    );
    const fallbackMatches = batchHtml.match(/<span class="tg-batch-row-title">未命名话题<\/span>/g);
    assert.equal(fallbackMatches?.length, 2);

    // Rename state still renders accessible text input.
    const renamingHtml = renderToStaticMarkup(
      createElement(TopicTitleContent, {
        topic: emptyTopic,
        ctx: makeRowContext({ renamingTopicId: emptyTopic.id, renameDraft: "" }),
        L: (zh: string) => zh,
      }),
    );
    assert.match(renamingHtml, /<input[^>]+aria-label="重命名话题"/);

    // Compact row actions expose exactly two accessible buttons whose ARIA state is
    // asserted per opening tag, independent of copy, attribute order, or class order.
    const actionTopic = makeTopic({ id: "t-actions" });
    const renderActions = (pinned: boolean, ctxMenuTopicId: string | null) =>
      renderToStaticMarkup(
        createElement(CompactTopicRowActions, {
          topic: { ...actionTopic, pinned },
          ctx: makeRowContext({ ctxMenuTopicId }),
          L: (zh: string) => zh,
        }),
      );
    const pinButton = (html: string) => {
      const buttons = html.match(/<button\b[^>]*>/g) ?? [];
      assert.equal(buttons.length, 2, `expected exactly 2 action buttons, got: ${html}`);
      const pin = buttons.find((tag) => /\baria-pressed=/.test(tag));
      const menu = buttons.find((tag) => /\baria-haspopup="menu"/.test(tag));
      assert.ok(pin, `missing aria-pressed button in: ${html}`);
      assert.ok(menu, `missing menu button in: ${html}`);
      assert.notEqual(pin, menu, "pin and menu must be distinct buttons");
      return { pin, menu };
    };
    const idle = pinButton(renderActions(false, null));
    assert.match(idle.pin, /\baria-pressed="false"/);
    assert.match(idle.pin, /\baria-label="[^"]+"/);
    assert.match(idle.menu, /\baria-expanded="false"/);
    assert.match(idle.menu, /\baria-label="[^"]+"/);

    const pinned = pinButton(renderActions(true, "t-actions"));
    assert.match(pinned.pin, /\baria-pressed="true"/);
    assert.match(pinned.menu, /\baria-expanded="true"/);

    const openOther = pinButton(renderActions(false, "t-other"));
    assert.match(openOther.menu, /\baria-expanded="false"/);
  } finally {
    await vite.close();
  }
});
