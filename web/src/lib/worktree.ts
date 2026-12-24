import type { ProjectWorktrees, WorktreeEntry } from "./api";

export function selectedRepository(repos: ProjectWorktrees[], path: string) {
  return repos.find(repo => repo.repoPath === path) ?? repos[0] ?? null;
}

export function canBrowseWorktree(tree: Pick<WorktreeEntry, "prunable" | "browsable">) {
  return !tree.prunable && tree.browsable !== false;
}

export function verifiedHeads(rows: WorktreeEntry[]) {
  return Object.fromEntries(rows.flatMap(w => w.prNumber && w.head ? [[w.path, w.head]] : []));
}
