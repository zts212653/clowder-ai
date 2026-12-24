import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { LibraryInstrSet, LibraryProject, LibraryViewData } from "../src/lib/api.ts";
import {
  clearInstrOverrides,
  clearProjectInstrOverride,
  getDirtyInstrSets,
  getInstrSetDraft,
  getProjectInstrDraft,
  isInstrSetDirty,
  isProjectInstrDirty,
  reconcileInstrOverrides,
  reconcileProjectInstrOverrides,
  updateFieldOverride,
  updateInstrOverride,
  updateProjectInstrOverride,
  type InstrOverrideMap,
  type ProjectInstrOverrideMap,
} from "../src/components/library/libraryDrafts.ts";

function makeInstrSet(overrides: Partial<LibraryInstrSet> = {}): LibraryInstrSet {
  return {
    id: overrides.id ?? "default",
    name: overrides.name ?? "默认全局指令",
    on: overrides.on ?? true,
    agents: overrides.agents ?? [],
    picked: overrides.picked ?? false,
    text: overrides.text ?? "v1 content",
    lines: overrides.lines ?? 1,
    builtin: overrides.builtin ?? false,
  };
}

function makeProject(overrides: Partial<LibraryProject> = {}): LibraryProject {
  return {
    dir: overrides.dir ?? "/workspace/demo",
    name: overrides.name ?? "demo",
    inGit: overrides.inGit ?? true,
    exists: overrides.exists ?? true,
    instr: overrides.instr ?? "proj v1",
    instrAgents: overrides.instrAgents ?? ["codex"],
    skills: overrides.skills ?? {},
    servers: overrides.servers ?? {},
  };
}

function makeLibraryView(overrides: Partial<LibraryViewData> = {}): LibraryViewData {
  return {
    dir: overrides.dir ?? "/home/user/.clowder-l/library",
    targets: overrides.targets ?? [],
    instrAgents: overrides.instrAgents ?? ["codex"],
    instrSets: overrides.instrSets ?? [makeInstrSet()],
    mcp: overrides.mcp ?? [],
    skills: overrides.skills ?? [],
    projects: overrides.projects ?? [makeProject()],
    problems: overrides.problems ?? [],
  };
}

test("InstructionsTab overrides: unedited sets follow SWR/background refresh without false dirty", () => {
  const staleV1 = [
    makeInstrSet({ id: "default", text: "old cached rule" }),
    makeInstrSet({ id: "style", name: "代码风格", text: "old style" }),
  ];
  const freshV2 = [
    makeInstrSet({ id: "default", text: "fresh external rule" }),
    makeInstrSet({ id: "style", name: "代码风格 v2", text: "fresh style" }),
  ];

  // Frame 0 starts with empty overrides on top of cached v1 view.
  let overrides: InstrOverrideMap = {};
  assert.deepEqual(getInstrSetDraft(staleV1[0], overrides), {
    name: "默认全局指令",
    text: "old cached rule",
  });
  assert.equal(getDirtyInstrSets(staleV1, overrides).length, 0);

  // Background SWR revalidation / onLibraryChanged delivers v2.
  overrides = reconcileInstrOverrides(overrides, freshV2);
  assert.deepEqual(overrides, {});
  assert.equal(getDirtyInstrSets(freshV2, overrides).length, 0);
  assert.equal(isInstrSetDirty(freshV2[0], overrides), false);
  assert.deepEqual(getInstrSetDraft(freshV2[0], overrides), {
    name: "默认全局指令",
    text: "fresh external rule",
  });
  assert.deepEqual(getInstrSetDraft(freshV2[1], overrides), {
    name: "代码风格 v2",
    text: "fresh style",
  });
});

test("InstructionsTab overrides: active user edits survive background refresh and auto-clear when matching server", () => {
  const v1 = [
    makeInstrSet({ id: "default", text: "v1 default" }),
    makeInstrSet({ id: "style", name: "Style", text: "v1 style" }),
  ];
  let overrides: InstrOverrideMap = {};

  // User edits "default" only.
  overrides = updateInstrOverride(overrides, v1[0], {
    name: v1[0].name,
    text: "user editing default",
  });
  assert.equal(getDirtyInstrSets(v1, overrides).length, 1);
  assert.equal(isInstrSetDirty(v1[0], overrides), true);
  assert.equal(isInstrSetDirty(v1[1], overrides), false);

  // Background refresh updates both sets on server.
  const v2 = [
    makeInstrSet({ id: "default", text: "v2 default from cli" }),
    makeInstrSet({ id: "style", name: "Style", text: "v2 style from cli" }),
  ];
  overrides = reconcileInstrOverrides(overrides, v2);

  // Actively edited set retains user text; untouched set immediately shows v2 cleanly.
  assert.equal(getInstrSetDraft(v2[0], overrides).text, "user editing default");
  assert.equal(isInstrSetDirty(v2[0], overrides), true);
  assert.equal(getInstrSetDraft(v2[1], overrides).text, "v2 style from cli");
  assert.equal(isInstrSetDirty(v2[1], overrides), false);

  // Reverting user edit back to current server content automatically exits dirty state.
  overrides = updateInstrOverride(overrides, v2[0], {
    name: v2[0].name,
    text: "v2 default from cli",
  });
  assert.deepEqual(overrides, {});
  assert.equal(getDirtyInstrSets(v2, overrides).length, 0);

  // If server converges to match an active override, reconcile drops it cleanly.
  overrides = updateInstrOverride(overrides, v2[0], {
    name: v2[0].name,
    text: "converged text",
  });
  const v3 = [makeInstrSet({ id: "default", text: "converged text" }), v2[1]];
  overrides = reconcileInstrOverrides(overrides, v3);
  assert.deepEqual(overrides, {});
});

test("InstructionsTab overrides: discard, save cleanup (including trimmed name), and deleted set pruning", () => {
  const sDefault = makeInstrSet({ id: "default", text: "v1" });
  const sCustom = makeInstrSet({ id: "custom", name: "Custom", text: "body 1" });
  const sets = [sDefault, sCustom];

  let overrides: InstrOverrideMap = {};
  overrides = updateInstrOverride(overrides, sDefault, { name: sDefault.name, text: "edited 1" });
  // Leading/trailing whitespace in name that backend TrimSpace will normalize.
  overrides = updateInstrOverride(overrides, sCustom, { name: " Custom Renamed ", text: "body 2" });
  assert.equal(getDirtyInstrSets(sets, overrides).length, 2);

  // Partial save succeeds for "custom" and backend returns trimmed name.
  const afterPartialSave = [
    sDefault,
    makeInstrSet({ id: "custom", name: "Custom Renamed", text: "body 2" }),
  ];
  overrides = clearInstrOverrides(overrides, ["custom"]);
  overrides = reconcileInstrOverrides(overrides, afterPartialSave);
  assert.equal(isInstrSetDirty(afterPartialSave[1], overrides), false);
  assert.equal(getInstrSetDraft(afterPartialSave[1], overrides).name, "Custom Renamed");
  assert.equal(isInstrSetDirty(afterPartialSave[0], overrides), true);

  // Discard clears all remaining overrides.
  overrides = {};
  assert.equal(getDirtyInstrSets(afterPartialSave, overrides).length, 0);

  // Deleted set is pruned so recreating the same id later never resurrects a zombie override.
  overrides = updateInstrOverride(overrides, afterPartialSave[1], {
    name: "Custom Renamed",
    text: "stale edit before delete",
  });
  const afterDelete = [sDefault];
  assert.equal(getDirtyInstrSets(afterDelete, overrides).length, 0);
  overrides = reconcileInstrOverrides(overrides, afterDelete);
  assert.equal("custom" in overrides, false);

  const afterRecreate = [sDefault, makeInstrSet({ id: "custom", name: "Fresh", text: "brand new" })];
  assert.equal(getInstrSetDraft(afterRecreate[1], overrides).text, "brand new");
  assert.equal(isInstrSetDirty(afterRecreate[1], overrides), false);
});

test("ProjectsTab overrides: SWR refresh, active edit preservation, save cleanup, and deleted project pruning", () => {
  const p1V1 = makeProject({ dir: "/repo/a", name: "a", instr: "old a" });
  const p2V1 = makeProject({ dir: "/repo/b", name: "b", instr: "old b" });
  let overrides: ProjectInstrOverrideMap = {};

  // Frame 0 starts clean on cached snapshot.
  assert.equal(getProjectInstrDraft(p1V1, overrides), "old a");
  assert.equal(getProjectInstrDraft(p2V1, overrides), "old b");
  assert.equal(isProjectInstrDirty(p1V1, overrides), false);

  // Unedited projects follow refreshed server state cleanly.
  const p1V2 = makeProject({ dir: "/repo/a", name: "a", instr: "fresh a from cli" });
  const p2V2 = makeProject({ dir: "/repo/b", name: "b", instr: "fresh b from cli" });
  overrides = reconcileProjectInstrOverrides(overrides, [p1V2, p2V2]);
  assert.equal(getProjectInstrDraft(p1V2, overrides), "fresh a from cli");
  assert.equal(isProjectInstrDirty(p1V2, overrides), false);

  // User edits project A; background refresh updates both A and B.
  overrides = updateProjectInstrOverride(overrides, p1V2, "user editing a");
  assert.equal(isProjectInstrDirty(p1V2, overrides), true);
  assert.equal(isProjectInstrDirty(p2V2, overrides), false);

  const p1V3 = makeProject({ dir: "/repo/a", name: "a", instr: "external a v3" });
  const p2V3 = makeProject({ dir: "/repo/b", name: "b", instr: "external b v3" });
  overrides = reconcileProjectInstrOverrides(overrides, [p1V3, p2V3]);
  assert.equal(getProjectInstrDraft(p1V3, overrides), "user editing a");
  assert.equal(isProjectInstrDirty(p1V3, overrides), true);
  assert.equal(getProjectInstrDraft(p2V3, overrides), "external b v3");
  assert.equal(isProjectInstrDirty(p2V3, overrides), false);

  // Saving project A clears its override.
  overrides = clearProjectInstrOverride(overrides, p1V3.dir);
  assert.equal(isProjectInstrDirty(p1V3, overrides), false);

  // Reverting user edit to match server removes the key immediately.
  overrides = updateProjectInstrOverride(overrides, p2V3, "temp edit");
  assert.equal(isProjectInstrDirty(p2V3, overrides), true);
  overrides = updateProjectInstrOverride(overrides, p2V3, "external b v3");
  assert.deepEqual(overrides, {});

  // Deleting a dirty project removes its zombie override.
  overrides = updateProjectInstrOverride(overrides, p2V3, "unsaved edit");
  overrides = reconcileProjectInstrOverrides(overrides, [p1V3]);
  assert.deepEqual(overrides, {});
});

test("updateFieldOverride follows server value unless edited and clears when reverted", () => {
  assert.equal(updateFieldOverride("3", null, "3"), null);
  assert.equal(updateFieldOverride("3", null, "15"), "15");
  assert.equal(updateFieldOverride("3", "15", "3"), null);
  assert.equal(updateFieldOverride("3", "15", (curr) => `${curr}0`), "150");
});

test("LibraryView, InstructionsTab, and ProjectsTab render cached frame 0 and fresh revalidated content without false unsaved state", async (t) => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  t.after(() => vite.close());

  const { LibraryView } = await vite.ssrLoadModule("/src/components/LibraryView.tsx");
  const { InstructionsTab } = await vite.ssrLoadModule("/src/components/library/InstructionsTab.tsx");
  const { ProjectsTab } = await vite.ssrLoadModule("/src/components/library/ProjectsTab.tsx");
  const { clearViewCache, setCached, VIEW_CACHE_KEYS } = await vite.ssrLoadModule("/src/lib/viewCache.ts");

  clearViewCache();
  t.after(() => clearViewCache());

  const staleView = makeLibraryView({
    instrSets: [makeInstrSet({ id: "default", text: "stale cached instruction" })],
    projects: [makeProject({ dir: "/repo/demo", name: "demo", instr: "stale project rule" })],
  });
  const freshView = makeLibraryView({
    instrSets: [makeInstrSet({ id: "default", text: "updated server instruction" })],
    projects: [makeProject({ dir: "/repo/demo", name: "demo", instr: "updated project rule" })],
  });

  // Seed SWR cache with stale snapshot (simulating remount after external CLI sync).
  setCached(VIEW_CACHE_KEYS.library, staleView);
  const frame0Html = renderToStaticMarkup(
    createElement(LibraryView, {
      workspaceProjects: [],
      agents: [],
      onOpenMemorySettings: () => {},
      onOpenWorks: () => {},
      onOpenCLITools: () => {},
    }),
  );
  assert.match(frame0Html, /stale cached instruction/);
  assert.doesNotMatch(frame0Html, /未保存/);
  assert.doesNotMatch(frame0Html, /lib-savebar/);

  // Revalidated view renders fresh content cleanly with no unsaved badge or savebar.
  const noop = () => {};
  const noopMutation = async () => null;
  const freshInstrHtml = renderToStaticMarkup(
    createElement(InstructionsTab, {
      data: freshView,
      busy: false,
      setBusy: noop,
      setNotice: noop,
      applyView: noop,
      runMutation: noopMutation,
    }),
  );
  assert.match(freshInstrHtml, /updated server instruction/);
  assert.doesNotMatch(freshInstrHtml, /stale cached instruction/);
  assert.doesNotMatch(freshInstrHtml, /未保存/);
  assert.doesNotMatch(freshInstrHtml, /lib-savebar/);

  const freshProjHtml = renderToStaticMarkup(
    createElement(ProjectsTab, {
      data: freshView,
      workspaceProjects: [],
      busy: false,
      runMutation: noopMutation,
    }),
  );
  assert.match(freshProjHtml, /demo/);
});
