import type { GitDiffScope, GitRepoStatus, TreeEntry } from "../../lib/api";

export type PanelTab = "files" | "works" | "changes" | "running";
export type SortMode = "name" | "modified" | "type";

export function readInitialShowHidden(): boolean {
  try {
    return localStorage.getItem("clowder-fs-show-hidden") === "1";
  } catch {
    return false;
  }
}

export function fileExtOf(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot > 0 ? lower.slice(dot + 1) : "";
}

export function splitRelPath(relPath: string): { fileName: string; dirPart: string } {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return { fileName: norm, dirPart: "" };
  return { fileName: norm.slice(idx + 1), dirPart: norm.slice(0, idx) };
}

export function normalizeForCompare(p: string): string {
  const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[A-Za-z]:\//.test(norm) || /^[A-Za-z]:$/.test(norm) || norm.startsWith("//")) {
    return norm.toLowerCase();
  }
  return norm;
}

export function isPathUnderRoot(targetPath: string, rootPath: string): boolean {
  const normTarget = normalizeForCompare(targetPath);
  const normRoot = normalizeForCompare(rootPath);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

export function relativeToRoot(targetPath: string, rootPath: string, fallback: string): string {
  const normTarget = targetPath.replace(/\\/g, "/");
  const normRoot = rootPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const cmpTarget = normalizeForCompare(targetPath);
  const cmpRoot = normalizeForCompare(rootPath);
  if (cmpTarget.startsWith(`${cmpRoot}/`)) {
    return normTarget.slice(normRoot.length + 1);
  }
  return fallback;
}

export function sortEntries(entries: TreeEntry[], mode: SortMode): TreeEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (mode === "modified") {
      const diff = (b.modTime ?? 0) - (a.modTime ?? 0);
      if (diff !== 0) return diff;
    } else if (mode === "type" && !a.isDir && !b.isDir) {
      const extCmp = fileExtOf(a.name).localeCompare(fileExtOf(b.name));
      if (extCmp !== 0) return extCmp;
    }
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
}

export interface ChangeRepoGroup {
  repo: GitRepoStatus;
  files: GitRepoStatus["files"];
  committedOnly: boolean;
}

export interface PartitionedChangeRepos {
  activeGroups: ChangeRepoGroup[];
  cleanRepos: GitRepoStatus[];
  isMultiGroup: boolean;
  showRepoName: boolean;
}

export function shouldShowRepoName(gitRepos: GitRepoStatus[]): boolean {
  if (gitRepos.some((r) => Boolean(r.isSubmodule))) return true;
  if (gitRepos.filter((r) => !r.isWorktree).length > 1) return true;
  return new Set(gitRepos.map((r) => r.projectId)).size > 1;
}

export function orderChangeRepos(repos: GitRepoStatus[]): GitRepoStatus[] {
  const hasWorking = (r: GitRepoStatus) => Boolean(r.agents?.some((a) => a.working));
  const hasSignal = (r: GitRepoStatus) =>
    r.files.length > 0 || (r.aheadMain ?? 0) > 0 || Boolean(r.error);
  const labelOf = (r: GitRepoStatus) =>
    (r.isSubmodule
      ? r.dirName || r.projectName || r.branch || ""
      : r.branch || r.dirName || r.projectName
    ).toLowerCase();
  return [...repos].sort((a, b) => {
    if (Boolean(a.isCurrentTopic) !== Boolean(b.isCurrentTopic)) {
      return a.isCurrentTopic ? -1 : 1;
    }
    const as = hasSignal(a);
    const bs = hasSignal(b);
    if (as !== bs) return as ? -1 : 1;
    const aw = hasWorking(a);
    const bw = hasWorking(b);
    if (aw !== bw) return aw ? -1 : 1;
    if (a.files.length !== b.files.length) return b.files.length - a.files.length;
    if (Boolean(a.isMain) !== Boolean(b.isMain)) return a.isMain ? 1 : -1;
    return labelOf(a).localeCompare(labelOf(b));
  });
}

export function partitionChangeRepos(
  repos: GitRepoStatus[],
  diffScope: GitDiffScope,
  searchQuery: string,
): PartitionedChangeRepos {
  const gitRepos = orderChangeRepos(repos.filter((r) => r.isGitRepo));
  const isMultiGroup = gitRepos.length > 1 || gitRepos.some((r) => Boolean(r.isWorktree || r.isSubmodule));
  const showRepoName = shouldShowRepoName(gitRepos);
  const q = searchQuery.trim().toLowerCase();

  const activeGroups: ChangeRepoGroup[] = [];
  const cleanRepos: GitRepoStatus[] = [];

  for (const repo of gitRepos) {
    const repoMetaMatches =
      q.length > 0 &&
      ((repo.branch ?? "").toLowerCase().includes(q) ||
        (repo.dirName ?? "").toLowerCase().includes(q) ||
        repo.projectName.toLowerCase().includes(q) ||
        (repo.topicTitle ?? "").toLowerCase().includes(q));
    const files =
      !q || repoMetaMatches
        ? repo.files
        : repo.files.filter(
            (f) => f.relPath.toLowerCase().includes(q) || f.path.toLowerCase().includes(q),
          );
    const committedOnly =
      diffScope === "working" && repo.files.length === 0 && (repo.aheadMain ?? 0) > 0 && !repo.error;

    if (q) {
      if (files.length > 0 || (repoMetaMatches && (committedOnly || Boolean(repo.error)))) {
        activeGroups.push({ repo, files, committedOnly });
      }
      continue;
    }
    if (files.length > 0 || committedOnly || Boolean(repo.error)) {
      activeGroups.push({ repo, files, committedOnly });
    } else {
      cleanRepos.push(repo);
    }
  }

  return { activeGroups, cleanRepos, isMultiGroup, showRepoName };
}

export function pickDefaultExpandedChangePath(activeGroups: ChangeRepoGroup[]): string | null {
  if (activeGroups.length === 0) return null;
  const current = activeGroups.find((g) => g.repo.isCurrentTopic);
  return (current ?? activeGroups[0]).repo.projectPath;
}
