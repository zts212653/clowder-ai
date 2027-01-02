import type { ProjectWorktrees, WorktreeEntry } from "./api";

export function selectedRepository(repos: ProjectWorktrees[], path: string) {
  return repos.find(repo => repo.repoPath === path) ?? repos[0] ?? null;
}

export function canBrowseWorktree(tree: Pick<WorktreeEntry, "prunable" | "browsable">) {
  return !tree.prunable && tree.browsable !== false;
}

/** A worktree without commits may be about to get its first one, so it is only removed one at a time. */
export function isBulkRemovable(tree: Pick<WorktreeEntry, "removable" | "lifecycle">) {
  return tree.removable && tree.lifecycle !== "no_commits";
}

/** Identifies what the user saw: the same path may later hold another branch or commit. */
export function worktreeKey(tree: Pick<WorktreeEntry, "path" | "branch" | "head">) {
  return JSON.stringify([tree.path, tree.branch, tree.head]);
}

/** Paths behind a pending confirmation, or null once any confirmed target changed or stopped being removable. */
export function confirmedPaths(keys: string[] | null, removable: WorktreeEntry[]) {
  const paths = new Map(removable.map(w => [worktreeKey(w), w.path]));
  const confirmed = (keys ?? []).flatMap(key => paths.get(key) ?? []);
  return keys?.length && confirmed.length === keys.length ? confirmed : null;
}

export function verifiedHeads(rows: WorktreeEntry[]) {
  return Object.fromEntries(rows.flatMap(w => w.prNumber && w.head ? [[w.path, w.head]] : []));
}

let worktreeRequestSeq = 0;

/** Strictly monotonic request order across summary, detail, and removal calls. */
export function nextWorktreeRequestSeq() {
  return ++worktreeRequestSeq;
}

/** Stable topbar branch choice independent of cleanup lifecycle (summary vs full inspect). */
export function pickCurrentTopicWorktree(derived: WorktreeEntry[], mainWt: WorktreeEntry | undefined) {
  const owned = derived.filter((w) => w.isCurrentTopic);
  if (owned.length === 0) return mainWt;
  return owned.reduce((best, cur) => {
    const bestWorking = best.agents.some((a) => a.working);
    const curWorking = cur.agents.some((a) => a.working);
    if (curWorking !== bestWorking) return curWorking ? cur : best;
    const a = cur.branch.toLowerCase(), b = best.branch.toLowerCase();
    if (a !== b) return a < b ? cur : best;
    return cur.path < best.path ? cur : best;
  });
}

/** Strip cleanup metadata before syncing into background state so reopening never flashes stale removable rows. */
export function stripWorktreeDetail(repos: ProjectWorktrees[]): ProjectWorktrees[] {
  return repos.map((r) => ({
    ...r, github: false,
    worktrees: r.worktrees.map((w) => ({ ...w, lifecycle: w.isMain ? "main" : "", removable: false, prNumber: undefined })),
  }));
}

/** Overlay open-popover cleanup detail onto latest summary rows only while identity, prunable, and idle state still match. */
export function mergeWorktreeDetail(latest: ProjectWorktrees[], detail: ProjectWorktrees[]): ProjectWorktrees[] {
  const byRepo = new Map(detail.map((r) => [r.repoPath, r]));
  return latest.map((repo) => {
    const dRepo = byRepo.get(repo.repoPath);
    if (!dRepo) return repo;
    const mainWt = repo.worktrees.find((w) => w.isMain);
    const dMain = dRepo.worktrees.find((w) => w.isMain);
    if ((mainWt || dMain) && (!mainWt || !dMain || worktreeKey(mainWt) !== worktreeKey(dMain))) return repo;
    const byKey = new Map(dRepo.worktrees.filter((w) => !w.isMain).map((w) => [worktreeKey(w), w]));
    const worktrees = repo.worktrees.map((w) => {
      if (w.isMain || w.lifecycle !== "" || w.agents.some((a) => a.working)) return w;
      const d = byKey.get(worktreeKey(w));
      if (!d || Boolean(w.prunable) !== Boolean(d.prunable) || d.agents.some((a) => a.working)) return w;
      return { ...w, lifecycle: d.lifecycle, removable: d.removable, prNumber: d.prNumber };
    });
    return { ...repo, github: repo.github || (dRepo.mainBranch === repo.mainBranch && dRepo.github), worktrees };
  });
}
