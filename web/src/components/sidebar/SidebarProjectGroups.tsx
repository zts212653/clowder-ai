import { ChevronDown, ChevronRight, ChevronUp, Folder, Inbox, Plus } from "lucide-react";
import type { ReactNode } from "react";
import type { Project, Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  canDragCrossGroupInProject,
  canDragUnitInZone,
  computeFolderVisibleWindow,
  FOLDER_TOPIC_INITIAL_LIMIT,
  mergeReorderedProjectOrder,
  NO_PROJECT_GROUP_ID,
  projectFolderLimitKey,
  sectionFolderLimitKey,
  writeSidebarProjectOrder,
  type FolderTopicIndicators,
  type SidebarProjectGroup,
} from "../../lib/sidebarView";
import { movePinnedUnit } from "../../lib/topicFilter";
import type { SidebarTopUnit } from "../../lib/topicTree";
import type { SectionDragConfig } from "./TopicGroups";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import {
  SidebarTopicRow,
  type SidebarRowContext,
} from "./SidebarTopicRows";
import { SidebarUnitsList } from "./SidebarUnitsList";
import "./SidebarProjectGroups.css";

interface ManualGroupRenderer {
  actions: (project: Project) => ReactNode;
  openFolderMenu?: (project: Project | undefined, x: number, y: number) => void;
  progress: (project: Project) => ReactNode;
  saveGroupOrder?: (project: Project, nextOrder: string[]) => void;
  section: (
    project: Project,
    name: string,
    topics: Topic[],
    collapsed: boolean,
    onToggle: () => void,
    children: ReactNode,
    pinnedCount?: number,
    onJumpToPinned?: (targetTopicId?: string) => void,
    firstPinnedTopicId?: string,
    dragCfg?: SectionDragConfig,
    indicators?: FolderTopicIndicators,
  ) => ReactNode;
}

function buildSectionTopicUnits(topics: Topic[]): SidebarTopUnit[] {
  return topics.map((t) => ({
    kind: "topic" as const,
    key: t.id,
    pinned: Boolean(t.pinned && !t.archived),
    topic: t,
    rows: [],
    allTopicIds: [t.id],
    pinTopicIds: t.pinned ? [t.id] : [],
    pinSortOrder: t.sortOrder ?? 0,
    manualSortOrder: t.sortOrder ?? 0,
    latestCreatedAt: t.createdAt ?? "",
    latestActivity: t.lastActivityAt ?? "",
    tieBreakId: t.id,
  }));
}

function FolderMoreRow({
  hiddenTopicCount,
  nextStepCount,
  canCollapse,
  onExpandMore,
  onCollapse,
}: {
  hiddenTopicCount: number;
  nextStepCount: number;
  canCollapse: boolean;
  onExpandMore: () => void;
  onCollapse: () => void;
}) {
  const { L } = useI18n();
  if (hiddenTopicCount <= 0 && !canCollapse) return null;

  if (hiddenTopicCount <= 0) {
    return (
      <div className="sb-folder-more-row">
        <button
          type="button"
          className="sb-folder-more-btn"
          title={L(
            `只显示最近 ${FOLDER_TOPIC_INITIAL_LIMIT} 条`,
            `Show latest ${FOLDER_TOPIC_INITIAL_LIMIT} only`,
          )}
          onClick={onCollapse}
        >
          <ChevronUp size={12} className="sb-folder-more-ico" />
          <span className="sb-folder-more-label">{L("收起", "Show less")}</span>
        </button>
      </div>
    );
  }

  const expandTitle =
    nextStepCount >= hiddenTopicCount
      ? L(`展开其余 ${hiddenTopicCount} 个话题`, `Show remaining ${hiddenTopicCount} topics`)
      : L(
          `再展开 ${nextStepCount} 个话题（共剩 ${hiddenTopicCount} 条）`,
          `Show ${nextStepCount} more topics (${hiddenTopicCount} remaining)`,
        );

  return (
    <div className="sb-folder-more-row">
      <button
        type="button"
        className="sb-folder-more-btn"
        title={expandTitle}
        onClick={onExpandMore}
      >
        <ChevronDown size={12} className="sb-folder-more-ico" />
        <span className="sb-folder-more-label">
          {L(`显示更多（还有 ${hiddenTopicCount} 条）`, `Show more (${hiddenTopicCount} left)`)}
        </span>
      </button>
      {canCollapse && (
        <button
          type="button"
          className="sb-folder-collapse-btn"
          title={L(
            `只显示最近 ${FOLDER_TOPIC_INITIAL_LIMIT} 条`,
            `Show latest ${FOLDER_TOPIC_INITIAL_LIMIT} only`,
          )}
          onClick={onCollapse}
        >
          {L("收起", "Less")}
        </button>
      )}
    </div>
  );
}

function UngroupedDropArea({
  group,
  canCrossGroup,
  limitDisabled,
  expandedLimit,
  onExpandMore,
  onCollapse,
  onJumpToPinned,
  rowCtx,
}: {
  group: SidebarProjectGroup;
  canCrossGroup: boolean;
  limitDisabled: boolean;
  expandedLimit?: number;
  onExpandMore: () => void;
  onCollapse: () => void;
  onJumpToPinned?: (targetTopicId?: string) => void;
  rowCtx: SidebarRowContext;
}) {
  const { L } = useI18n();
  const visibleWindow = computeFolderVisibleWindow(group.tree.units, {
    disabled: limitDisabled,
    expandedLimit,
    countItem: (u) => u.allTopicIds.length,
  });
  const showUngroupedPinnedNotice =
    group.ungroupedPinnedCount > 0 && group.tree.units.length === 0;
  const showUngroupedDrop =
    Boolean(group.project) &&
    rowCtx.draggingProjectId === group.id &&
    Boolean(rowCtx.draggingSourceGroup) &&
    group.tree.units.length === 0;
  const isUngroupedDropInto =
    Boolean(group.project) &&
    rowCtx.draggingProjectId === group.id &&
    rowCtx.dropTargetGroup === "" &&
    Boolean(rowCtx.draggingSourceGroup);

  return (
    <div
      className={`sb-ungrouped-drop-wrap${isUngroupedDropInto ? " is-drop-into" : ""}`}
      data-drop-project={group.project ? group.id : undefined}
      data-drop-group={group.project ? "" : undefined}
    >
      {showUngroupedDrop && (
        <div className={`tg-ungrouped-drop${isUngroupedDropInto ? " is-drop-into" : ""}`}>
          {L("移出到未分组", "Move to ungrouped")}
        </div>
      )}
      {showUngroupedPinnedNotice ? (
        <div className="tg-all-pinned-note">
          <span>
            {group.sections.length > 0
              ? L(
                  `${group.ungroupedPinnedCount} 个未分组会话已置顶`,
                  `${group.ungroupedPinnedCount} ungrouped pinned`,
                )
              : L(
                  `全部 ${group.ungroupedPinnedCount} 个会话已置顶`,
                  `All ${group.ungroupedPinnedCount} pinned`,
                )}
          </span>
          {onJumpToPinned && (
            <button
              type="button"
              className="tg-all-pinned-link"
              onClick={() =>
                onJumpToPinned(group.firstUngroupedPinnedTopicId ?? group.firstPinnedTopicId)
              }
            >
              {L("查看置顶", "View pinned")}
            </button>
          )}
        </div>
      ) : (
        <>
          <SidebarUnitsList
            units={visibleWindow.items}
            hasTreeBranches={group.tree.hasTreeBranches}
            groupId={group.id}
            project={group.project}
            allowCrossGroup={canCrossGroup}
            showMultiProjectHint
            ctx={rowCtx}
          />
          <FolderMoreRow
            hiddenTopicCount={visibleWindow.hiddenTopicCount}
            nextStepCount={visibleWindow.nextStepCount}
            canCollapse={visibleWindow.canCollapse}
            onExpandMore={onExpandMore}
            onCollapse={onCollapse}
          />
        </>
      )}
    </div>
  );
}

function ProjectGroupBody({
  group,
  filterActive,
  queryActive,
  collapsedProjectIds,
  folderDisplayLimits,
  onToggleProjectCollapsed,
  onExpandFolderLimit,
  onCollapseFolderLimit,
  onJumpToPinned,
  manual,
  rowCtx,
}: {
  group: SidebarProjectGroup;
  filterActive: boolean;
  queryActive: boolean;
  collapsedProjectIds: Record<string, boolean>;
  folderDisplayLimits: Record<string, number>;
  onToggleProjectCollapsed: (projectId: string) => void;
  onExpandFolderLimit: (folderKey: string) => void;
  onCollapseFolderLimit: (folderKey: string) => void;
  onJumpToPinned?: (targetTopicId?: string) => void;
  manual: ManualGroupRenderer;
  rowCtx: SidebarRowContext;
}) {
  const limitDisabled = filterActive || queryActive;
  const projectLimitKey = projectFolderLimitKey(group.id);
  const canDragSections =
    Boolean(group.project) &&
    canDragCrossGroupInProject(rowCtx.viewPrefs, rowCtx.dragGuard) &&
    !filterActive;
  const fullGroupOrder = group.project?.topicGroups ?? [];
  const fullGroupIdxMap = new Map(fullGroupOrder.map((n, i) => [n, i]));
  const canReorderTopicsInGroup =
    canDragUnitInZone(false, rowCtx.viewPrefs, rowCtx.dragGuard) &&
    Boolean(rowCtx.onReorderTopics);
  const canCrossGroup = canDragSections && Boolean(rowCtx.onMoveTopicToGroup);

  return (
    <div className="sb-proj-group-body">
      {group.sections.map((section) => {
        const { name, topics, pinnedCount, firstPinnedTopicId } = section;
        const key = `${group.id}::${name}`;
        const secLimitKey = sectionFolderLimitKey(group.id, name);
        const visibleSection = computeFolderVisibleWindow(topics, {
          disabled: limitDisabled,
          expandedLimit: folderDisplayLimits[secLimitKey],
        });
        const sectionUnits = buildSectionTopicUnits(visibleSection.items);
        const fullIdx = fullGroupIdxMap.get(name) ?? -1;
        const dragCfg: SectionDragConfig | undefined =
          canDragSections && group.project && fullIdx >= 0
            ? {
                zoneId: `group:${group.id}`,
                index: fullIdx,
                total: fullGroupOrder.length,
                draggingKey: rowCtx.draggingKey,
                draggingZone: rowCtx.draggingZone,
                dropSlot: rowCtx.dropSlot,
                draggingProjectId: rowCtx.draggingProjectId,
                dropTargetGroup: rowCtx.dropTargetGroup,
                dragStateRef: rowCtx.dragStateRef,
                suppressClickRef: rowCtx.suppressClickRef,
                startZonePointerDrag: rowCtx.startZonePointerDrag,
                onReorderGroups: (fromIdx, slot) => {
                  const reordered = movePinnedUnit(fullGroupOrder, fromIdx, slot);
                  if (reordered) manual.saveGroupOrder?.(group.project!, reordered);
                },
              }
            : undefined;
        return manual.section(
          group.project!,
          name,
          topics,
          !!collapsedProjectIds[key],
          () => onToggleProjectCollapsed(key),
          <>
            {visibleSection.items.map((t, idx) => (
              <SidebarTopicRow
                key={t.id}
                topic={t}
                urgentStyle={filterActive}
                unitDrag={
                  canDragSections && group.project
                    ? {
                        zoneId: `unit:${group.id}:g:${name}`,
                        key: `${group.id}::g:${name}::${t.id}`,
                        index: idx,
                        zoneUnits: sectionUnits,
                        pinnedZone: false,
                        projectId: group.id,
                        sourceGroup: name,
                        canReorderInZone: canReorderTopicsInGroup,
                        allowCrossGroup: canCrossGroup,
                        onCrossGroupDrop: canCrossGroup
                          ? (targetGroup, topic) => rowCtx.onMoveTopicToGroup?.(group.project!, topic, targetGroup)
                          : undefined,
                        onReorderBlocked: !canReorderTopicsInGroup ? rowCtx.onNotifyManualSortNeeded : undefined,
                      }
                    : undefined
                }
                ctx={rowCtx}
              />
            ))}
            <FolderMoreRow
              hiddenTopicCount={visibleSection.hiddenTopicCount}
              nextStepCount={visibleSection.nextStepCount}
              canCollapse={visibleSection.canCollapse}
              onExpandMore={() => onExpandFolderLimit(secLimitKey)}
              onCollapse={() => onCollapseFolderLimit(secLimitKey)}
            />
          </>,
          pinnedCount,
          onJumpToPinned,
          firstPinnedTopicId,
          dragCfg,
          section,
        );
      })}
      <UngroupedDropArea
        group={group}
        canCrossGroup={canCrossGroup}
        limitDisabled={limitDisabled}
        expandedLimit={folderDisplayLimits[projectLimitKey]}
        onExpandMore={() => onExpandFolderLimit(projectLimitKey)}
        onCollapse={() => onCollapseFolderLimit(projectLimitKey)}
        onJumpToPinned={onJumpToPinned}
        rowCtx={rowCtx}
      />
    </div>
  );
}

function ProjectGroupHeaderRow({
  group,
  isUnassigned,
  projDragIdx,
  draggableProjectIds,
  archivedOnly,
  onToggleProjectCollapsed,
  onReorderProjectOrder,
  onNewTopicWithProject,
  manual,
  rowCtx,
}: {
  group: SidebarProjectGroup;
  isUnassigned: boolean;
  projDragIdx: number;
  draggableProjectIds: string[];
  archivedOnly: boolean;
  onToggleProjectCollapsed: (projectId: string) => void;
  onReorderProjectOrder: (updater: (prev: string[]) => string[]) => void;
  onNewTopicWithProject?: (projectId: string | null) => void;
  manual: ManualGroupRenderer;
  rowCtx: SidebarRowContext;
}) {
  const { L } = useI18n();
  const projDraggable = projDragIdx >= 0;
  const projHasActiveCollapsed =
    group.collapsed && rowCtx.isTopicSelectionAllowed && group.hasActiveTopic;
  const showCollapsedUnread = group.collapsed && group.unreadCount > 0;
  const collapsedUnreadTitle = showCollapsedUnread
    ? L(
        `${group.unreadTopicCount} 个话题共 ${group.unreadCount} 条未读消息（共 ${group.count} 个话题）`,
        `${group.unreadCount} unread in ${group.unreadTopicCount} ${group.unreadTopicCount === 1 ? "topic" : "topics"} (${group.count} total)`,
      )
    : undefined;

  return (
    <div
      className={`sb-proj-group-row${showCollapsedUnread ? " has-unread-collapsed" : ""}${projHasActiveCollapsed ? " has-active-collapsed" : ""}`}
      onPointerDown={
        projDraggable
          ? (e) =>
              rowCtx.startZonePointerDrag(e, {
                kind: "project",
                zoneId: "projects",
                key: group.id,
                fromIndex: projDragIdx,
                totalInZone: draggableProjectIds.length,
                onCommit: (slot) => {
                  const reordered = movePinnedUnit(draggableProjectIds, projDragIdx, slot);
                  if (!reordered) return;
                  onReorderProjectOrder((prev) => {
                    const next = mergeReorderedProjectOrder(prev, reordered);
                    writeSidebarProjectOrder(next);
                    return next;
                  });
                },
              })
          : undefined
      }
      onClick={() => {
        if (rowCtx.suppressClickRef.current) {
          rowCtx.suppressClickRef.current = false;
          return;
        }
        onToggleProjectCollapsed(group.id);
      }}
      onContextMenu={
        manual.openFolderMenu
          ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              manual.openFolderMenu?.(group.project, e.clientX, e.clientY);
            }
          : undefined
      }
    >
      <button
        type="button"
        className={`sb-tree-twisty${group.collapsed ? "" : " is-open"}`}
        aria-label={group.collapsed ? L("展开项目", "Expand project") : L("折叠项目", "Collapse project")}
        onClick={(e) => {
          e.stopPropagation();
          onToggleProjectCollapsed(group.id);
        }}
      >
        <ChevronRight size={11} />
      </button>
      {isUnassigned ? (
        <Inbox size={13} className="sb-proj-group-ico" />
      ) : (
        <Folder size={13} className="sb-proj-group-ico" />
      )}
      <span className="sb-proj-group-name" title={group.name}>
        {group.name}
      </span>
      <span className="sb-proj-group-meta">
        {group.collapsed && group.hasUrgent ? (
          <span
            className="dot"
            style={{ background: "var(--amber)" }}
            title={L("包含待回复或出错话题", "Contains topics awaiting reply or with errors")}
          />
        ) : group.collapsed && group.hasWorking ? (
          <WorkingIndicator size={11} title={L("包含干活中话题", "Contains working topics")} />
        ) : null}
        {showCollapsedUnread ? (
          <span className="sb-folder-unread" title={collapsedUnreadTitle}>
            {group.unreadCount > 99 ? "99+" : group.unreadCount}
          </span>
        ) : (
          <span className="sb-count">{group.count}</span>
        )}
      </span>
      {!archivedOnly && onNewTopicWithProject && (
        <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="icon-btn sb-row-act"
            title={
              isUnassigned
                ? L("新建无项目话题", "New topic without project")
                : L(`在「${group.name}」下新建话题`, `New topic under "${group.name}"`)
            }
            aria-label={L("在此项目下新建话题", "New topic in this project")}
            onClick={() => onNewTopicWithProject(isUnassigned ? null : group.id)}
          >
            <Plus size={12} />
          </button>
        </div>
      )}
      {group.project ? (
        manual.actions(group.project)
      ) : (
        <span className="sb-right-slot" aria-hidden="true" />
      )}
    </div>
  );
}

function SidebarProjectGroupItem({
  group,
  projDragIdx,
  isUnassigned,
  draggableProjectIds,
  archivedOnly,
  filterActive,
  queryActive,
  collapsedProjectIds,
  folderDisplayLimits,
  onToggleProjectCollapsed,
  onExpandFolderLimit,
  onCollapseFolderLimit,
  onReorderProjectOrder,
  onNewTopicWithProject,
  onJumpToPinned,
  manual,
  rowCtx,
}: {
  group: SidebarProjectGroup;
  projDragIdx: number;
  isUnassigned: boolean;
  draggableProjectIds: string[];
  archivedOnly: boolean;
  filterActive: boolean;
  queryActive: boolean;
  collapsedProjectIds: Record<string, boolean>;
  folderDisplayLimits: Record<string, number>;
  onToggleProjectCollapsed: (projectId: string) => void;
  onExpandFolderLimit: (folderKey: string) => void;
  onCollapseFolderLimit: (folderKey: string) => void;
  onReorderProjectOrder: (updater: (prev: string[]) => string[]) => void;
  onNewTopicWithProject?: (projectId: string | null) => void;
  onJumpToPinned?: (targetTopicId?: string) => void;
  manual: ManualGroupRenderer;
  rowCtx: SidebarRowContext;
}) {
  const projDraggable = projDragIdx >= 0;
  const dragCur = rowCtx.dragStateRef.current;
  const inProjZone = projDraggable && rowCtx.draggingZone === "projects" && dragCur !== null;
  const isProjDragging = inProjZone && rowCtx.draggingKey === group.id;
  const showProjDropBefore =
    inProjZone &&
    rowCtx.dropSlot !== null &&
    rowCtx.dropSlot <= dragCur.groupEnd &&
    rowCtx.dropSlot === projDragIdx;
  const showProjDropAfter =
    inProjZone &&
    rowCtx.dropSlot !== null &&
    rowCtx.dropSlot === dragCur.groupEnd + 1 &&
    projDragIdx === dragCur.groupEnd;

  return (
    <div
      data-project-id={group.id}
      data-drag-zone={projDraggable ? "projects" : undefined}
      className={`sb-proj-group${isProjDragging ? " is-dragging" : ""}${showProjDropBefore ? " is-drop-before" : ""}${showProjDropAfter ? " is-drop-after" : ""}`}
    >
      <ProjectGroupHeaderRow
        group={group}
        isUnassigned={isUnassigned}
        projDragIdx={projDragIdx}
        draggableProjectIds={draggableProjectIds}
        archivedOnly={archivedOnly}
        onToggleProjectCollapsed={onToggleProjectCollapsed}
        onReorderProjectOrder={onReorderProjectOrder}
        onNewTopicWithProject={onNewTopicWithProject}
        manual={manual}
        rowCtx={rowCtx}
      />
      {group.project && manual.progress(group.project)}
      {!group.collapsed && (
        <ProjectGroupBody
          group={group}
          filterActive={filterActive}
          queryActive={queryActive}
          collapsedProjectIds={collapsedProjectIds}
          folderDisplayLimits={folderDisplayLimits}
          onToggleProjectCollapsed={onToggleProjectCollapsed}
          onExpandFolderLimit={onExpandFolderLimit}
          onCollapseFolderLimit={onCollapseFolderLimit}
          onJumpToPinned={onJumpToPinned}
          manual={manual}
          rowCtx={rowCtx}
        />
      )}
    </div>
  );
}

export function SidebarProjectGroups({
  projectGroups,
  draggableProjectIds,
  canDragProjectsNow,
  archivedOnly,
  filterActive,
  queryActive,
  collapsedProjectIds,
  folderDisplayLimits,
  onToggleProjectCollapsed,
  onExpandFolderLimit,
  onCollapseFolderLimit,
  onReorderProjectOrder,
  onNewTopicWithProject,
  onJumpToPinned,
  manual,
  rowCtx,
}: {
  projectGroups: SidebarProjectGroup[];
  draggableProjectIds: string[];
  canDragProjectsNow: boolean;
  archivedOnly: boolean;
  filterActive: boolean;
  queryActive: boolean;
  collapsedProjectIds: Record<string, boolean>;
  folderDisplayLimits: Record<string, number>;
  onToggleProjectCollapsed: (projectId: string) => void;
  onExpandFolderLimit: (folderKey: string) => void;
  onCollapseFolderLimit: (folderKey: string) => void;
  onReorderProjectOrder: (updater: (prev: string[]) => string[]) => void;
  onNewTopicWithProject?: (projectId: string | null) => void;
  onJumpToPinned?: (targetTopicId?: string) => void;
  manual: ManualGroupRenderer;
  rowCtx: SidebarRowContext;
}) {
  const projDragIdxMap = new Map(draggableProjectIds.map((id, i) => [id, i]));

  return (
    <div className="sb-proj-list">
      {projectGroups.map((group) => {
        const isUnassigned = group.id === NO_PROJECT_GROUP_ID;
        const projDragIdx =
          canDragProjectsNow && !isUnassigned ? (projDragIdxMap.get(group.id) ?? -1) : -1;
        return (
          <SidebarProjectGroupItem
            key={group.id}
            group={group}
            projDragIdx={projDragIdx}
            isUnassigned={isUnassigned}
            draggableProjectIds={draggableProjectIds}
            archivedOnly={archivedOnly}
            filterActive={filterActive}
            queryActive={queryActive}
            collapsedProjectIds={collapsedProjectIds}
            folderDisplayLimits={folderDisplayLimits}
            onToggleProjectCollapsed={onToggleProjectCollapsed}
            onExpandFolderLimit={onExpandFolderLimit}
            onCollapseFolderLimit={onCollapseFolderLimit}
            onReorderProjectOrder={onReorderProjectOrder}
            onNewTopicWithProject={onNewTopicWithProject}
            onJumpToPinned={onJumpToPinned}
            manual={manual}
            rowCtx={rowCtx}
          />
        );
      })}
    </div>
  );
}
