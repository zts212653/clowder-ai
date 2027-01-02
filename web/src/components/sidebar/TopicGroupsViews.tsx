import {
  ChevronRight,
  Ellipsis,
  Folder,
  FolderOpen,
  Plus,
} from "lucide-react";
import { Suspense, lazy, type MutableRefObject, type ReactNode } from "react";
import type { GroupChanges, Project, SuggestTask, Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { FolderTopicIndicators } from "../../lib/sidebarView";
import type { SmartContext } from "./SmartGroups";

const SmartGroups = lazy(() =>
  import("./SmartGroups").then((m) => ({ default: m.SmartGroups })),
);
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import type { DragStateSnapshot, StartZoneDragOptions } from "./useSidebarDrag";

export type TopicGroupPanel =
  | {
      project: Project;
      mode: "actions" | "edit" | "move" | "remove" | "deleteProject";
      name?: string;
      topics?: Topic[];
      x: number;
      y: number;
    }
  | {
      project?: undefined;
      mode: "actions";
      name?: undefined;
      topics?: undefined;
      x: number;
      y: number;
    };

export type TopicGroupToastState = {
  text: string;
  isError?: boolean;
  undo?: () => void;
};

export interface SectionDragConfig {
  zoneId: string;
  index: number;
  total: number;
  draggingKey: string | null;
  draggingZone: string | null;
  dropSlot: number | null;
  draggingProjectId: string | null;
  dropTargetGroup: string | null;
  dragStateRef: MutableRefObject<DragStateSnapshot | null>;
  suppressClickRef: MutableRefObject<boolean>;
  startZonePointerDrag: (e: React.PointerEvent<HTMLElement>, opts: StartZoneDragOptions) => void;
  onReorderGroups: (fromIndex: number, dropSlot: number) => void;
}

export function TopicGroupNameForm({
  panel,
  project,
  busy,
  onClose,
  onMoveCreate,
  onRenameGroup,
  onCreateGroup,
}: {
  panel: TopicGroupPanel;
  project: Project;
  busy: boolean;
  onClose: () => void;
  onMoveCreate: (project: Project, topics: Topic[], name: string) => void;
  onRenameGroup: (project: Project, fromName: string, toName: string) => void;
  onCreateGroup: (project: Project, name: string) => void;
}) {
  const { L } = useI18n();
  const { name, topics = [], mode } = panel;
  return (
    <form
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        const n = String(new FormData(e.currentTarget).get("name")).trim();
        if (!n) return;
        if (name === n) {
          onClose();
          return;
        }
        if (mode === "move") onMoveCreate(project, topics, n);
        else if (name) onRenameGroup(project, name, n);
        else onCreateGroup(project, n);
      }}
    >
      <input
        name="name"
        autoFocus
        onFocus={(e) => e.target.select()}
        required
        maxLength={60}
        defaultValue={name}
        placeholder={L("分组名称", "Group name")}
      />
      {name && (
        <button type="button" onClick={onClose}>
          {L("取消", "Cancel")}
        </button>
      )}
      <button type="submit" disabled={busy}>
        {mode === "move" ? L("新建并移入", "Create & move") : L("保存", "Save")}
      </button>
    </form>
  );
}

export function TopicGroupActionButton({
  project,
  name,
  expanded = false,
  triggerRef,
  onOpenPanel,
}: {
  project: Project;
  name?: string;
  expanded?: boolean;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
  onOpenPanel: (next: TopicGroupPanel) => void;
}) {
  const { L } = useI18n();
  function show(e: React.MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.stopPropagation();
    triggerRef.current = e.currentTarget;
    const rect = e.currentTarget.getBoundingClientRect();
    const keyboard = !e.clientX && !e.clientY;
    onOpenPanel({
      project,
      name,
      mode: "actions",
      x: keyboard ? rect.left : e.clientX,
      y: keyboard ? rect.bottom : e.clientY,
    });
  }
  return (
    <button
      type="button"
      className={`tg-more${expanded ? " is-active" : ""}`}
      aria-label={L("分组操作", "Group actions")}
      aria-haspopup="menu"
      aria-expanded={expanded}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={show}
      onContextMenu={show}
    >
      <Ellipsis size={12} />
    </button>
  );
}

export function TopicGroupSection({
  project,
  name,
  topics,
  closed,
  toggle,
  children,
  pinnedCount = 0,
  onJumpToPinned,
  firstPinnedTopicId,
  dragCfg,
  indicators,
  editingPanel,
  error,
  busy,
  hasProjectTopics,
  menuOpen = false,
  actionButton,
  onOpenContextMenu,
  onCloseEdit,
  onMoveCreate,
  onRenameGroup,
  onCreateGroup,
  onOrganize,
}: {
  project: Project;
  name: string;
  topics: Topic[];
  closed: boolean;
  toggle: () => void;
  children: ReactNode;
  pinnedCount?: number;
  onJumpToPinned?: (targetTopicId?: string) => void;
  firstPinnedTopicId?: string;
  dragCfg?: SectionDragConfig;
  indicators?: FolderTopicIndicators;
  editingPanel?: TopicGroupPanel;
  error: string;
  busy: boolean;
  hasProjectTopics: boolean;
  menuOpen?: boolean;
  actionButton: ReactNode;
  onOpenContextMenu: (e: React.MouseEvent) => void;
  onCloseEdit: () => void;
  onMoveCreate: (project: Project, topics: Topic[], name: string) => void;
  onRenameGroup: (project: Project, fromName: string, toName: string) => void;
  onCreateGroup: (project: Project, name: string) => void;
  onOrganize: () => void;
}) {
  const { L } = useI18n();
  const dragCur = dragCfg?.dragStateRef.current;
  const inZone = Boolean(dragCfg && dragCfg.draggingZone === dragCfg.zoneId && dragCur);
  const isDragging = inZone && dragCfg?.draggingKey === `${project.id}::g::${name}`;
  const showBefore =
    inZone &&
    dragCfg?.dropSlot !== null &&
    dragCfg!.dropSlot! <= dragCur!.groupEnd &&
    dragCfg!.dropSlot === dragCfg!.index;
  const showAfter =
    inZone &&
    dragCfg?.dropSlot !== null &&
    dragCfg!.dropSlot === dragCur!.groupEnd + 1 &&
    dragCfg!.index === dragCur!.groupEnd;
  const isDropInto = Boolean(
    dragCfg && dragCfg.draggingProjectId === project.id && dragCfg.dropTargetGroup === name,
  );
  const unreadCount = indicators?.unreadCount ?? 0;
  const unreadTopicCount = indicators?.unreadTopicCount ?? 0;
  const showCollapsedUnread = closed && unreadCount > 0;
  const collapsedUnreadTitle = showCollapsedUnread
    ? L(
        `${unreadTopicCount} 个话题共 ${unreadCount} 条未读消息（共 ${topics.length} 个话题）`,
        `${unreadCount} unread in ${unreadTopicCount} ${unreadTopicCount === 1 ? "topic" : "topics"} (${topics.length} total)`,
      )
    : undefined;

  const showCollapsedUrgent = closed && Boolean(indicators?.hasUrgent);
  const urgentTitle = L("包含待回复或出错话题", "Contains topics awaiting reply or with errors");

  return (
    <div
      data-drag-zone={dragCfg && dragCfg.total > 1 ? dragCfg.zoneId : undefined}
      data-drop-project={project.id}
      data-drop-group={name}
      className={`tg-section${isDragging ? " is-dragging" : ""}${showBefore ? " is-drop-before" : ""}${showAfter ? " is-drop-after" : ""}${isDropInto ? " is-drop-into" : ""}`}
    >
      {editingPanel ? (
        <div className="tg-inline">
          <TopicGroupNameForm
            panel={editingPanel}
            project={project}
            busy={busy}
            onClose={onCloseEdit}
            onMoveCreate={onMoveCreate}
            onRenameGroup={onRenameGroup}
            onCreateGroup={onCreateGroup}
          />
          {error && <small role="alert">{error}</small>}
        </div>
      ) : (
        <div
          className={`tg-head${showCollapsedUnread ? " has-unread-collapsed" : ""}${menuOpen ? " is-menu-open" : ""}`}
          onContextMenu={onOpenContextMenu}
        >
          <button
            type="button"
            aria-expanded={!closed}
            onPointerDown={
              dragCfg && dragCfg.total > 1
                ? (e) =>
                    dragCfg.startZonePointerDrag(e, {
                      kind: "group",
                      zoneId: dragCfg.zoneId,
                      key: `${project.id}::g::${name}`,
                      fromIndex: dragCfg.index,
                      totalInZone: dragCfg.total,
                      projectId: project.id,
                      onCommit: (slot) => dragCfg.onReorderGroups(dragCfg.index, slot),
                    })
                : undefined
            }
            onClick={() => {
              if (dragCfg?.suppressClickRef.current) {
                dragCfg.suppressClickRef.current = false;
                return;
              }
              toggle();
            }}
          >
            <span className={`sb-fold-slot${closed ? "" : " is-open"}`}>
              {closed ? <Folder size={13} className="tg-ico" /> : <FolderOpen size={13} className="tg-ico" />}
              <ChevronRight size={11} className="sb-fold-arrow" />
            </span>
            <span className="tg-name" title={name}>{name}</span>
            {closed && (showCollapsedUnread || showCollapsedUrgent || indicators?.hasWorking) && (
              <span className="tg-meta">
                {showCollapsedUnread ? (
                  <span
                    className={`sb-folder-unread${showCollapsedUrgent ? " is-attention" : ""}`}
                    title={showCollapsedUrgent ? `${collapsedUnreadTitle} · ${urgentTitle}` : collapsedUnreadTitle}
                  >
                    {unreadCount > 99 ? "99+" : unreadCount}
                  </span>
                ) : showCollapsedUrgent ? (
                  <span
                    className="dot"
                    style={{ background: "var(--amber)" }}
                    title={urgentTitle}
                  />
                ) : null}
                {indicators?.hasWorking && (
                  <WorkingIndicator size={12} title={L("包含干活中话题", "Contains working topics")} />
                )}
              </span>
            )}
          </button>
          {actionButton}
        </div>
      )}
      {!closed &&
        (topics.length ? (
          <div className="tg-members">{children}</div>
        ) : pinnedCount > 0 ? (
          <div className="tg-all-pinned-note">
            <span>{L(`${pinnedCount} 个会话已置顶`, `${pinnedCount} pinned`)}</span>
            {onJumpToPinned && (
              <button
                type="button"
                className="tg-all-pinned-link"
                onClick={() => onJumpToPinned(firstPinnedTopicId)}
              >
                {L("查看置顶", "View pinned")}
              </button>
            )}
          </div>
        ) : (
          <button type="button" className="tg-empty" onClick={onOrganize}>
            <Plus size={13} />
            {hasProjectTopics ? L("选择会话移入", "Choose topics") : L("新建话题", "New topic")}
          </button>
        ))}
    </div>
  );
}

export function SuggestProgressButton({
  task,
  onClick,
}: {
  task: SuggestTask;
  onClick: () => void;
}) {
  const { L } = useI18n();
  return (
    <button type="button" className="sg-reopen" onClick={onClick}>
      <span
        className={task.status === "running" ? "dot is-breathing" : "dot"}
        style={{
          background:
            task.status === "done"
              ? "var(--green)"
              : task.status === "running"
                ? "var(--blue)"
                : "var(--amber)",
        }}
      />
      {task.status === "running"
        ? `${L("智能分组中", "Grouping")} ${task.processedTopics}/${task.totalTopics}`
        : task.status === "done"
          ? L("分组建议已就绪", "Suggestions ready")
          : L("智能分组 · 查看进度", "Review grouping")}
    </button>
  );
}

export function TopicGroupsOverlay({
  smart,
  smartProject,
  smartTask,
  context,
  busy,
  error,
  onUpdateTask,
  onClearError,
  onCloseSmart,
  onNewSmartTopic,
  onApplySmart,
  popupNode,
}: {
  smart?: Project;
  smartProject?: Project;
  smartTask?: SuggestTask;
  context: SmartContext;
  busy: boolean;
  error: string;
  onUpdateTask: (id: string, v?: SuggestTask) => void;
  onClearError: () => void;
  onCloseSmart: () => void;
  onNewSmartTopic: (id: string) => void;
  onApplySmart: (project: Project, changes: GroupChanges) => void;
  popupNode: ReactNode;
}) {
  return (
    <>
      {smart && smartProject && (
        <Suspense fallback={null}>
          <SmartGroups
            {...context}
            project={smartProject}
            task={smartTask}
            updateTask={(v) => onUpdateTask(smart.id, v)}
            busy={busy}
            error={error}
            clearError={onClearError}
            close={onCloseSmart}
            newTopic={() => onNewSmartTopic(smart.id)}
            apply={(changes) => onApplySmart(smartProject, changes)}
          />
        </Suspense>
      )}
      {popupNode}
    </>
  );
}
