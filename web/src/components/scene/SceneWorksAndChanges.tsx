import "../../styles/works.css";
import "./SceneWorksAndChanges.css";
import "../GitFileStatus.css";
import { ArrowUpRight, ChevronDown, ChevronRight, FolderOpen, MessageSquareQuote } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { Agent, GitDiffScope, GitRepoStatus, Work } from "../../lib/api";
import { CLOWDER_FILE_REF_MIME } from "../../lib/composerDrag";
import { openContextMenuFromEvent } from "../../lib/contextMenu";
import { useI18n } from "../../lib/i18n";
import { makeDiffCenterTab, type CenterTab } from "../../lib/workbenchTabs";
import { formatRelativeWorkTime, getWorkKindLabel } from "../../lib/workFormat";
import { buildWorkContextMenuItems, formatWorkToken } from "../../lib/works";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { useFileActions } from "../../ui/FileContextMenu";
import { shortenHomePath } from "../../ui/FolderPickerPopover";
import { resolveWorktreeAgent, type BrowsingWorktree } from "../../ui/WorktreePopoverViews";
import {
  partitionChangeRepos,
  pickDefaultExpandedChangePath,
  splitRelPath,
  type ChangeRepoGroup,
} from "./sceneUtils";

export function SceneWorksList({
  topicWorks,
  searchQuery,
  onOpenWork,
  onQuoteFile,
}: {
  topicWorks: Work[];
  searchQuery: string;
  onOpenWork: (workId: string, version?: number) => void;
  onQuoteFile: (refText: string) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const q = searchQuery.trim().toLowerCase();
  const filteredWorks = q
    ? topicWorks.filter(
        (w) =>
          w.title.toLowerCase().includes(q) ||
          w.slug.toLowerCase().includes(q) ||
          (w.latest?.fileName ?? "").toLowerCase().includes(q) ||
          (w.latest?.sourcePath ?? "").toLowerCase().includes(q),
      )
    : topicWorks;

  if (filteredWorks.length === 0) {
    return (
      <div className="scene-empty-note">
        {topicWorks.length === 0
          ? L("本话题暂无已发布作品", "No works published in this topic")
          : L("未找到匹配作品", "No matching works")}
      </div>
    );
  }

  return (
    <div className="scene-works-list">
      {filteredWorks.map((w) => {
        const workRefToken = formatWorkToken(w.slug, w.latestVersion);
        return (
          <div
            key={w.id}
            role="button"
            tabIndex={0}
            draggable={Boolean(workRefToken)}
            className="scene-work-row"
            onClick={() => onOpenWork(w.id, w.latestVersion)}
            onContextMenu={(e) => {
              openContextMenuFromEvent(
                e,
                buildWorkContextMenuItems({
                  workId: w.id,
                  title: w.title,
                  slug: w.slug,
                  version: w.latestVersion,
                  sourcePath: w.latest?.sourcePath,
                  sourceStatus: w.latest?.sourceStatus,
                  locale: resolvedLocale,
                  onOpen: () => onOpenWork(w.id, w.latestVersion),
                  onQuote: workRefToken ? () => onQuoteFile(workRefToken) : undefined,
                }),
                { ariaLabel: L("作品操作菜单", "Work actions") },
              );
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onOpenWork(w.id, w.latestVersion);
              }
            }}
            onDragStart={(e) => {
              if (!workRefToken) return;
              e.dataTransfer.setData(CLOWDER_FILE_REF_MIME, workRefToken);
              e.dataTransfer.setData("text/plain", workRefToken);
              e.dataTransfer.effectAllowed = "copy";
            }}
            title={L(`打开作品「${w.title}」（可拖入对话引用）`, `Open “${w.title}” (drag to quote)`)}
          >
            <span className={`work-kind-badge work-kind-${w.kind}`}>
              {getWorkKindLabel(w.kind, resolvedLocale)}
            </span>
            <span className="scene-work-main">
              <span className="scene-work-title">{w.title}</span>
              <span className="scene-work-sub">
                <span>{w.agentName || L("成员", "Member")}</span>
                <span>·</span>
                <span>{formatRelativeWorkTime(w.updatedAt, resolvedLocale)}</span>
              </span>
            </span>
            <span className="work-ver-pill">v{w.latestVersion}</span>
            {workRefToken && (
              <button
                type="button"
                className="tree-quote-btn"
                title={L("引用作品到输入框", "Quote work in composer")}
                aria-label={L(`引用作品「${w.title}」`, `Quote “${w.title}”`)}
                onClick={(e) => {
                  e.stopPropagation();
                  onQuoteFile(workRefToken);
                }}
              >
                <MessageSquareQuote size={13} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function SceneChangeFileRow({
  repo,
  file,
  diffScope,
  indented,
  openTabIds,
  onOpenDiff,
  onQuoteFile,
}: {
  repo: GitRepoStatus;
  file: GitRepoStatus["files"][number];
  diffScope: GitDiffScope;
  indented: boolean;
  openTabIds: Set<string>;
  onOpenDiff: (tab: CenterTab) => void;
  onQuoteFile: (refText: string) => void;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const { fileName, dirPart } = splitRelPath(file.relPath);
  const quotePrefix = repo.dirName || repo.projectName;
  const tab = makeDiffCenterTab({
    repoPath: repo.projectPath,
    repoName: repo.projectName,
    relPath: file.relPath,
    status: file.status,
    branch: repo.branch,
    dirName: repo.dirName,
    diffScope,
  });
  const isSelected = openTabIds.has(tab.id);
  const fileRef = `\`${quotePrefix}/${file.relPath}\``;

  return (
    <div
      role="button"
      tabIndex={0}
      draggable
      className={`tree-row scene-change-row${indented ? " is-indented" : ""}${isSelected ? " is-selected" : ""}`}
      title={`${file.path}\n${L("右键更多操作", "Right-click for more")}`}
      onClick={() => onOpenDiff(tab)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpenDiff(tab);
        }
      }}
      onDragStart={(e) => {
        e.dataTransfer.setData(CLOWDER_FILE_REF_MIME, fileRef);
        e.dataTransfer.setData("text/plain", fileRef);
        e.dataTransfer.effectAllowed = "copy";
      }}
      onContextMenu={(e) => {
        fileActions?.openContextMenu(e, {
          fileRef: file.path,
          label: fileName,
          isDir: false,
          quoteRef: fileRef,
        });
      }}
    >
      <span className={`git-status-badge is-${file.status === "C" ? "r" : file.status.toLowerCase()}`}>{file.status}</span>
      <span className="tree-hit-main">
        <span className="tree-row-name">{fileName}</span>
        {dirPart && <span className="tree-hit-sub">{dirPart}</span>}
      </span>
      {(file.additions > 0 || file.deletions > 0) && (
        <span className="git-diff-stat">
          {file.additions > 0 && <span className="is-add">+{file.additions}</span>}
          {file.deletions > 0 && <span className="is-del">-{file.deletions}</span>}
        </span>
      )}
      <button
        type="button"
        className="tree-quote-btn"
        title={L("引用文件路径到输入框", "Quote file path in composer")}
        aria-label={L(`引用 ${fileName} 路径`, `Quote ${fileName}`)}
        onClick={(e) => {
          e.stopPropagation();
          onQuoteFile(fileRef);
        }}
      >
        <MessageSquareQuote size={13} />
      </button>
    </div>
  );
}

function toBrowsingWorktree(repo: GitRepoStatus): BrowsingWorktree {
  const branch = repo.branch || repo.dirName || repo.projectName;
  return {
    projectId: repo.projectId,
    path: repo.projectPath,
    branch,
    dirName: repo.dirName || repo.projectName,
  };
}

function formatRepoGitError(repo: GitRepoStatus, L: (zh: string, en: string) => string): string {
  switch (repo.errorCode) {
    case "timeout":
      return L("读取超时（仓库文件较多）", "Timed out reading Git status (large working tree)");
    case "locked":
      return L("Git 索引被锁定（index.lock）", "Git index is locked (index.lock)");
    case "unsafe":
      return L("目录未加入 Git 信任列表（safe.directory）", "Directory not trusted by Git (safe.directory)");
    case "permission":
      return L("无权限读取仓库目录", "Permission denied reading repository");
    case "canceled":
      return L("已取消读取", "Git status read canceled");
    default:
      return repo.error || L("无法读取 Git 状态", "Unable to read Git status");
  }
}

function repoGroupTitle(repo: GitRepoStatus, showRepoName: boolean): string {
  return showRepoName
    ? repo.dirName || repo.projectName || repo.branch || ""
    : repo.branch || repo.dirName || repo.projectName;
}

function SceneChangeGroupHead({
  group,
  expanded,
  showRepoName,
  agents,
  onToggle,
  onBrowseWorktree,
  onSelectTopic,
}: {
  group: ChangeRepoGroup;
  expanded: boolean;
  showRepoName: boolean;
  agents: Agent[];
  onToggle: () => void;
  onBrowseWorktree?: (wt: BrowsingWorktree) => void;
  onSelectTopic?: (topicId: string) => void;
}) {
  const { L } = useI18n();
  const { repo, files, committedOnly } = group;
  const primaryLabel = repoGroupTitle(repo, showRepoName);
  const showBranchMeta = showRepoName && Boolean(repo.branch) && repo.branch !== primaryLabel;
  const aheadMain = repo.aheadMain ?? 0;
  const visibleAgents = (repo.agents ?? []).slice(0, 2);
  const canJumpTopic = Boolean(onSelectTopic && repo.topicId && !repo.isCurrentTopic);
  const hasQuickActions = Boolean(onBrowseWorktree || canJumpTopic);
  const hasErrorOnly = Boolean(repo.error) && files.length === 0;
  const countLabel = hasErrorOnly
    ? L("失败", "Error")
    : committedOnly
      ? L(`${aheadMain} 提交`, `${aheadMain}c`)
      : repo.filesTruncated
        ? `${files.length}+`
        : String(files.length);

  return (
    <div
      role="button"
      tabIndex={0}
      aria-expanded={expanded}
      className={`scene-change-group-head${repo.isCurrentTopic ? " is-current" : ""}${hasQuickActions ? " has-acts" : ""}`}
      title={shortenHomePath(repo.projectPath)}
      onClick={onToggle}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onToggle();
        }
      }}
    >
      <span className="scene-change-chev" aria-hidden="true">
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </span>
      <span className="scene-change-group-main">
        <span className="scene-change-group-line1">
          <span className="scene-change-branch">{primaryLabel}</span>
          {showBranchMeta && (
            <span className="scene-change-branch-meta" title={repo.branch}>
              {repo.branch}
            </span>
          )}
          {repo.isCurrentTopic ? (
            <span className="scene-change-here">{L("当前", "Current")}</span>
          ) : repo.isSubmodule ? (
            <span className="scene-change-main-tag">{L("子仓", "Submodule")}</span>
          ) : repo.isMain ? (
            <span className="scene-change-main-tag">{L("主仓", "Main")}</span>
          ) : null}
        </span>
        {(repo.topicTitle || aheadMain > 0) && (
          <span className="scene-change-group-sub">
            {aheadMain > 0 && (
              <span className="scene-change-ahead">
                {L(`${aheadMain} 提交待合`, `${aheadMain} ahead`)}
                {repo.topicTitle ? " · " : ""}
              </span>
            )}
            {repo.topicTitle}
          </span>
        )}
      </span>
      <span className="scene-change-group-right">
        {visibleAgents.length > 0 && (
          <span className="scene-change-agents">
            {visibleAgents.map((wa) => {
              const ag = resolveWorktreeAgent(agents, wa);
              return (
                <span
                  key={wa.agentId}
                  className="scene-change-av"
                  title={wa.working ? L(`${ag.displayName}（干活中）`, `${ag.displayName} (working)`) : ag.displayName}
                >
                  <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} />
                  {wa.working && <span className="scene-change-av-dot" />}
                </span>
              );
            })}
          </span>
        )}
        <span className={`scene-change-count${hasErrorOnly ? " is-error" : ""}`}>{countLabel}</span>
        {hasQuickActions && (
          <span className="scene-change-acts">
            {onBrowseWorktree && (
              <button
                type="button"
                className="scene-change-mini-btn"
                title={L("在文件树查看此目录", "Browse folder in files panel")}
                aria-label={L(`在文件树查看 ${primaryLabel}`, `Browse ${primaryLabel}`)}
                onClick={(e) => {
                  e.stopPropagation();
                  onBrowseWorktree(toBrowsingWorktree(repo));
                }}
              >
                <FolderOpen size={12.5} strokeWidth={1.85} />
              </button>
            )}
            {canJumpTopic && repo.topicId && onSelectTopic && (
              <button
                type="button"
                className="scene-change-mini-btn"
                title={L(`跳转到话题「${repo.topicTitle || "归属话题"}」`, `Jump to "${repo.topicTitle || "topic"}"`)}
                aria-label={L("跳转到归属话题", "Jump to owning topic")}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectTopic(repo.topicId!);
                }}
              >
                <ArrowUpRight size={12.5} strokeWidth={1.85} />
              </button>
            )}
          </span>
        )}
      </span>
    </div>
  );
}

function SceneCleanWorktreesFooter({
  cleanRepos,
  showRepoName,
  onBrowseWorktree,
}: {
  cleanRepos: GitRepoStatus[];
  showRepoName: boolean;
  onBrowseWorktree?: (wt: BrowsingWorktree) => void;
}) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  if (cleanRepos.length === 0) return null;

  return (
    <div className="scene-change-clean-footer">
      <button
        type="button"
        className="scene-change-clean-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown size={12.5} /> : <ChevronRight size={12.5} />}
        <span>
          {L(
            `其余 ${cleanRepos.length} 个工作区无更改`,
            `${cleanRepos.length} clean ${cleanRepos.length === 1 ? "workspace" : "workspaces"}`,
          )}
        </span>
      </button>
      {open &&
        cleanRepos.map((repo) => {
          const titleLabel = repoGroupTitle(repo, showRepoName);
          const cleanStatus = repo.isSubmodule
            ? L("子仓 · 干净", "Submodule · clean")
            : repo.isMain
              ? L("主仓 · 干净", "Main · clean")
              : L("干净", "Clean");
          return (
            <div key={repo.projectPath} className="scene-change-clean-row" title={shortenHomePath(repo.projectPath)}>
              <code className="scene-change-clean-branch">
                {showRepoName && repo.branch && repo.branch !== titleLabel
                  ? `${titleLabel} · ${repo.branch}`
                  : titleLabel}
              </code>
              <span className="scene-change-clean-right">
                <span>{cleanStatus}</span>
                {onBrowseWorktree && (
                  <button
                    type="button"
                    className="scene-change-mini-btn"
                    title={L("在文件树查看此目录", "Browse folder in files panel")}
                    aria-label={L(`在文件树查看 ${titleLabel}`, `Browse ${titleLabel}`)}
                    onClick={() => onBrowseWorktree(toBrowsingWorktree(repo))}
                  >
                    <FolderOpen size={12} strokeWidth={1.85} />
                  </button>
                )}
              </span>
            </div>
          );
        })}
    </div>
  );
}

function SceneChangeFilesBlock({
  repo,
  files,
  diffScope,
  indented,
  openTabIds,
  onOpenDiff,
  onQuoteFile,
}: {
  repo: GitRepoStatus;
  files: GitRepoStatus["files"];
  diffScope: GitDiffScope;
  indented: boolean;
  openTabIds: Set<string>;
  onOpenDiff: (tab: CenterTab) => void;
  onQuoteFile: (refText: string) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      {repo.error && (
        <div className="scene-empty-note scene-change-error-note" title={repo.error}>
          {formatRepoGitError(repo, L)}
        </div>
      )}
      {files.map((file) => (
        <SceneChangeFileRow
          key={file.path}
          repo={repo}
          file={file}
          diffScope={diffScope}
          indented={indented}
          openTabIds={openTabIds}
          onOpenDiff={onOpenDiff}
          onQuoteFile={onQuoteFile}
        />
      ))}
      {repo.filesTruncated && (
        <div className="tree-meta" style={{ paddingLeft: indented ? 24 : 12 }}>
          {L(
            `仅展示前 ${files.length} 个变更文件（共 ${repo.totalFiles ?? files.length} 个）`,
            `Showing first ${files.length} of ${repo.totalFiles ?? files.length} changed files`,
          )}
        </div>
      )}
    </>
  );
}

export function SceneChangesList({
  topicId,
  gitRepos,
  diffScope,
  onDiffScopeChange,
  agents = [],
  gitLoading,
  gitLoaded,
  gitError,
  searchQuery,
  openTabIds,
  onOpenDiff,
  onQuoteFile,
  onBrowseWorktree,
  onSelectTopic,
}: {
  topicId: string;
  gitRepos: GitRepoStatus[];
  diffScope: GitDiffScope;
  onDiffScopeChange: (scope: GitDiffScope) => void;
  agents?: Agent[];
  gitLoading: boolean;
  gitLoaded: boolean;
  gitError: string | null;
  searchQuery: string;
  openTabIds: Set<string>;
  onOpenDiff: (tab: CenterTab) => void;
  onQuoteFile: (refText: string) => void;
  onBrowseWorktree?: (wt: BrowsingWorktree) => void;
  onSelectTopic?: (topicId: string) => void;
}) {
  const { L } = useI18n();
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});
  const q = searchQuery.trim();

  const { activeGroups, cleanRepos, isMultiGroup, showRepoName } = useMemo(
    () => partitionChangeRepos(gitRepos, diffScope, searchQuery),
    [gitRepos, diffScope, searchQuery],
  );
  const defaultOpenPath = useMemo(
    () => pickDefaultExpandedChangePath(activeGroups),
    [activeGroups],
  );

  useEffect(() => {
    setExpandedMap({});
  }, [topicId]);

  if (gitLoading && !gitLoaded) {
    return <div className="scene-empty-note">{L("正在读取更改…", "Loading changes…")}</div>;
  }
  if (gitError) {
    return (
      <div className="scene-empty-note scene-change-error-note" title={gitError}>
        {L(`无法读取 Git 更改：${gitError}`, `Unable to read Git changes: ${gitError}`)}
      </div>
    );
  }
  if (activeGroups.length === 0) {
    if (q) {
      return <div className="scene-empty-note">{L("未找到匹配更改", "No matching changes")}</div>;
    }
    return (
      <>
        <div className="scene-empty-note">
          {diffScope === "branch"
            ? L("当前各工作区相对主干无更改", "No changes vs main across workspaces")
            : L("当前工作区没有未提交更改", "No uncommitted changes")}
        </div>
        {isMultiGroup && (
          <SceneCleanWorktreesFooter
            cleanRepos={cleanRepos}
            showRepoName={showRepoName}
            onBrowseWorktree={onBrowseWorktree}
          />
        )}
      </>
    );
  }

  if (!isMultiGroup) {
    const [{ repo, files }] = activeGroups;
    return (
      <div className="repo-block">
        <SceneChangeFilesBlock
          repo={repo}
          files={files}
          diffScope={diffScope}
          indented={false}
          openTabIds={openTabIds}
          onOpenDiff={onOpenDiff}
          onQuoteFile={onQuoteFile}
        />
      </div>
    );
  }

  const toggleGroup = (path: string, currentlyOpen: boolean) => {
    setExpandedMap((prev) => ({ ...prev, [path]: !currentlyOpen }));
  };

  return (
    <>
      {activeGroups.map((group) => {
        const { repo, files, committedOnly } = group;
        const expanded = q
          ? true
          : (expandedMap[repo.projectPath] ?? repo.projectPath === defaultOpenPath);
        const mainName = repo.mainBranch || "main";
        return (
          <div key={repo.projectPath} className="scene-change-group">
            <SceneChangeGroupHead
              group={group}
              expanded={expanded}
              showRepoName={showRepoName}
              agents={agents}
              onToggle={() => toggleGroup(repo.projectPath, expanded)}
              onBrowseWorktree={onBrowseWorktree}
              onSelectTopic={onSelectTopic}
            />
            {expanded &&
              (committedOnly ? (
                <div className="scene-change-committed-hint">
                  <span>
                    {L(
                      `工作区干净 · 有 ${repo.aheadMain} 笔已提交未合入 ${mainName}`,
                      `Clean · ${repo.aheadMain} ${repo.aheadMain === 1 ? "commit" : "commits"} ahead of ${mainName}`,
                    )}
                  </span>
                  <button
                    type="button"
                    className="scene-change-link"
                    onClick={() => {
                      setExpandedMap((prev) => ({ ...prev, [repo.projectPath]: true }));
                      onDiffScopeChange("branch");
                    }}
                  >
                    {L("查看分支更改", "View branch diff")}
                  </button>
                </div>
              ) : (
                <SceneChangeFilesBlock
                  repo={repo}
                  files={files}
                  diffScope={diffScope}
                  indented
                  openTabIds={openTabIds}
                  onOpenDiff={onOpenDiff}
                  onQuoteFile={onQuoteFile}
                />
              ))}
          </div>
        );
      })}
      {!q && (
        <SceneCleanWorktreesFooter
          cleanRepos={cleanRepos}
          showRepoName={showRepoName}
          onBrowseWorktree={onBrowseWorktree}
        />
      )}
    </>
  );
}
