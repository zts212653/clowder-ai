'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  sourceKind?: 'worktree' | 'project' | 'linked';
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

async function discoverWorktrees(projectPath: string, onMissing?: () => void): Promise<WorktreeEntry[]> {
  const params = new URLSearchParams();
  if (projectPath && projectPath !== 'default') params.set('repoRoot', projectPath);
  const qs = params.toString();
  const res = await apiFetch(`/api/workspace/worktrees${qs ? `?${qs}` : ''}`);
  if (!res.ok) {
    if (res.status !== 400 || !onMissing) throw new Error('worktree discovery failed');
    onMissing();
    return [];
  }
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
  const defaultProject = projectPath === '' || projectPath === 'default';
  const labeledDefaultRoots = defaultProject
    ? entries.filter((entry) => entry.legacyAliases?.includes('default'))
    : [];
  // "default" names the host's default project, not a directory. The owner labels the one exact default
  // root; no label or more than one label is ambiguous, and picking entries[0] would silently hand the
  // conversation another project's worktree.
  const discoveredId =
    projectWorktree?.id ??
    (defaultProject
      ? labeledDefaultRoots.length === 1
        ? (labeledDefaultRoots[0]?.id ?? null)
        : null
      : (entries[0]?.id ?? null));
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
  const worktreeRequestSeq = useRef(0);
  const openedProjectRoot = useRef<{ projectKey: string; root: string } | null>(null);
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
  const usableWorktrees = useMemo(
    () => currentWorktrees.filter((entry) => entry.sourceKind !== 'project'),
    [currentWorktrees],
  );
  // The latest authorized inventory, including a just-fetched list before React has re-rendered this hook's caller.
  const usableWorktreesRef = useRef<WorktreeEntry[]>(EMPTY_WORKTREES);
  usableWorktreesRef.current = usableWorktrees;
  const resolveWorktreeId = useCallback(
    (id: string | null | undefined) => resolveListedWorktreeId(usableWorktreesRef.current, id),
    [],
  );

  // A historical project suggestion becomes usable only after the usual repoRoot registration.
  const fetchWorktrees = useCallback(
    async (selection?: { projectRoot?: string; id?: string }) => {
      if (projectPath === null || projectKey === null) return false;
      const requestSeq = ++worktreeRequestSeq.current;
      const isCurrentRequest = () =>
        requestSeq === worktreeRequestSeq.current && projectPathRef.current === projectPath;
      const root =
        selection?.projectRoot ??
        (openedProjectRoot.current?.projectKey === projectKey ? openedProjectRoot.current.root : undefined);
      setWorktreesLoading(true);
      setWorktreesError(null);
      // A remembered scope is optional; a direct selection still requires it to exist.
      const forgetMissingScope = selection?.projectRoot
        ? undefined
        : () => {
            if (isCurrentRequest()) openedProjectRoot.current = null;
          };
      try {
        const [base, scoped] = await Promise.all([
          discoverWorktrees(projectPath),
          root && root !== projectPath ? discoverWorktrees(root, forgetMissingScope) : Promise.resolve(null),
        ]);
        if (!isCurrentRequest()) return false;

        const registered = (scoped ?? base).filter((entry) => entry.sourceKind !== 'project');
        const coordinate = (path: string) => {
          const trimmed = path.replace(/[\\/]+$/, '').replaceAll('\\', '/');
          return /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('//') ? trimmed.toLowerCase() : trimmed;
        };
        const selectedRoot = selection?.projectRoot
          ? registered.find(
              (entry) => coordinate(entry.resolvedRoot ?? entry.root) === coordinate(selection.projectRoot!),
            )
          : undefined;
        const merged = [...new Map([...registered, ...base].map((entry) => [entry.id, entry])).values()];
        const usable = merged.filter((entry) => entry.sourceKind !== 'project');
        usableWorktreesRef.current = usable;
        const knownRoots = new Set(usable.map((entry) => coordinate(entry.resolvedRoot ?? entry.root)));
        setWorktrees(
          merged.filter((entry) => entry.sourceKind !== 'project' || !knownRoots.has(coordinate(entry.root))),
        );
        setWorktreesProjectPath(projectKey);
        if (selection) {
          const selected = selection.id ? usable.find((entry) => entry.id === selection.id) : selectedRoot;
          if (!selected) {
            setWorktreesError('暂时没能读取工作区');
            return false;
          }
          if (selection.projectRoot) openedProjectRoot.current = { projectKey, root: selection.projectRoot };
          setWorktreeAliases(buildWorktreeAliasMap(usable), projectPath);
          setWorktreeId(selected.id);
        } else {
          reconcileDiscoveredWorktree(usable, projectPath, setWorktreeAliases, normalizeWorktreeId, setWorktreeId);
        }
        return true;
      } catch {
        if (isCurrentRequest()) {
          if (!selection) setWorktreesProjectPath(projectKey);
          setWorktreesError('暂时没能读取工作区');
        }
        return false;
      } finally {
        if (isCurrentRequest()) setWorktreesLoading(false);
      }
    },
    [normalizeWorktreeId, projectKey, projectPath, setWorktreeAliases, setWorktreeId],
  );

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
    worktrees: usableWorktrees,
    projectRoots: currentWorktrees,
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
    resolveWorktreeId,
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
