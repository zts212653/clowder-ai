import type { BranchResult, PRHint } from "./system.ts";
import { req } from "./client.ts";

export interface DirListing {
  path: string;
  parent: string;
  dirs: { name: string; path: string }[];
}

export interface TreeEntry {
  name: string;
  path: string;
  isDir: boolean;
  hidden?: boolean;
  modTime?: number;
}

export interface TreeListing {
  path: string;
  entries: TreeEntry[];
  truncated?: boolean;
  error?: string;
}

export interface FSSearchHit {
  repoId: string;
  repoName: string;
  name: string;
  path: string;
  relPath: string;
  isDir: boolean;
  hidden?: boolean;
}

export interface WorktreeAgent {
  agentId: string;
  displayName: string;
  adapter: string;
  working: boolean;
  activity?: string;
}

export interface WorktreeEntry {
  prNumber?: number;
  browsable?: boolean;
  path: string;
  dirName: string;
  branch: string;
  head?: string;
  isMain: boolean;
  lifecycle: "main" | "working" | "pending" | "dirty" | "unmerged" | "merged" | "no_commits" | "locked" | "check_failed" | "";
  removable: boolean;
  prunable?: boolean;
  topicId?: string;
  topicTitle?: string;
  isCurrentTopic?: boolean;
  activity?: string;
  agents: WorktreeAgent[];
}

export interface ProjectWorktrees {
  github?: boolean;
  repoPath: string;
  repoName: string;
  projectId: string;
  projectName: string;
  projectPath: string;
  isGitRepo: boolean;
  mainBranch?: string;
  worktrees: WorktreeEntry[];
  error?: string;
}

export interface RemoveWorktreesResult {
  results?: (BranchResult & { path: string })[];
  removed: string[];
  failed: { path: string; error: string }[];
  repos: ProjectWorktrees[];
}

export type GitDiffScope = "working" | "branch";

export interface GitChangeFile {
  path: string;
  relPath: string;
  origPath?: string;
  status: "M" | "A" | "D" | "R" | "C" | "U" | string;
  staged: boolean;
  unstaged: boolean;
  conflicted?: boolean;
  additions: number;
  deletions: number;
}

export interface GitRepoStatus {
  projectId: string;
  projectName: string;
  projectPath: string;
  dirName?: string;
  mainBranch?: string;
  isGitRepo: boolean;
  isWorktree?: boolean;
  isMain?: boolean;
  isSubmodule?: boolean;
  branch?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  aheadMain?: number;
  topicId?: string;
  topicTitle?: string;
  isCurrentTopic?: boolean;
  agents?: WorktreeAgent[];
  files: GitChangeFile[];
  filesTruncated?: boolean;
  totalFiles?: number;
  error?: string;
  errorCode?: string;
}

export interface GitDiffResult {
  repoPath: string;
  repoName: string;
  relPath: string;
  fullPath: string;
  diff: string;
  truncated?: boolean;
  isBinary?: boolean;
  untracked?: boolean;
  scope?: GitDiffScope;
}

export interface PickFolderResult {
  path?: string;
  name?: string;
  canceled?: boolean;
  unsupported?: boolean;
}

export interface LocalPathItem {
  path: string;
  name: string;
  isDir: boolean;
  size?: number;
}

export interface ReadClipboardPathsResult {
  paths: LocalPathItem[];
  unsupported?: boolean;
}

export interface PickFilesResult {
  paths?: LocalPathItem[];
  canceled?: boolean;
  unsupported?: boolean;
}

export type TopicFilePreviewKind =
  | "image"
  | "pdf"
  | "video"
  | "audio"
  | "html"
  | "text"
  | "binary"
  | "dir";

export interface TopicFilePreview {
  path: string;
  relPath: string;
  name: string;
  size: number;
  language?: string;
  totalLines?: number;
  startLine?: number;
  endLine?: number;
  focusStart?: number;
  focusEnd?: number;
  content?: string;
  truncated?: boolean;
  isDir?: boolean;
  isImage?: boolean;
  isBinary?: boolean;
  previewKind?: TopicFilePreviewKind;
  mimeType?: string;
  rawUrl?: string;
  downloadUrl?: string;
  sandboxUrl?: string;
  canPublishLocal?: boolean;
  entries?: TreeEntry[];
}

export function topicVisualUrl(topicId: string, fileName: string): string {
  return `/api/v1/topics/${encodeURIComponent(topicId)}/visuals/${encodeURIComponent(fileName)}`;
}

export function topicFileRawUrl(topicId: string, filePath: string): string {
  return `/api/v1/topics/${encodeURIComponent(topicId)}/file?path=${encodeURIComponent(filePath)}&raw=1`;
}

export function topicFileDownloadUrl(topicId: string, filePath: string): string {
  return `/api/v1/topics/${encodeURIComponent(topicId)}/file?path=${encodeURIComponent(filePath)}&download=1`;
}

export interface TerminalSessionInfo {
  id: string;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  alive: boolean;
  exitCode?: number;
  createdAt: string;
}

export function terminalWebSocketUrl(sessionId: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/api/v1/terminals/${encodeURIComponent(sessionId)}/ws`;
}

export const workspaceApi = {
  listDirs: (path?: string) =>
    req<DirListing>(`/api/v1/fs/dirs${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  listTree: (path: string, includeHidden = false) =>
    req<TreeListing>(
      `/api/v1/fs/tree?path=${encodeURIComponent(path)}${includeHidden ? "&hidden=1" : ""}`,
    ),
  setTopicFSWatch: (topicId: string, clientId: string, paths: string[]) =>
    req<{ trees: Record<string, TreeListing> }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/fs-watch`,
      {
        method: "PUT",
        body: JSON.stringify({ clientId, paths }),
      },
    ).then((r) => r.trees),
  createTopicFS: (
    topicId: string,
    body: { parentPath: string; name: string; isDir: boolean },
  ) =>
    req<{ entry: TreeEntry; relPath: string }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/fs/create`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  searchTopicFS: (topicId: string, query: string, includeHidden = false, rootPath?: string) => {
    const qs = new URLSearchParams();
    qs.set("q", query);
    if (includeHidden) qs.set("hidden", "1");
    if (rootPath) qs.set("root", rootPath);
    return req<{ results: FSSearchHit[]; truncated?: boolean }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/fs/search?${qs.toString()}`,
    );
  },
  getTopicWorktrees: (topicId: string, signal?: AbortSignal, opts?: { summary?: boolean }) =>
    req<{ repos: ProjectWorktrees[] }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/worktrees${opts?.summary ? "?summary=1" : ""}`,
      signal ? { signal } : undefined,
    ).then((r) => r.repos),
  verifyTopicWorktrees: (topicId: string, projectId: string, repoPath: string, signal: AbortSignal) =>
    req<PRHint & { repos: ProjectWorktrees[] }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/worktrees/verify`,
      { method: "POST", body: JSON.stringify({ projectId, repoPath }), signal },
    ),
  removeTopicWorktrees: (
    topicId: string,
    body: { projectId?: string; path?: string; paths?: string[]; verifiedHeads?: Record<string, string> },
  ) =>
    req<RemoveWorktreesResult>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/worktrees/remove`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  getTopicGitStatus: (topicId: string, scope: GitDiffScope = "working", signal?: AbortSignal) => {
    const qs = scope === "branch" ? "?scope=branch" : "";
    return req<{ repos: GitRepoStatus[] }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/git/status${qs}`,
      signal ? { signal } : undefined,
    ).then((r) => r.repos);
  },
  getTopicGitDiff: (topicId: string, repoPath: string, relPath: string, scope: GitDiffScope = "working") => {
    const qs = new URLSearchParams();
    qs.set("repo", repoPath);
    qs.set("path", relPath);
    if (scope === "branch") qs.set("scope", "branch");
    return req<GitDiffResult>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/git/diff?${qs.toString()}`,
    );
  },
  pickFolder: () =>
    req<PickFolderResult>("/api/v1/fs/pick", { method: "POST" }),
  listTerminals: () =>
    req<{ terminals: TerminalSessionInfo[] }>("/api/v1/terminals"),
  createTerminal: (body: { cwd?: string; cols?: number; rows?: number }) =>
    req<{ terminal: TerminalSessionInfo }>("/api/v1/terminals", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteTerminal: (id: string) =>
    req<{ deleted: boolean }>(`/api/v1/terminals/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  clearTerminal: (id: string) =>
    req<{ cleared: boolean }>(`/api/v1/terminals/${encodeURIComponent(id)}/clear`, {
      method: "POST",
    }),
  pickFiles: () =>
    req<PickFilesResult>("/api/v1/fs/pick-files", { method: "POST" }),
  readClipboardPaths: () =>
    req<ReadClipboardPathsResult>("/api/v1/fs/clipboard-paths"),
  resolveToolImage: (src: string, original = "") =>
    req<{ path: string }>(src + "?" + new URLSearchParams({ resolve: "1", original })),
  getTopicFile: (topicId: string, path: string, opts?: { start?: number; end?: number }) => {
    const qs = new URLSearchParams();
    qs.set("path", path);
    if (opts?.start && opts.start > 0) qs.set("start", String(opts.start));
    if (opts?.end && opts.end > 0) qs.set("end", String(opts.end));
    return req<TopicFilePreview>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/file?${qs.toString()}`,
    );
  },
  revealTopicFile: (topicId: string, path: string) =>
    req<{ ok: boolean; path: string; os?: string }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/file/reveal`,
      {
        method: "POST",
        body: JSON.stringify({ path }),
      },
    ),
  openTopicFileDefault: (topicId: string, path: string) =>
    req<{ ok: boolean; path: string; os?: string }>(
      `/api/v1/topics/${encodeURIComponent(topicId)}/file/open`,
      {
        method: "POST",
        body: JSON.stringify({ path }),
      },
    ),
  openExternalURL: (url: string) =>
    req<{ ok: boolean; url: string; os?: string }>("/api/v1/local/open-url", {
      method: "POST",
      body: JSON.stringify({ url }),
    }),
};
