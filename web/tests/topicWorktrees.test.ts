import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { WorktreeEntry } from "../src/lib/api.ts";
import { installGlobals, makeProject, makeTopic, withViteSSR } from "./_helpers.ts";

test("worktree scans follow chat visibility without losing cleanup receipts", async (t) => {
  await withViteSSR(async (vite) => {
    const { useTopicWorktrees } = await vite.ssrLoadModule("/src/hooks/useTopicWorktrees.ts");
    const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
    const restore = installGlobals({ window: globalThis, HTMLIFrameElement: class {}, IS_REACT_ACT_ENVIRONMENT: true });

    // The probe renders null. React only needs an event target for its root.
    const root = createRoot(Object.assign(new EventTarget(), {
      nodeType: 1, tagName: "DIV", ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement);
    t.after(async () => { await act(async () => root.unmount()); restore(); });
    const scans: string[] = [];
    const summaryFlags: boolean[] = [];
    const pending = Promise.withResolvers<unknown[]>();
    const removal = Promise.withResolvers<unknown>();
    let signal: AbortSignal | undefined;
    api.getTopicWorktrees = async (id: string, abort: AbortSignal, opts?: { summary?: boolean }) => {
      scans.push(id);
      summaryFlags.push(Boolean(opts?.summary));
      signal = abort;
      return id === "B" ? pending.promise : [{ projectId: "p1" }];
    };
    api.removeTopicWorktrees = () => removal.promise;
    let state: ReturnType<typeof import("../src/hooks/useTopicWorktrees.ts").useTopicWorktrees>;
    function Probe({ id, visible, tick, path }: { id: string; visible: boolean; tick: number; path?: string }) {
      state = useTopicWorktrees({
        activeTopic: makeTopic({ id, projects: [makeProject(path ? { path } : {})] }), activeTopicId: id,
        creatingNewTopic: false, viewingActiveChat: visible, fsReconnectTick: tick,
      });
      return null;
    }
    const render = async (id: string, visible: boolean, tick = 0, path?: string) => {
      await act(async () => root.render(createElement(Probe, { id, visible, tick, path })));
    };
    await render("A", true);
    const { loadWorktrees, scheduleWorktreeRefresh } = state!;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    // Usage and works both pass visible=false. Reconnect while each is hidden.
    for (const tick of [1, 2]) {
      scheduleWorktreeRefresh("A");
      await render("A", false, tick - 1);
      await render("A", false, tick);
      // Global topic.updated schedules the current topic, even for unrelated updates.
      scheduleWorktreeRefresh(state!.worktreeTopicRef.current);
      scheduleWorktreeRefresh("A");
      scheduleWorktreeRefresh("B");
      await loadWorktrees("A");
      await act(async () => { t.mock.timers.runAll(); });
      assert.equal(scans.length, tick);
      assert.equal(state!.worktreeRepos.length, 1);
      await render("A", true, tick);
      assert.equal(scans.length, tick + 1);
      assert.equal(state!.loadWorktrees, loadWorktrees);
      assert.equal(state!.scheduleWorktreeRefresh, scheduleWorktreeRefresh);
    }

    await act(async () => state!.setBrowseWorktree({ projectId: "p1", path: "/removed", branch: "fix", dirName: "removed" }));
    const receipt = state!.handleRemoveWorktrees("p1", ["/removed"]);
    await render("A", false, 2);
    await act(async () => {
      removal.resolve({ repos: [], removed: ["/removed"] });
      await receipt;
    });
    assert.equal(state!.browseWorktree, null);
    assert.deepEqual(state!.worktreeRepos, []);

    await render("A", true, 2);
    scheduleWorktreeRefresh("A");
    await render("B", true, 2);
    const bSignal = signal;
    await act(async () => { t.mock.timers.runAll(); });
    assert.equal(bSignal?.aborted, false);
    await loadWorktrees("B");
    // Coalesced refresh queued during in-flight scan waits for debounce instead of immediate recursion.
    const pending2 = Promise.withResolvers<unknown[]>();
    let bSignal2: AbortSignal | undefined;
    const origGet = api.getTopicWorktrees;
    api.getTopicWorktrees = async (id: string, abort: AbortSignal, opts?: { summary?: boolean }) => {
      scans.push(id);
      summaryFlags.push(Boolean(opts?.summary));
      bSignal2 = abort;
      return pending2.promise;
    };
    await act(async () => { pending.resolve([]); });
    assert.deepEqual(scans, ["A", "A", "A", "A", "B"]);
    await act(async () => { t.mock.timers.tick(1499); });
    assert.deepEqual(scans, ["A", "A", "A", "A", "B"]);
    await act(async () => { t.mock.timers.tick(1); });
    assert.deepEqual(scans, ["A", "A", "A", "A", "B", "B"]);
    assert.equal(summaryFlags.every(Boolean), true);
    await render("B", false, 2);
    assert.equal(bSignal2?.aborted, true);

    // syncWorktrees strips cleanup metadata and aborts an in-flight summary; stale remove receipt under old projects is ignored.
    const pending3 = Promise.withResolvers<unknown[]>();
    let cSignal: AbortSignal | undefined;
    api.getTopicWorktrees = async (_id: string, abort: AbortSignal) => { cSignal = abort; return pending3.promise; };
    await render("C", true, 2);
    const fullRow = [{ projectId: "p1", repoPath: "/repo", isGitRepo: true, github: true, worktrees: [{ path: "/wt", branch: "two", head: "h1", isMain: false, lifecycle: "merged", removable: true, agents: [] }] }];
    await act(async () => state!.syncWorktrees("C", "/workspace/clowder", fullRow as never));
    assert.equal(cSignal?.aborted, true);
    assert.equal(state!.worktreeRepos[0].github, false);
    assert.equal(state!.worktreeRepos[0].worktrees[0].lifecycle, "");
    assert.equal(state!.worktreeRepos[0].worktrees[0].removable, false);
    await act(async () => { pending3.resolve([{ projectId: "p1", repoPath: "/repo", worktrees: [{ path: "/wt", branch: "one" }] }]); });
    assert.equal(state!.worktreeRepos[0].worktrees[0].branch, "two");
    // Removal receipt returning after the topic's attached projects changed must not overwrite under the new key.
    const removal2 = Promise.withResolvers<unknown>();
    api.removeTopicWorktrees = () => removal2.promise;
    const staleReceipt = state!.handleRemoveWorktrees("p1", ["/wt"]);
    api.getTopicWorktrees = async () => [{ projectId: "p1", repoPath: "/new", worktrees: [] }];
    await render("C", true, 2, "/tmp/project-new");
    await act(async () => {
      removal2.resolve({ repos: [{ projectId: "p1", repoPath: "/old", worktrees: [] }], removed: ["/wt"] });
      await staleReceipt;
    });
    assert.equal(state!.worktreeRepos[0]?.repoPath, "/new");

    api.getTopicWorktrees = origGet;
    await act(async () => { pending2.resolve([]); });
  });
});

test("open worktree popover checks PRs once per HEAD and keeps proofs across refreshes", async (t) => {
  await withViteSSR(async (vite) => {
    const { usePRVerification } = await vite.ssrLoadModule("/src/ui/WorktreePopover.tsx");
    const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
    const restore = installGlobals({ window: globalThis, HTMLIFrameElement: class {}, IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(Object.assign(new EventTarget(), {
      nodeType: 1, tagName: "DIV", ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement);
    t.after(async () => { await act(async () => root.unmount()); restore(); });

    const repoAt = (head: string, proof = {}) => ({
      projectId: "p1", repoPath: "/repo", mainBranch: "main", github: true,
      worktrees: [{ path: "/wt", branch: "fix/a", head, lifecycle: "unmerged", removable: false, ...proof }],
    });
    const calls: { signal: AbortSignal; reply: PromiseWithResolvers<unknown> }[] = [];
    api.verifyTopicWorktrees = (_topic: string, _project: string, _repo: string, signal: AbortSignal) => {
      const reply = Promise.withResolvers<unknown>();
      calls.push({ signal, reply });
      return reply.promise;
    };
    let state: ReturnType<typeof import("../src/ui/WorktreePopover.tsx").usePRVerification>;
    function Probe({ enabled, head, tick }: { enabled: boolean; head: string; tick: number }) {
      state = usePRVerification(enabled, "A", repoAt(head), tick);
      return null;
    }
    const render = (enabled: boolean, head: string, tick = 0) =>
      act(async () => root.render(createElement(Probe, { enabled, head, tick })));
    const row = () => state!.activeRepo!.worktrees[0];

    await render(false, "h1");
    assert.equal(calls.length, 0);
    await render(true, "h1");
    assert.equal(state!.verifying, true);
    await act(async () => calls[0].reply.resolve({ repos: [repoAt("h1", { lifecycle: "merged", removable: true, prNumber: 7 })] }));
    assert.equal(state!.verifying, false);
    assert.equal(row().prNumber, 7);
    assert.equal(row().removable, true);

    // Silent refreshes rebuild the repo object without changing any HEAD.
    await render(true, "h1");
    assert.equal(calls.length, 1);

    // Reopening checks again while the previous proof stays visible.
    await render(false, "h1");
    await render(true, "h1");
    assert.equal(calls.length, 2);
    assert.equal(row().prNumber, 7);

    // A new commit drops the proof at once and supersedes the pending request.
    await render(true, "h2");
    assert.equal(calls.length, 3);
    assert.equal(calls[1].signal.aborted, true);
    assert.equal(row().removable, false);

    await act(async () => calls[2].reply.reject(new Error("offline")));
    assert.equal(state!.verifying, false);
    assert.deepEqual(state!.hint, { prVerifyHint: "unavailable", prUnverifiedCount: 1 });
    await render(true, "h2");
    assert.equal(calls.length, 3);

    // An explicit refresh retries even when it merged into a silent scan and never toggled loading.
    await render(true, "h2", 1);
    assert.equal(calls.length, 4);
  });
});

test("worktree cleanup confirmation and topbar branch selection stay consistent across summary and detail", async () => {
  const { confirmedPaths, pickCurrentTopicWorktree, worktreeKey } = await import("../src/lib/worktree.ts");
  const row = (path: string, head = "h1", branch = "fix/a") => ({ path, head, branch }) as WorktreeEntry;
  const keys = [row("/a"), row("/b")].map(worktreeKey);
  assert.deepEqual(confirmedPaths(keys, [row("/b"), row("/a"), row("/late")]), ["/a", "/b"]);
  assert.equal(confirmedPaths(keys, [row("/a")]), null);
  assert.equal(confirmedPaths(keys, [row("/a"), row("/b", "h2")]), null);
  assert.equal(confirmedPaths(keys, [row("/a"), row("/b", "h1", "fix/other")]), null);
  assert.equal(confirmedPaths(null, [row("/a")]), null);

  const main = { path: "/repo", branch: "main", isMain: true, lifecycle: "main", removable: false, agents: [] } as unknown as WorktreeEntry;
  const alpha = { path: "/wt-a", branch: "feat/alpha", isMain: false, isCurrentTopic: true, lifecycle: "", removable: false, agents: [] } as unknown as WorktreeEntry;
  const beta = { path: "/wt-b", branch: "feat/beta", isMain: false, isCurrentTopic: true, lifecycle: "", removable: false, agents: [] } as unknown as WorktreeEntry;
  // Summary vs detail order (dirty beta sorted ahead of merged alpha) must pick the same topbar branch.
  assert.equal(pickCurrentTopicWorktree([alpha, beta], main)?.branch, "feat/alpha");
  assert.equal(pickCurrentTopicWorktree([{ ...beta, lifecycle: "dirty" }, { ...alpha, lifecycle: "merged" }], main)?.branch, "feat/alpha");
  // Active current-topic worktree always wins regardless of branch name or lifecycle.
  const activeBeta = { ...beta, agents: [{ agentId: "a1", displayName: "A", adapter: "mock", working: true }] };
  assert.equal(pickCurrentTopicWorktree([alpha, activeBeta], main)?.branch, "feat/beta");
  assert.equal(pickCurrentTopicWorktree([{ ...alpha, isCurrentTopic: false }], main)?.branch, "main");
});

test("open worktree popover overlays detail by identity, resists stale detail overtaking newer summary, and isolates cross-topic receipts", async (t) => {
  await withViteSSR(async (vite) => {
    const { useTopicWorktrees } = await vite.ssrLoadModule("/src/hooks/useTopicWorktrees.ts");
    const { useWorktreeDetail } = await vite.ssrLoadModule("/src/ui/WorktreePopover.tsx");
    const { confirmedPaths, worktreeKey } = await vite.ssrLoadModule("/src/lib/worktree.ts");
    const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
    const restore = installGlobals({ window: globalThis, HTMLIFrameElement: class {}, IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(Object.assign(new EventTarget(), {
      nodeType: 1, tagName: "DIV", ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement);
    t.after(async () => { await act(async () => root.unmount()); restore(); });

    const makeRepo = (
      branch: string,
      lifecycle: WorktreeEntry["lifecycle"],
      removable: boolean,
      opts: { working?: boolean; head?: string; mainHead?: string; extra?: WorktreeEntry[] } = {},
    ) => [{
      projectId: "p1", projectName: "app", projectPath: "/workspace/clowder", repoPath: "/repo", repoName: "app",
      isGitRepo: true, github: lifecycle !== "", mainBranch: "main",
      worktrees: [
        { path: "/repo", dirName: "repo", branch: "main", head: opts.mainHead ?? "m1", isMain: true, lifecycle: "main", removable: false, agents: [] },
        { path: "/wt", dirName: "wt", branch, head: opts.head ?? "h1", isMain: false, lifecycle, removable, agents: opts.working ? [{ agentId: "a1", displayName: "A", adapter: "mock", working: true }] : [] },
        ...(opts.extra ?? []),
      ],
    }];
    const calls: { topicId: string; summary: boolean; signal: AbortSignal; reply: PromiseWithResolvers<unknown[]> }[] = [];
    api.getTopicWorktrees = (topicId: string, signal: AbortSignal, opts?: { summary?: boolean }) => {
      const reply = Promise.withResolvers<unknown[]>();
      calls.push({ topicId, summary: Boolean(opts?.summary), signal, reply });
      return reply.promise;
    };

    let wt!: ReturnType<typeof import("../src/hooks/useTopicWorktrees.ts").useTopicWorktrees>;
    let detail!: ReturnType<typeof import("../src/ui/WorktreePopover.tsx").useWorktreeDetail>;
    function Probe({ open, topicId, tick }: { open: boolean; topicId: string; tick: number }) {
      const topic = makeTopic({ id: topicId, projects: [makeProject()] });
      wt = useTopicWorktrees({ activeTopic: topic, activeTopicId: topicId, viewingActiveChat: true, creatingNewTopic: false, fsReconnectTick: 0 });
      detail = useWorktreeDetail(open, topicId, "/workspace/clowder", tick, wt.worktreeRepos, wt.syncWorktrees);
      return null;
    }
    const render = (open: boolean, topicId: string, tick = 0) =>
      act(async () => root.render(createElement(Probe, { open, topicId, tick })));
    const row = () => detail.detailRepos![0].worktrees[1];

    // 1. Initial background summary loads "one" (summary=true); opening loads full detail "done" and syncs equal-count switch.
    await render(false, "A");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].summary, true);
    await act(async () => calls[0].reply.resolve(makeRepo("one", "", false)));
    assert.equal(wt.worktreeRepos[0].worktrees[1].branch, "one");

    await render(true, "A");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].summary, false);
    assert.equal(detail.detailRepos, null);
    await act(async () => calls[1].reply.resolve(makeRepo("done", "merged", true)));
    assert.equal(wt.worktreeRepos[0].worktrees[1].branch, "done");
    assert.equal(wt.worktreeRepos[0].worktrees[1].removable, false);
    assert.equal(row().removable, true);
    const confirmKey = worktreeKey(row());

    // 2. Forward order: identical idle summary preserves detail & confirmation; switching branch (same HEAD) or becoming active invalidates it.
    await act(async () => { void wt.loadWorktrees("A"); });
    await act(async () => calls[2].reply.resolve(makeRepo("done", "", false)));
    assert.equal(row().removable, true);
    assert.deepEqual(confirmedPaths([confirmKey], detail.detailRepos![0].worktrees.filter((w) => w.removable)), ["/wt"]);

    await act(async () => { void wt.loadWorktrees("A"); });
    await act(async () => calls[3].reply.resolve(makeRepo("next", "", false)));
    assert.equal(row().branch, "next");
    assert.equal(row().removable, false);
    assert.equal(confirmedPaths([confirmKey], detail.detailRepos![0].worktrees.filter((w) => w.removable)), null);

    await act(async () => { void wt.loadWorktrees("A"); });
    await act(async () => calls[4].reply.resolve(makeRepo("done", "", false, { working: true })));
    assert.equal(row().removable, false);

    // 3. Reverse order (slow detail vs newer summary): slow detail started BEFORE newer summary must NEVER revert "next" back to "done".
    await render(false, "A");
    await render(true, "A");
    const slowDetail = calls[5];
    assert.equal(slowDetail.summary, false);
    const otherRow = (lc: WorktreeEntry["lifecycle"]) => ({ path: "/wt-other", dirName: "wt-other", branch: "feat/other", head: "h2", isMain: false, lifecycle: lc, removable: false, agents: [] } as WorktreeEntry);
    await act(async () => { void wt.loadWorktrees("A"); });
    const newerSummary = calls[6];
    assert.equal(newerSummary.summary, true);
    await act(async () => newerSummary.reply.resolve(makeRepo("next", "", false, { extra: [otherRow("")] })));
    assert.equal(wt.worktreeRepos[0].worktrees[1].branch, "next");
    // Slow detail returns late with stale "done/merged/true" + unchanged "other/unmerged".
    await act(async () => slowDetail.reply.resolve(makeRepo("done", "merged", true, { extra: [otherRow("unmerged")] })));
    assert.equal(wt.worktreeRepos[0].worktrees[1].branch, "next");
    assert.equal(row().branch, "next");
    assert.equal(row().lifecycle, "");
    assert.equal(row().removable, false);
    assert.equal(confirmedPaths([confirmKey], detail.detailRepos![0].worktrees.filter((w) => w.removable)), null);
    assert.equal(detail.detailRepos![0].worktrees[2].lifecycle, "unmerged");

    // Main HEAD moving invalidates prior detail for that repo.
    await act(async () => { void wt.loadWorktrees("A"); });
    await act(async () => calls[7].reply.resolve(makeRepo("done", "", false, { mainHead: "m2", extra: [otherRow("")] })));
    assert.equal(detail.detailRepos![0].worktrees[2].lifecycle, "");

    // 4. Switching to topic B starts B's detail fetch; a late topic-A removal receipt must NOT abort B.
    await render(true, "B");
    const bDetail = calls.findLast((c) => c.topicId === "B" && !c.summary)!;
    await act(async () => detail.applyDetail("A", "/workspace/clowder", makeRepo("done", "unmerged", false, { head: "h9" }) as never));
    assert.equal(bDetail.signal.aborted, false);
    await act(async () => bDetail.reply.resolve(makeRepo("done", "merged", true)));
    assert.equal(row().removable, true);

    // 5. Closing aborts in-flight detail fetch and drops stale detail.
    await render(true, "B", 1);
    const closingDetail = calls.at(-1)!;
    await render(false, "B", 1);
    assert.equal(closingDetail.signal.aborted, true);
    await act(async () => closingDetail.reply.resolve(makeRepo("done", "merged", true)));
    assert.equal(detail.detailRepos, null);
  });
});

test("multi-worktree change grouping prioritizes current topic, preserves committed-only hints, and collapses clean repos", async () => {
  const { partitionChangeRepos, pickDefaultExpandedChangePath } = await import("../src/components/scene/sceneUtils.ts");
  const file = (relPath: string) => ({
    path: `/wt/${relPath}`,
    relPath,
    status: "M",
    staged: false,
    unstaged: true,
    additions: 3,
    deletions: 1,
  });
  const repos = [
    { projectId: "p1", projectName: "app", projectPath: "/repo", dirName: "app", isGitRepo: true, isMain: true, branch: "main", files: [] },
    { projectId: "p1", projectName: "app", projectPath: "/repo-a", dirName: "app-a", isGitRepo: true, isWorktree: true, branch: "feat/other", files: [file("a.ts"), file("b.ts")] },
    { projectId: "p1", projectName: "app", projectPath: "/repo-cur", dirName: "app-cur", isGitRepo: true, isWorktree: true, isCurrentTopic: true, branch: "feat/cur", topicTitle: "Current", files: [file("cur.ts")] },
    { projectId: "p1", projectName: "app", projectPath: "/repo-com", dirName: "app-com", isGitRepo: true, isWorktree: true, branch: "fix/committed", aheadMain: 2, files: [] },
  ];

  const working = partitionChangeRepos(repos, "working", "");
  assert.equal(working.isMultiGroup, true);
  assert.equal(working.showRepoName, false);
  assert.deepEqual(working.activeGroups.map((g) => g.repo.branch), ["feat/cur", "feat/other", "fix/committed"]);
  assert.equal(working.activeGroups[2].committedOnly, true);
  assert.deepEqual(working.cleanRepos.map((r) => r.branch), ["main"]);
  assert.equal(pickDefaultExpandedChangePath(working.activeGroups), "/repo-cur");

  // Search matches by branch name as well as file path.
  const searchBranch = partitionChangeRepos(repos, "working", "committed");
  assert.deepEqual(searchBranch.activeGroups.map((g) => g.repo.branch), ["fix/committed"]);
  const searchFile = partitionChangeRepos(repos, "working", "a.ts");
  assert.deepEqual(searchFile.activeGroups.map((g) => [g.repo.branch, g.files.map((f) => f.relPath)]), [["feat/other", ["a.ts"]]]);

  // Single non-worktree repo stays ungrouped (flat).
  const single = partitionChangeRepos([{ ...repos[0], files: [file("only.ts")] }], "working", "");
  assert.equal(single.isMultiGroup, false);
  assert.equal(single.showRepoName, false);
  assert.equal(single.cleanRepos.length, 0);

  // Main repo + submodules enables repo-name titles, keeps errored submodules active, and collapses clean ones.
  const subRepos = [
    { projectId: "p1", projectName: "super", projectPath: "/super", dirName: "super", isGitRepo: true, isMain: true, branch: "main", files: [] },
    { projectId: "p1", projectName: "libs/alpha", projectPath: "/super/libs/alpha", dirName: "libs/alpha", isGitRepo: true, isSubmodule: true, branch: "main", files: [file("a.go")] },
    { projectId: "p1", projectName: "libs/beta", projectPath: "/super/libs/beta", dirName: "libs/beta", isGitRepo: true, isSubmodule: true, branch: "main", files: [] },
    { projectId: "p1", projectName: "libs/locked", projectPath: "/super/libs/locked", dirName: "libs/locked", isGitRepo: true, isSubmodule: true, branch: "", files: [], error: "Git 索引被锁定（index.lock）", errorCode: "locked" },
  ];
  const subView = partitionChangeRepos(subRepos, "working", "");
  assert.equal(subView.isMultiGroup, true);
  assert.equal(subView.showRepoName, true);
  assert.deepEqual(subView.activeGroups.map((g) => g.repo.dirName), ["libs/alpha", "libs/locked"]);
  assert.deepEqual(subView.cleanRepos.map((r) => r.dirName), ["libs/beta", "super"]);
  assert.deepEqual(partitionChangeRepos(subRepos, "working", "locked").activeGroups.map((g) => g.repo.dirName), ["libs/locked"]);
});

test("scene git changes issues 1 status call on topic switch and refreshes git subdirs and newly attached repos", async (t) => {
  await withViteSSR(async (vite) => {
    const { useTopicWorktrees } = await vite.ssrLoadModule("/src/hooks/useTopicWorktrees.ts");
    const { useSceneGitChanges } = await vite.ssrLoadModule("/src/components/scene/ScenePanel.tsx");
    const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
    const restore = installGlobals({ window: globalThis, HTMLIFrameElement: class {}, IS_REACT_ACT_ENVIRONMENT: true });
    const root = createRoot(Object.assign(new EventTarget(), {
      nodeType: 1, tagName: "DIV", ownerDocument: new EventTarget(),
    }) as unknown as HTMLElement);
    t.after(async () => { await act(async () => root.unmount()); restore(); });

    const gitCalls: string[] = [];
    let wtReply: unknown[] = [{ projectId: "p1", isGitRepo: true, worktrees: [] }];
    let gitReply: unknown[] = [{ projectId: "p1", isGitRepo: true, files: [{ relPath: "a.ts" }] }];
    api.getTopicWorktrees = async () => [...wtReply];
    api.getTopicGitStatus = async (id: string) => { gitCalls.push(id); return [...gitReply]; };

    let wtState!: ReturnType<typeof import("../src/hooks/useTopicWorktrees.ts").useTopicWorktrees>;
    let gitState!: ReturnType<typeof import("../src/components/scene/ScenePanel.tsx").useSceneGitChanges>;
    function Probe({ id, projects }: { id: string; projects: ReturnType<typeof makeProject>[] }) {
      const topic = makeTopic({ id, projects });
      wtState = useTopicWorktrees({ activeTopic: topic, activeTopicId: id, viewingActiveChat: true, creatingNewTopic: false, fsReconnectTick: 0 });
      gitState = useSceneGitChanges(id, projects.map((p) => p.path).join("\0"), 0, wtState.worktreeReposSnapshot);
      return null;
    }
    const render = (id: string, projects: ReturnType<typeof makeProject>[]) =>
      act(async () => root.render(createElement(Probe, { id, projects })));

    // 1. Switching between two Git topics triggers exactly 1 /git/status per topic (not 3).
    await render("A", [makeProject({ id: "p1", path: "/repo-a" })]);
    assert.deepEqual(gitCalls, ["A"]);
    await render("B", [makeProject({ id: "p2", path: "/repo-b" })]);
    assert.deepEqual(gitCalls, ["A", "B"]);

    // 2. Git subdir returns worktrees=[] while git/status has isGitRepo=true; subsequent refreshes must still update.
    wtReply = [];
    gitReply = [{ projectId: "p3", isGitRepo: true, files: [{ relPath: "sub.ts" }] }];
    await render("C", [makeProject({ id: "p3", path: "/repo/sub" })]);
    assert.equal(gitState.changeCount, 1);
    gitReply = [{ projectId: "p3", isGitRepo: true, files: [{ relPath: "sub.ts" }, { relPath: "sub2.ts" }] }];
    await act(async () => { await wtState.loadWorktrees("C"); });
    assert.equal(gitState.changeCount, 2);

    // 3. Plain non-git dir skips empty refreshes, then adding a Git repo refreshes immediately.
    wtReply = [];
    gitReply = [{ projectId: "p4", isGitRepo: false, files: [] }];
    await render("D", [makeProject({ id: "p4", path: "/plain" })]);
    const callsBefore = gitCalls.length;
    await act(async () => { await wtState.loadWorktrees("D"); });
    assert.equal(gitCalls.length, callsBefore);
    wtReply = [{ projectId: "p5", isGitRepo: true, worktrees: [] }];
    gitReply = [{ projectId: "p4", isGitRepo: false, files: [] }, { projectId: "p5", isGitRepo: true, files: [{ relPath: "new.ts" }] }];
    await render("D", [makeProject({ id: "p4", path: "/plain" }), makeProject({ id: "p5", path: "/git-added" })]);
    assert.equal(gitState.changeCount, 1);
    assert.equal(gitCalls.length, callsBefore + 1);
  });
});
