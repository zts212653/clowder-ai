import {
  Archive,
  ChevronRight,
  Clock,
  Infinity as InfinityIcon,
  Pin,
} from "lucide-react";
import { useState } from "react";
import { STATUS_META, type Project, type Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { canDragUnitInZone } from "../../lib/sidebarView";
import type { SidebarTopUnit, SidebarTreeRow } from "../../lib/topicTree";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import {
  buildTopicDragProps,
  CompactTopicRowActions,
  handleTopicRowKeyDown,
  MultiProjBadge,
  SidebarTopicRow,
  TopicTitleContent,
  type SidebarRowContext,
  type UnitDragMeta,
} from "./SidebarTopicRows";

function buildUnitDragMeta({
  unit,
  zoneUnits,
  zoneIdx,
  groupId,
  project,
  allowCrossGroup,
  ctx,
}: {
  unit: SidebarTopUnit;
  zoneUnits: SidebarTopUnit[];
  zoneIdx: number;
  groupId: string;
  project?: Project;
  allowCrossGroup: boolean;
  ctx: SidebarRowContext;
}): UnitDragMeta | undefined {
  const zoneId = `unit:${groupId}:${unit.pinned ? "pin" : "unpin"}`;
  const canReorderInZone =
    canDragUnitInZone(unit.pinned, ctx.viewPrefs, ctx.dragGuard) &&
    Boolean(ctx.onReorderTopics);
  const unitAllowCrossGroup = Boolean(
    allowCrossGroup && project && !unit.pinned && ctx.onMoveTopicToGroup,
  );
  const showBlockedPrompt =
    !canReorderInZone &&
    !unit.pinned &&
    zoneUnits.length > 1 &&
    Boolean(ctx.onNotifyManualSortNeeded) &&
    !ctx.dragGuard.filterActive &&
    !ctx.dragGuard.archivedOnly &&
    !ctx.dragGuard.query.trim();
  const needsDragMeta =
    zoneIdx >= 0 &&
    ((canReorderInZone && zoneUnits.length > 1) || unitAllowCrossGroup || showBlockedPrompt);
  if (!needsDragMeta) return undefined;
  return {
    zoneId,
    key: `${groupId}::${unit.key}`,
    index: zoneIdx,
    zoneUnits,
    pinnedZone: unit.pinned,
    projectId: unitAllowCrossGroup ? project!.id : undefined,
    sourceGroup: unitAllowCrossGroup ? "" : undefined,
    canReorderInZone,
    allowCrossGroup: unitAllowCrossGroup,
    onCrossGroupDrop:
      unitAllowCrossGroup && project
        ? (targetGroup, topic) => ctx.onMoveTopicToGroup?.(project, topic, targetGroup)
        : undefined,
    onReorderBlocked: !canReorderInZone ? ctx.onNotifyManualSortNeeded : undefined,
  };
}

function TreeRowTrailingBadges({
  row,
  isWorking,
  isUrgentStatus,
  hasActiveSchedule,
  ownUnreadCount,
  collapsedDescUnread,
  pendingCount,
  L,
}: {
  row: SidebarTreeRow;
  isWorking: boolean;
  isUrgentStatus: boolean;
  hasActiveSchedule: boolean;
  ownUnreadCount: number;
  collapsedDescUnread: number;
  pendingCount: number;
  L: (zh: string, en: string) => string;
}) {
  const t = row.topic;
  const totalUnreadCount = ownUnreadCount + collapsedDescUnread;
  const unreadTitle =
    ownUnreadCount > 0 && collapsedDescUnread > 0
      ? L(
          `本话题 ${ownUnreadCount} 条 · 子话题 ${collapsedDescUnread} 条未读`,
          `${ownUnreadCount} unread here · ${collapsedDescUnread} in subtopics`,
        )
      : collapsedDescUnread > 0
        ? L(
            `子话题共 ${collapsedDescUnread} 条未读消息`,
            `${collapsedDescUnread} unread in subtopics`,
          )
        : L(`${ownUnreadCount} 条未读消息`, `${ownUnreadCount} unread messages`);
  return (
    <>
      {row.collapsed && row.descendantUrgent && !isUrgentStatus && (
        <span
          className="dot sb-tree-agg-dot topic-row-status-trail"
          style={{ background: "var(--amber)" }}
          title={L("包含待回复子话题", "Contains subtopics awaiting reply")}
        />
      )}
      {row.collapsed && !row.descendantUrgent && row.descendantWorking && !isWorking && (
        <WorkingIndicator
          size={11}
          className="sb-tree-agg-dot topic-row-status-trail"
          title={L("包含干活中子话题", "Contains working subtopics")}
        />
      )}
      {row.collapsed && row.descendantCount > 0 && (
        <span
          className={`sb-tree-sub-count${row.descendantWorking ? " is-working" : ""}`}
          title={L(`已折叠 ${row.descendantCount} 个子话题`, `${row.descendantCount} collapsed subtopics`)}
        >
          {row.descendantCount}
        </span>
      )}
      {t.endlessMode && !t.archived && (
        <InfinityIcon
          size={12}
          className="topic-row-endless"
          aria-label={L("无穷模式持续推进中", "Endless mode active")}
        />
      )}
      {hasActiveSchedule && (
        <Clock size={11} className="topic-row-clock" aria-label={L("已开启定时任务", "Scheduled task active")} />
      )}
      {t.archived && (
        <Archive size={11} className="topic-row-archived-ico" aria-label={L("已归档", "Archived")} />
      )}
      {t.pinned && !t.archived && (
        <Pin size={11} fill="currentColor" className="topic-row-pin" aria-label={L("已置顶", "Pinned")} />
      )}
      {!t.archived && pendingCount > 0 && (
        <span
          className="topic-row-pending"
          title={L(`${pendingCount} 项待审批/拍板`, `${pendingCount} pending approvals/decisions`)}
        >
          {pendingCount}
        </span>
      )}
      {totalUnreadCount > 0 && (
        <span className="topic-row-unread" title={unreadTitle}>
          {totalUnreadCount > 99 ? "99+" : totalUnreadCount}
        </span>
      )}
    </>
  );
}

function SidebarTreeTopicRow({
  row,
  unitDrag,
  showMultiProjectHint,
  ctx,
}: {
  row: SidebarTreeRow;
  unitDrag?: UnitDragMeta;
  showMultiProjectHint: boolean;
  ctx: SidebarRowContext;
}) {
  const { L } = useI18n();
  const renderTopicTitleContent = (topic: Topic) => (
    <TopicTitleContent topic={topic} ctx={ctx} L={L} />
  );
  const padLeft = 8 + row.visualDepth * 14;
  const guides: number[] = [];
  for (let g = 1; g <= row.visualDepth; g++) {
    guides.push(8 + (g - 1) * 14 + 5);
  }

  const t = row.topic;
  const st = STATUS_META[t.status] ?? STATUS_META.idle;
  const isSelected = ctx.isTopicSelectionAllowed && t.id === ctx.activeTopicId;
  const ownUnread =
    (!isSelected || t.id === ctx.manuallyUnreadTopicId) &&
    !t.archived &&
    (t.unreadCount ?? 0) > 0;
  const ownUnreadCount = ownUnread ? (t.unreadCount ?? 0) : 0;
  const collapsedDescUnread = row.collapsed ? row.descendantUnread : 0;
  const hasUnread = ownUnreadCount + collapsedDescUnread > 0;
  const isCtxOpen = ctx.ctxMenuTopicId === t.id;
  const isWorking = t.status === "working";
  const isUrgentStatus = t.status === "needs_reply" || t.status === "error";
  const hasActiveSchedule = Boolean(ctx.activeScheduleTopicIds?.has(t.id));
  const extraProjectCount =
    showMultiProjectHint && t.projects.length > 1 ? t.projects.length - 1 : 0;
  const hasActiveCollapsed =
    row.collapsed && ctx.isTopicSelectionAllowed && row.descendantActive && !isSelected;
  const rowDrag = buildTopicDragProps(unitDrag, t, ctx);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const isRenaming = ctx.renamingTopicId === t.id;
  const showActions = !isRenaming && (hovered || focused || isSelected || isCtxOpen);

  return (
    <div
      data-topic-id={t.id}
      tabIndex={isRenaming ? -1 : 0}
      aria-current={isSelected ? "true" : undefined}
      className={`topic-row is-compact sb-tree-topic-row${isSelected ? " is-selected" : ""}${isCtxOpen ? " is-ctx-open" : ""}${isRenaming ? " is-renaming" : ""}${hasActiveCollapsed ? " has-active-collapsed" : ""}${hasUnread ? " is-unread" : ""}${t.archived ? " is-archived" : ""}`}
      style={{ paddingLeft: `${padLeft}px` }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
      }}
      onKeyDown={(e) =>
        handleTopicRowKeyDown(e, t, ctx, { hasChildren: row.hasChildren, collapsed: row.collapsed })
      }
      onPointerDown={rowDrag.onPointerDown}
      onClick={() => {
        if (ctx.suppressClickRef.current) {
          ctx.suppressClickRef.current = false;
          return;
        }
        ctx.onSelectTopic(t.id);
      }}
      onContextMenu={(e) => ctx.onOpenContextMenu(e, t)}
    >
      {guides.map((left) => (
        <span
          key={left}
          className="sb-tree-guide"
          style={{ left: `${left}px` }}
          aria-hidden="true"
        />
      ))}
      <div className="topic-row-top">
        {row.hasChildren && (
          <button
            type="button"
            className={`sb-tree-twisty${row.collapsed ? "" : " is-open"}`}
            title={row.collapsed ? L("展开子话题", "Expand subtopics") : L("折叠子话题", "Collapse subtopics")}
            aria-label={row.collapsed ? L("展开子话题", "Expand subtopics") : L("折叠子话题", "Collapse subtopics")}
            onClick={(e) => {
              e.stopPropagation();
              ctx.onToggleParentCollapsed(t.id);
            }}
          >
            <ChevronRight size={11} />
          </button>
        )}
        {isWorking && <WorkingIndicator size={13} title={L("干活中", "Working")} />}
        {!isWorking && isUrgentStatus && (
          <span className="dot" style={{ background: st.color }} title={st.label} aria-label={st.label} />
        )}
        {renderTopicTitleContent(t)}
        <MultiProjBadge topic={t} count={extraProjectCount} L={L} />
        <TreeRowTrailingBadges
          row={row}
          isWorking={isWorking}
          isUrgentStatus={isUrgentStatus}
          hasActiveSchedule={hasActiveSchedule}
          ownUnreadCount={ownUnreadCount}
          collapsedDescUnread={collapsedDescUnread}
          pendingCount={ctx.topicPendingCounts?.get(t.id) ?? 0}
          L={L}
        />
        {showActions && <CompactTopicRowActions topic={t} ctx={ctx} L={L} />}
      </div>
    </div>
  );
}

function SidebarUnitItem({
  unit,
  zoneUnits,
  zoneIdx,
  groupId,
  project,
  allowCrossGroup,
  showMultiProjectHint,
  ctx,
}: {
  unit: SidebarTopUnit;
  zoneUnits: SidebarTopUnit[];
  zoneIdx: number;
  groupId: string;
  project?: Project;
  allowCrossGroup: boolean;
  showMultiProjectHint: boolean;
  ctx: SidebarRowContext;
}) {
  const unitDrag = buildUnitDragMeta({
    unit,
    zoneUnits,
    zoneIdx,
    groupId,
    project,
    allowCrossGroup,
    ctx,
  });

  if (unit.kind === "topic" && unit.topic) {
    return (
      <SidebarTopicRow
        topic={unit.topic}
        urgentStyle={false}
        unitDrag={unitDrag}
        showMultiProjectHint={showMultiProjectHint}
        ctx={ctx}
      />
    );
  }

  const renderedRows = unit.rows.map((row) => (
    <SidebarTreeTopicRow
      key={`${groupId}:${row.key}`}
      row={row}
      unitDrag={unitDrag}
      showMultiProjectHint={showMultiProjectHint}
      ctx={ctx}
    />
  ));

  if (unitDrag) {
    const dragCur = ctx.dragStateRef.current;
    const inActiveZone = ctx.draggingZone === unitDrag.zoneId && dragCur !== null;
    const isUnitDragging = inActiveZone && ctx.draggingKey === unitDrag.key;
    const showUnitDropBefore =
      inActiveZone &&
      ctx.dropSlot !== null &&
      ctx.dropSlot <= dragCur.groupEnd &&
      ctx.dropSlot === unitDrag.index;
    const showUnitDropAfter =
      inActiveZone &&
      ctx.dropSlot !== null &&
      ctx.dropSlot === dragCur.groupEnd + 1 &&
      unitDrag.index === dragCur.groupEnd;
    return (
      <div
        data-drag-zone={unitDrag.zoneId}
        className={`sb-drag-unit${isUnitDragging ? " is-dragging" : ""}${showUnitDropBefore ? " is-drop-before" : ""}${showUnitDropAfter ? " is-drop-after" : ""}`}
      >
        {renderedRows}
      </div>
    );
  }

  return <>{renderedRows}</>;
}

export function SidebarUnitsList({
  units,
  hasTreeBranches,
  groupId,
  project,
  allowCrossGroup = false,
  showMultiProjectHint,
  ctx,
}: {
  units: SidebarTopUnit[];
  hasTreeBranches: boolean;
  groupId: string;
  project?: Project;
  allowCrossGroup?: boolean;
  showMultiProjectHint: boolean;
  ctx: SidebarRowContext;
}) {
  const pinnedZone = units.filter((u) => u.pinned);
  const unpinnedZone = units.filter((u) => !u.pinned);
  const pinnedIdxMap = new Map(pinnedZone.map((u, i) => [u.key, i]));
  const unpinnedIdxMap = new Map(unpinnedZone.map((u, i) => [u.key, i]));

  return (
    <div className={hasTreeBranches ? "sb-tag-tree" : "sb-unit-list"}>
      {units.map((unit) => {
        const zoneUnits = unit.pinned ? pinnedZone : unpinnedZone;
        const zoneIdx = (unit.pinned ? pinnedIdxMap : unpinnedIdxMap).get(unit.key) ?? -1;
        const itemKey =
          unit.kind === "topic" && unit.topic ? unit.topic.id : `${groupId}:${unit.key}`;
        return (
          <SidebarUnitItem
            key={itemKey}
            unit={unit}
            zoneUnits={zoneUnits}
            zoneIdx={zoneIdx}
            groupId={groupId}
            project={project}
            allowCrossGroup={allowCrossGroup}
            showMultiProjectHint={showMultiProjectHint}
            ctx={ctx}
          />
        );
      })}
    </div>
  );
}
