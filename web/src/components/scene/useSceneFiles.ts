import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  api,
  type FSSearchHit,
  type Project,
  type TreeEntry,
  type TreeListing,
} from "../../lib/api";
import { matchProjectRelativePath, parentDirOfPath } from "../../lib/fileRef";
import type { BrowsingWorktree } from "../../ui/WorktreePopover";
import { isPathUnderRoot, type PanelTab } from "./sceneUtils";

interface UseSceneFilesArgs {
  topicId: string;
  effectiveProjects: Project[];
  activeTab: PanelTab | "viewer";
  searchQuery: string;
  showHidden: boolean;
  watchClientId: string;
  fsReconnectTick: number;
  subscribeFSTree: (listener: (listing: TreeListing) => void) => () => void;
  setFSWatchPaths: (sourceKey: string, paths: string[]) => Promise<Record<string, TreeListing>>;
  revealTarget?: { path: string; seq: number } | null;
  browseWorktree?: BrowsingWorktree | null;
  sceneBodyRef: RefObject<HTMLDivElement | null>;
  onSwitchToFiles: () => void;
  onClearSearch: () => void;
  onEnableShowHidden: () => void;
  onOpenFile: (fileRef: string) => void;
}

export interface InlineCreateState {
  parentPath: string;
  isDir: boolean;
  name: string;
  error: string;
  busy: boolean;
}

function collectWatchedDirs(
  effectiveProjects: Project[],
  expandedRepos: Record<string, boolean>,
  expandedDirs: Record<string, boolean>,
  treeCache: Record<string, TreeEntry[]>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (dirPath: string) => {
    if (!dirPath || seen.has(dirPath)) return;
    seen.add(dirPath);
    out.push(dirPath);
    const entries = treeCache[dirPath];
    if (!entries) return;
    for (const entry of entries) {
      if (entry.isDir && expandedDirs[entry.path]) {
        walk(entry.path);
      }
    }
  };
  for (const p of effectiveProjects) {
    if (expandedRepos[p.path] !== false) {
      walk(p.path);
    }
  }
  out.sort();
  return out;
}

function useSceneFSWatch({
  topicId,
  watchClientId,
  fsReconnectTick,
  watchedDirsKey,
  setFSWatchPaths,
  treeCacheRef,
  applyTreeListings,
  setLoadingPaths,
  setTreeErrors,
}: {
  topicId: string;
  watchClientId: string;
  fsReconnectTick: number;
  watchedDirsKey: string;
  setFSWatchPaths: (sourceKey: string, paths: string[]) => Promise<Record<string, TreeListing>>;
  treeCacheRef: RefObject<Record<string, TreeEntry[]>>;
  applyTreeListings: (listings: TreeListing[]) => void;
  setLoadingPaths: Dispatch<SetStateAction<Record<string, boolean>>>;
  setTreeErrors: Dispatch<SetStateAction<Record<string, string>>>;
}) {
  const watchSeqRef = useRef(0);

  useEffect(() => {
    if (!watchClientId) return;
    const seq = ++watchSeqRef.current;
    const paths = watchedDirsKey ? watchedDirsKey.split("\0") : [];
    let cancelled = false;

    const uncached = paths.filter((p) => !treeCacheRef.current[p]);
    if (uncached.length > 0) {
      setLoadingPaths((prev) => {
        const next = { ...prev };
        for (const p of uncached) next[p] = true;
        return next;
      });
    }

    void setFSWatchPaths("tree", paths)
      .then((trees) => {
        if (cancelled || watchSeqRef.current !== seq) return;
        applyTreeListings(Object.values(trees));
      })
      .catch((e) => {
        if (cancelled || watchSeqRef.current !== seq) return;
        const msg = e instanceof Error ? e.message : String(e);
        setTreeErrors((prev) => {
          const next = { ...prev };
          for (const p of uncached) {
            if (!treeCacheRef.current[p]) next[p] = msg;
          }
          return next;
        });
      })
      .finally(() => {
        if (uncached.length === 0) return;
        setLoadingPaths((prev) => {
          const next = { ...prev };
          for (const p of uncached) delete next[p];
          return next;
        });
      });

    return () => {
      cancelled = true;
    };
  }, [topicId, watchClientId, watchedDirsKey, fsReconnectTick, setFSWatchPaths, applyTreeListings, setLoadingPaths, setTreeErrors, treeCacheRef]);

  useEffect(() => {
    if (!watchClientId) return;
    return () => {
      void setFSWatchPaths("tree", []).catch(() => {});
    };
  }, [topicId, watchClientId, setFSWatchPaths]);

  return useCallback(async () => {
    const paths = watchedDirsKey ? watchedDirsKey.split("\0") : [];
    if (watchClientId && paths.length > 0) {
      const trees = await setFSWatchPaths("tree", paths);
      applyTreeListings(Object.values(trees));
    }
  }, [watchedDirsKey, watchClientId, setFSWatchPaths, applyTreeListings]);
}

function useSceneFSSearch({
  topicId,
  activeTab,
  searchQuery,
  showHidden,
  projectCount,
  browseWorktreePath,
}: {
  topicId: string;
  activeTab: PanelTab | "viewer";
  searchQuery: string;
  showHidden: boolean;
  projectCount: number;
  browseWorktreePath?: string;
}) {
  const [searchState, setSearchState] = useState<{
    results: FSSearchHit[];
    loading: boolean;
    truncated: boolean;
  }>({ results: [], loading: false, truncated: false });
  const searchSeqRef = useRef(0);

  useEffect(() => {
    if (activeTab !== "files") return;
    const q = searchQuery.trim();
    if (!q || projectCount === 0) {
      setSearchState({ results: [], loading: false, truncated: false });
      return;
    }

    const seq = ++searchSeqRef.current;
    let cancelled = false;
    setSearchState((prev) => ({ ...prev, loading: true }));
    const timer = window.setTimeout(() => {
      void api
        .searchTopicFS(topicId, q, showHidden, browseWorktreePath)
        .then((res) => {
          if (cancelled || searchSeqRef.current !== seq) return;
          setSearchState({
            results: res.results,
            loading: false,
            truncated: Boolean(res.truncated),
          });
        })
        .catch(() => {
          if (!cancelled && searchSeqRef.current === seq) {
            setSearchState({ results: [], loading: false, truncated: false });
          }
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeTab, searchQuery, showHidden, topicId, projectCount, browseWorktreePath]);

  return searchState;
}

interface UseSceneInlineCreateArgs {
  topicId: string;
  effectiveProjects: Project[];
  selection: { path: string | null; isDir: boolean };
  applyTreeListings: (listings: TreeListing[]) => void;
  setSelection: Dispatch<SetStateAction<{ path: string | null; isDir: boolean }>>;
  setExpandedRepos: Dispatch<SetStateAction<Record<string, boolean>>>;
  setExpandedDirs: Dispatch<SetStateAction<Record<string, boolean>>>;
  onSwitchToFiles: () => void;
  onClearSearch: () => void;
  onOpenFile: (fileRef: string) => void;
}

function useSceneInlineCreate(a: UseSceneInlineCreateArgs) {
  const [creating, setCreating] = useState<InlineCreateState | null>(null);
  const createInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setCreating(null);
  }, [a.topicId]);

  useEffect(() => {
    if (creating) createInputRef.current?.focus();
  }, [creating?.parentPath, creating?.isDir]);

  const resolveCreateParent = useCallback((): string | null => {
    if (a.effectiveProjects.length === 0) return null;
    if (a.selection.path) {
      for (const proj of a.effectiveProjects) {
        if (isPathUnderRoot(a.selection.path, proj.path)) {
          return a.selection.isDir ? a.selection.path : parentDirOfPath(a.selection.path) || proj.path;
        }
      }
    }
    return a.effectiveProjects[0].path;
  }, [a.effectiveProjects, a.selection.path, a.selection.isDir]);

  const startInlineCreate = useCallback(
    (isDir: boolean) => {
      const parentPath = resolveCreateParent();
      if (!parentPath) return;
      a.onSwitchToFiles();
      a.onClearSearch();
      setCreating({ parentPath, isDir, name: "", error: "", busy: false });
      const ownerRepo = a.effectiveProjects.find((p) => isPathUnderRoot(parentPath, p.path));
      if (ownerRepo) {
        a.setExpandedRepos((prev) => ({ ...prev, [ownerRepo.path]: true }));
        if (parentPath !== ownerRepo.path) a.setExpandedDirs((prev) => ({ ...prev, [parentPath]: true }));
      }
    },
    [resolveCreateParent, a.effectiveProjects, a.onSwitchToFiles, a.onClearSearch, a.setExpandedRepos, a.setExpandedDirs],
  );

  const submitInlineCreate = useCallback(async () => {
    if (!creating || creating.busy) return;
    const trimmed = creating.name.trim();
    if (!trimmed) {
      setCreating(null);
      return;
    }
    setCreating((prev) => (prev ? { ...prev, busy: true, error: "" } : null));
    try {
      const res = await api.createTopicFS(a.topicId, { parentPath: creating.parentPath, name: trimmed, isDir: creating.isDir });
      setCreating(null);
      a.setSelection({ path: res.entry.path, isDir: res.entry.isDir });
      a.applyTreeListings([await api.listTree(creating.parentPath, true)]);
      if (res.entry.isDir) a.setExpandedDirs((prev) => ({ ...prev, [res.entry.path]: true }));
      else a.onOpenFile(res.entry.path);
    } catch (e) {
      setCreating((prev) => (prev ? { ...prev, busy: false, error: e instanceof Error ? e.message : String(e) } : null));
    }
  }, [creating, a.topicId, a.applyTreeListings, a.onOpenFile, a.setSelection, a.setExpandedDirs]);

  return { creating, setCreating, createInputRef, startInlineCreate, submitInlineCreate };
}

function buildAncestorDirsMap(rootPath: string, relParts: string[]): Record<string, boolean> {
  const sep = rootPath.includes("\\") && !rootPath.includes("/") ? "\\" : "/";
  const dirsToOpen: Record<string, boolean> = {};
  let acc = rootPath.replace(/[\\/]+$/, "");
  for (const part of relParts) {
    acc = `${acc}${sep}${part}`;
    dirsToOpen[acc] = true;
  }
  return dirsToOpen;
}

function useSceneTreeReveal({
  effectiveProjects,
  revealTarget,
  sceneBodyRef,
  treeCache,
  expandedDirs,
  selectedPath,
  setExpandedRepos,
  setExpandedDirs,
  setSelection,
  onSwitchToFiles,
  onClearSearch,
  onEnableShowHidden,
}: {
  effectiveProjects: Project[];
  revealTarget?: { path: string; seq: number } | null;
  sceneBodyRef: RefObject<HTMLDivElement | null>;
  treeCache: Record<string, TreeEntry[]>;
  expandedDirs: Record<string, boolean>;
  selectedPath: string | null;
  setExpandedRepos: Dispatch<SetStateAction<Record<string, boolean>>>;
  setExpandedDirs: Dispatch<SetStateAction<Record<string, boolean>>>;
  setSelection: Dispatch<SetStateAction<{ path: string | null; isDir: boolean }>>;
  onSwitchToFiles: () => void;
  onClearSearch: () => void;
  onEnableShowHidden: () => void;
}) {
  const pendingScrollPathRef = useRef<string | null>(null);

  useEffect(() => {
    if (!revealTarget?.path) return;
    const matched = matchProjectRelativePath(revealTarget.path, effectiveProjects);
    if (!matched) return;
    onSwitchToFiles();
    onClearSearch();
    setExpandedRepos((prev) => ({ ...prev, [matched.project.path]: true }));
    const parts = matched.relPath.split("/").filter(Boolean);
    const dirsToOpen = buildAncestorDirsMap(matched.project.path, parts.slice(0, -1));
    if (parts.some((p) => p.startsWith("."))) onEnableShowHidden();
    if (Object.keys(dirsToOpen).length > 0) setExpandedDirs((prev) => ({ ...prev, ...dirsToOpen }));
    setSelection({ path: matched.absPath, isDir: matched.relPath === "" });
    pendingScrollPathRef.current = matched.absPath;
  }, [revealTarget, effectiveProjects]);

  useEffect(() => {
    const target = pendingScrollPathRef.current;
    if (!target || !sceneBodyRef.current) return;
    const rows = sceneBodyRef.current.querySelectorAll<HTMLElement>("[data-tree-path]");
    for (const row of rows) {
      if (row.dataset.treePath === target) {
        row.scrollIntoView({ block: "center", behavior: "smooth" });
        pendingScrollPathRef.current = null;
        break;
      }
    }
  }, [treeCache, expandedDirs, selectedPath, revealTarget, sceneBodyRef]);

  return useCallback(
    (hit: FSSearchHit) => {
      const repo = effectiveProjects.find((p) => p.id === hit.repoId) ?? effectiveProjects[0];
      if (!repo) return;
      onClearSearch();
      setExpandedRepos((prev) => ({ ...prev, [repo.path]: true }));
      const parts = hit.relPath.replace(/\\/g, "/").split("/").filter(Boolean);
      setExpandedDirs((prev) => ({ ...prev, ...buildAncestorDirsMap(repo.path, parts) }));
      setSelection({ path: hit.path, isDir: true });
      pendingScrollPathRef.current = hit.path;
    },
    [effectiveProjects, onClearSearch, setExpandedRepos, setExpandedDirs, setSelection],
  );
}

function useSceneTreeStore(
  topicId: string,
  browseWorktreePath: string | undefined,
  subscribeFSTree: (listener: (listing: TreeListing) => void) => () => void,
  onSwitchToFiles: () => void,
  onClearSearch: () => void,
) {
  const [expandedRepos, setExpandedRepos] = useState<Record<string, boolean>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [treeCache, setTreeCache] = useState<Record<string, TreeEntry[]>>({});
  const [loadingPaths, setLoadingPaths] = useState<Record<string, boolean>>({});
  const [treeErrors, setTreeErrors] = useState<Record<string, string>>({});
  const [selection, setSelection] = useState<{ path: string | null; isDir: boolean }>({
    path: null,
    isDir: false,
  });

  const treeCacheRef = useRef(treeCache);
  treeCacheRef.current = treeCache;

  const selectPath = useCallback((path: string | null, isDir: boolean) => {
    setSelection({ path, isDir });
  }, []);

  useEffect(() => {
    if (browseWorktreePath) {
      onSwitchToFiles();
      onClearSearch();
      setSelection({ path: null, isDir: false });
    }
  }, [browseWorktreePath]);

  useEffect(() => {
    onClearSearch();
    setSelection({ path: null, isDir: false });
  }, [topicId]);

  const applyTreeListings = useCallback((listings: TreeListing[]) => {
    if (listings.length === 0) return;
    setTreeCache((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const listing of listings) {
        if (!listing.error) {
          next[listing.path] = listing.entries;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setTreeErrors((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const listing of listings) {
        if (listing.error) {
          if (next[listing.path] !== listing.error) {
            next[listing.path] = listing.error;
            changed = true;
          }
        } else if (next[listing.path]) {
          delete next[listing.path];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  useEffect(() => subscribeFSTree((listing) => applyTreeListings([listing])), [subscribeFSTree, applyTreeListings]);

  const toggleDir = useCallback((dirPath: string) => {
    setSelection({ path: dirPath, isDir: true });
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  }, []);

  const toggleRepo = useCallback((repoPath: string, currentlyOpen: boolean) => {
    setSelection({ path: repoPath, isDir: true });
    setExpandedRepos((prev) => ({ ...prev, [repoPath]: !currentlyOpen }));
  }, []);

  return {
    expandedRepos,
    setExpandedRepos,
    expandedDirs,
    setExpandedDirs,
    treeCache,
    treeCacheRef,
    loadingPaths,
    setLoadingPaths,
    treeErrors,
    setTreeErrors,
    selection,
    setSelection,
    selectPath,
    applyTreeListings,
    toggleDir,
    toggleRepo,
  };
}

export function useSceneFiles(args: UseSceneFilesArgs) {
  const tree = useSceneTreeStore(
    args.topicId,
    args.browseWorktree?.path,
    args.subscribeFSTree,
    args.onSwitchToFiles,
    args.onClearSearch,
  );

  const watchedDirsKey = useMemo(
    () => collectWatchedDirs(args.effectiveProjects, tree.expandedRepos, tree.expandedDirs, tree.treeCache).join("\0"),
    [args.effectiveProjects, tree.expandedRepos, tree.expandedDirs, tree.treeCache],
  );

  const refreshFiles = useSceneFSWatch({
    topicId: args.topicId,
    watchClientId: args.watchClientId,
    fsReconnectTick: args.fsReconnectTick,
    watchedDirsKey,
    setFSWatchPaths: args.setFSWatchPaths,
    treeCacheRef: tree.treeCacheRef,
    applyTreeListings: tree.applyTreeListings,
    setLoadingPaths: tree.setLoadingPaths,
    setTreeErrors: tree.setTreeErrors,
  });

  const searchState = useSceneFSSearch({
    topicId: args.topicId,
    activeTab: args.activeTab,
    searchQuery: args.searchQuery,
    showHidden: args.showHidden,
    projectCount: args.effectiveProjects.length,
    browseWorktreePath: args.browseWorktree?.path,
  });

  const inlineCreate = useSceneInlineCreate({
    topicId: args.topicId,
    effectiveProjects: args.effectiveProjects,
    selection: tree.selection,
    applyTreeListings: tree.applyTreeListings,
    setSelection: tree.setSelection,
    setExpandedRepos: tree.setExpandedRepos,
    setExpandedDirs: tree.setExpandedDirs,
    onSwitchToFiles: args.onSwitchToFiles,
    onClearSearch: args.onClearSearch,
    onOpenFile: args.onOpenFile,
  });

  const revealDirInTree = useSceneTreeReveal({
    effectiveProjects: args.effectiveProjects,
    revealTarget: args.revealTarget,
    sceneBodyRef: args.sceneBodyRef,
    treeCache: tree.treeCache,
    expandedDirs: tree.expandedDirs,
    selectedPath: tree.selection.path,
    setExpandedRepos: tree.setExpandedRepos,
    setExpandedDirs: tree.setExpandedDirs,
    setSelection: tree.setSelection,
    onSwitchToFiles: args.onSwitchToFiles,
    onClearSearch: args.onClearSearch,
    onEnableShowHidden: args.onEnableShowHidden,
  });

  return {
    expandedRepos: tree.expandedRepos,
    expandedDirs: tree.expandedDirs,
    treeCache: tree.treeCache,
    loadingPaths: tree.loadingPaths,
    treeErrors: tree.treeErrors,
    selectedPath: tree.selection.path,
    selectPath: tree.selectPath,
    creating: inlineCreate.creating,
    setCreating: inlineCreate.setCreating,
    createInputRef: inlineCreate.createInputRef,
    searchResults: searchState.results,
    searchLoading: searchState.loading,
    searchTruncated: searchState.truncated,
    startInlineCreate: inlineCreate.startInlineCreate,
    submitInlineCreate: inlineCreate.submitInlineCreate,
    toggleDir: tree.toggleDir,
    toggleRepo: tree.toggleRepo,
    revealDirInTree,
    refreshFiles,
  };
}
