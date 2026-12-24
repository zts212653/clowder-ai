import test from "node:test";
import assert from "node:assert/strict";
import { createCleanupStore, isOpenPRWorktree, buildCleanupReceipt, reviewStorageCount, worktreeLabel, activeCleanableStorageCount, applyStorageScanEvent, isEntryCached, isGroupCached, isStorageErrorVisible, shellCleanupCounts, storageErrorKey, storageUpdate, cleanableStorageCount, cleanupReason, groupSize, aggregateStorage, canRevealStorage, storageRepos, canPrioritize, mergedWorktrees, storageRows, storageSize } from "../src/lib/storage.ts";
import { verifiedHeads, selectedRepository, canBrowseWorktree } from "../src/lib/worktree.ts";
import type { WorktreeEntry, ProjectWorktrees, StorageSnapshot, StorageEntry } from "../src/lib/api.ts";

test("batch cleanup includes only visible worktrees with scan credentials", () => {
  const row = { group: "worktrees", cleanKind: "merged_worktree", projectId: "project", cleanTargetId: "a",
    category: "", path: "/repo/a", name: "feature" } as StorageEntry;
  const entries = [row, { ...row, name: "hidden", cleanTargetId: "b" }, { ...row, cleanTargetId: "" }];
  assert.deepEqual(mergedWorktrees(storageRows(entries, "", "feature", false)), [row]);
  assert.deepEqual(mergedWorktrees(storageRows(entries, "cli", "", true)), []);
});

test("storage combines group, localized name, path and safe cleanup filters without reordering the snapshot", () => {
  const entries = [
    { group: "cli", name: "Gemini", path: "/home/.gemini", category: "gemini", bytes: 1 },
    { group: "clowder", name: "Logs", path: "/home/server.log.1", category: "logs", cleanKind: "rotated_log", cleanTargetId: "id", bytes: 1024 },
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
    const root = { group: "clowder", category, sizeState: "partial", cleanKind: "", cleanTargetId: "" } as StorageEntry;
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
    bytes: 0, cleanKind: "untracked_shell", cleanTargetId: "tok-1", cached: false, sizeState: "complete",
  } as StorageEntry;
  const cachedShell = {
    group: "untracked", category: "link_shell", path: "/wt/link-cached",
    bytes: 0, cleanKind: "untracked_shell", cleanTargetId: "", cached: true, sizeState: "complete",
  } as StorageEntry;
  const staleNoToken = {
    group: "untracked", category: "empty_dir", path: "/wt/no-token",
    bytes: 0, cleanKind: "untracked_shell", cleanTargetId: "", cached: false, sizeState: "complete",
  } as StorageEntry;
  assert.deepEqual(shellCleanupCounts([liveShell, cachedShell, staleNoToken]), { removable: 1, cached: 1 });
  assert.deepEqual(shellCleanupCounts([cachedShell]), { removable: 0, cached: 1 });
  assert.deepEqual(shellCleanupCounts([liveShell]), { removable: 1, cached: 0 });
  assert.deepEqual(shellCleanupCounts([]), { removable: 0, cached: 0 });
  assert.equal(activeCleanableStorageCount([staleNoToken]), 0);
  assert.equal(activeCleanableStorageCount([cachedShell]), 0);
  assert.equal(activeCleanableStorageCount([liveShell, cachedShell, staleNoToken]), 1);
  assert.equal(cleanableStorageCount([staleNoToken]), 0);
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
  const remaining = { ...failed, path: "/work/b", bytes: 50, cleanKind: "merged_worktree", cleanTargetId: "b" };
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
  const previous = { ...prev, entries: [{ ...item, cleanTargetId: "previous" }] };
  const scanning = storageUpdate(previous, { status: "scanning" } as StorageSnapshot);
  const inventory = storageUpdate(scanning, { status: "scanning", entries: [item] } as StorageSnapshot);
  assert.equal(inventory?.entries, previous.entries);
  assert.equal(storageUpdate(inventory, prev), prev);
  assert.equal(groupSize([item], 0, "?"), "?");
  assert.equal(groupSize([item, { ...item, sizeState: "complete" }], 1024, "?"), "≥ 1 KB");
  assert.equal(groupSize([{ ...item, sizeState: "complete" }], 0, "?"), "0 B");
});

test("cached snapshot preserves entries and summary during refresh, blocks reveal, and excludes expired credentials", () => {
  const cachedEntry = {
    group: "clowder", name: "Logs", path: "/data/server.log.1", category: "logs",
    cleanKind: "rotated_log", cleanTargetId: "", bytes: 2048, sizeState: "complete",
  } as StorageEntry;
  const cached = {
    status: "done", cached: true, scannedAt: "2026-12-22T06:00:00Z",
    bytes: 2048, cleanBytes: 2048, files: 1, entries: [cachedEntry],
  } as StorageSnapshot;
  assert.equal(cleanableStorageCount([cachedEntry]), 0);
  assert.deepEqual(storageRows([cachedEntry], "", "", true), []);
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

test("idle batch excludes single-only branches and review rows remain sorted by size", () => {
  const keep = { group: "worktrees", cleanKind: "keep_branch_worktree", cleanTargetId: "1", projectId: "p", bytes: 9 } as StorageEntry;
  const review = { ...keep, cleanKind: "force_worktree", singleOnly: true };
  const bigger = { ...review, bytes: 23 };
  const entries = [review, keep, { ...keep, singleOnly: true }, bigger];
  assert.deepEqual(storageRows(entries, "", "", "review"), [bigger, review, entries[2]]);
  assert.deepEqual(mergedWorktrees(entries), [keep]);
  assert.equal(activeCleanableStorageCount(entries), 1);
});

test("16 worktrees across projects keep open PRs in All and respect scoped cache", () => {
  const entries = Array.from({ length: 16 }, (_, i) => ({
    group: "worktrees", projectId: i % 2 ? "plugin" : "main", name: "work-" + i,
    path: "/repo/" + i, bytes: i, cleanTargetId: i < 12 ? "id" + i : "",
    cleanKind: i < 5 ? "keep_branch_worktree" : i < 12 ? "force_worktree" : "",
    singleOnly: i < 12, pr: i < 2 ? { state: "OPEN", number: [232, 5][i] } : undefined,
  } as StorageEntry));
  assert.equal(storageRows(entries, "", "", false).length, 16);
  assert.equal(cleanableStorageCount(entries), 0);
  assert.equal(reviewStorageCount(entries), 10);
  assert.deepEqual(storageRows(entries, "", "", "review"), entries.slice(2, 12).reverse());
  const snap = { cached: true } as StorageSnapshot;
  const batch = entries.slice(2, 4).map((e, i) => ({ ...e, singleOnly: false, cached: i === 0 ? false : undefined }));
  assert.deepEqual(mergedWorktrees(batch, snap), [batch[0]]);
  assert.equal(activeCleanableStorageCount(batch, snap), 1);
  assert.equal(reviewStorageCount(entries, snap), 0);
});

test("cleanup receipts count only returned results, including stopped and interrupted runs", () => {
  const targets = Array.from({ length: 5 }, (_, i) => ({ path: "/repo/" + i, cleanTargetId: String(i) } as StorageEntry));
  const results = targets.map((e, i) => ({ targetId: e.cleanTargetId, removed: i !== 3 }));
  for (const done of [0, 3, 4, 5]) {
    const r = buildCleanupReceipt(targets, results.slice(0, done), 5, !done);
    assert.equal(r.total, r.removed + r.skipped.length + r.remaining);
    assert.equal(r.remaining, 5 - done);
    assert.equal(r.uncertain, !done);
    assert.deepEqual(r.skipped.map(e => e.path), done >= 4 ? ["/repo/3"] : []);
  }
});

const batch = Array.from({ length: 5 }, (_, i) => ({ cleanTargetId: "id" + i, path: "/repo/" + i, name: "branch-" + i } as StorageEntry));
const stopped = { cleanupResults: batch.slice(0, 4).map((e, i) => ({
  targetId: e.cleanTargetId, removed: i !== 3, branchStatus: i === 0 ? "kept" : undefined,
})) } as StorageSnapshot;

for (const timing of ["early", "reopened"]) {
  test("stopped cleanup settles once with skipped and kept branches: " + timing, () => {
    const store = createCleanupStore();
    if (timing === "reopened") {
      store.update({ entries: batch, cleanup: { total: 5, completed: 3, removed: 3, skipped: 0, currentTargetId: "id3", phase: "checking" } } as StorageSnapshot);
    } else {
      store.begin(batch);
      if (timing === "early") store.update(stopped);
      store.update({ entries: [] } as StorageSnapshot);
      store.disconnected();
    }
    store.update(stopped);
    const r = store.receipt()!;
    assert.deepEqual([r.total, r.removed, r.skipped.length, r.remaining, r.uncertain], [5, 3, 1, 1, false]);
    assert.equal(r.kept[0].name, batch[0].name);
    assert.equal(store.failures().get(batch[3].path)?.targetId, "id3");
  });
}

const progress = { cleanup: { total: 5, completed: 3, removed: 3, skipped: 0, currentTargetId: "id3", phase: "checking" } } as StorageSnapshot;
function disconnectedBatch() {
  const store = createCleanupStore();
  store.begin(batch);
  store.disconnected();
  return store;
}

test("foreign receipts and dismissal cannot unlock an uncertain task", () => {
  const store = disconnectedBatch();
  store.update({ cleanupResults: [{ targetId: "foreign", removed: true }] } as StorageSnapshot);
  store.dismiss();
  assert.equal(store.receipt()?.uncertain, true);
  store.update(stopped);
  assert.equal(store.receipt()?.uncertain, true);
});

test("only a fresh complete scan unlocks after a rescan request", () => {
  const done = { entries: batch, status: "done", scannedAt: "2026-12-23T14:30:25Z" } as StorageSnapshot;
  for (const late of [true, false]) {
    const store = createCleanupStore();
    store.update(done);
    store.begin(batch);
    store.update(done);
    assert.equal(store.busy(), true);
    store.disconnected();
    for (const next of [done, { ...done, cached: true }, { ...done, ...progress }, ...["scanning", "canceled", "error"].map(status => ({ ...done, status }))]) {
      store.update(next as StorageSnapshot);
      assert.equal(store.receipt()?.uncertain, true);
    }
    if (late) {
      store.update(stopped);
      assert.equal(store.receipt()?.uncertain, true);
    } else {
      store.update({ ...done, scannedAt: "2026-12-23T14:31:00Z" });
      store.update(stopped);
      assert.equal(store.receipt(), undefined);
    }
  }
});

test("late progress cannot cover the unverified receipt", () => {
  const store = disconnectedBatch();
  store.update(progress);
  assert.equal(store.get(), undefined);
  assert.equal(store.receipt()?.uncertain, true);
});

test("lightweight progress with empty entries preserves the last inventory", () => {
  const store = createCleanupStore();
  store.update({ entries: batch } as StorageSnapshot);
  store.update({ ...progress, entries: [] });
  store.update(stopped);
  assert.equal(store.receipt()?.removed, 3);
});

test("reopening with progress before inventory binds the later full task", () => {
  const store = createCleanupStore();
  store.update(progress);
  store.update({ ...progress, entries: batch });
  store.update(stopped);
  assert.equal(store.receipt()?.skipped[0].path, batch[3].path);
});

test("reopened cleanup missing its terminal becomes uncertain on an ordinary snapshot", () => {
  const store = createCleanupStore();
  store.update({ ...progress, entries: batch });
  store.update({ entries: [], status: "done" } as StorageSnapshot);
  assert.equal(store.receipt()?.uncertain, true);
  store.update(stopped);
  assert.equal(store.receipt()?.uncertain, true);
});

test("dirty open PR stays in All with single removal only", () => {
  const e = { ...batch[0], group: "worktrees", cleanKind: "force_worktree", singleOnly: true, lifecycle: "dirty", pr: { number: 232, state: "OPEN" } } as StorageEntry;
  assert.ok(isOpenPRWorktree(e));
  assert.equal(reviewStorageCount([e]), 0);
  assert.deepEqual(mergedWorktrees([e]), []);
});

test("dismissing a verified result prevents duplicate terminal events from restoring it", () => {
  const store = createCleanupStore();
  store.begin(batch);
  store.update(stopped);
  store.dismiss();
  store.update(stopped);
  assert.equal(store.receipt(), undefined);
});

const checkpoint = progress;
const results = stopped.cleanupResults!;

function replay() {
  const store = createCleanupStore();
  const check = () => {
    const r = store.receipt();
    assert.equal(store.busy(), !!store.get());
    if (r) {
      assert.equal(store.busy(), false);
      assert.equal(r.total, r.removed + r.skipped.length + r.remaining);
    }
  };
  store.subscribe(check);
  return store;
}

for (const inventory of ["before", "during", "absent"]) {
  for (const entries of [null, batch.slice(3)]) {
    test("recovered inventory " + inventory + ", terminal entries " + entries?.length, () => {
      const store = replay();
      if (inventory === "before") store.update({ entries: batch } as StorageSnapshot);
      store.update(checkpoint);
      if (inventory === "during") store.update({ ...checkpoint, entries: batch });
      store.update({ ...stopped, entries });
      assert.equal(store.busy(), false);
      const r = store.receipt()!;
      assert.deepEqual([r.removed, r.skipped.length, r.remaining], [3, 1, 1]);
      if (inventory === "absent" && !entries) {
        assert.equal(r.skipped[0].path, "");
        assert.equal(store.failures().size, 0);
      }
    });
  }
}

test("terminal supersedes initial HTTP inventory even if progress arrived first", () => {
  const store = replay();
  const request = { revision: 1 };
  store.update(checkpoint);
  const pending = applyStorageScanEvent(request, checkpoint);
  assert.equal(pending.revision, request.revision);
  const terminal = { ...stopped, entries: batch.slice(3), status: "done" } as StorageSnapshot;
  store.update(terminal);
  const final = applyStorageScanEvent(pending, terminal);
  assert.ok(final.revision > request.revision);
  assert.deepEqual(final.snapshot?.entries, batch.slice(3));
  assert.equal(store.receipt()?.removed, 3);
  assert.equal(store.busy(), false);
});

for (const first of ["http", "sse"]) {
  for (const currentTargetId of [undefined, "id3"]) {
    test(first + " settles once before stale GET " + currentTargetId, () => {
      const store = replay();
      store.begin(batch);
      if (first === "http") store.settle(results);
      else store.update(stopped);
      const receipt = store.receipt();
      store.update({ ...checkpoint, entries: batch, cleanup: { ...checkpoint.cleanup!, currentTargetId } });
      store.update({ entries: batch } as StorageSnapshot);
      store.update(stopped);
      store.settle(results);
      assert.equal(store.receipt(), receipt);
      assert.equal(receipt?.removed, 3);
      store.update({ ...checkpoint, cleanup: { ...checkpoint.cleanup!, currentTargetId: "fresh" } });
      assert.equal(store.busy(), true);
    });
  }
}

test("isolated terminal is not a batch and a new local submission can follow settlement", () => {
  const store = replay();
  store.update(stopped);
  assert.equal(store.receipt(), undefined);
  store.begin(batch);
  store.update(checkpoint);
  store.update({ ...checkpoint, cleanup: { ...checkpoint.cleanup!, completed: 1 } });
  assert.equal(store.get()?.completed, 3);
  store.settle(results);
  store.begin(batch.slice(4));
  assert.equal(store.get()?.total, 1);
});

for (const ids of [["other"], ["id0", "id0"], ["id1", "id0"], [""], [...batch.map(e => e.cleanTargetId), "extra"]]) {
  test("reject invalid local result prefix " + ids.join(","), () => {
    const store = replay();
    store.begin(batch);
    store.settle(ids.map(targetId => ({ targetId, removed: true })));
    assert.equal(store.receipt()?.uncertain, true);
    store.update(stopped);
    assert.equal(store.receipt()?.uncertain, true);
  });
}

for (const invalid of [
  { entries: [] }, { cleanupResults: results.slice(0, 2) },
  { cleanupResults: results.map(r => ({ ...r, removed: false })) },
  { cleanupResults: results.map((r, i) => i === 3 ? { ...r, targetId: "foreign" } : r) },
]) {
  test("recovery releases busy on missing or conflicting evidence " + JSON.stringify(invalid), () => {
    const store = replay();
    store.update(checkpoint);
    store.update(invalid as StorageSnapshot);
    assert.equal(store.receipt()?.uncertain, true);
    store.update(stopped);
    assert.equal(store.receipt()?.uncertain, true);
  });
}

test("equal counts do not prove ownership of foreign results", () => {
  const store = replay();
  store.update(checkpoint);
  store.settle(["x", "y", "z"].map(targetId => ({ targetId, removed: true })));
  assert.equal(store.receipt()?.uncertain, true);
});

for (const origin of ["local", "recovered"]) {
  test(origin + " worktrees require a fresh worktree scan, not a CLI scan", () => {
    const store = replay();
    const old = "2026-12-23T14:30:25Z", fresh = "2026-12-23T14:40:25Z";
    const entries = batch.map(e => ({ ...e, group: "worktrees" }));
    const scan = (scannedAt: string) => ({ status: "done", entries, scannedAt: fresh,
      groups: { worktrees: { scannedAt }, cli: { scannedAt: fresh } } } as StorageSnapshot);
    if (origin === "local") {
      store.update(scan(old));
      store.begin(entries);
    } else {
      store.update(checkpoint);
      store.update({ ...scan(old), ...checkpoint });
    }
    store.disconnected();
    store.update(scan(old));
    assert.equal(store.receipt()?.uncertain, true);
    store.update(scan(fresh));
    assert.equal(store.receipt(), undefined);
  });
}

const before = "2026-12-23T14:30:25Z", after = "2026-12-23T14:40:25Z";
function inventory(updated: string[], entries: StorageEntry[] = []) {
  const groups = Object.fromEntries(["worktrees", "clowder", "untracked", "cli"].map(key =>
    [key, { scannedAt: updated.includes(key) ? after : before, cached: false }]));
  return { status: "done", entries, scannedAt: updated.length ? after : before, groups } as StorageSnapshot;
}

for (const key of ["currentTargetId", "currentPath"] as const) {
  test("recovered rotated log uses the clowder group via " + key, () => {
    const store = replay();
    const log = { ...batch[0], name: "server.log.1", path: "/logs/server.log.1", group: "clowder" };
    const snap = inventory([], [log]);
    store.update({ ...snap, cleanup: { phase: "removing", completed: 0, removed: 0, skipped: 0, total: 1,
      [key]: key === "currentPath" ? log.path : log.cleanTargetId } });
    store.update(snap);
    store.update(inventory(["worktrees"]));
    assert.equal(store.receipt()?.uncertain, true);
    store.update(inventory(["clowder"]));
    assert.equal(store.receipt(), undefined);
  });
}

test("first inventory after lightweight progress establishes every group baseline", () => {
  const store = replay();
  store.update(progress);
  store.update(inventory([]));
  for (const groups of [[], ["cli"], ["worktrees"], ["clowder"], ["clowder", "worktrees"]]) {
    store.update(inventory(groups));
    assert.equal(store.receipt()?.uncertain, true);
  }
  store.update(inventory(["worktrees", "clowder", "untracked"]));
  assert.equal(store.receipt(), undefined);
});

test("missing batch A terminal cannot be replaced by serial batch B or late A", () => {
  const store = replay();
  store.update(progress);
  store.update(inventory([]));
  const pending = store.receipt();
  assert.ok(pending?.uncertain);
  const foreign = ["x", "y", "z"].map(targetId => ({ targetId, removed: true }));
  foreign.forEach(({ targetId }, i) => store.update({ cleanup: { total: 3, completed: i, removed: i,
    skipped: 0, currentTargetId: targetId, phase: "removing" } } as StorageSnapshot));
  store.update({ ...inventory([]), cleanupResults: foreign });
  store.update(stopped);
  store.settle(results);
  assert.equal(store.receipt(), pending);
  assert.equal(store.failures().size, 0);
});

for (const [count, timestamps] of [[1, true], [2, true], [3, false]] as const) {
  test("CLI progress cannot verify a missing cleanup terminal: " + count + " events, timestamps=" + timestamps, () => {
    const store = replay();
    store.update(progress);
    for (let i = 0; i < count; i++) {
      store.update({ ...(timestamps ? inventory([]) : {}), status: "scanning", entries: null, volumes: null,
        scan: { scope: "cli", current: "cli", files: i, bytes: i * 100 } } as StorageSnapshot);
      assert.ok(store.receipt()?.uncertain);
    }
    store.update(inventory(["cli"]));
    assert.ok(store.receipt()?.uncertain);
    store.update(inventory(["worktrees", "clowder", "untracked"]));
    assert.equal(store.receipt(), undefined);
  });
}

test("lightweight progress captures the original timestamps before a covering scan completes", () => {
  const store = replay();
  store.update(progress);
  store.update({ ...inventory([]), status: "scanning", entries: null, scan: { scope: "all" } });
  assert.ok(store.receipt()?.uncertain);
  store.update(inventory(["worktrees", "clowder", "untracked"]));
  assert.equal(store.receipt(), undefined);
});

test("recovered progress without a target ID cannot authenticate a terminal", () => {
  const store = replay();
  store.update({ ...progress, cleanup: { ...progress.cleanup!, currentTargetId: undefined } });
  store.update(stopped);
  assert.ok(store.receipt()?.uncertain);
});
