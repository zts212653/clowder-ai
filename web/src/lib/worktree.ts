import type { ProjectWorktrees, WorktreeEntry } from "./api";

export function selectedRepository(repos: ProjectWorktrees[], path: string) {
  return repos.find(repo => repo.repoPath === path) ?? repos[0] ?? null;
}

export function canBrowseWorktree(tree: Pick<WorktreeEntry, "prunable" | "browsable">) {
  return !tree.prunable && tree.browsable !== false;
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
