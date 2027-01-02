import { ArrowUpRight, Folder, FolderPlus, X } from "lucide-react";
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import type { FriendView, Project, Topic } from "../../lib/api";
import { shortenHomePath } from "../../lib/fileRef";
import { resolveFriendThreadPeer } from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import { HumanAvatar } from "../../ui/HumanAvatar";

const FolderPickerPopover = lazy(() =>
  import("../../ui/FolderPickerPopover").then((m) => ({ default: m.FolderPickerPopover })),
);

function RepoSummaryRow({
  repo,
  isPrimary,
  onOpenFiles,
  onSetPrimaryProject,
  onRemoveProject,
}: {
  repo: Project;
  isPrimary: boolean;
  onOpenFiles: () => void;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
}) {
  const { L } = useI18n();
  return (
    <div className="crumb-pop-row" onClick={onOpenFiles}>
      <Folder
        size={14}
        style={{
          color: isPrimary ? "var(--blue)" : "var(--ink-2)",
          flexShrink: 0,
        }}
      />
      <div className="crumb-pop-main">
        <span className="crumb-pop-name">{repo.name}</span>
        <span className="crumb-pop-path" title={repo.path}>
          {shortenHomePath(repo.path)}
        </span>
      </div>
      {isPrimary ? (
        <span
          className="repo-role-badge is-primary"
          title={L("主工作目录（Agent 默认在此目录运行）", "Primary working directory (default cwd for agents)")}
        >
          {L("主目录", "Primary")}
        </span>
      ) : (
        <button
          type="button"
          className="repo-role-badge is-ref is-clickable"
          title={L("设为主目录", "Set as primary folder")}
          onClick={(e) => {
            e.stopPropagation();
            void onSetPrimaryProject(repo.id);
          }}
        >
          {L("参考", "Ref")}
        </button>
      )}
      {!isPrimary && (
        <button
          type="button"
          className="icon-btn is-xs crumb-pop-rm"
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
  );
}

function RepoSummaryPopover({
  topicProjects,
  onOpenFiles,
  onSetPrimaryProject,
  onRemoveProject,
  onOpenPicker,
}: {
  topicProjects: Project[];
  onOpenFiles: () => void;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onOpenPicker: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="crumb-popover">
      <div className="crumb-pop-head">
        <span>{L(`工作目录 (${topicProjects.length})`, `Folders (${topicProjects.length})`)}</span>
        <button type="button" className="crumb-pop-link" onClick={onOpenFiles}>
          {L("打开文件树", "Open files")}
        </button>
      </div>

      {topicProjects.length === 0 ? (
        <div className="crumb-pop-empty">
          {L("当前为纯讨论话题，尚未关联本地目录", "Discussion-only topic — no local folder attached yet")}
        </div>
      ) : (
        topicProjects.map((repo, idx) => (
          <RepoSummaryRow
            key={repo.id}
            repo={repo}
            isPrimary={idx === 0}
            onOpenFiles={onOpenFiles}
            onSetPrimaryProject={onSetPrimaryProject}
            onRemoveProject={onRemoveProject}
          />
        ))
      )}

      <div className="crumb-pop-divider" />
      <button type="button" className="crumb-pop-action" onClick={onOpenPicker}>
        <FolderPlus size={14} />
        <span>
          {topicProjects.length === 0
            ? L("挂载工作目录…", "Attach folder…")
            : L("附挂参考目录…", "Attach reference folder…")}
        </span>
      </button>
    </div>
  );
}

function RepoMenuTriggerButton({
  primaryProject,
  extraRepoCount,
  isOpen,
  onToggle,
}: {
  primaryProject: Project | null;
  extraRepoCount: number;
  isOpen: boolean;
  onToggle: () => void;
}) {
  const { L } = useI18n();
  return (
    <button
      type="button"
      className={`crumb-repo-btn${isOpen ? " is-open" : ""}`}
      title={
        primaryProject
          ? L(
              `主目录：${primaryProject.path}`,
              `Primary folder: ${primaryProject.path}`,
            )
          : L("挂载工作目录", "Attach a folder")
      }
      onClick={onToggle}
    >
      <Folder size={14} />
      {primaryProject ? (
        <>
          <span className="crumb-repo-name">{primaryProject.name}</span>
          {extraRepoCount > 0 && <span className="crumb-extra">+{extraRepoCount}</span>}
        </>
      ) : (
        <span className="crumb-extra">{L("纯讨论", "Discussion")}</span>
      )}
    </button>
  );
}

export function ChatTopbarRepoMenu({
  topic,
  projects,
  onOpenFilesPanel,
  onAttachRefProject,
  onAttachRefPath,
  onRemoveProject,
  onDeleteProject,
  onSetPrimaryProject,
}: {
  topic: Topic;
  projects: Project[];
  onOpenFilesPanel: (openAttachPicker?: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onDeleteProject?: (project: Project) => Promise<void>;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
}) {
  const [repoMenuMode, setRepoMenuMode] = useState<"closed" | "summary" | "picker">("closed");
  const repoMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setRepoMenuMode("closed");
  }, [topic.id]);

  useEffect(() => {
    if (repoMenuMode !== "summary") return;
    const onPointerDown = (e: MouseEvent) => {
      if (repoMenuRef.current && !repoMenuRef.current.contains(e.target as Node)) {
        setRepoMenuMode("closed");
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRepoMenuMode("closed");
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [repoMenuMode]);

  const primaryProject = topic.projects[0] ?? null;
  const extraRepoCount = Math.max(0, topic.projects.length - 1);
  const attachedPaths = useMemo(() => topic.projects.map((p) => p.path), [topic.projects]);

  return (
    <div className="crumb-repo-wrap" ref={repoMenuRef}>
      <RepoMenuTriggerButton
        primaryProject={primaryProject}
        extraRepoCount={extraRepoCount}
        isOpen={repoMenuMode !== "closed"}
        onToggle={() => setRepoMenuMode((m) => (m === "closed" ? "summary" : "closed"))}
      />

      {repoMenuMode === "summary" && (
        <RepoSummaryPopover
          topicProjects={topic.projects}
          onOpenFiles={() => {
            setRepoMenuMode("closed");
            onOpenFilesPanel(false);
          }}
          onSetPrimaryProject={onSetPrimaryProject}
          onRemoveProject={onRemoveProject}
          onOpenPicker={() => setRepoMenuMode("picker")}
        />
      )}

      {repoMenuMode === "picker" && (
        <Suspense fallback={null}>
          <FolderPickerPopover
            projects={projects}
            selectedPaths={attachedPaths}
            disabledPaths={attachedPaths}
            onSelectProject={async (p) => {
              await onAttachRefProject(p.id);
            }}
            onSelectPath={async (dirPath) => {
              await onAttachRefPath(dirPath);
            }}
            onDeleteProject={onDeleteProject}
            onClose={() => setRepoMenuMode("closed")}
          />
        </Suspense>
      )}
    </div>
  );
}

export function FriendThreadBreadcrumb({
  topic,
  friends,
  openingFriendDeviceId,
  onOpenFriendChat,
}: {
  topic: Topic;
  friends?: readonly FriendView[] | null;
  openingFriendDeviceId?: string | null;
  onOpenFriendChat?: (deviceId: string, sourceTopicId?: string) => void | Promise<unknown>;
}) {
  const { L } = useI18n();
  const peer = resolveFriendThreadPeer(topic, friends);
  if (peer.kind === "none" || peer.kind === "loading") return null;
  if (peer.kind === "removed") {
    return (
      <>
        <span
          className="crumb-friend-btn is-removed"
          title={L("该好友已移除，无法打开 1v1 对话", "This friend was removed; 1v1 chat is unavailable")}
        >
          <HumanAvatar size={16} shape="circle" fallbackInitial="?" />
          <span className="crumb-friend-name">{L("已移除好友", "Removed friend")}</span>
        </span>
        <span className="crumb-sep" aria-hidden="true">/</span>
      </>
    );
  }
  const opening = openingFriendDeviceId === peer.deviceId;
  const label = peer.online
    ? L(`打开与 ${peer.name} 的 1v1 对话`, `Open 1v1 chat with ${peer.name}`)
    : L(`打开与 ${peer.name} 的 1v1 对话（当前离线）`, `Open 1v1 chat with ${peer.name} (offline)`);
  return (
    <>
      <button
        type="button"
        className={`crumb-friend-btn${opening ? " is-opening" : ""}`}
        title={label}
        aria-label={label}
        aria-busy={opening || undefined}
        disabled={opening || !onOpenFriendChat}
        onClick={() => void onOpenFriendChat?.(peer.deviceId, topic.id)}
      >
        <HumanAvatar
          name={peer.name}
          avatar={peer.friend.avatar}
          size={16}
          shape="circle"
          fallbackInitial="?"
          badge={peer.online ? <span className="crumb-friend-dot" aria-hidden="true" /> : undefined}
        />
        <span className="crumb-friend-name">{peer.name}</span>
        <ArrowUpRight size={11.5} strokeWidth={2} className="crumb-friend-arrow" aria-hidden="true" />
      </button>
      <span className="crumb-sep" aria-hidden="true">/</span>
    </>
  );
}
