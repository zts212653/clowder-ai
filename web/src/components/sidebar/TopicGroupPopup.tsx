import { Check } from "lucide-react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { Project, Topic } from "../../lib/api";
import {
  notifyExternalContextMenuOpened,
  subscribeExternalContextMenuClose,
} from "../../lib/contextMenu";
import { useI18n } from "../../lib/i18n";
import { NO_PROJECT_GROUP_ID, type FolderUnreadSummary } from "../../lib/sidebarView";
import { TopicGroupNameForm, type TopicGroupPanel } from "./TopicGroupsViews";
import "../../ui/TopicContextMenu.css";

type LocalizeFn = (zh: string, en: string) => string;

function handleMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>, onClose: () => void) {
  if (e.key === "Escape") {
    e.preventDefault();
    onClose();
    return;
  }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = Array.from(
    e.currentTarget.querySelectorAll<HTMLButtonElement>("button.topic-ctx-item:not(:disabled)"),
  );
  if (items.length === 0) return;
  e.preventDefault();
  const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
  const nextIdx =
    e.key === "ArrowDown"
      ? curIdx < 0
        ? 0
        : (curIdx + 1) % items.length
      : curIdx <= 0
        ? items.length - 1
        : curIdx - 1;
  items[nextIdx]?.focus();
}

function PopupItem({
  label,
  count,
  onClick,
  busy,
  disabled = false,
  checked = false,
  danger = false,
}: {
  label: string;
  count?: string | number;
  onClick: () => void;
  busy: boolean;
  disabled?: boolean;
  checked?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      className="topic-ctx-item"
      data-danger={danger || undefined}
      disabled={busy || checked || disabled}
      onClick={onClick}
    >
      {checked && <Check size={14} />}
      <span className="topic-ctx-label">{label}</span>
      {count !== undefined && <span className="topic-ctx-count">{count}</span>}
    </button>
  );
}

function PopupActionsContent({
  panel,
  project,
  groupOrder,
  unreadSummary,
  busy,
  hasProjectTopics,
  canDeleteProject,
  onOpen,
  onMarkAllRead,
  onMoveGroupStep,
  onOrganize,
  onOpenSmart,
  L,
}: {
  panel: TopicGroupPanel;
  project?: Project;
  groupOrder: string[];
  unreadSummary: FolderUnreadSummary;
  busy: boolean;
  hasProjectTopics: boolean;
  canDeleteProject: boolean;
  onOpen: (next?: TopicGroupPanel, restoreFocus?: boolean) => void;
  onMarkAllRead?: (topicIds: string[]) => void;
  onMoveGroupStep: (project: Project, name: string, delta: -1 | 1) => void;
  onOrganize: (project: Project) => void;
  onOpenSmart: (project: Project) => void;
  L: LocalizeFn;
}) {
  const { name } = panel;
  const groupIdx = name ? groupOrder.indexOf(name) : -1;
  const hasUnread = unreadSummary.unreadTopicIds.length > 0;
  const unreadBadge =
    unreadSummary.unreadCount > 0
      ? unreadSummary.unreadCount > 99
        ? "99+"
        : unreadSummary.unreadCount
      : undefined;

  return (
    <>
      {onMarkAllRead && (
        <PopupItem
          label={L("全部标记为已读", "Mark all as read")}
          count={unreadBadge}
          busy={busy}
          disabled={!hasUnread}
          onClick={() => onMarkAllRead(unreadSummary.unreadTopicIds)}
        />
      )}
      {project && onMarkAllRead && <div className="topic-ctx-sep" role="separator" />}
      {project && (
        <>
          <PopupItem
            label={name ? L("重命名", "Rename") : L("新建分组", "New group")}
            busy={busy}
            onClick={() => onOpen({ ...panel, project, mode: "edit" })}
          />
          {name && groupIdx >= 0 && groupOrder.length > 1 && (
            <>
              <PopupItem
                label={L("上移", "Move up")}
                busy={busy}
                disabled={groupIdx <= 0}
                onClick={() => onMoveGroupStep(project, name, -1)}
              />
              <PopupItem
                label={L("下移", "Move down")}
                busy={busy}
                disabled={groupIdx >= groupOrder.length - 1}
                onClick={() => onMoveGroupStep(project, name, 1)}
              />
            </>
          )}
          {name ? (
            <PopupItem
              label={L("解散分组", "Dissolve group")}
              busy={busy}
              onClick={() => onOpen({ ...panel, project, mode: "remove" })}
            />
          ) : (
            <PopupItem
              label={hasProjectTopics ? L("整理会话", "Organize topics") : L("新建话题", "New topic")}
              busy={busy}
              onClick={() => onOrganize(project)}
            />
          )}
          {!name && project.id !== NO_PROJECT_GROUP_ID && (
            <PopupItem
              label={
                project.autoGroupEnabled
                  ? L("智能分组 · 自动归组已开启", "Smart groups · Auto on")
                  : L("智能分组", "Smart groups")
              }
              busy={busy}
              onClick={() => {
                onOpen();
                onOpenSmart(project);
              }}
            />
          )}
          {!name && project.id !== NO_PROJECT_GROUP_ID && canDeleteProject && (
            <>
              <div className="topic-ctx-sep" />
              <PopupItem
                label={L("移除项目登记", "Remove project")}
                busy={busy}
                danger
                onClick={() => onOpen({ ...panel, project, mode: "deleteProject" })}
              />
            </>
          )}
        </>
      )}
    </>
  );
}

function PopupDeleteProjectContent({
  project,
  pool,
  busy,
  onDeleteProject,
  onCancel,
  L,
}: {
  project: Project;
  pool: Topic[];
  busy: boolean;
  onDeleteProject: (project: Project) => void;
  onCancel: () => void;
  L: LocalizeFn;
}) {
  const linked = pool.filter((t) => t.projects.some((pr) => pr.id === project.id)).length;
  return (
    <>
      <p>
        {linked > 0
          ? L(
              `移除项目「${project.name}」登记？将解绑关联的 ${linked} 个话题，本地目录与历史话题均会保留。`,
              `Remove "${project.name}"? ${linked} linked ${linked === 1 ? "topic" : "topics"} will be detached. Local files and topic history stay intact.`,
            )
          : L(
              `移除项目「${project.name}」登记？仅从列表移除，本地目录与历史话题均会保留。`,
              `Remove "${project.name}" from the project list? Local files and topic history stay intact.`,
            )}
      </p>
      <PopupItem
        label={L("确认移除", "Remove")}
        busy={busy}
        danger
        onClick={() => onDeleteProject(project)}
      />
      <PopupItem label={L("取消", "Cancel")} busy={busy} onClick={onCancel} />
    </>
  );
}

function PopupRemoveGroupContent({
  project,
  name,
  busy,
  onDissolveGroup,
  onCancel,
  L,
}: {
  project: Project;
  name: string;
  busy: boolean;
  onDissolveGroup: (project: Project, name: string) => void;
  onCancel: () => void;
  L: LocalizeFn;
}) {
  return (
    <>
      <p>
        {L(
          `解散「${name}」？所有会话（含已归档）都会保留。`,
          `Dissolve ${name}? All topics, including archived ones, will stay.`,
        )}
      </p>
      <PopupItem
        label={L("确认解散", "Dissolve")}
        busy={busy}
        danger
        onClick={() => onDissolveGroup(project, name)}
      />
      <PopupItem label={L("取消", "Cancel")} busy={busy} onClick={onCancel} />
    </>
  );
}

function PopupMoveContent({
  project,
  groupOrder,
  topics,
  busy,
  onMove,
  L,
}: {
  project: Project;
  groupOrder: string[];
  topics: Topic[];
  busy: boolean;
  onMove: (project: Project, topics: Topic[], name: string, create?: boolean) => void;
  L: LocalizeFn;
}) {
  return (
    <>
      {groupOrder.map((n) => (
        <PopupItem
          key={n}
          label={n}
          busy={busy}
          checked={topics.every((t) => t.groupName === n)}
          onClick={() => onMove(project, topics, n)}
        />
      ))}
      {topics.some((t) => t.groupName) && (
        <PopupItem
          label={L("移出分组", "Remove from group")}
          busy={busy}
          onClick={() => onMove(project, topics, "")}
        />
      )}
    </>
  );
}

export function TopicGroupPopup({
  panel,
  project,
  pool,
  unreadSummary,
  busy,
  error,
  hasProjectTopics,
  canDeleteProject,
  onOpen,
  onMarkAllRead,
  onMoveGroupStep,
  onOrganize,
  onOpenSmart,
  onDeleteProject,
  onDissolveGroup,
  onMove,
  onRenameGroup,
  onCreateGroup,
}: {
  panel: TopicGroupPanel;
  project?: Project;
  pool: Topic[];
  unreadSummary: FolderUnreadSummary;
  busy: boolean;
  error: string;
  hasProjectTopics: boolean;
  canDeleteProject: boolean;
  onOpen: (next?: TopicGroupPanel, restoreFocus?: boolean) => void;
  onMarkAllRead?: (topicIds: string[]) => void;
  onMoveGroupStep: (project: Project, name: string, delta: -1 | 1) => void;
  onOrganize: (project: Project) => void;
  onOpenSmart: (project: Project) => void;
  onDeleteProject: (project: Project) => void;
  onDissolveGroup: (project: Project, name: string) => void;
  onMove: (project: Project, topics: Topic[], name: string, create?: boolean) => void;
  onRenameGroup: (project: Project, fromName: string, toName: string) => void;
  onCreateGroup: (project: Project, name: string) => void;
}) {
  const { L } = useI18n();
  const { name, mode, topics = [] } = panel;
  const groupOrder = project?.topicGroups ?? [];
  const closeMenu = () => onOpen(undefined, true);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const dismissExternalRef = useRef(() => onOpenRef.current(undefined, false));

  useEffect(() => subscribeExternalContextMenuClose(dismissExternalRef.current), []);

  useEffect(() => {
    notifyExternalContextMenuOpened(dismissExternalRef.current);
  }, [panel]);

  return createPortal(
    <div
      className="tg-mask"
      onContextMenu={(e) => e.preventDefault()}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeMenu();
      }}
      onKeyDown={(e) => handleMenuKeyDown(e, closeMenu)}
    >
      <div
        className="topic-ctx-menu tg-panel"
        ref={(el) => {
          if (el && !el.contains(document.activeElement)) {
            const first = el.querySelector<HTMLButtonElement>("button.topic-ctx-item:not(:disabled)");
            if (first) first.focus();
            else el.focus();
          }
        }}
        tabIndex={-1}
        style={{
          left: Math.max(6, Math.min(panel.x, innerWidth - 254)),
          top: Math.max(6, Math.min(panel.y, innerHeight - 320)),
        }}
      >
        {mode === "actions" && (
          <PopupActionsContent
            panel={panel}
            project={project}
            groupOrder={groupOrder}
            unreadSummary={unreadSummary}
            busy={busy}
            hasProjectTopics={hasProjectTopics}
            canDeleteProject={canDeleteProject}
            onOpen={onOpen}
            onMarkAllRead={onMarkAllRead}
            onMoveGroupStep={onMoveGroupStep}
            onOrganize={onOrganize}
            onOpenSmart={onOpenSmart}
            L={L}
          />
        )}
        {mode === "deleteProject" && project && (
          <PopupDeleteProjectContent
            project={project}
            pool={pool}
            busy={busy}
            onDeleteProject={onDeleteProject}
            onCancel={closeMenu}
            L={L}
          />
        )}
        {mode === "remove" && project && (
          <PopupRemoveGroupContent
            project={project}
            name={name!}
            busy={busy}
            onDissolveGroup={onDissolveGroup}
            onCancel={closeMenu}
            L={L}
          />
        )}
        {mode === "move" && project && (
          <PopupMoveContent
            project={project}
            groupOrder={groupOrder}
            topics={topics}
            busy={busy}
            onMove={onMove}
            L={L}
          />
        )}
        {(mode === "edit" || mode === "move") && project && (
          <TopicGroupNameForm
            panel={panel}
            project={project}
            busy={busy}
            onClose={closeMenu}
            onMoveCreate={(proj, ts, n) => onMove(proj, ts, n, true)}
            onRenameGroup={onRenameGroup}
            onCreateGroup={onCreateGroup}
          />
        )}
        {error && <small role="alert">{error}</small>}
      </div>
    </div>,
    document.body,
  );
}
