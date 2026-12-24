import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  MessageSquareQuote,
  X,
} from "lucide-react";
import type { RefObject } from "react";
import type { FSSearchHit, Project, TreeEntry } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import { CLOWDER_FILE_REF_MIME } from "../../lib/composerDrag";
import { useFileActions } from "../../ui/FileContextMenu";
import { FileTypeIcon } from "../../ui/FileTypeIcon";
import { shortenHomePath } from "../../ui/FolderPickerPopover";
import { relativeToRoot, sortEntries, splitRelPath, type SortMode } from "./sceneUtils";
import type { InlineCreateState } from "./useSceneFiles";

interface SceneFilesBodyProps {
  effectiveProjects: Project[];
  searchQuery: string;
  searchResults: FSSearchHit[];
  searchLoading: boolean;
  searchTruncated: boolean;
  showHidden: boolean;
  sortMode: SortMode;
  openFilePaths: Set<string>;
  selectedPath: string | null;
  expandedRepos: Record<string, boolean>;
  expandedDirs: Record<string, boolean>;
  treeCache: Record<string, TreeEntry[]>;
  loadingPaths: Record<string, boolean>;
  treeErrors: Record<string, string>;
  creating: InlineCreateState | null;
  createInputRef: RefObject<HTMLInputElement | null>;
  onCreatingChange: (
    next: InlineCreateState | null | ((prev: InlineCreateState | null) => InlineCreateState | null),
  ) => void;
  onSubmitInlineCreate: () => void;
  onSelectPath: (path: string, isDir: boolean) => void;
  onToggleDir: (dirPath: string) => void;
  onToggleRepo: (repoPath: string, currentlyOpen: boolean) => void;
  onRevealDirInTree: (hit: FSSearchHit) => void;
  onOpenFile: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
  onOpenRefPicker: () => void;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
}

function SceneInlineCreateRow({
  creating,
  singleRepo,
  depth,
  createInputRef,
  onCreatingChange,
  onSubmitInlineCreate,
}: {
  creating: InlineCreateState;
  singleRepo: boolean;
  depth: number;
  createInputRef: RefObject<HTMLInputElement | null>;
  onCreatingChange: SceneFilesBodyProps["onCreatingChange"];
  onSubmitInlineCreate: () => void;
}) {
  const { L } = useI18n();
  const indent = (singleRepo ? 10 : 14) + depth * 16;
  return (
    <div className="tree-create-wrap">
      <div className="tree-create-row" style={{ paddingLeft: indent }}>
        {creating.isDir ? (
          <ChevronRight size={14} className="tree-chev" />
        ) : (
          <FileTypeIcon name={creating.name || "file.txt"} size={15} />
        )}
        <input
          ref={createInputRef}
          className="tree-create-input"
          value={creating.name}
          disabled={creating.busy}
          placeholder={
            creating.isDir ? L("输入文件夹名…", "Folder name…") : L("输入文件名…", "File name…")
          }
          onChange={(e) => {
            const val = e.target.value;
            onCreatingChange((prev) => (prev ? { ...prev, name: val, error: "" } : null));
          }}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              onSubmitInlineCreate();
            } else if (e.key === "Escape") {
              e.preventDefault();
              onCreatingChange(null);
            }
          }}
          onBlur={() => {
            if (!creating.name.trim() && !creating.busy) {
              onCreatingChange(null);
            }
          }}
        />
      </div>
      {creating.error && (
        <div className="tree-create-err" style={{ paddingLeft: indent + 20 }}>
          {creating.error}
        </div>
      )}
    </div>
  );
}

interface SceneTreeSharedProps {
  singleRepo: boolean;
  showHidden: boolean;
  sortMode: SortMode;
  openFilePaths: Set<string>;
  selectedPath: string | null;
  expandedDirs: Record<string, boolean>;
  treeCache: Record<string, TreeEntry[]>;
  loadingPaths: Record<string, boolean>;
  treeErrors: Record<string, string>;
  creating: InlineCreateState | null;
  createInputRef: RefObject<HTMLInputElement | null>;
  onCreatingChange: SceneFilesBodyProps["onCreatingChange"];
  onSubmitInlineCreate: () => void;
  onSelectPath: (path: string, isDir: boolean) => void;
  onToggleDir: (dirPath: string) => void;
  onOpenFile: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
}

function SceneTreeEntryRow({
  repo,
  entry,
  depth,
  indent,
  shared,
}: {
  repo: Project;
  entry: TreeEntry;
  depth: number;
  indent: number;
  shared: SceneTreeSharedProps;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const rel = relativeToRoot(entry.path, repo.path, entry.name);
  const normEntry = entry.path.replace(/\\/g, "/");
  const isOpenInWorkbench = !entry.isDir && shared.openFilePaths.has(normEntry);
  const isSelected = isOpenInWorkbench || shared.selectedPath === entry.path;
  const quoteRef = entry.isDir ? `\`${repo.name}/${rel}/\`` : `\`${repo.name}/${rel}\``;
  const isOpen = entry.isDir && Boolean(shared.expandedDirs[entry.path]);

  const row = (
    <div
      data-tree-path={entry.path}
      className={`tree-row${isSelected ? " is-selected" : ""}${entry.hidden ? " is-hidden" : ""}`}
      style={{ paddingLeft: indent }}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(CLOWDER_FILE_REF_MIME, quoteRef);
        e.dataTransfer.setData("text/plain", quoteRef);
        e.dataTransfer.effectAllowed = "copy";
      }}
      title={
        entry.isDir
          ? L(
              `${entry.path}（可拖入对话引用，右键更多操作）`,
              `${entry.path} (drag to quote, right-click for more)`,
            )
          : L(
              `${entry.path}（点击预览，拖入对话或右键更多操作）`,
              `${entry.path} (click to preview, drag to quote, right-click for more)`,
            )
      }
      onClick={() => {
        if (entry.isDir) {
          shared.onToggleDir(entry.path);
        } else {
          shared.onSelectPath(entry.path, false);
          shared.onOpenFile(entry.path);
        }
      }}
      onContextMenu={(e) => {
        shared.onSelectPath(entry.path, entry.isDir);
        fileActions?.openContextMenu(e, {
          fileRef: entry.path,
          label: entry.name,
          isDir: entry.isDir,
          quoteRef,
        });
      }}
    >
      {entry.isDir ? (
        isOpen ? (
          <ChevronDown size={14} className="tree-chev" />
        ) : (
          <ChevronRight size={14} className="tree-chev" />
        )
      ) : (
        <FileTypeIcon name={entry.name} size={15} />
      )}
      <span className="tree-row-name">{entry.name}</span>
      <button
        type="button"
        className="tree-quote-btn"
        title={
          entry.isDir
            ? L("引用目录路径到输入框", "Quote folder path in composer")
            : L("引用文件路径到输入框", "Quote file path in composer")
        }
        onClick={(e) => {
          e.stopPropagation();
          shared.onQuoteFile(quoteRef);
        }}
      >
        <MessageSquareQuote size={13} />
      </button>
    </div>
  );

  if (!entry.isDir) return row;

  return (
    <div>
      {row}
      {isOpen && <SceneTreeNodes repo={repo} dirPath={entry.path} depth={depth + 1} shared={shared} />}
    </div>
  );
}

function SceneTreeNodes({
  repo,
  dirPath,
  depth,
  shared,
}: {
  repo: Project;
  dirPath: string;
  depth: number;
  shared: SceneTreeSharedProps;
}) {
  const { L } = useI18n();
  const indent = (shared.singleRepo ? 10 : 14) + depth * 16;
  const isCreatingHere = shared.creating?.parentPath === dirPath;

  const createRow =
    isCreatingHere && shared.creating ? (
      <SceneInlineCreateRow
        creating={shared.creating}
        singleRepo={shared.singleRepo}
        depth={depth}
        createInputRef={shared.createInputRef}
        onCreatingChange={shared.onCreatingChange}
        onSubmitInlineCreate={shared.onSubmitInlineCreate}
      />
    ) : null;

  if (shared.loadingPaths[dirPath] && !shared.treeCache[dirPath]) {
    return (
      <>
        {createRow}
        <div className="tree-meta" style={{ paddingLeft: indent + 6 }}>
          {L("读取中…", "Loading…")}
        </div>
      </>
    );
  }
  if (shared.treeErrors[dirPath]) {
    return (
      <div className="tree-meta" style={{ paddingLeft: indent + 6, color: "var(--danger)" }}>
        {L("无法读取目录", "Unable to read folder")}
      </div>
    );
  }

  const rawEntries = shared.treeCache[dirPath] ?? [];
  const visibleEntries = sortEntries(
    shared.showHidden ? rawEntries : rawEntries.filter((e) => !e.hidden),
    shared.sortMode,
  );

  if (visibleEntries.length === 0 && !isCreatingHere) {
    return (
      <div className="tree-meta" style={{ paddingLeft: indent + 6 }}>
        {L("空目录", "Empty folder")}
      </div>
    );
  }

  return (
    <>
      {createRow}
      {visibleEntries.map((entry) => (
        <SceneTreeEntryRow
          key={entry.path}
          repo={repo}
          entry={entry}
          depth={depth}
          indent={indent}
          shared={shared}
        />
      ))}
    </>
  );
}

function SceneSearchResultsList({
  searchResults,
  searchLoading,
  searchTruncated,
  singleRepo,
  selectedPath,
  onSelectPath,
  onRevealDirInTree,
  onOpenFile,
  onQuoteFile,
}: {
  searchResults: FSSearchHit[];
  searchLoading: boolean;
  searchTruncated: boolean;
  singleRepo: boolean;
  selectedPath: string | null;
  onSelectPath: (path: string, isDir: boolean) => void;
  onRevealDirInTree: (hit: FSSearchHit) => void;
  onOpenFile: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  return (
    <div className="scene-search-results">
      {searchLoading ? (
        <div className="scene-empty-note">{L("正在搜索…", "Searching…")}</div>
      ) : searchResults.length === 0 ? (
        <div className="scene-empty-note">{L("未找到匹配文件", "No matching files")}</div>
      ) : (
        <>
          {searchResults.map((hit) => {
            const { dirPart } = splitRelPath(hit.relPath);
            const isSelected = selectedPath === hit.path;
            const quoteRef = `\`${hit.repoName}/${hit.relPath}${hit.isDir ? "/" : ""}\``;
            return (
              <div
                key={hit.path}
                className={`tree-row is-search-hit${isSelected ? " is-selected" : ""}${hit.hidden ? " is-hidden" : ""}`}
                title={hit.path}
                onClick={() => {
                  if (hit.isDir) {
                    onRevealDirInTree(hit);
                  } else {
                    onSelectPath(hit.path, false);
                    onOpenFile(hit.path);
                  }
                }}
                onContextMenu={(e) => {
                  onSelectPath(hit.path, hit.isDir);
                  fileActions?.openContextMenu(e, {
                    fileRef: hit.path,
                    label: hit.name,
                    isDir: hit.isDir,
                    quoteRef,
                  });
                }}
              >
                {hit.isDir ? (
                  <ChevronRight size={14} className="tree-chev" />
                ) : (
                  <FileTypeIcon name={hit.name} size={15} />
                )}
                <span className="tree-hit-main">
                  <span className="tree-row-name">{hit.name}</span>
                  {(dirPart || !singleRepo) && (
                    <span className="tree-hit-sub">
                      {!singleRepo ? (dirPart ? `${hit.repoName}/${dirPart}` : hit.repoName) : dirPart}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  className="tree-quote-btn"
                  title={L("引用路径到输入框", "Quote path in composer")}
                  onClick={(e) => {
                    e.stopPropagation();
                    onQuoteFile(quoteRef);
                  }}
                >
                  <MessageSquareQuote size={13} />
                </button>
              </div>
            );
          })}
          {searchTruncated && (
            <div className="tree-meta" style={{ paddingLeft: 10 }}>
              {L(
                `结果较多，仅展示前 ${searchResults.length} 项`,
                `Showing first ${searchResults.length} results`,
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function SceneMultiRepoList({
  effectiveProjects,
  expandedRepos,
  shared,
  onToggleRepo,
  onSetPrimaryProject,
  onRemoveProject,
}: {
  effectiveProjects: Project[];
  expandedRepos: Record<string, boolean>;
  shared: SceneTreeSharedProps;
  onToggleRepo: (repoPath: string, currentlyOpen: boolean) => void;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  return (
    <>
      {effectiveProjects.map((repo, idx) => {
        const isPrimary = idx === 0;
        const isOpen = expandedRepos[repo.path] !== false;
        return (
          <div key={repo.id} className="repo-block">
            {idx > 0 && <div className="scene-divider" />}
            <div
              data-tree-path={repo.path}
              className="repo-head"
              title={shortenHomePath(repo.path)}
              onClick={() => onToggleRepo(repo.path, isOpen)}
              onContextMenu={(e) => {
                shared.onSelectPath(repo.path, true);
                fileActions?.openContextMenu(e, {
                  fileRef: repo.path,
                  label: repo.name,
                  isDir: true,
                  quoteRef: `\`${repo.name}/\``,
                });
              }}
            >
              {isOpen ? (
                <ChevronDown size={13} className="tree-chev" />
              ) : (
                <ChevronRight size={13} className="tree-chev" />
              )}
              <Folder
                size={14}
                style={{ color: isPrimary ? "var(--blue)" : "var(--ink-2)", flexShrink: 0 }}
              />
              <span className="repo-name">{repo.name}</span>
              {isPrimary ? (
                <span
                  className="repo-role-badge is-primary"
                  title={L("主工作目录（Agent 默认在此目录运行）", "Primary workspace (default working directory for agents)")}
                >
                  {L("主目录", "Primary")}
                </span>
              ) : (
                <button
                  type="button"
                  className="repo-role-badge is-ref is-clickable"
                  title={L("点击设为主目录", "Set as primary workspace")}
                  onClick={(e) => {
                    e.stopPropagation();
                    void onSetPrimaryProject(repo.id);
                  }}
                >
                  {L("参考", "Ref")}
                </button>
              )}
              <span style={{ flex: 1 }} />
              {!isPrimary && (
                <button
                  type="button"
                  className="repo-remove-btn"
                  title={L("卸载此参考目录", "Detach reference folder")}
                  onClick={(e) => {
                    e.stopPropagation();
                    void onRemoveProject(repo.id);
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </div>
            {isOpen && <SceneTreeNodes repo={repo} dirPath={repo.path} depth={0} shared={shared} />}
          </div>
        );
      })}
    </>
  );
}

export function SceneFilesBody(props: SceneFilesBodyProps) {
  const { L } = useI18n();
  const singleRepo = props.effectiveProjects.length === 1;

  if (props.searchQuery.trim()) {
    return (
      <SceneSearchResultsList
        searchResults={props.searchResults}
        searchLoading={props.searchLoading}
        searchTruncated={props.searchTruncated}
        singleRepo={singleRepo}
        selectedPath={props.selectedPath}
        onSelectPath={props.onSelectPath}
        onRevealDirInTree={props.onRevealDirInTree}
        onOpenFile={props.onOpenFile}
        onQuoteFile={props.onQuoteFile}
      />
    );
  }

  if (props.effectiveProjects.length === 0) {
    return (
      <div className="scene-empty">
        <p>
          {L(
            "当前为纯讨论话题，尚未关联本地文件夹。",
            "This is a chat-only topic with no folder attached yet.",
          )}
        </p>
        <button type="button" className="scene-empty-btn" onClick={props.onOpenRefPicker}>
          <FolderPlus size={14} />
          <span>{L("挂载工作目录", "Attach workspace folder")}</span>
        </button>
      </div>
    );
  }

  const shared: SceneTreeSharedProps = {
    singleRepo,
    showHidden: props.showHidden,
    sortMode: props.sortMode,
    openFilePaths: props.openFilePaths,
    selectedPath: props.selectedPath,
    expandedDirs: props.expandedDirs,
    treeCache: props.treeCache,
    loadingPaths: props.loadingPaths,
    treeErrors: props.treeErrors,
    creating: props.creating,
    createInputRef: props.createInputRef,
    onCreatingChange: props.onCreatingChange,
    onSubmitInlineCreate: props.onSubmitInlineCreate,
    onSelectPath: props.onSelectPath,
    onToggleDir: props.onToggleDir,
    onOpenFile: props.onOpenFile,
    onQuoteFile: props.onQuoteFile,
  };

  if (singleRepo) {
    return (
      <div className="repo-block">
        <SceneTreeNodes
          repo={props.effectiveProjects[0]}
          dirPath={props.effectiveProjects[0].path}
          depth={0}
          shared={shared}
        />
      </div>
    );
  }

  return (
    <SceneMultiRepoList
      effectiveProjects={props.effectiveProjects}
      expandedRepos={props.expandedRepos}
      shared={shared}
      onToggleRepo={props.onToggleRepo}
      onSetPrimaryProject={props.onSetPrimaryProject}
      onRemoveProject={props.onRemoveProject}
    />
  );
}
