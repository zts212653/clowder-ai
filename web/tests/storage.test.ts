import test from "node:test";
import assert from "node:assert/strict";
import { isOpenPRWorktree, buildCleanupReceipt, reviewStorageCount, worktreeLabel, activeCleanableStorageCount, applyStorageScanEvent, isEntryCached, isGroupCached, isStorageErrorVisible, shellCleanupCounts, storageErrorKey, storageUpdate, cleanableStorageCount, cleanupReason, groupSize, aggregateStorage, canRevealStorage, storageRepos, canPrioritize, mergedWorktrees, storageRows, storageSelection, storageSize, storageCategoryKey, storageEntryTier, storageDisplayParts, sortStorageRows } from "../src/lib/storage.ts";
import { verifiedHeads, selectedRepository, canBrowseWorktree, isBulkRemovable } from "../src/lib/worktree.ts";
import type { WorktreeEntry, ProjectWorktrees, StorageSnapshot, StorageEntry } from "../src/lib/api.ts";

test("batch cleanup includes only visible worktrees eligible for cleanup", () => {
  const row = { group: "worktrees", cleanKind: "merged_worktree", projectId: "project",
    category: "", path: "/repo/a", name: "feature" } as StorageEntry;
  const entries = [row, { ...row, name: "hidden" }, { ...row, cleanKind: "" }];
  assert.deepEqual(mergedWorktrees(storageRows(entries, "", "feature", false)), [row]);
  assert.deepEqual(mergedWorktrees(storageRows(entries, "cli", "", true)), []);
});

test("storage combines group, localized name, path and safe cleanup filters without reordering the snapshot", () => {
  const entries = [
    { group: "cli", name: "Gemini", path: "/home/.gemini", category: "gemini", bytes: 1 },
    { group: "clowder", name: "Logs", path: "/home/server.log.1", category: "logs", cleanKind: "rotated_log", bytes: 1024 },
  ] as StorageEntry[];
  assert.deepEqual(storageRows(entries, "", " HOME ", false), [entries[1], entries[0]]);
  assert.deepEqual(storageRows(entries, "cli", "", true), []);
  assert.deepEqual(storageRows(entries, "", "LOGS", true), [entries[1]]);
  assert.equal(storageSize(1536), "1.5 KB");
  assert.equal(storageSize(0), "0 B");
});

test("same-project repositories stay separate and incomplete roots can be prioritized", () => {
  const rows = ["partial", "complete", "unmeasured"].map((sizeState, i) => ({
    projectId: "parent", repoPath: i === 1 ? "/b" : "/a", sizeState,
  })) as StorageEntry[];
  const repos = storageRepos(rows);
  assert.deepEqual(repos.get("/a"), [rows[0], rows[2]]);
  assert.deepEqual(rows.filter(canPrioritize), repos.get("/a"));
});

test("switching siblings uses repository paths and respects file access", () => {
  const repos = ["/a", "/b"].map(repoPath => ({ projectId: "parent", repoPath })) as ProjectWorktrees[];
  assert.equal(selectedRepository(repos, "/b"), repos[1]);
  assert.equal(selectedRepository(repos, "/gone"), repos[0]);
  assert.equal(canBrowseWorktree({ browsable: false }), false);
  assert.equal(canBrowseWorktree({ browsable: true, prunable: true }), false);
  assert.equal(canBrowseWorktree({}), true);
});

test("truncated orphan folders cannot be prioritized independently of their scan root", () => {
  for (const category of ["works", "attachments", "visuals"]) {
    const root = { group: "clowder", category, sizeState: "partial", cleanKind: "" } as StorageEntry;
    assert.equal(canPrioritize(root), true);
    assert.equal(canPrioritize({ ...root, orphan: true }), false);
  }
});

test("only PR-confirmed worktrees carry an expected HEAD to removal", () => {
  const rows = [{ path: "/a", head: "abc", prNumber: 129 }, { path: "/b", head: "def" }] as WorktreeEntry[];
  assert.deepEqual(verifiedHeads(rows), { "/a": "abc" });
});

test("memory and config aggregate real paths without hiding searchable files or granting cleanup", () => {
  const entries = ["memory.db", "memory.db-wal", "memory.db-shm", "feedback.json", "friends.json", "relay.json", "server.json"]
    .map((file, i) => ({ path: "/data/" + file, group: "clowder", category: i < 3 ? "memory" : "config",
      name: "data", bytes: 2, files: 1, skippedCount: 0, unreadableCount: 0 } as StorageEntry));
  const rows = aggregateStorage(entries);
  assert.deepEqual(rows.map(r => [r.bytes, r.files, r.path]), [[6, 3, entries[0].path], [8, 4, entries[3].path]]);
  assert.deepEqual(storageRows(rows, "", "server.json", false), [rows[1]]);
  const shell = { ...entries[0], group: "untracked", bytes: 0, sizeState: "unmeasured" } as StorageEntry;
  assert.deepEqual(storageRows([...rows, shell], "", "", true), []);
  assert.equal(canPrioritize(shell), true);
  assert.equal(canPrioritize({ ...shell, pathExists: false }), false);
});

test("mixed cache snapshot unlocks only freshly scanned groups and entries", () => {
  const freshWT = { group: "worktrees", category: "", path: "/wt/a", bytes: 10, cached: false, sizeState: "complete" } as StorageEntry;
  const cachedClowder = { group: "clowder", category: "logs", path: "/data/server.log.1", bytes: 20, cached: true, sizeState: "complete" } as StorageEntry;
  const snap = {
    status: "done",
    cached: false,
    groups: {
      worktrees: { cached: false, completeCount: 1, totalCount: 1 },
      clowder: { cached: true, completeCount: 1, totalCount: 1 },
    },
    entries: [freshWT, cachedClowder],
  } as unknown as StorageSnapshot;
  assert.equal(isEntryCached(freshWT, snap), false);
  assert.equal(isEntryCached(cachedClowder, snap), true);
  assert.equal(isGroupCached("worktrees", [freshWT], snap), false);
  assert.equal(isGroupCached("clowder", [cachedClowder], snap), true);
  assert.equal(canRevealStorage(freshWT, isEntryCached(freshWT, snap)), true);
  assert.equal(canRevealStorage(cachedClowder, isEntryCached(cachedClowder, snap)), false);
});

test("shellCleanupCounts distinguishes live removable shells from cached shells", () => {
  const liveShell = {
    group: "untracked", category: "empty_dir", path: "/wt/empty-live",
    bytes: 0, cleanKind: "untracked_shell", cached: false, sizeState: "complete",
  } as StorageEntry;
  const cachedShell = {
    group: "untracked", category: "link_shell", path: "/wt/link-cached",
    bytes: 0, cleanKind: "untracked_shell", cached: true, sizeState: "complete",
  } as StorageEntry;
  const readOnly = {
    group: "untracked", category: "empty_dir", path: "/wt/read-only",
    bytes: 0, cleanKind: "", cached: false, sizeState: "complete",
  } as StorageEntry;
  assert.deepEqual(shellCleanupCounts([liveShell, cachedShell, readOnly]), { removable: 1, cached: 1 });
  assert.deepEqual(shellCleanupCounts([cachedShell]), { removable: 0, cached: 1 });
  assert.deepEqual(shellCleanupCounts([liveShell]), { removable: 1, cached: 0 });
  assert.deepEqual(shellCleanupCounts([]), { removable: 0, cached: 0 });
  assert.equal(activeCleanableStorageCount([readOnly]), 0);
  assert.equal(activeCleanableStorageCount([cachedShell]), 0);
  assert.equal(activeCleanableStorageCount([liveShell, cachedShell, readOnly]), 1);
  assert.equal(cleanableStorageCount([readOnly]), 0);
});

test("unmeasured CLI entries disable prioritize and reveal actions", () => {
  const cli = { group: "cli", category: "codex", path: "/home/.codex", sizeState: "unmeasured" } as StorageEntry;
  assert.equal(canPrioritize(cli), false);
  assert.equal(canRevealStorage(cli, false), false);
  assert.equal(canRevealStorage({ ...cli, sizeState: "complete" }, false), true);
});

test("aggregate reveal selects a usable member and disables unavailable groups", () => {
  const skipped = { group: "clowder", category: "config", path: "/data/feedback.json",
    skippedCount: 1, unreadableCount: 0, files: 0, bytes: 0 } as StorageEntry;
  const valid = { ...skipped, path: "/data/relay.json", skippedCount: 0 };
  const denied = { ...valid, path: "/data/server.json", unreadableCount: 1, sizeState: "partial" as const };
  const [row] = aggregateStorage([skipped, valid, denied]);
  assert.equal(row.path, valid.path);
  assert.equal(canRevealStorage(row), true);
  assert.equal(canRevealStorage(aggregateStorage([skipped, denied])[0]), false);
  assert.equal(canRevealStorage(aggregateStorage([skipped])[0]), false);
});

test("failed cleanup stays only in all", () => {
  const failed = { group: "worktrees", category: "worktree", name: "feat-a", path: "/work/a", bytes: 0, pathExists: false } as StorageEntry;
  const remaining = { ...failed, path: "/work/b", bytes: 50, cleanKind: "merged_worktree" };
  const entries = [remaining, failed];
  assert.deepEqual(storageRows(entries, "worktrees", "feat", false), [remaining, failed]);
  assert.deepEqual(storageRows(entries, "cli", "feat", true), []);
  assert.deepEqual(storageRows(entries, "worktrees", "other", false), []);
  assert.deepEqual(storageRows(entries, "worktrees", "feat", true), [remaining]);
  assert.equal(canRevealStorage(failed), false);
  for (const code of ["cleaning_busy", "scanning_busy", "stale_target"]) assert.equal(cleanupReason(code), code);
});

test("progress leaves the list intact and unknown sizes never read as zero", () => {
  const item = { sizeState: "unmeasured" } as StorageEntry;
  const prev = { entries: [item], status: "done" } as StorageSnapshot;
  assert.equal(storageUpdate(prev, { cleanup: { phase: "removing" } } as StorageSnapshot), prev);
  const previous = { ...prev, entries: [{ ...item, cleanKind: "merged_worktree" }] };
  const scanning = storageUpdate(previous, { status: "scanning" } as StorageSnapshot);
  const inventory = storageUpdate(scanning, { status: "scanning", entries: [item] } as StorageSnapshot);
  assert.equal(inventory?.entries, previous.entries);
  const group = { status: "scanning", groups: {}, entries: [item] } as StorageSnapshot;
  assert.equal(storageUpdate(scanning, group), group);
  assert.equal(storageUpdate(inventory, prev), prev);
  assert.equal(groupSize([item], 0, "?"), "?");
  assert.equal(groupSize([item, { ...item, sizeState: "complete" }], 1024, "?"), "≥ 1 KB");
  assert.equal(groupSize([{ ...item, sizeState: "complete" }], 0, "?"), "0 B");
});

test("cached snapshot preserves entries and summary during refresh, blocks reveal, and excludes cached targets", () => {
  const cachedEntry = {
    group: "clowder", name: "Logs", path: "/data/server.log.1", category: "logs",
    cleanKind: "rotated_log", bytes: 2048, sizeState: "complete",
  } as StorageEntry;
  const cached = {
    status: "done", cached: true, scannedAt: "2026-12-22T06:00:00Z",
    bytes: 2048, cleanBytes: 2048, files: 1, entries: [cachedEntry],
  } as StorageSnapshot;
  assert.equal(cleanableStorageCount([cachedEntry], cached), 0);
  assert.deepEqual(storageRows([cachedEntry], "", "", true, cached), []);
  assert.equal(canRevealStorage(cachedEntry, true), false);
  assert.equal(canRevealStorage(cachedEntry, false), true);
  const refreshing = storageUpdate(cached, {
    status: "scanning", current: "cli", files: 10, bytes: 4096,
    scan: { current: "cli", files: 10, bytes: 4096 },
  } as StorageSnapshot);
  assert.equal(refreshing?.cached, true);
  assert.equal(refreshing?.bytes, 2048);
  assert.equal(refreshing?.entries, cached.entries);
  assert.equal(refreshing?.scan?.files, 10);
});

test("lightweight scan progress never advances revision ahead of an in-flight cached response", () => {
  const cachedEntry = {
    group: "clowder", name: "Logs", path: "/data/server.log.1", category: "logs",
    bytes: 1024, sizeState: "complete",
  } as StorageEntry;
  const cached = {
    status: "done", cached: true, scannedAt: "2026-12-22T06:00:00Z",
    bytes: 1024, cleanBytes: 0, files: 1, entries: [cachedEntry],
  } as StorageSnapshot;
  const lightweight = {
    status: "scanning", current: "cli", files: 12, bytes: 2048,
    scan: { current: "cli", files: 12, bytes: 2048 },
  } as StorageSnapshot;

  // In-flight auto-scan request captured revision = 1.
  const requestRevision = 1;
  let state: { revision: number; snapshot?: StorageSnapshot } = { revision: requestRevision };
  const progressSeen: StorageSnapshot[] = [];

  // Cleanup-only event is ignored and never bumps revision.
  state = applyStorageScanEvent(state, { cleanup: { phase: "removing" } } as StorageSnapshot, p => progressSeen.push(p));
  assert.equal(state.revision, requestRevision);
  assert.equal(progressSeen.length, 0);

  // Lightweight SSE arrives before HTTP response: progress updates, revision stays unchanged.
  state = applyStorageScanEvent(state, lightweight, p => progressSeen.push(p));
  assert.equal(state.revision, requestRevision);
  assert.equal(progressSeen.length, 1);
  assert.equal(progressSeen[0].files, 12);

  // Cached HTTP response is still current and commits cleanly.
  assert.equal(requestRevision === state.revision, true);
  state = { revision: state.revision, snapshot: storageUpdate(state.snapshot, cached) };
  assert.deepEqual(state.snapshot?.entries, [cachedEntry]);

  // A full scanning snapshot (with entries) does advance revision while preserving cached rows.
  state = applyStorageScanEvent(state, { status: "scanning", entries: [{ ...cachedEntry, bytes: 9999 }] } as StorageSnapshot);
  assert.equal(state.revision, requestRevision + 1);
  assert.deepEqual(state.snapshot?.entries, [cachedEntry]);
});

test("dismissed storage error stays hidden until reset and reappears if the same error recurs", () => {
  const errSnap = { status: "error", error: "scan failed" } as StorageSnapshot;
  const key = storageErrorKey(errSnap);

  assert.equal(isStorageErrorVisible(true, errSnap, ""), true);
  assert.equal(isStorageErrorVisible(true, errSnap, key), false);
  // A distinct error is not suppressed by the previously dismissed error.
  assert.equal(isStorageErrorVisible(true, { status: "error", error: "permission denied" } as StorageSnapshot, key), true);
  // Resetting dismissedError on manual rescan makes the same recurring error visible again.
  assert.equal(isStorageErrorVisible(true, errSnap, ""), true);
  // Non-error or missing summary never shows the error banner.
  assert.equal(isStorageErrorVisible(true, { status: "done", error: "scan failed" } as StorageSnapshot, ""), false);
  assert.equal(isStorageErrorVisible(false, errSnap, ""), false);
});

test("historical PR facts preserve dirty state and confer no cleanup permission", () => {
  const entry = { group: "worktrees", lifecycle: "dirty", pr: { state: "MERGED", number: 15, different: true } } as StorageEntry;
  const label = worktreeLabel(entry, "dirty", (_, en) => en);
  assert.match(label, /dirty.*#15/);
  assert.deepEqual(mergedWorktrees([entry]), []);
});

test("recommendations exclude shared caches, ordinary folders and risky worktrees", () => {
  const entries = ["go_cache", "shared_go_cache", "untracked_directory", "force_worktree", "keep_branch_worktree"].map((cleanKind, bytes) => ({ cleanKind, bytes } as StorageEntry));
  assert.deepEqual(storageRows(entries, "", "", "review"), entries.slice(1).reverse());
  assert.deepEqual(storageRows(entries, "", "", true), entries.slice(0, 1));
});

test("16 worktrees across projects include open PRs in review and respect scoped cache", () => {
  const entries = Array.from({ length: 16 }, (_, i) => ({
    group: "worktrees", projectId: i % 2 ? "plugin" : "main", name: "work-" + i,
    path: "/repo/" + i, bytes: i,
    cleanKind: i < 5 ? "keep_branch_worktree" : i < 12 ? "force_worktree" : "",
    pr: i < 2 ? { state: "OPEN", number: [232, 5][i] } : undefined,
  } as StorageEntry));
  assert.equal(storageRows(entries, "", "", false).length, 16);
  assert.equal(cleanableStorageCount(entries), 0);
  assert.equal(reviewStorageCount(entries), 12);
  assert.deepEqual(storageRows(entries, "", "", "review"), entries.slice(0, 12).reverse());
  const snap = { cached: true } as StorageSnapshot;
  const batch = entries.slice(2, 4).map((e, i) => ({ ...e, cleanKind: "merged_worktree", cached: i === 0 ? false : undefined }));
  assert.deepEqual(mergedWorktrees(batch, snap), [batch[0]]);
  assert.equal(activeCleanableStorageCount(batch, snap), 1);
  assert.equal(reviewStorageCount(entries, snap), 0);
});

test("cleanup receipts count only returned results, including stopped and interrupted runs", () => {
  const targets = Array.from({ length: 5 }, (_, i) => ({ path: "/repo/" + i } as StorageEntry));
  const results = targets.map((e, i) => ({ path: e.path, branchStatus: i === 0 ? "kept" as const : undefined, removed: i !== 3 }));
  for (const done of [0, 3, 4, 5]) {
    const r = buildCleanupReceipt(targets, results.slice(0, done));
    assert.equal(r.total, r.removed + r.skipped.length + r.remaining);
    assert.equal(r.remaining, 5 - done);
    assert.equal(r.kept.length, done ? 1 : 0);
    assert.deepEqual(r.skipped.map(e => e.path), done >= 4 ? ["/repo/3"] : []);
  }
});

test("dirty open PR requires review", () => {
  const e = { group: "worktrees", cleanKind: "force_worktree", lifecycle: "dirty", pr: { number: 232, state: "OPEN" } } as StorageEntry;
  assert.ok(isOpenPRWorktree(e));
  assert.equal(reviewStorageCount([e]), 1);
  assert.deepEqual(mergedWorktrees([e]), []);
});

test("worktrees without commits are never cleaned in bulk", () => {
  const e = { group: "worktrees", cleanKind: "merged_worktree", lifecycle: "no_commits", projectId: "p" } as StorageEntry;
  assert.deepEqual([reviewStorageCount([e]), cleanableStorageCount([e])], [1, 0]);
  assert.deepEqual(["merged", "no_commits"].map(lifecycle => isBulkRemovable({ removable: true, lifecycle } as WorktreeEntry)), [true, false]);
});

test("ranked storage display parts, tiers, sorting, and repoName search work together", () => {
  const mainRepo = {
    group: "worktrees", lifecycle: "main", repoName: "heinote", name: "main",
    path: "/repos/heinote", category: "", bytes: 800, modTime: 100, cleanKind: "",
  } as StorageEntry;
  const featureWt = {
    group: "worktrees", lifecycle: "merged", repoName: "live-mind", name: "exp-v1",
    path: "/repos/wt/exp-v1", category: "", bytes: 500, modTime: 300,
    cleanKind: "merged_worktree", worktreeStatus: { count: 0, ignored: ["results/"] },
  } as StorageEntry;
  const unmeasuredCli = {
    group: "cli", lifecycle: "", name: "Codex", path: "/home/.codex",
    category: "codex", bytes: 0, sizeState: "unmeasured", modTime: 200, cleanKind: "",
  } as StorageEntry;
  const shell = {
    group: "untracked", lifecycle: "", name: "empty-build", path: "/repos/empty-build",
    category: "empty_dir", bytes: 0, sizeState: "complete", modTime: 50, cleanKind: "untracked_shell",
  } as StorageEntry;

  assert.deepEqual(storageDisplayParts(mainRepo), { title: "heinote", fullTitle: "heinote" });
  assert.deepEqual(storageDisplayParts(featureWt), { prefix: "live-mind", title: "exp-v1", fullTitle: "live-mind / exp-v1" });
  assert.equal(storageCategoryKey(shell), "worktrees");
  assert.equal(storageEntryTier(mainRepo), "fixed");
  assert.equal(storageEntryTier(featureWt), "review");
  assert.equal(storageEntryTier(shell), "rec");

  // Searching by repoName matches worktrees even when path omits the repo name.
  assert.deepEqual(storageRows([mainRepo, featureWt], "", "live-mind", false), [featureWt]);

  // Size sorting places unmeasured items last in both ascending and descending orders.
  const bySizeDesc = sortStorageRows([unmeasuredCli, shell, featureWt, mainRepo], "bytes", true);
  assert.deepEqual(bySizeDesc.map(e => e.name), ["main", "exp-v1", "empty-build", "Codex"]);
  const bySizeAsc = sortStorageRows([unmeasuredCli, shell, featureWt, mainRepo], "bytes", false);
  assert.deepEqual(bySizeAsc.map(e => e.name), ["empty-build", "exp-v1", "main", "Codex"]);

  // ModTime and name sorting honor direction.
  const byModDesc = sortStorageRows([mainRepo, featureWt, unmeasuredCli, shell], "mod", true);
  assert.deepEqual(byModDesc.map(e => e.name), ["exp-v1", "Codex", "main", "empty-build"]);
  const byNameAsc = sortStorageRows([mainRepo, featureWt, unmeasuredCli], "name", false, "en-US");
  assert.deepEqual(byNameAsc.map(e => e.name), ["Codex", "main", "exp-v1"]);
});

test("storage selection reports only picked rows hidden by search, group or review filters", () => {
  const log = { group: "clowder", category: "logs", name: "Log", path: "/server.log", cleanKind: "rotated_log", bytes: 2 } as StorageEntry;
  const cache = { group: "build", category: "go", name: "Go", path: "/build", cleanKind: "shared_go_cache", bytes: 8 } as StorageEntry;
  const rows = [log, cache, { ...log, path: "/other.log" }];
  const picked = [log, cache];
  const subset = (group: string, query: string, only: boolean | "review") => storageSelection(picked, storageRows(rows, group, query, only));
  assert.deepEqual(subset("", "server", false), { hidden: [cache], bytes: 8 });
  assert.deepEqual(subset("build", "", false), { hidden: [log], bytes: 2 });
  assert.deepEqual(subset("", "", "review"), { hidden: [log], bytes: 2 });
  assert.deepEqual(subset("", "no-results", false), { hidden: [log, cache], bytes: 10 });
  assert.deepEqual(subset("", "", false), { hidden: [], bytes: 0 });
  assert.deepEqual(storageSelection([], rows), { hidden: [], bytes: 0 });
  assert.deepEqual(storageSelection(picked, [{ ...cache }, { ...log, modTime: 1 }]), { hidden: [log], bytes: 2 });
  assert.deepEqual(picked, [log, cache]);
});
