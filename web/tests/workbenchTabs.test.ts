import assert from "node:assert/strict";
import { cleanupClosedTabs } from "../src/lib/cleanupClosedTabs.ts";
import test from "node:test";
import {
  EMPTY_TOPIC_WORKBENCH,
  WORKBENCH_STORAGE_KEY,
  WORKBENCH_STORAGE_VERSION,
  closeTab,
  resolveBatchClose,
  getBatchCloseCounts,
  returnToApproval,
  isTabPinned,
  makeWorkCenterTab,
  sanitizeTopicWorkbench,
  readTopicWorkbench,
  readWorkbenchStore,
  removeTopicWorkbench,
  sceneWidthFromRatio,
  sceneWidthRatioFromWidth,
  selectTab,
  setBrowseWidthRatio,
  setSceneOpen,
  setSceneWidthRatio,
  toggleTabPinned,
  upsertTab,
  writeTopicWorkbench,
  type TopicWorkbench,
  type WorkbenchStorage,
  type WorkbenchTab,
} from "../src/lib/workbenchTabs.ts";

function makeMemoryStorage(initial: Record<string, string> = {}): WorkbenchStorage & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem(key) {
      return data.get(key) ?? null;
    },
    setItem(key, value) {
      data.set(key, value);
    },
    removeItem(key) {
      data.delete(key);
    },
  };
}

function fileTab(id: string, title = id, pinned = false): WorkbenchTab {
  return {
    id,
    kind: "file",
    title,
    fileRef: `/repo/${title}`,
    canonicalPath: `/repo/${title}`,
    ...(pinned ? { pinned: true } : {}),
  };
}

function diffTab(id: string, title = "App.tsx"): WorkbenchTab {
  return {
    id,
    kind: "diff",
    title,
    repoPath: "/repo",
    repoName: "repo",
    relPath: `src/${title}`,
    status: "M",
  };
}

function stateWith(tabs: WorkbenchTab[], activeTabId?: string, sceneOpen = false): TopicWorkbench {
  return {
    tabs,
    ...(activeTabId !== undefined ? { activeTabId } : {}),
    sceneOpen,
  };
}

test("workbench tabs persist metadata per topic with versioned storage and no cross-topic clobber", () => {
  const mem = makeMemoryStorage();
  const topicA: TopicWorkbench = {
    tabs: [fileTab("file:/repo/a.ts", "a.ts", true), diffTab("diff:/repo::src/App.tsx")],
    activeTabId: "diff:/repo::src/App.tsx",
    sceneOpen: true,
    sceneWidthRatio: 0.45,
    browseWidthRatio: 0.25,
  };
  const topicB: TopicWorkbench = {
    tabs: [fileTab("file:/repo/b.ts", "b.ts")],
    activeTabId: "file:/repo/b.ts",
    sceneOpen: false,
  };

  writeTopicWorkbench("topic-a", topicA, mem);
  writeTopicWorkbench("topic-b", topicB, mem);
  assert.deepEqual(readTopicWorkbench("topic-a", mem), topicA);
  assert.deepEqual(readTopicWorkbench("topic-b", mem), topicB);
  assert.equal(readTopicWorkbench("topic-c", mem), EMPTY_TOPIC_WORKBENCH);

  const payload = JSON.parse(mem.data.get(WORKBENCH_STORAGE_KEY) ?? "{}") as {
    version: number;
    topics: Record<string, TopicWorkbench>;
  };
  assert.equal(payload.version, WORKBENCH_STORAGE_VERSION);
  assert.deepEqual(Object.keys(payload.topics).sort(), ["topic-a", "topic-b"]);

  // Another tab writing topic-b directly to storage must survive a topic-a write.
  const nextB: TopicWorkbench = {
    tabs: [fileTab("file:/repo/b2.ts", "b2.ts", true)],
    sceneOpen: true,
  };
  payload.topics["topic-b"] = nextB;
  mem.data.set(WORKBENCH_STORAGE_KEY, JSON.stringify(payload));
  writeTopicWorkbench("topic-a", { ...topicA, sceneOpen: false }, mem);
  assert.deepEqual(readTopicWorkbench("topic-b", mem), nextB);

  // First write on an empty store only creates the acting topic and never fabricates others.
  const fresh = makeMemoryStorage();
  writeTopicWorkbench("topic-x", stateWith([fileTab("file:/repo/x.ts", "x.ts")]), fresh);
  const freshStore = readWorkbenchStore(fresh);
  assert.deepEqual(Object.keys(freshStore), ["topic-x"]);
});

test("workbench tabs sanitize corrupt/unsupported data, drop non-metadata fields, and fall back safely", () => {
  const corrupt = makeMemoryStorage({ [WORKBENCH_STORAGE_KEY]: "{not-json" });
  assert.deepEqual(readWorkbenchStore(corrupt), {});
  assert.equal(readTopicWorkbench("topic-a", corrupt), EMPTY_TOPIC_WORKBENCH);

  const wrongVersion = makeMemoryStorage({
    [WORKBENCH_STORAGE_KEY]: JSON.stringify({ version: 99, topics: { "topic-a": { tabs: [] } } }),
  });
  assert.deepEqual(readWorkbenchStore(wrongVersion), {});

  const malformed = makeMemoryStorage({
    [WORKBENCH_STORAGE_KEY]: JSON.stringify({
      version: WORKBENCH_STORAGE_VERSION,
      topics: {
        "topic-a": "not-an-object",
        "topic-b": {
          tabs: [
            null,
            { id: "", kind: "file", title: "bad" },
            { id: "file:/repo/a.ts", kind: "file", title: "a.ts", fileRef: "/repo/a.ts", content: "SECRET" },
            { id: "file:/repo/a.ts", kind: "file", title: "dup", fileRef: "/repo/dup.ts" },
            { id: "diff:/repo::x", kind: "diff", title: "x", repoPath: "/repo", repoName: "repo", relPath: "x", status: "M", branch: "feat/x", dirName: "repo-x", diffScope: "branch" },
            { id: "diff:/repo::y", kind: "diff", title: "y", repoPath: "/repo", repoName: "repo", relPath: "y", status: "A", diffScope: "invalid" },
            { id: "diff:/repo::bad", kind: "diff", title: "bad", repoPath: "/repo" },
          ],
          activeTabId: "missing-tab",
          sceneOpen: "yes",
          sceneWidthRatio: 7,
          browseWidthRatio: -1,
        },
      },
    }),
  });
  const store = readWorkbenchStore(malformed);
  assert.deepEqual(Object.keys(store), ["topic-b"]);
  const topicB = store["topic-b"];
  assert.equal(topicB.tabs.length, 3);
  assert.equal(topicB.tabs[0].id, "file:/repo/a.ts");
  assert.deepEqual(topicB.tabs[1], {
    id: "diff:/repo::x", kind: "diff", title: "x", repoPath: "/repo", repoName: "repo", relPath: "x", status: "M", branch: "feat/x", dirName: "repo-x", diffScope: "branch",
  });
  assert.equal("diffScope" in topicB.tabs[2], false);
  assert.equal(topicB.activeTabId, undefined);
  assert.equal(topicB.sceneOpen, false);
  assert.equal(topicB.sceneWidthRatio, undefined);
  assert.equal(topicB.browseWidthRatio, undefined);
  assert.equal("content" in topicB.tabs[0], false);

  // Writing only keeps known metadata fields and preserves a valid active tab id.
  writeTopicWorkbench(
    "topic-w",
    {
      tabs: [{ ...fileTab("file:/repo/w.ts", "w.ts"), content: "SECRET" } as WorkbenchTab],
      activeTabId: "file:/repo/w.ts",
      sceneOpen: true,
      sceneWidthRatio: 0.45,
    },
    malformed,
  );
  const rawStored = malformed.data.get(WORKBENCH_STORAGE_KEY) ?? "";
  assert.equal(rawStored.includes("SECRET"), false);
  assert.equal(readTopicWorkbench("topic-w", malformed).activeTabId, "file:/repo/w.ts");

  // Throwing storage never throws.
  const broken: WorkbenchStorage = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("quota");
    },
  };
  assert.deepEqual(readWorkbenchStore(broken), {});
  assert.doesNotThrow(() => writeTopicWorkbench("topic-x", EMPTY_TOPIC_WORKBENCH, broken));
  assert.doesNotThrow(() => removeTopicWorkbench("topic-x", broken));

  // Removing one topic leaves the others untouched and removes the key when empty.
  const prune = makeMemoryStorage();
  writeTopicWorkbench("topic-a", stateWith([fileTab("file:/repo/a.ts", "a.ts")]), prune);
  writeTopicWorkbench("topic-b", stateWith([fileTab("file:/repo/b.ts", "b.ts")]), prune);
  removeTopicWorkbench("topic-a", prune);
  assert.deepEqual(readWorkbenchStore(prune), {
    "topic-b": stateWith([fileTab("file:/repo/b.ts", "b.ts")]),
  });
  removeTopicWorkbench("topic-b", prune);
  assert.equal(prune.data.has(WORKBENCH_STORAGE_KEY), false);
});

test("pinned tabs resist overwrite and close until unpinned and open in the unified right workbench", () => {
  const pinned = fileTab("file:/repo/a.ts", "a.ts", true);
  let state = stateWith([pinned], "file:/repo/a.ts", true);

  // Reopening/upserting the same id must not overwrite the pinned metadata and keeps workbench open.
  const rewritten = fileTab("file:/repo/a.ts", "renamed.ts");
  const afterUpsert = upsertTab(state, rewritten);
  assert.equal(afterUpsert.tabs[0].title, "a.ts");
  assert.equal(isTabPinned(afterUpsert.tabs[0]), true);
  assert.equal(afterUpsert.activeTabId, "file:/repo/a.ts");
  assert.equal(afterUpsert.sceneOpen, true);

  // Close is ignored for pinned tabs (including middle-click path).
  assert.equal(closeTab(state, "file:/repo/a.ts"), state);

  // Unpinned new tab appends, opens workbench, and becomes active; closing it falls back sensibly.
  state = upsertTab(state, diffTab("diff:/repo::src/App.tsx"));
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeTabId, "diff:/repo::src/App.tsx");
  assert.equal(state.sceneOpen, true);
  const afterClose = closeTab(state, "diff:/repo::src/App.tsx");
  assert.equal(afterClose.tabs.length, 1);
  assert.equal(afterClose.activeTabId, "file:/repo/a.ts");

  // Unpinning restores close; closing the last tab returns to browse view (activeTabId undefined).
  const unpinned = toggleTabPinned(afterUpsert, "file:/repo/a.ts");
  assert.equal(isTabPinned(unpinned.tabs[0]), false);
  assert.equal("pinned" in unpinned.tabs[0], false);
  const closed = closeTab(unpinned, "file:/repo/a.ts");
  assert.deepEqual(closed.tabs, []);
  assert.equal(closed.activeTabId, undefined);
  assert.equal(closed.sceneOpen, true);

  // Switching to browse view clears activeTabId without dropping open tabs.
  const pinnedAgain = toggleTabPinned(closed, "file:/repo/a.ts");
  assert.equal(pinnedAgain, closed);
  const browsing = selectTab(afterUpsert);
  assert.equal(browsing.activeTabId, undefined);
  assert.equal(browsing.tabs.length, 1);
  assert.equal(selectTab(afterUpsert, "unknown-tab"), afterUpsert);
  assert.equal(selectTab(afterUpsert, "chat").activeTabId, undefined);
});

test("scene open state and separate reader/browse width ratios persist per topic and recover after viewport changes", () => {
  let state = stateWith([fileTab("file:/repo/a.ts", "a.ts")]);
  state = setSceneOpen(state, true);
  assert.equal(state.sceneOpen, true);
  assert.equal(setSceneOpen(state, true), state);

  const readerRatio = sceneWidthRatioFromWidth(640, 1600);
  const browseRatio = sceneWidthRatioFromWidth(400, 1600);
  assert.equal(readerRatio, 0.4);
  assert.equal(browseRatio, 0.25);
  state = setSceneWidthRatio(state, readerRatio);
  state = setBrowseWidthRatio(state, browseRatio);
  assert.equal(state.sceneWidthRatio, 0.4);
  assert.equal(state.browseWidthRatio, 0.25);
  assert.equal(setSceneWidthRatio(state, Number.NaN), state);
  assert.equal(setSceneWidthRatio(state, 0), state);
  assert.equal(setSceneWidthRatio(state, 1.5), state);
  assert.equal(setBrowseWidthRatio(state, Number.NaN), state);

  const mem = makeMemoryStorage();
  writeTopicWorkbench("topic-a", state, mem);
  const restoredA = readTopicWorkbench("topic-a", mem);
  assert.equal(restoredA.sceneOpen, true);
  assert.equal(restoredA.sceneWidthRatio, 0.4);
  assert.equal(restoredA.browseWidthRatio, 0.25);
  assert.equal(readTopicWorkbench("topic-b", mem).sceneOpen, false);

  // Resizing the window scales the saved ratio then applies the existing clamp.
  assert.equal(sceneWidthFromRatio(0.25, 1600, 640), 400);
  assert.equal(sceneWidthFromRatio(0.25, 1280, 500), 320);
  assert.equal(sceneWidthFromRatio(0.25, 800, 640), 240); // minWidth clamp
  assert.equal(sceneWidthFromRatio(0.9, 1600, 404), 404); // effective max clamp
  assert.equal(sceneWidthFromRatio(Number.NaN, 1600, 640), 340);
  assert.equal(sceneWidthFromRatio(2, 1600, 640), 340);

  // Width helpers clamp invalid widths and ratio input.
  assert.equal(sceneWidthRatioFromWidth(Number.NaN, 1600), 340 / 1600);
  assert.equal(sceneWidthRatioFromWidth(20, 1600), 240 / 1600);
});

const board = { id: "wk_board", kind: "html", slug: "board", title: "看板", latestVersion: 2 } as const;

test("all tab kinds share one unified right workbench tab strip, pin across work versions, and stay topic-scoped", () => {
  const storage = makeMemoryStorage();
  const work = makeWorkCenterTab(board, 1);
  let state = upsertTab(stateWith([fileTab("a")], "a", true), work);
  assert.equal(state.sceneOpen, true);
  assert.equal(state.activeTabId, work.id);
  assert.equal(state.tabs.length, 2);

  state = toggleTabPinned(state, work.id);
  const unpinnedTab = makeWorkCenterTab(board);
  assert.equal(unpinnedTab.version, undefined);
  state = upsertTab(state, unpinnedTab);
  assert.equal(state.tabs.length, 2);
  const { version: _v, ...unversionedWork } = work;
  assert.deepEqual(state.tabs[1], { ...unversionedWork, pinned: true });
  assert.equal(closeTab(state, work.id), state);
  writeTopicWorkbench("a", state, storage);
  assert.deepEqual(readTopicWorkbench("a", storage), state);
  assert.deepEqual(readTopicWorkbench("b", storage), EMPTY_TOPIC_WORKBENCH);
  const badWork = sanitizeTopicWorkbench({
    sceneOpen: true,
    tabs: [
      { ...unpinnedTab, version: 0 },
      { ...unpinnedTab, approvalPin: { approvalId: "ap_1", ref: { workId: board.id, version: 1, kind: "html", title: "看板" } } },
    ],
  });
  assert.deepEqual(badWork.tabs, []);
});

test("closing any tab picks its adjacent neighbour and restores auto-opened workbench state", () => {
  const one = makeWorkCenterTab(board);
  const diff = diffTab("diff");
  const two = makeWorkCenterTab({ ...board, id: "wk_other" });
  // Started closed -> opening tabs marks sceneOpenedByTab, closing the final tab collapses it.
  let state = upsertTab(upsertTab(upsertTab(EMPTY_TOPIC_WORKBENCH, one), diff), two);
  assert.equal(state.activeTabId, two.id);
  assert.equal(state.sceneOpen, true);
  assert.equal(state.sceneOpenedByTab, true);

  // Closing last tab (`two`) falls back to its left neighbour (`diff`) while keeping panel open.
  state = closeTab(state, two.id);
  assert.equal(state.activeTabId, diff.id);
  assert.equal(state.sceneOpen, true);
  assert.equal(state.sceneOpenedByTab, true);

  // Closing `diff` falls back to `one`.
  state = closeTab(state, diff.id);
  assert.equal(state.activeTabId, one.id);

  // Closing final tab collapses the panel back to closed.
  state = closeTab(state, one.id);
  assert.equal(state.activeTabId, undefined);
  assert.equal(state.sceneOpen, false);
  assert.equal(state.sceneOpenedByTab, undefined);

  // Started already open on Files -> closing final tab keeps Files open at browse width.
  let preOpened = setSceneOpen(EMPTY_TOPIC_WORKBENCH, true);
  preOpened = upsertTab(preOpened, one);
  assert.equal(preOpened.sceneOpenedByTab, undefined);
  preOpened = closeTab(preOpened, one.id);
  assert.equal(preOpened.activeTabId, undefined);
  assert.equal(preOpened.sceneOpen, true);

  // Explicitly switching to Files/Works/Changes clears sceneOpenedByTab so closing a background tab keeps Files open.
  let switchedToBrowse = upsertTab(EMPTY_TOPIC_WORKBENCH, one);
  assert.equal(switchedToBrowse.sceneOpenedByTab, true);
  switchedToBrowse = selectTab(switchedToBrowse, undefined);
  assert.equal(switchedToBrowse.activeTabId, undefined);
  assert.equal(switchedToBrowse.sceneOpen, true);
  assert.equal(switchedToBrowse.sceneOpenedByTab, undefined);
  switchedToBrowse = closeTab(switchedToBrowse, one.id);
  assert.equal(switchedToBrowse.tabs.length, 0);
  assert.equal(switchedToBrowse.sceneOpen, true);

  // Transient visual that auto-opened a closed panel collapses cleanly when dropped on reload.
  const transientAutoOpen = upsertTab(EMPTY_TOPIC_WORKBENCH, {
    kind: "visual",
    title: "临时预览",
    id: "visual:tmp",
    html: "<p>hi</p>",
  });
  assert.equal(transientAutoOpen.sceneOpen, true);
  assert.equal(transientAutoOpen.sceneOpenedByTab, true);
  const afterReload = sanitizeTopicWorkbench(transientAutoOpen);
  assert.equal(afterReload.tabs.length, 0);
  assert.equal(afterReload.sceneOpen, false);
  assert.equal(afterReload.sceneOpenedByTab, undefined);
});

test("restore rejects invalid versions, drops transient HTML, and migrates legacy activePreviewId", () => {
  const tab = makeWorkCenterTab(board);
  for (const version of [0, -1, 1.5, "1", null]) {
    const state = sanitizeTopicWorkbench({ tabs: [{ ...tab, version }], activeTabId: tab.id });
    assert.equal(state.tabs.length, 0);
    assert.equal(state.activeTabId, undefined);
  }

  // Legacy v2.0.24 payload with activeTabId: "chat" and activePreviewId: work tab migrates cleanly.
  const migrated = sanitizeTopicWorkbench({
    tabs: [tab],
    activeTabId: "chat",
    activePreviewId: tab.id,
    sceneOpen: true,
  });
  assert.equal(migrated.activeTabId, tab.id);
  assert.equal(migrated.sceneOpen, true);

  // Transient visual HTML is never persisted.
  const storage = makeMemoryStorage();
  const state = upsertTab(stateWith([tab], tab.id, true), {
    kind: "visual",
    title: "临时预览",
    id: "visual:a",
    html: "<p>private</p>",
  });
  writeTopicWorkbench("a", state, storage);
  assert.doesNotMatch(storage.data.get(WORKBENCH_STORAGE_KEY)!, /private/);
  const restored = readTopicWorkbench("a", storage);
  assert.deepEqual(restored.tabs, [tab]);
  assert.equal(restored.activeTabId, undefined);
  assert.equal(sceneWidthFromRatio(sceneWidthRatioFromWidth(980, 1600), 1600, 1000), 980);
});

test("opening a work by id opens the right workbench until metadata resolves and can be saved", () => {
  const pending = makeWorkCenterTab(board.id);
  const loading = upsertTab(EMPTY_TOPIC_WORKBENCH, pending);
  assert.equal(loading.sceneOpen, true);
  assert.equal(loading.activeTabId, pending.id);
  assert.equal(pending.version, undefined);
  assert.deepEqual(sanitizeTopicWorkbench(loading).tabs, []);

  const resolved = upsertTab(toggleTabPinned(loading, pending.id), makeWorkCenterTab(board));
  assert.deepEqual(sanitizeTopicWorkbench(resolved).tabs, [{ ...makeWorkCenterTab(board), pinned: true }]);
  assert.equal(resolved.activeTabId, pending.id);
});

test("browser tabs are session-only even when pinned", () => {
  const storage = makeMemoryStorage();
  const state = upsertTab(EMPTY_TOPIC_WORKBENCH, {
    kind: "browser", id: "browser:1", title: "private title", url: "https://example.org/?secret=1", pinned: true,
  });
  writeTopicWorkbench("topic", state, storage);
  assert.equal(state.activeTabId, "browser:1");
  assert.doesNotMatch(storage.data.get(WORKBENCH_STORAGE_KEY)!, /private title|secret|browser:1/);
  assert.deepEqual(readTopicWorkbench("topic", storage).tabs, []);
});
test("approval snapshot survives resolution and storage until ordinary reopen", () => {
  const work = { id: "wk", title: "UX", kind: "html" as const, latestVersion: 2, slug: "ux" };
  const ref = { workId: work.id, title: work.title, kind: work.kind, version: 1, slug: "", fileName: "ux.html" };
  const pin = { approvalId: "apr", ref };
  const latest = makeWorkCenterTab(work);
  const initial = upsertTab(EMPTY_TOPIC_WORKBENCH, { ...latest, pinned: true });
  const locked = makeWorkCenterTab({ ...work, slug: "" }, 1, pin);
  const state = upsertTab(initial, locked);
  const mem = makeMemoryStorage();
  writeTopicWorkbench("t", state, mem);
  const restored = readTopicWorkbench("t", mem);
  assert.deepEqual(restored.tabs, [{ ...locked, pinned: true }]);
  const resolved = upsertTab(restored, makeWorkCenterTab(work, 1, locked.approvalPin));
  assert.deepEqual(resolved.tabs, [{ ...locked, slug: "ux", pinned: true }]);
  assert.deepEqual(upsertTab(resolved, latest).tabs, initial.tabs);
  for (const approvalPin of [null, {}, { ref }, { ...pin, ref: { ...ref, version: 2 } }, { ...pin, ref: { ...ref, workId: "other" } }]) {
    assert.deepEqual(sanitizeTopicWorkbench({ ...state, tabs: [{ ...latest, version: 1, approvalPin }] }).tabs, []);
  }
});

test("inbox navigation hides overlays and returning from a failed preview respects fixed tabs", () => {
  const state = upsertTab(EMPTY_TOPIC_WORKBENCH, makeWorkCenterTab("wk"));
  const fixed = toggleTabPinned(state, "work:wk");
  for (const next of [returnToApproval(fixed, true), returnToApproval(fixed, false, "work:wk")]) {
    assert.equal(next.sceneOpen, false);
    assert.deepEqual(next.tabs, fixed.tabs);
  }
  assert.deepEqual(returnToApproval(state, false, "work:wk").tabs, []);
});

test("terminal tabs persist cwd/session metadata and drop transient status across reloads", () => {
  const storage = makeMemoryStorage();
  const state = upsertTab(EMPTY_TOPIC_WORKBENCH, {
    id: "terminal:1",
    kind: "terminal",
    title: "zsh · clowder-ai-air",
    cwd: "/repo/clowder-ai-air",
    sessionId: "term_abc123",
    shell: "zsh",
    status: "running",
    pinned: true,
  });
  writeTopicWorkbench("topic-term", state, storage);
  const restored = readTopicWorkbench("topic-term", storage);
  assert.equal(restored.activeTabId, "terminal:1");
  assert.deepEqual(restored.tabs, [
    {
      id: "terminal:1",
      kind: "terminal",
      title: "zsh · clowder-ai-air",
      cwd: "/repo/clowder-ai-air",
      sessionId: "term_abc123",
      shell: "zsh",
      pinned: true,
    },
  ]);

  // Missing or non-string cwd must be dropped during sanitization.
  const bad = sanitizeTopicWorkbench({
    sceneOpen: true,
    tabs: [{ id: "terminal:bad", kind: "terminal", title: "zsh", cwd: 123 }],
  });
  assert.deepEqual(bad.tabs, []);
});

test("close scopes use the context tab, preserve pins and respect browse mode", () => {
  const tabs = [fileTab("p", "p", true), fileTab("a"), diffTab("b"), fileTab("q", "q", true), fileTab("c")];
  const state = stateWith(tabs, "c", true);
  assert.deepEqual(getBatchCloseCounts(state, "b"), { current: 1, others: 2, right: 1, all: 3, pinned: 2 });
  assert.equal(resolveBatchClose(state, "b", "current").next.activeTabId, "c");
  for (const scope of ["others", "right"] as const) {
    const { closed, next } = resolveBatchClose(state, "b", scope);
    assert.deepEqual(closed.map(t => t.id), scope === "others" ? ["a", "c"] : ["c"]);
    assert.equal(next.activeTabId, "b");
    assert.equal(resolveBatchClose(stateWith(tabs, "p"), "b", scope).next.activeTabId, "p");
    assert.equal(resolveBatchClose(stateWith(tabs), "b", scope).next.activeTabId, undefined);
  }
  assert.equal(resolveBatchClose(stateWith(tabs, "a"), "b", "all").next.activeTabId, "q");
  const pinned = resolveBatchClose(state, "b", "all").next;
  assert.equal(pinned.activeTabId, "q");
  assert.deepEqual(pinned.tabs.map(t => t.id), ["p", "q"]);
  assert.equal(resolveBatchClose(pinned, "q", "all").next, pinned);
  assert.deepEqual(getBatchCloseCounts(state, ""), { current: 0, others: 0, right: 0, all: 3, pinned: 2 });
  for (const auto of [true, false]) {
    const next = resolveBatchClose({ ...stateWith([fileTab("a"), diffTab("b")], "a", true),
      sceneOpenedByTab: auto }, "", "all").next;
    assert.equal(next.sceneOpen, !auto);
    assert.equal(next.activeTabId, undefined);
  }
});

test("batch cleanup keeps failures, new tabs and pins and retries only failed resources", async () => {
  let state = stateWith([
    fileTab("a"), diffTab("b"), { kind: "browser", id: "web", title: "web", url: "about:blank" },
    { kind: "terminal", id: "term", title: "shell", cwd: "/", sessionId: "session" },
    { kind: "terminal", id: "starting", title: "shell", cwd: "/" },
    { kind: "browser", id: "fixed", title: "fixed", url: "about:blank", pinned: true },
  ], "web", true);
  const calls: string[] = [];
  const run = (targets: WorkbenchTab[], fail: boolean) => cleanupClosedTabs(targets, "", "all",
    () => state, next => { state = next; }, new Set(), async id => { calls.push(id); },
    async id => { calls.push(id); if (fail) throw Error("offline"); });
  const result = run(resolveBatchClose(state, "", "all").closed, true);
  state = upsertTab(toggleTabPinned(state, "a"), fileTab("new"));
  const failed = await result;
  assert.deepEqual(state.tabs.map(t => t.id), ["a", "term", "fixed", "new"]);
  assert.equal(state.activeTabId, "new");
  await run(failed, false);
  assert.deepEqual(calls, ["web", "session", "session"]);
  assert.deepEqual(state.tabs.map(t => t.id), ["a", "fixed", "new"]);
});

for (const count of [100, 500]) {
  test(count + " document tabs close synchronously with one persisted change", async () => {
    const state = stateWith(Array.from({ length: count }, (_, i) => fileTab(String(i))), "0", true);
    const storage = makeMemoryStorage();
    let writes = 0;
    const set = storage.setItem;
    storage.setItem = (key, value) => { writes++; set(key, value); };
    const done = cleanupClosedTabs(resolveBatchClose(state, "0", "others").closed, "0", "others",
      () => state, next => writeTopicWorkbench("topic", next, storage), new Set(), assert.fail, assert.fail);
    assert.equal(writes, 1);
    assert.deepEqual(readTopicWorkbench("topic", storage).tabs.map(t => t.id), ["0"]);
    await done;
  });
}
