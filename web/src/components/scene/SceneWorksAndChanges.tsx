import { MessageSquareQuote } from "lucide-react";
import type { GitRepoStatus, Work } from "../../lib/api";
import { CLOWDER_FILE_REF_MIME } from "../../lib/composerDrag";
import { useI18n } from "../../lib/i18n";
import { makeDiffCenterTab, type CenterTab } from "../../lib/workbenchTabs";
import { formatRelativeWorkTime, getWorkKindLabel } from "../../lib/workFormat";
import { formatWorkToken } from "../../lib/works";
import { useFileActions } from "../../ui/FileContextMenu";
import { shortenHomePath } from "../../ui/FolderPickerPopover";
import { splitRelPath } from "./sceneUtils";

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
          (w.latest?.fileName ?? "").toLowerCase().includes(q),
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
  openTabIds,
  onOpenDiff,
  onQuoteFile,
}: {
  repo: GitRepoStatus;
  file: GitRepoStatus["files"][number];
  openTabIds: Set<string>;
  onOpenDiff: (tab: CenterTab) => void;
  onQuoteFile: (refText: string) => void;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const { fileName, dirPart } = splitRelPath(file.relPath);
  const tab = makeDiffCenterTab({
    repoPath: repo.projectPath,
    repoName: repo.projectName,
    relPath: file.relPath,
    status: file.status,
  });
  const isSelected = openTabIds.has(tab.id);
  const fileRef = `\`${repo.projectName}/${file.relPath}\``;

  return (
    <div
      role="button"
      tabIndex={0}
      draggable
      className={`tree-row scene-change-row${isSelected ? " is-selected" : ""}`}
      title={L(
        `${file.path}（可拖入对话引用，右键更多操作）`,
        `${file.path} (drag to quote, right-click for more)`,
      )}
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
      <span className={`git-status-badge is-${file.status.toLowerCase()}`}>{file.status}</span>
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

export function SceneChangesList({
  changeRepos,
  gitLoading,
  gitLoaded,
  gitError,
  searchQuery,
  openTabIds,
  onOpenDiff,
  onQuoteFile,
}: {
  changeRepos: GitRepoStatus[];
  gitLoading: boolean;
  gitLoaded: boolean;
  gitError: string | null;
  searchQuery: string;
  openTabIds: Set<string>;
  onOpenDiff: (tab: CenterTab) => void;
  onQuoteFile: (refText: string) => void;
}) {
  const { L } = useI18n();
  const q = searchQuery.trim().toLowerCase();

  if (gitLoading && !gitLoaded) {
    return <div className="scene-empty-note">{L("正在读取更改…", "Loading changes…")}</div>;
  }
  if (gitError) {
    return (
      <div className="scene-empty-note" title={gitError}>
        {L("无法读取 Git 更改", "Unable to read Git changes")}
      </div>
    );
  }
  if (changeRepos.length === 0) {
    return <div className="scene-empty-note">{L("当前工作区没有未提交更改", "No uncommitted changes")}</div>;
  }

  const filteredRepos = changeRepos
    .map((repo) => ({
      repo,
      files: q
        ? repo.files.filter(
            (file) => file.relPath.toLowerCase().includes(q) || file.path.toLowerCase().includes(q),
          )
        : repo.files,
    }))
    .filter(({ repo, files }) => files.length > 0 || Boolean(repo.error));

  if (filteredRepos.length === 0) {
    return <div className="scene-empty-note">{L("未找到匹配更改", "No matching changes")}</div>;
  }

  const showRepoName = filteredRepos.length > 1;
  return (
    <>
      {filteredRepos.map(({ repo, files }) => (
        <div key={repo.projectId || repo.projectPath} className="repo-block">
          {showRepoName && (
            <div className="scene-change-repo" title={shortenHomePath(repo.projectPath)}>
              {repo.projectName}
              {repo.branch ? ` · ${repo.branch}` : ""}
            </div>
          )}
          {repo.error && <div className="scene-empty-note">{repo.error}</div>}
          {files.map((file) => (
            <SceneChangeFileRow
              key={file.path}
              repo={repo}
              file={file}
              openTabIds={openTabIds}
              onOpenDiff={onOpenDiff}
              onQuoteFile={onQuoteFile}
            />
          ))}
        </div>
      ))}
    </>
  );
}
