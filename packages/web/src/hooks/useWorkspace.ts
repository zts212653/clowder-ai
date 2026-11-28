'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { mergeSubtree } from '@/components/workbench/files-tree';
import { useChatStore } from '@/stores/chatStore';
import { apiFetch } from '@/utils/api-client';
import { hasPendingWorkspaceFileLink } from '@/utils/pending-workspace-file-link';
import { buildWorktreeAliasMap, resolveListedWorktreeId, type WorktreeAliasMap } from '@/utils/worktree-id-alias';
import { useWorkspaceFileChange } from './useWorkspaceFileChange';
import { useWorkspaceSearch } from './useWorkspaceSearch';

export type { SearchResult } from './useWorkspaceSearch';

export interface WorktreeEntry {
  id: string;
  canonicalId?: string | null;
  rootIdentity?: string;
  root: string;
  branch: string;
  head: string;
  resolvedRoot?: string;
  rootEpoch?: number;
  removable?: boolean;
  connectionEpoch?: number;
  legacyAliases?: readonly string[];
}

export interface TreeNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: TreeNode[];
}

export interface FileData {
  path: string;
  /** Authorized absolute path after the existing Workspace root and realpath checks. Display/copy only. */
  absolutePath?: string;
  content: string;
  sha256: string;
  /** Undefined when the reader has not obtained source metadata (for example an unread Office attachment). */
  size?: number;
  mime: string;
  truncated: boolean;
  binary?: boolean;
  modifiedAt?: string;
  pageCount?: number;
  pageUnit?: 'pages' | 'slides' | 'sheets';
}

const EMPTY_WORKTREES: WorktreeEntry[] = [];

async function discoverWorktrees(projectPath: string): Promise<WorktreeEntry[]> {
  const params = new URLSearchParams();
  if (projectPath && projectPath !== 'default') params.set('repoRoot', projectPath);
  const qs = params.toString();
  const res = await apiFetch(`/api/workspace/worktrees${qs ? `?${qs}` : ''}`);
  if (!res.ok) throw new Error('worktree discovery failed');
  const data = await res.json();
  return data.worktrees ?? [];
}

function reconcileDiscoveredWorktree(
  entries: WorktreeEntry[],
  projectPath: string,
  setAliases: (aliases: WorktreeAliasMap, projectPath?: string) => void,
  normalizeWorktreeId: (id: string | null) => void,
  setWorktreeId: (id: string | null) => void,
) {
  const aliases = buildWorktreeAliasMap(entries);
  setAliases(aliases, projectPath);

  const state = useChatStore.getState();
  const currentId = state.workspaceWorktreeId;
  // Keep the content owner's namespace on every read, including after a remount or inventory change.
  if (currentId?.startsWith('f063_root_v1_')) return;
  const listedId = resolveListedWorktreeId(entries, currentId, aliases);
  if (listedId) {
    if (listedId !== currentId) normalizeWorktreeId(listedId);
    return;
  }

  const normalizedProjectPath = projectPath.replace(/[\\/]+$/, '');
  const projectWorktree = entries.find((entry) => entry.root.replace(/[\\/]+$/, '') === normalizedProjectPath);
  const discoveredId = projectWorktree?.id ?? entries[0]?.id ?? null;
  if (discoveredId !== currentId) {
    // Initial discovery supplies the root for a just-clicked link; it is not a user root switch.
    if (currentId === null && hasPendingWorkspaceFileLink(state)) normalizeWorktreeId(discoveredId);
    else setWorktreeId(discoveredId);
  }
}

export function useWorkspace({
  loadContent = true,
  loadRoots = true,
  projectPath: threadProjectPath,
}: {
  loadContent?: boolean | number;
  loadRoots?: boolean | number;
  /** Null waits for the route thread's project; undefined keeps the classic store projection. */
  projectPath?: string | null;
} = {}) {
  const worktreeId = useChatStore((s) => s.workspaceWorktreeId);
  const openFilePath = useChatStore((s) => s.workspaceOpenFilePath);
  const setWorktreeId = useChatStore((s) => s.setWorkspaceWorktreeId);
  const normalizeWorktreeId = useChatStore((s) => s.normalizeWorkspaceWorktreeId);
  const setWorktreeAliases = useChatStore((s) => s.setWorkspaceWorktreeAliases);
  const storedProjectPath = useChatStore((s) => s.currentProjectPath);
  const projectPath = threadProjectPath === undefined ? storedProjectPath : threadProjectPath;
  const projectPathRef = useRef(projectPath);
  projectPathRef.current = projectPath;

  const [worktrees, setWorktrees] = useState<WorktreeEntry[]>([]);
  const [worktreesProjectPath, setWorktreesProjectPath] = useState<string | null>(null);
  const [worktreesLoading, setWorktreesLoading] = useState(true);
  const [worktreesError, setWorktreesError] = useState<string | null>(null);
  const [tree, setTree] = useState<TreeNode[]>([]);
  const [file, setFile] = useState<FileData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [missingTreeRoot, setMissingTreeRoot] = useState<string | null>(null);
  const worktreeRequestSeq = useRef(0);
  const {
    results: searchResults,
    loading: searchLoading,
    error: searchError,
    search,
    reset: resetSearch,
  } = useWorkspaceSearch(worktreeId);
  const projectKey = projectPath === null ? null : projectPath || 'default';
  const worktreesReadyForProject = projectKey !== null && worktreesProjectPath === projectKey;
  const currentWorktrees = worktreesReadyForProject ? worktrees : EMPTY_WORKTREES;
  // A removed durable owner must never be retargeted automatically. The file panel can offer
  // the current conversation's exact, verified project as a new choice after an owner 404.
  const projectRoots =
    threadProjectPath &&
    threadProjectPath !== 'default' &&
    !worktreesLoading &&
    missingTreeRoot === worktreeId &&
    worktreeId?.startsWith('f063_root_v1_') &&
    !currentWorktrees.some((entry) => entry.rootIdentity === worktreeId)
      ? currentWorktrees.filter(
          (entry) =>
            entry.rootIdentity &&
            entry.resolvedRoot &&
            (entry.root === threadProjectPath || entry.resolvedRoot === threadProjectPath),
        )
      : [];
  const projectRootRecovery = projectRoots.length === 1 ? projectRoots[0] : null;

  // Fetch worktrees — re-fetches when project changes
  const fetchWorktrees = useCallback(async () => {
    const requestSeq = ++worktreeRequestSeq.current;
    const isCurrentRequest = () => requestSeq === worktreeRequestSeq.current && projectPathRef.current === projectPath;
    setWorktreesLoading(true);
    setWorktreesError(null);
    if (projectPath === null) return;
    try {
      const newList = await discoverWorktrees(projectPath);
      if (!isCurrentRequest()) return;

      setWorktrees(newList);
      setWorktreesProjectPath(projectKey);
      // The ordinary flow is discovery + choice, never filesystem-path entry.
      reconcileDiscoveredWorktree(newList, projectPath, setWorktreeAliases, normalizeWorktreeId, setWorktreeId);
    } catch {
      if (isCurrentRequest()) {
        setWorktrees([]);
        setWorktreesProjectPath(projectKey);
        setWorktreesError('暂时没能读取工作区');
      }
    } finally {
      if (isCurrentRequest()) {
        setWorktreesLoading(false);
      }
    }
  }, [normalizeWorktreeId, projectKey, projectPath, setWorktreeAliases, setWorktreeId]);

  useEffect(() => {
    if (loadRoots) void fetchWorktrees();
  }, [loadRoots, fetchWorktrees]);

  // Fetch tree when worktree changes
  const fetchTree = useCallback(
    async (subpath?: string) => {
      if (!worktreeId) return;
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({ worktreeId, depth: '3' });
        if (subpath) params.set('path', subpath);
        const res = await apiFetch(`/api/workspace/tree?${params}`);
        if (!subpath) setMissingTreeRoot(res.status === 404 ? worktreeId : null);
        if (res.ok) {
          const data = await res.json();
          setTree(data.tree ?? []);
        } else {
          setError('Failed to load file tree');
        }
      } catch {
        setError('Failed to load file tree');
      } finally {
        setLoading(false);
      }
    },
    [worktreeId],
  );

  useEffect(() => {
    if (loadContent && worktreeId) fetchTree();
  }, [loadContent, worktreeId, fetchTree]);

  // Lazy-load subtree for a directory at max depth (children === undefined)
  const fetchSubtree = useCallback(
    async (dirPath: string) => {
      if (!worktreeId) return false;
      try {
        const params = new URLSearchParams({ worktreeId, path: dirPath, depth: '3' });
        const res = await apiFetch(`/api/workspace/tree?${params}`);
        if (!res.ok) return false;
        const data = await res.json();
        const subtreeChildren: TreeNode[] = data.tree ?? [];
        // Merge subtree into existing tree
        setTree((prev) => mergeSubtree(prev, dirPath, subtreeChildren));
        return true;
      } catch {
        return false;
      }
    },
    [worktreeId],
  );

  // Fetch file content
  const fetchFile = useCallback(
    async (path: string) => {
      if (!worktreeId) return;
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({ worktreeId, path });
        const res = await apiFetch(`/api/workspace/file?${params}`);
        if (res.ok) {
          const data = await res.json();
          setFile(data);
        } else {
          const data = await res.json().catch(() => ({ error: 'Unknown error' }));
          setError(data.error ?? 'Failed to load file');
        }
      } catch {
        setError('Failed to load file');
      } finally {
        setLoading(false);
      }
    },
    [worktreeId],
  );

  // Load file when openFilePath changes
  useEffect(() => {
    if (!loadContent) return;
    if (openFilePath) void fetchFile(openFilePath);
    else setFile(null);
  }, [loadContent, openFilePath, fetchFile]);

  const {
    pendingExternalSha,
    onDirtyChange: setEditDirty,
    applyExternalChange,
    dismissExternalChange,
  } = useWorkspaceFileChange({
    enabled: Boolean(loadContent),
    worktreeId,
    path: openFilePath,
    currentSha: file?.sha256 ?? null,
    onReload: fetchFile,
  });

  return {
    worktrees: currentWorktrees,
    projectRootRecovery,
    worktreesLoading: !worktreesReadyForProject || worktreesLoading,
    worktreesError: worktreesReadyForProject ? worktreesError : null,
    worktreeId,
    tree,
    file,
    searchResults,
    loading,
    searchLoading,
    searchError,
    error,
    pendingExternalSha,
    fetchWorktrees,
    fetchTree,
    fetchSubtree,
    fetchFile,
    search,
    resetSearch,
    setEditDirty,
    applyExternalChange,
    dismissExternalChange,
  };
}
