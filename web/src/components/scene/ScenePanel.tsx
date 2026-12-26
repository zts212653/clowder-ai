import { GitBranch } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  api,
  type GitRepoStatus,
  type Project,
  type Topic,
  type TreeListing,
  type Work,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { CloseScope, WorkbenchTab } from "../../lib/workbenchTabs";
import type { CenterTab } from "../CenterTabViewer";
import { shortenHomePath } from "../../ui/FolderPickerPopover";
import { SceneFilesSubbar } from "./SceneFilesSubbar";
import { SceneFilesBody } from "./SceneFilesTab";
import { readInitialShowHidden, type PanelTab, type SortMode } from "./sceneUtils";
import { SceneWorkbenchHeader } from "./SceneWorkbenchHeader";
import { SceneChangesList, SceneWorksList } from "./SceneWorksAndChanges";
import { useSceneFiles } from "./useSceneFiles";
import { SearchField } from "../../ui/SearchField";
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { type BrowsingWorktree } from "../../ui/WorktreePopover";
import "./ScenePanel.css";

interface ScenePanelProps {
  topic: Topic;
  projects: Project[];
  topicWorks: Work[];
  watchClientId: string;
  fsReconnectTick: number;
  subscribeFSTree: (listener: (listing: TreeListing) => void) => () => void;
  setFSWatchPaths: (sourceKey: string, paths: string[]) => Promise<Record<string, TreeListing>>;
  refPickerOpen: boolean;
  onRefPickerOpenChange: (open: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onDeleteProject?: (project: Project) => Promise<void>;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onClose: () => void;
  workbenchTabs: WorkbenchTab[];
  activeWorkbenchTabId?: string;
  activeTabContent: ReactNode;
  onSelectWorkbenchTab: (id?: string) => void;
  onNewTerminal?: () => void;
  onNewBrowser?: () => void;
  onCloseWorkbenchTab: (id: string, scope?: CloseScope) => void;
  onPinWorkbenchTab: (id: string) => void;
  expanded?: boolean;
  onToggleExpanded?: () => void;
  revealTarget?: { path: string; seq: number } | null;
  browseWorktree?: BrowsingWorktree | null;
  onResetBrowseWorktree?: () => void;
  onOpenFile: (fileRef: string) => void;
  onOpenDiff: (tab: CenterTab) => void;
  onQuoteFile: (refText: string) => void;
  onOpenWork: (workId: string, version?: number) => void;
  width?: number;
  resizer?: ReactNode;
}

function useSceneGitChanges(topicId: string, fsReconnectTick: number) {
  const [gitState, setGitState] = useState<{
    topicId: string;
    repos: GitRepoStatus[];
    loading: boolean;
    loaded: boolean;
    error: string | null;
  }>({ topicId: "", repos: [], loading: false, loaded: false, error: null });
  const gitRequestSeqRef = useRef(0);

  const loadChanges = useCallback(async () => {
    const seq = ++gitRequestSeqRef.current;
    setGitState((prev) =>
      prev.topicId === topicId
        ? { ...prev, loading: true, error: null }
        : { topicId, repos: [], loading: true, loaded: false, error: null },
    );
    try {
      const repos = await api.getTopicGitStatus(topicId);
      if (seq !== gitRequestSeqRef.current) return;
      setGitState({ topicId, repos, loading: false, loaded: true, error: null });
    } catch (e) {
      if (seq !== gitRequestSeqRef.current) return;
      setGitState({
        topicId,
        repos: [],
        loading: false,
        loaded: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }, [topicId]);

  useEffect(() => {
    void loadChanges();
  }, [loadChanges, fsReconnectTick]);

  useEffect(() => {
    return () => {
      gitRequestSeqRef.current += 1;
    };
  }, []);

  const gitReady = gitState.topicId === topicId;
  const gitRepos = gitReady ? gitState.repos : [];
  const gitLoading = gitReady ? gitState.loading : true;
  const gitLoaded = gitReady && gitState.loaded;
  const gitError = gitReady ? gitState.error : null;
  const changeRepos = gitRepos.filter(
    (repo) => repo.isGitRepo && (repo.files.length > 0 || Boolean(repo.error)),
  );
  const changeCount = changeRepos.reduce((sum, repo) => sum + repo.files.length, 0);

  return { loadChanges, gitLoading, gitLoaded, gitError, changeRepos, changeCount };
}

function ScenePanelSubbar({
  activeTab,
  sortMode,
  onSortModeChange,
  showHidden,
  onToggleShowHidden,
  hasProjects,
  refreshing,
  gitLoading,
  browseWorktree,
  onResetBrowseWorktree,
  onStartInlineCreate,
  onRefresh,
}: {
  activeTab: PanelTab | "viewer";
  sortMode: SortMode;
  onSortModeChange: (mode: SortMode) => void;
  showHidden: boolean;
  onToggleShowHidden: () => void;
  hasProjects: boolean;
  refreshing: boolean;
  gitLoading: boolean;
  browseWorktree?: BrowsingWorktree | null;
  onResetBrowseWorktree?: () => void;
  onStartInlineCreate: (isDir: boolean) => void;
  onRefresh: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      {activeTab === "works" ? null : activeTab === "files" ? (
        <SceneFilesSubbar
          sortMode={sortMode}
          onSortModeChange={onSortModeChange}
          showHidden={showHidden}
          onToggleShowHidden={onToggleShowHidden}
          hasProjects={hasProjects}
          refreshing={refreshing}
          onStartInlineCreate={onStartInlineCreate}
          onRefresh={onRefresh}
        />
      ) : activeTab === "changes" ? (
        <div className="scene-subbar">
          <span className="scene-subbar-title">{L("工作区更改", "Workspace changes")}</span>
          <div className="scene-actions">
            <button
              type="button"
              className="scene-act-btn"
              title={L("刷新更改", "Refresh changes")}
              aria-label={L("刷新更改", "Refresh changes")}
              onClick={onRefresh}
            >
              <RefreshSpinner active={refreshing || gitLoading} size={14} strokeWidth={1.7} />
            </button>
          </div>
        </div>
      ) : null}

      {activeTab === "files" && browseWorktree && (
        <div className="scene-wt-banner" title={shortenHomePath(browseWorktree.path)}>
          <span className="scene-wt-banner-branch">
            <GitBranch size={12.5} strokeWidth={1.9} />
            <span>{browseWorktree.branch}</span>
          </span>
          <button
            type="button"
            className="scene-wt-banner-reset"
            onClick={() => onResetBrowseWorktree?.()}
          >
            {L("回主仓", "Main repo")}
          </button>
        </div>
      )}
    </>
  );
}

interface ScenePanelBodyProps {
  activeTab: PanelTab | "viewer";
  sceneBodyRef: RefObject<HTMLDivElement | null>;
  searchQuery: string;
  onSearchQueryChange: (q: string) => void;
  topicWorks: Work[];
  changeRepos: GitRepoStatus[];
  gitLoading: boolean;
  gitLoaded: boolean;
  gitError: string | null;
  openTabIds: Set<string>;
  effectiveProjects: Project[];
  showHidden: boolean;
  sortMode: SortMode;
  openFilePaths: Set<string>;
  files: ReturnType<typeof useSceneFiles>;
  onOpenWork: (workId: string, version?: number) => void;
  onOpenDiff: (tab: CenterTab) => void;
  onOpenFile: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
  onOpenRefPicker: () => void;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
}

function ScenePanelBody(p: ScenePanelBodyProps) {
  const { L } = useI18n();
  const searchPlaceholder =
    p.activeTab === "files"
      ? L("搜索文件", "Search files")
      : p.activeTab === "changes"
        ? L("搜索更改", "Search changes")
        : L("搜索本话题作品", "Search topic works");

  return (
    <>
      <div className="scene-search-wrap">
        <SearchField
          variant="subtle"
          size="md"
          fullWidth
          value={p.searchQuery}
          onChange={p.onSearchQueryChange}
          placeholder={searchPlaceholder}
          ariaLabel={searchPlaceholder}
        />
      </div>

      <div className="scene-body" ref={p.sceneBodyRef}>
        {p.activeTab === "works" ? (
          <SceneWorksList topicWorks={p.topicWorks} searchQuery={p.searchQuery} onOpenWork={p.onOpenWork} onQuoteFile={p.onQuoteFile} />
        ) : p.activeTab === "changes" ? (
          <SceneChangesList
            changeRepos={p.changeRepos}
            gitLoading={p.gitLoading}
            gitLoaded={p.gitLoaded}
            gitError={p.gitError}
            searchQuery={p.searchQuery}
            openTabIds={p.openTabIds}
            onOpenDiff={p.onOpenDiff}
            onQuoteFile={p.onQuoteFile}
          />
        ) : (
          <SceneFilesBody
            effectiveProjects={p.effectiveProjects}
            searchQuery={p.searchQuery}
            searchResults={p.files.searchResults}
            searchLoading={p.files.searchLoading}
            searchTruncated={p.files.searchTruncated}
            showHidden={p.showHidden}
            sortMode={p.sortMode}
            openFilePaths={p.openFilePaths}
            selectedPath={p.files.selectedPath}
            expandedRepos={p.files.expandedRepos}
            expandedDirs={p.files.expandedDirs}
            treeCache={p.files.treeCache}
            loadingPaths={p.files.loadingPaths}
            treeErrors={p.files.treeErrors}
            creating={p.files.creating}
            createInputRef={p.files.createInputRef}
            onCreatingChange={p.files.setCreating}
            onSubmitInlineCreate={() => void p.files.submitInlineCreate()}
            onSelectPath={p.files.selectPath}
            onToggleDir={p.files.toggleDir}
            onToggleRepo={p.files.toggleRepo}
            onRevealDirInTree={p.files.revealDirInTree}
            onOpenFile={p.onOpenFile}
            onQuoteFile={p.onQuoteFile}
            onOpenRefPicker={p.onOpenRefPicker}
            onSetPrimaryProject={p.onSetPrimaryProject}
            onRemoveProject={p.onRemoveProject}
          />
        )}
      </div>
    </>
  );
}

function useScenePanelState({
  topic,
  workbenchTabs,
  activeWorkbenchTabId,
  browseWorktree,
  onSelectWorkbenchTab,
}: {
  topic: Topic;
  workbenchTabs: WorkbenchTab[];
  activeWorkbenchTabId?: string;
  browseWorktree?: BrowsingWorktree | null;
  onSelectWorkbenchTab: (id?: string) => void;
}) {
  const [panelTab, setPanelTab] = useState<PanelTab>("files");
  const [sortMode, setSortMode] = useState<SortMode>("name");
  const [showHidden, setShowHidden] = useState<boolean>(readInitialShowHidden);
  const [searchQuery, setSearchQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);

  const openTabIds = useMemo(() => new Set(workbenchTabs.map((t) => t.id)), [workbenchTabs]);
  const openFilePaths = useMemo(() => {
    const paths = new Set<string>();
    for (const t of workbenchTabs) {
      if (t.kind === "file" && t.canonicalPath) paths.add(t.canonicalPath);
    }
    return paths;
  }, [workbenchTabs]);

  const activeWorkbenchTab = useMemo(
    () =>
      activeWorkbenchTabId ? workbenchTabs.find((t) => t.id === activeWorkbenchTabId) ?? null : null,
    [workbenchTabs, activeWorkbenchTabId],
  );
  const activeTab: PanelTab | "viewer" = activeWorkbenchTab ? "viewer" : panelTab;
  const setActiveTab = (tab: PanelTab) => {
    if (activeWorkbenchTab) onSelectWorkbenchTab();
    setPanelTab(tab);
  };

  const effectiveProjects = useMemo<Project[]>(() => {
    if (browseWorktree) {
      return [
        {
          id: `wt:${browseWorktree.path}`,
          name: browseWorktree.dirName || browseWorktree.branch,
          path: browseWorktree.path,
          createdAt: "",
        },
      ];
    }
    return topic.projects;
  }, [browseWorktree, topic.projects]);

  useEffect(() => {
    try {
      localStorage.setItem("clowder-fs-show-hidden", showHidden ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, [showHidden]);

  const switchToFiles = useCallback(() => setPanelTab("files"), []);
  const clearSearch = useCallback(() => setSearchQuery(""), []);
  const enableShowHidden = useCallback(() => setShowHidden(true), []);

  return {
    sortMode,
    setSortMode,
    showHidden,
    setShowHidden,
    searchQuery,
    setSearchQuery,
    refreshing,
    setRefreshing,
    openTabIds,
    openFilePaths,
    activeWorkbenchTab,
    activeTab,
    setActiveTab,
    effectiveProjects,
    switchToFiles,
    clearSearch,
    enableShowHidden,
  };
}

function ScenePanelContent(p: {
  props: ScenePanelProps;
  st: ReturnType<typeof useScenePanelState>;
  files: ReturnType<typeof useSceneFiles>;
  git: ReturnType<typeof useSceneGitChanges>;
  sceneBodyRef: RefObject<HTMLDivElement | null>;
  onRefresh: () => void;
}) {
  const { props, st, files, git, sceneBodyRef, onRefresh } = p;
  return (
    <>
      <ScenePanelSubbar
        activeTab={st.activeTab}
        sortMode={st.sortMode}
        onSortModeChange={st.setSortMode}
        showHidden={st.showHidden}
        onToggleShowHidden={() => st.setShowHidden((v) => !v)}
        hasProjects={props.topic.projects.length > 0}
        refreshing={st.refreshing}
        gitLoading={git.gitLoading}
        browseWorktree={props.browseWorktree}
        onResetBrowseWorktree={props.onResetBrowseWorktree}
        onStartInlineCreate={files.startInlineCreate}
        onRefresh={onRefresh}
      />
      <ScenePanelBody
        activeTab={st.activeTab}
        sceneBodyRef={sceneBodyRef}
        searchQuery={st.searchQuery}
        onSearchQueryChange={st.setSearchQuery}
        topicWorks={props.topicWorks}
        changeRepos={git.changeRepos}
        gitLoading={git.gitLoading}
        gitLoaded={git.gitLoaded}
        gitError={git.gitError}
        openTabIds={st.openTabIds}
        effectiveProjects={st.effectiveProjects}
        showHidden={st.showHidden}
        sortMode={st.sortMode}
        openFilePaths={st.openFilePaths}
        files={files}
        onOpenWork={props.onOpenWork}
        onOpenDiff={props.onOpenDiff}
        onOpenFile={props.onOpenFile}
        onQuoteFile={props.onQuoteFile}
        onOpenRefPicker={() => props.onRefPickerOpenChange(true)}
        onSetPrimaryProject={props.onSetPrimaryProject}
        onRemoveProject={props.onRemoveProject}
      />
    </>
  );
}

export function ScenePanel(props: ScenePanelProps) {
  const expanded = props.expanded ?? false;
  const sceneBodyRef = useRef<HTMLDivElement>(null);
  const st = useScenePanelState({
    topic: props.topic,
    workbenchTabs: props.workbenchTabs,
    activeWorkbenchTabId: props.activeWorkbenchTabId,
    browseWorktree: props.browseWorktree,
    onSelectWorkbenchTab: props.onSelectWorkbenchTab,
  });

  const files = useSceneFiles({
    topicId: props.topic.id,
    effectiveProjects: st.effectiveProjects,
    activeTab: st.activeTab,
    searchQuery: st.searchQuery,
    showHidden: st.showHidden,
    watchClientId: props.watchClientId,
    fsReconnectTick: props.fsReconnectTick,
    subscribeFSTree: props.subscribeFSTree,
    setFSWatchPaths: props.setFSWatchPaths,
    revealTarget: props.revealTarget,
    browseWorktree: props.browseWorktree,
    sceneBodyRef,
    onSwitchToFiles: st.switchToFiles,
    onClearSearch: st.clearSearch,
    onEnableShowHidden: st.enableShowHidden,
    onOpenFile: props.onOpenFile,
  });
  const git = useSceneGitChanges(props.topic.id, props.fsReconnectTick);

  const handleRefresh = useCallback(async () => {
    if (st.refreshing) return;
    st.setRefreshing(true);
    try {
      if (st.activeTab === "files") await files.refreshFiles();
      else if (st.activeTab === "changes") await git.loadChanges();
    } finally {
      window.setTimeout(() => st.setRefreshing(false), 260);
    }
  }, [st.refreshing, st.setRefreshing, st.activeTab, files.refreshFiles, git.loadChanges]);

  const isViewingTab = Boolean(st.activeWorkbenchTab && props.activeTabContent);

  return (
    <aside
      className={`scene-col${props.workbenchTabs.length > 0 ? " has-wb-tabs" : ""}${expanded && isViewingTab ? " is-expanded" : ""}`}
      style={expanded && isViewingTab ? undefined : props.width !== undefined ? { width: props.width } : undefined}
    >
      {!(expanded && isViewingTab) && props.resizer}
      <SceneWorkbenchHeader
        topic={props.topic}
        projects={props.projects}
        attachedPaths={props.topic.projects.map((p) => p.path)}
        workbenchTabs={props.workbenchTabs}
        activeWorkbenchTabId={props.activeWorkbenchTabId}
        activeWorkbenchTab={st.activeWorkbenchTab}
        activeTab={st.activeTab}
        isViewingTab={isViewingTab}
        topicWorksCount={props.topicWorks.length}
        changeCount={git.changeCount}
        refPickerOpen={props.refPickerOpen}
        expanded={expanded}
        onSelectWorkbenchTab={props.onSelectWorkbenchTab}
        onNewTerminal={props.onNewTerminal}
        onNewBrowser={props.onNewBrowser}
        onCloseWorkbenchTab={props.onCloseWorkbenchTab}
        onPinWorkbenchTab={props.onPinWorkbenchTab}
        onSelectPanelTab={st.setActiveTab}
        onLoadChanges={() => void git.loadChanges()}
        onRefPickerOpenChange={props.onRefPickerOpenChange}
        onAttachRefProject={props.onAttachRefProject}
        onAttachRefPath={props.onAttachRefPath}
        onDeleteProject={props.onDeleteProject}
        onToggleExpanded={props.onToggleExpanded}
        onClose={props.onClose}
      />
      {isViewingTab ? (
        props.activeTabContent
      ) : (
        <ScenePanelContent props={props} st={st} files={files} git={git} sceneBodyRef={sceneBodyRef} onRefresh={() => void handleRefresh()} />
      )}
    </aside>
  );
}
