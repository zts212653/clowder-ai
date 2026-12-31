import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { LocateSidebarTopic } from "../src/lib/sidebarView.ts";
import { createMinimalReactDom, makeTopic, withViteSSR } from "./_helpers.ts";

test("explicit reveal reaches the selected child while pin feedback keeps its nearest visible anchor", async () => {
  const dom = createMinimalReactDom();
  const restore = dom.install();
  const root = createRoot(dom.container as unknown as Element);
  try {
    await withViteSSR(async (vite) => {
      const { useSidebarState } = await vite.ssrLoadModule(
        "/src/components/sidebar/useSidebarState.ts",
      ) as typeof import("../src/components/sidebar/useSidebarState.ts");
      const parent = makeTopic({ id: "p", sourceTopicId: "root" });
      const hidden = makeTopic({ id: "h", isSubtopic: true, sourceTopicId: "p" });
      const child = makeTopic({ id: "child", isSubtopic: true, sourceTopicId: "h" });
      const orphan = makeTopic({ id: "other", isSubtopic: true, sourceTopicId: "missing" });
      const archived = makeTopic({ id: "old", archived: true });
      const topics = [makeTopic({ id: "root" }), parent, hidden, child, orphan];
      let state!: ReturnType<typeof useSidebarState>;
      function Harness({ id }: { id: string }) {
        state = useSidebarState({
          topics, archivedTopics: [archived], activeTopicId: id, projects: [], agents: [], companionTopicId: "",
        });
        return null;
      }
      const select = (id: string) => act(async () => { root.render(React.createElement(Harness, { id })); });
      await select(child.id);
      await act(async () => { state.requestLocateTopic(child); });
      assert.equal(state.locateTargetId, parent.id);
      await act(async () => { state.toggleParentCollapsed("root"); state.setQuery("no match"); });
      await act(async () => { state.requestLocateTopic(child, "exact"); });
      assert.equal(state.query, "");
      assert.equal(state.target?.id, child.id);
      await act(async () => { state.revealTopic(state.target!, true); });
      assert.deepEqual(state.builtTree.rows.map((r) => r.topic.id), ["root", "p", "h", "child"]);
      assert.equal(state.viewPrefs.showHiddenSubtopics, false);

      await select(orphan.id);
      await act(async () => { state.requestLocateTopic(orphan, "exact"); });
      assert.ok(state.regularItems.includes(orphan));
      await act(async () => { state.setQuery("Topic"); state.toggleStatus("working"); });
      await act(async () => { state.requestLocateTopic(archived, "exact"); });
      assert.equal(state.filter.status, "working", "a late archive response cannot change the new selection");
      await select(archived.id);
      await act(async () => { state.requestLocateTopic(archived, "exact"); });
      assert.equal(state.query, "Topic");
      assert.equal(state.archivedOnly, true);
      assert.deepEqual(state.regularItems, [archived]);
      await select(parent.id);
      await act(async () => { state.setQuery(""); });
      await act(async () => { state.requestLocateTopic(parent, "exact"); });
      assert.equal(state.archivedOnly, false);
      assert.ok(!state.regularItems.includes(orphan));
    });
  } finally {
    await act(async () => root.unmount());
    restore();
  }
});

test("revealing a hidden child under a pinned parent scrolls only the sidebar, and only when out of view", async () => {
  const dom = createMinimalReactDom();
  const restore = dom.install();
  const root = createRoot(dom.container as unknown as Element);
  try {
    await withViteSSR(async (vite) => {
      const { useSidebarState } = await vite.ssrLoadModule("/src/components/sidebar/useSidebarState.ts");
      const { useSidebarNavigation } = await vite.ssrLoadModule("/src/components/sidebar/useSidebarFeedback.ts");
      const parent = makeTopic({ id: "p", pinned: true });
      const child = makeTopic({ id: "c", isSubtopic: true, sourceTopicId: parent.id });
      const locate = { current: null as LocateSidebarTopic | null };
      const classes = new Set<string>();
      const list = Object.assign(dom.makeNode("div"), {
        querySelector: (selector: string) => selector === '.sb-pinned-section .topic-row[data-topic-id="c"]' ? {
          getBoundingClientRect: () => ({ top, bottom: top + 30, height: 30 }),
          classList: { add: (v: string) => classes.add(v), remove: (v: string) => classes.delete(v) },
        } : null,
      });
      let top = 600;
      let frame: FrameRequestCallback | undefined;
      dom.win.requestAnimationFrame = (cb: FrameRequestCallback) => { frame = cb; return 1; };
      dom.win.cancelAnimationFrame = () => { frame = undefined; };
      function Harness() {
        const state = useSidebarState({
          topics: [parent, child], archivedTopics: [], activeTopicId: child.id, projects: [], agents: [], companionTopicId: "",
        });
        useSidebarNavigation(state, { current: list }, locate, true);
        return null;
      }
      await act(async () => { root.render(React.createElement(Harness)); });
      const reveal = async () => {
        await act(async () => { locate.current!(child, "exact"); });
        assert.ok(frame);
        await act(async () => { frame!(0); });
      };
      await reveal();
      assert.equal(list.scrollTop, 415);
      assert.ok(classes.has("is-located"));
      top = 40;
      await reveal();
      assert.equal(list.scrollTop, 415, "keep the list still when the row is visible");
    });
  } finally {
    await act(async () => root.unmount());
    restore();
  }
});
