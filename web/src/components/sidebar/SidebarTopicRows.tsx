import {
  Archive,
  ArchiveRestore,
  BellOff,
  ChevronRight,
  Clock,
  Infinity as InfinityIcon,
  MoreHorizontal,
  Pin,
} from "lucide-react";
import { useState, type MutableRefObject, type RefObject } from "react";
import { STATUS_META, type FriendView, type Project, type Topic } from "../../lib/api";
import { isFriendThreadTopic } from "../../lib/friendPrivacy";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import {
  computeAnchorMenuPoint,
  computeVerticalFocusIndex,
  resolveTopicRowKeyAction,
} from "../../lib/sidebarKeyboard";
import {
  collectReorderedTopicIdsForZone,
  type SidebarViewPrefs,
} from "../../lib/sidebarView";
import { movePinnedUnit } from "../../lib/topicFilter";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import type { SidebarTopUnit, SidebarTreeRow } from "../../lib/topicTree";
import { FriendThreadAvatar } from "../../ui/HumanAvatar";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import type { DragStateSnapshot, StartZoneDragOptions } from "./useSidebarDrag";

export interface UnitDragMeta {
  zoneId: string;
  key: string;
  index: number;
  zoneUnits: SidebarTopUnit[];
  pinnedZone: boolean;
  projectId?: string;
  sourceGroup?: string;
  canReorderInZone?: boolean;
  allowCrossGroup?: boolean;
  onCrossGroupDrop?: (targetGroup: string, topic: Topic) => void;
  onReorderBlocked?: () => void;
}

export interface SidebarRowContext {
  activeTopicId: string | null;
  isTopicSelectionAllowed: boolean;
  manuallyUnreadTopicId: string | null;
  ctxMenuTopicId: string | null;
  activeScheduleTopicIds?: Set<string>;
  topicPendingCounts?: Map<string, number>;
  friendsByDeviceId?: ReadonlyMap<string, FriendView>;
  renamingTopicId: string | null;
  renameDraft: string;
  renameInputRef: RefObject<HTMLInputElement | null>;
  onRenameDraftChange: (next: string) => void;
  onCommitRename: (topic: Topic) => void;
  onCancelRename: () => void;
  draggingKey: string | null;
  draggingZone: string | null;
  draggingProjectId: string | null;
  draggingSourceGroup: string | null;
  dropSlot: number | null;
  dropTargetGroup: string | null;
  dragStateRef: MutableRefObject<DragStateSnapshot | null>;
  suppressClickRef: MutableRefObject<boolean>;
  startZonePointerDrag: (e: React.PointerEvent<HTMLElement>, opts: StartZoneDragOptions) => void;
  onReorderTopics?: (orderedMainIds: string[]) => void;
  onReorderTopicsRef: MutableRefObject<((orderedMainIds: string[]) => void) | undefined>;
  onMoveTopicToGroup?: (project: Project, topic: Topic, targetGroup: string) => void;
  onNotifyManualSortNeeded?: () => void;
  viewPrefs: SidebarViewPrefs;
  dragGuard: { filterActive: boolean; query: string; archivedOnly: boolean };
  onSelectTopic: (id: string) => void;
  onOpenContextMenu: (e: React.MouseEvent, topic: Topic) => void;
  onOpenContextMenuAt: (
    topic: Topic,
    x: number,
    y: number,
    returnFocusEl?: HTMLElement | null,
  ) => void;
  onTogglePin: (t: Topic) => void;
  onUnarchiveTopic?: (t: Topic) => void;
  onToggleParentCollapsed: (parentId: string, defaultCollapsed?: boolean) => void;
}

type LocalizeFn = (zh: string, en: string) => string;

export function focusAdjacentTopicRow(currentRow: HTMLElement, key: "ArrowUp" | "ArrowDown" | "Home" | "End") {
  const container = currentRow.closest(".topic-list");
  if (!container) return;
  const rows = Array.from(
    container.querySelectorAll<HTMLElement>('.topic-row[tabindex="0"], .sb-folder-more-btn'),
  );
  const curIdx = rows.indexOf(currentRow);
  const nextIdx = computeVerticalFocusIndex(curIdx, rows.length, key, false);
  if (nextIdx === null) return;
  const target = rows[nextIdx];
  if (!target || target === currentRow) return;
  target.focus();
  if (typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ block: "nearest", behavior: "auto" });
  }
}

export function handleTopicRowKeyDown(
  e: React.KeyboardEvent<HTMLElement>,
  topic: Topic,
  ctx: SidebarRowContext,
  opts?: { hasChildren?: boolean; collapsed?: boolean; defaultCollapsed?: boolean; onLeavePreview?: () => void },
) {
  if (isImeComposing(e)) return;
  const rowEl = e.currentTarget;
  const action = resolveTopicRowKeyAction({
    key: e.key,
    shiftKey: e.shiftKey,
    altKey: e.altKey,
    ctrlKey: e.ctrlKey,
    metaKey: e.metaKey,
    isSelfTarget: e.target === rowEl,
    isRenaming: ctx.renamingTopicId === topic.id,
    hasChildren: opts?.hasChildren,
    collapsed: opts?.collapsed,
  });
  if (!action) return;
  e.preventDefault();
  e.stopPropagation();
  switch (action) {
    case "select":
      opts?.onLeavePreview?.();
      ctx.onSelectTopic(topic.id);
      return;
    case "next":
      focusAdjacentTopicRow(rowEl, "ArrowDown");
      return;
    case "prev":
      focusAdjacentTopicRow(rowEl, "ArrowUp");
      return;
    case "first":
      focusAdjacentTopicRow(rowEl, "Home");
      return;
    case "last":
      focusAdjacentTopicRow(rowEl, "End");
      return;
    case "expand":
    case "collapse":
      ctx.onToggleParentCollapsed(topic.id, opts?.defaultCollapsed);
      return;
    case "context-menu": {
      opts?.onLeavePreview?.();
      const pt = computeAnchorMenuPoint(rowEl.getBoundingClientRect(), "row");
      ctx.onOpenContextMenuAt(topic, pt.x, pt.y, rowEl);
      return;
    }
    case "focus-row":
      rowEl.focus();
      return;
  }
}

export function buildTopicDragProps(
  unitDrag: UnitDragMeta | undefined,
  topic: Topic,
  ctx: SidebarRowContext,
) {
  if (!unitDrag) {
    return {
      isDragging: false,
      showDropBefore: false,
      showDropAfter: false,
      onPointerDown: undefined as ((e: React.PointerEvent<HTMLElement>) => void) | undefined,
    };
  }
  const dragCur = ctx.dragStateRef.current;
  const inActiveZone = ctx.draggingZone === unitDrag.zoneId && dragCur !== null;
  const isDragging = inActiveZone && ctx.draggingKey === unitDrag.key;
  const showDropBefore =
    inActiveZone &&
    ctx.dropSlot !== null &&
    ctx.dropSlot <= dragCur.groupEnd &&
    ctx.dropSlot === unitDrag.index;
  const showDropAfter =
    inActiveZone &&
    ctx.dropSlot !== null &&
    ctx.dropSlot === dragCur.groupEnd + 1 &&
    unitDrag.index === dragCur.groupEnd;
  const onPointerDown = (e: React.PointerEvent<HTMLElement>) =>
    ctx.startZonePointerDrag(e, {
      kind: "unit",
      zoneId: unitDrag.zoneId,
      key: unitDrag.key,
      fromIndex: unitDrag.index,
      totalInZone: unitDrag.zoneUnits.length,
      projectId: unitDrag.projectId,
      sourceGroup: unitDrag.sourceGroup,
      canReorderInZone: unitDrag.canReorderInZone,
      allowCrossGroup: unitDrag.allowCrossGroup,
      onCommit: (slot) => {
        const reordered = movePinnedUnit(unitDrag.zoneUnits, unitDrag.index, slot);
        if (!reordered) return;
        const orderedIds = collectReorderedTopicIdsForZone(reordered, unitDrag.pinnedZone);
        if (orderedIds.length > 0) {
          ctx.onReorderTopicsRef.current?.(orderedIds);
        }
      },
      onCrossGroupDrop: unitDrag.onCrossGroupDrop
        ? (targetGroup) => unitDrag.onCrossGroupDrop?.(targetGroup, topic)
        : undefined,
      onReorderBlocked: unitDrag.onReorderBlocked,
    });
  return { isDragging, showDropBefore, showDropAfter, onPointerDown };
}

export interface PinnedOriginMeta {
  shortLabel: string;
  label: string;
  extraCount: number;
  tooltip: string;
  showDuplicateTag: boolean;
  onHover?: (el: HTMLElement, topic: Topic, originTooltip: string) => void;
  onLeave?: () => void;
}

export function TopicTitleContent({
  topic,
  ctx,
  L,
}: {
  topic: Topic;
  ctx: SidebarRowContext;
  L: LocalizeFn;
}) {
  if (ctx.renamingTopicId === topic.id) {
    return (
      <input
        ref={ctx.renameInputRef}
        type="text"
        className="topic-row-rename-input"
        value={ctx.renameDraft}
        aria-label={L("重命名话题", "Rename topic")}
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onChange={(e) => ctx.onRenameDraftChange(e.target.value)}
        onBlur={() => ctx.onCommitRename(topic)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            ctx.onCommitRename(topic);
          } else if (e.key === "Escape") {
            e.preventDefault();
            ctx.onCancelRename();
          }
        }}
      />
    );
  }
  return <span className="topic-row-title">{getTopicDisplayTitle(topic.title, L)}</span>;
}

export function MultiProjBadge({
  topic,
  count,
  L,
}: {
  topic: Topic;
  count: number;
  L: LocalizeFn;
}) {
  if (count <= 0) return null;
  return (
    <span
      className="topic-row-multi-proj"
      title={L(
        `关联多个项目（归属主项目下显示）：${topic.projects.map((p) => p.name).join(" + ")}`,
        `Linked to multiple projects (shown under primary): ${topic.projects.map((p) => p.name).join(" + ")}`,
      )}
    >
      +{count}
    </span>
  );
}

export function CompactTopicRowActions({
  topic: t,
  ctx,
  L,
}: {
  topic: Topic;
  ctx: SidebarRowContext;
  L: LocalizeFn;
}) {
  const isCtxOpen = ctx.ctxMenuTopicId === t.id;
  return (
    <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
      {!t.archived && (
        <button
          type="button"
          className={`icon-btn is-sm sb-row-pin${t.pinned ? " is-pinned" : ""}`}
          title={t.pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}
          aria-label={t.pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}
          aria-pressed={t.pinned}
          onClick={() => ctx.onTogglePin(t)}
        >
          <Pin size={12} fill={t.pinned ? "currentColor" : "none"} />
        </button>
      )}
      {t.archived && ctx.onUnarchiveTopic && (
        <button
          type="button"
          className="icon-btn is-sm"
          title={L("恢复到活跃话题", "Restore to active topics")}
          aria-label={L("取消归档", "Unarchive")}
          onClick={() => ctx.onUnarchiveTopic?.(t)}
        >
          <ArchiveRestore size={12} />
        </button>
      )}
      <button
        type="button"
        className={`icon-btn is-sm${isCtxOpen ? " is-active" : ""}`}
        title={L("更多操作", "More actions")}
        aria-label={L("更多操作", "More actions")}
        aria-haspopup="menu"
        aria-expanded={isCtxOpen}
        onClick={(e) => {
          const btn = e.currentTarget;
          const pt = computeAnchorMenuPoint(btn.getBoundingClientRect(), "button");
          ctx.onOpenContextMenuAt(t, pt.x, pt.y, btn);
        }}
      >
        <MoreHorizontal size={12} />
      </button>
    </div>
  );
}

function TopicRowBadge({
  pendingCount,
  ownUnreadCount,
  collapsedDescUnread = 0,
  muted = false,
  L,
}: {
  pendingCount: number;
  ownUnreadCount: number;
  collapsedDescUnread?: number;
  muted?: boolean;
  L: LocalizeFn;
}) {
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
  const needsDecision = pendingCount > 0;
  const badgeTitle = [
    needsDecision ? L(`${pendingCount} 项待审批/拍板`, `${pendingCount} pending approvals/decisions`) : "",
    totalUnreadCount > 0 ? unreadTitle : "",
  ]
    .filter(Boolean)
    .join(" · ");
  if (muted) {
    if (needsDecision) {
      return (
        <span className="topic-row-unread is-attention" title={badgeTitle}>
          {pendingCount > 99 ? "99+" : pendingCount}
        </span>
      );
    }
    if (totalUnreadCount > 0) {
      return <span className="muted-unread-dot" title={unreadTitle} aria-label={unreadTitle} />;
    }
    return null;
  }
  const badgeCount = totalUnreadCount || pendingCount;
  if (badgeCount <= 0) return null;
  return (
    <span className={`topic-row-unread${needsDecision ? " is-attention" : ""}`} title={badgeTitle}>
      {badgeCount > 99 ? "99+" : badgeCount}
    </span>
  );
}

function UrgentTopicRow({
  topic: t,
  st,
  isSelected,
  isCtxOpen,
  pendingCount,
  ownUnreadCount,
  hasActiveSchedule,
  extraProjectCount,
  pinnedOrigin,
  ctx,
  L,
}: {
  topic: Topic;
  st: (typeof STATUS_META)[keyof typeof STATUS_META];
  isSelected: boolean;
  isCtxOpen: boolean;
  pendingCount: number;
  ownUnreadCount: number;
  hasActiveSchedule: boolean;
  extraProjectCount: number;
  pinnedOrigin?: PinnedOriginMeta;
  ctx: SidebarRowContext;
  L: LocalizeFn;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const isRenaming = ctx.renamingTopicId === t.id;
  const showActions = !isRenaming && (hovered || focused || isSelected || isCtxOpen);
  return (
    <div
      data-topic-id={t.id}
      tabIndex={isRenaming ? -1 : 0}
      aria-current={isSelected ? "true" : undefined}
      className={`topic-row${isSelected ? " is-selected" : ""}${isCtxOpen ? " is-ctx-open" : ""}${isRenaming ? " is-renaming" : ""}`}
      onMouseEnter={(e) => {
        setHovered(true);
        if (
          pinnedOrigin?.onHover &&
          !ctx.draggingKey &&
          ctx.renamingTopicId !== t.id &&
          ctx.ctxMenuTopicId !== t.id
        ) {
          pinnedOrigin.onHover(e.currentTarget, t, pinnedOrigin.tooltip);
        }
      }}
      onMouseLeave={() => {
        setHovered(false);
        pinnedOrigin?.onLeave?.();
      }}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setFocused(false);
          pinnedOrigin?.onLeave?.();
        }
      }}
      onKeyDown={(e) =>
        handleTopicRowKeyDown(e, t, ctx, { onLeavePreview: pinnedOrigin?.onLeave })
      }
      onClick={() => {
        pinnedOrigin?.onLeave?.();
        ctx.onSelectTopic(t.id);
      }}
      onContextMenu={(e) => {
        if (e.target instanceof Element && e.target.closest("input, textarea")) return;
        pinnedOrigin?.onLeave?.();
        ctx.onOpenContextMenu(e, t);
      }}
    >
      <div className="topic-row-top">
        {isFriendThreadTopic(t) ? (
          <FriendThreadAvatar
            topic={t}
            friendsByDeviceId={ctx.friendsByDeviceId}
            statusColor={st.color}
            statusLabel={st.label}
          />
        ) : (
          <span className="dot" style={{ background: st.color }} />
        )}
        <TopicTitleContent topic={t} ctx={ctx} L={L} />
        <MultiProjBadge topic={t} count={extraProjectCount} L={L} />
        {pinnedOrigin?.showDuplicateTag && (
          <span className="topic-row-dup-origin">{pinnedOrigin.shortLabel}</span>
        )}
        {t.endlessMode && !t.archived && (
          <InfinityIcon size={12} className="topic-row-endless" aria-label={L("RSI 模式", "RSI mode")} />
        )}
        {hasActiveSchedule && (
          <Clock size={11} className="topic-row-clock" aria-label={L("已开启定时任务", "Scheduled task active")} />
        )}
        {t.muted && !t.archived && (
          <BellOff size={11} className="muted-ico" aria-label={L("已开启消息免打扰", "Muted")} />
        )}
        {t.pinned && !pinnedOrigin && (
          <Pin size={11} fill="currentColor" className="topic-row-pin" aria-label={L("已置顶", "Pinned")} />
        )}
        <TopicRowBadge pendingCount={pendingCount} ownUnreadCount={ownUnreadCount} muted={Boolean(t.muted)} L={L} />
        {showActions && <CompactTopicRowActions topic={t} ctx={ctx} L={L} />}
      </div>
      <div className={`topic-row-sub${t.status === "error" ? " is-error" : " is-urgent"}`}>
        {t.needsReplyNote || t.statusNote || st.label}
      </div>
    </div>
  );
}

function TreeCollapsedBadges({
  row,
  isWorking,
  onExpand,
  L,
}: {
  row: SidebarTreeRow;
  isWorking: boolean;
  onExpand: () => void;
  L: LocalizeFn;
}) {
  if (!row.collapsed || row.descendantCount <= 0) return null;
  const showUrgentCount = isWorking && row.descendantUrgent;
  const n = row.descendantCount;
  const tag =
    row.descendantUrgent && row.descendantWorking
      ? L("（含待回复/出错与干活中）", " (awaiting reply/error & working)")
      : row.descendantUrgent
        ? L("（含待回复或出错）", " (awaiting reply or error)")
        : row.descendantWorking
          ? L("（含干活中）", " (working)")
          : "";
  const countTitle = L(`包含 ${n} 个子话题${tag}，点击展开`, `${n} subtopics${tag}, click to expand`);
  return (
    <button
      type="button"
      className={`sb-tree-sub-count${showUrgentCount ? " is-urgent" : row.descendantWorking ? " is-working" : ""}`}
      title={countTitle}
      aria-label={countTitle}
      onClick={(e) => {
        e.stopPropagation();
        onExpand();
      }}
    >
      {n}
    </button>
  );
}

function TopicRowTrailingMeta({
  topic: t,
  hasActiveSchedule,
  hidePin,
  L,
}: {
  topic: Topic;
  hasActiveSchedule: boolean;
  hidePin: boolean;
  L: LocalizeFn;
}) {
  return (
    <>
      {t.endlessMode && !t.archived && (
        <InfinityIcon
          size={12}
          className="topic-row-endless"
          aria-label={L("RSI 模式持续推进中", "RSI mode active")}
        />
      )}
      {hasActiveSchedule && (
        <Clock size={11} className="topic-row-clock" aria-label={L("已开启定时任务", "Scheduled task active")} />
      )}
      {t.archived && (
        <Archive size={11} className="topic-row-archived-ico" aria-label={L("已归档", "Archived")} />
      )}
      {t.muted && !t.archived && (
        <BellOff size={11} className="muted-ico" aria-label={L("已开启消息免打扰", "Muted")} />
      )}
      {t.pinned && !t.archived && !hidePin && (
        <Pin size={11} fill="currentColor" className="topic-row-pin" aria-label={L("已置顶", "Pinned")} />
      )}
    </>
  );
}

function renderLeadingIndicator(
  t: Topic,
  st: (typeof STATUS_META)[keyof typeof STATUS_META],
  flags: { working: boolean; urgent: boolean; collapsedWorking: boolean; collapsedUrgent: boolean; statusHint: string },
  friendsByDeviceId: ReadonlyMap<string, FriendView> | undefined,
) {
  if (flags.working || flags.collapsedWorking) {
    return <WorkingIndicator size={13} title={flags.statusHint} aria-label={flags.statusHint} />;
  }
  if (isFriendThreadTopic(t)) {
    const statusColor = flags.urgent ? st.color : flags.collapsedUrgent ? "var(--amber)" : undefined;
    const statusLabel = flags.urgent ? st.label : flags.collapsedUrgent ? flags.statusHint : undefined;
    return <FriendThreadAvatar topic={t} friendsByDeviceId={friendsByDeviceId} statusColor={statusColor} statusLabel={statusLabel} />;
  }
  if (flags.urgent) {
    return <span className="dot" style={{ background: st.color }} title={st.label} aria-label={st.label} />;
  }
  if (flags.collapsedUrgent) {
    return <span className="dot" style={{ background: "var(--amber)" }} title={flags.statusHint} aria-label={flags.statusHint} />;
  }
  return null;
}

export function SidebarTopicRow({
  topic: t,
  treeRow,
  urgentStyle,
  unitDrag,
  showMultiProjectHint = false,
  pinnedOrigin,
  ctx,
}: {
  topic: Topic;
  treeRow?: SidebarTreeRow;
  urgentStyle: boolean;
  unitDrag?: UnitDragMeta;
  showMultiProjectHint?: boolean;
  pinnedOrigin?: PinnedOriginMeta;
  ctx: SidebarRowContext;
}) {
  const { L } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const st = STATUS_META[t.status] ?? (urgentStyle ? STATUS_META.needs_reply : STATUS_META.idle);
  const isSelected = ctx.isTopicSelectionAllowed && t.id === ctx.activeTopicId;
  const ownUnreadCount =
    !treeRow?.quiet &&
    (!isSelected || t.id === ctx.manuallyUnreadTopicId) &&
    !t.archived &&
    (t.unreadCount ?? 0) > 0
      ? (t.unreadCount ?? 0)
      : 0;
  const collapsedDescUnread = treeRow?.collapsed ? treeRow.descendantUnread : 0;
  const unread = ownUnreadCount + collapsedDescUnread > 0;
  const pendingCount = t.archived ? 0 : (ctx.topicPendingCounts?.get(t.id) ?? 0);
  const isCtxOpen = ctx.ctxMenuTopicId === t.id;
  const isWorking = t.status === "working";
  const isUrgentStatus = t.status === "needs_reply" || t.status === "error";
  const hasActiveSchedule = Boolean(ctx.activeScheduleTopicIds?.has(t.id));

  const isDraggable = Boolean(unitDrag);
  const rowOwnDrag = !treeRow && isDraggable;
  const { isDragging, showDropBefore, showDropAfter, onPointerDown } = buildTopicDragProps(
    unitDrag,
    t,
    ctx,
  );
  const showRowMultiProj = showMultiProjectHint && !pinnedOrigin && t.projects.length > 1;
  const extraProjectCount = showRowMultiProj ? t.projects.length - 1 : 0;

  if (!treeRow && urgentStyle && isUrgentStatus) {
    return (
      <UrgentTopicRow
        topic={t}
        st={st}
        isSelected={isSelected}
        isCtxOpen={isCtxOpen}
        pendingCount={pendingCount}
        ownUnreadCount={ownUnreadCount}
        hasActiveSchedule={hasActiveSchedule}
        extraProjectCount={extraProjectCount}
        pinnedOrigin={pinnedOrigin}
        ctx={ctx}
        L={L}
      />
    );
  }

  const isRenaming = ctx.renamingTopicId === t.id;
  const showActions = !isRenaming && (hovered || focused || isSelected || isCtxOpen);
  const hasActiveCollapsed = Boolean(
    treeRow?.collapsed && ctx.isTopicSelectionAllowed && treeRow.descendantActive && !isSelected,
  );
  const guides: number[] = [];
  if (treeRow) {
    for (let g = 1; g <= treeRow.visualDepth; g++) guides.push(8 + (g - 1) * 14 + 5);
  }
  const collapsedUrgent = Boolean(treeRow?.collapsed && treeRow.descendantUrgent);
  const collapsedWorking = Boolean(treeRow?.collapsed && treeRow.descendantWorking);
  const statusHint = isWorking
    ? collapsedWorking
      ? L("干活中（含干活中子话题）", "Working (with working subtopics)")
      : L("干活中", "Working")
    : collapsedUrgent
      ? L("包含待回复或出错的子话题", "Contains subtopics awaiting reply or with errors")
      : collapsedWorking
        ? L("包含干活中子话题", "Contains working subtopics")
        : "";
  const toggleBranch = () => ctx.onToggleParentCollapsed(t.id, treeRow?.defaultCollapsed);

  return (
    <div
      data-topic-id={t.id}
      data-drag-zone={rowOwnDrag ? unitDrag!.zoneId : undefined}
      tabIndex={isRenaming ? -1 : 0}
      aria-current={isSelected ? "true" : undefined}
      className={`topic-row is-compact${treeRow ? " sb-tree-topic-row" : ""}${treeRow && treeRow.depth > 0 ? " is-subtopic" : ""}${isSelected ? " is-selected" : ""}${isCtxOpen ? " is-ctx-open" : ""}${isRenaming ? " is-renaming" : ""}${hasActiveCollapsed ? " has-active-collapsed" : ""}${unread && !t.muted ? " is-unread" : ""}${t.archived ? " is-archived" : ""}${rowOwnDrag && isDragging ? " is-dragging" : ""}${rowOwnDrag && showDropBefore ? " is-drop-before" : ""}${rowOwnDrag && showDropAfter ? " is-drop-after" : ""}`}
      style={treeRow ? { paddingLeft: `${8 + treeRow.visualDepth * 14}px` } : undefined}
      onMouseEnter={(e) => {
        setHovered(true);
        if (
          pinnedOrigin?.onHover &&
          !ctx.draggingKey &&
          ctx.renamingTopicId !== t.id &&
          ctx.ctxMenuTopicId !== t.id
        ) {
          pinnedOrigin.onHover(e.currentTarget, t, pinnedOrigin.tooltip);
        }
      }}
      onMouseLeave={() => {
        setHovered(false);
        pinnedOrigin?.onLeave?.();
      }}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setFocused(false);
          pinnedOrigin?.onLeave?.();
        }
      }}
      onKeyDown={(e) =>
        handleTopicRowKeyDown(e, t, ctx, {
          hasChildren: treeRow?.hasChildren,
          collapsed: treeRow?.collapsed,
          defaultCollapsed: treeRow?.defaultCollapsed,
          onLeavePreview: pinnedOrigin?.onLeave,
        })
      }
      onPointerDown={(e) => {
        pinnedOrigin?.onLeave?.();
        onPointerDown?.(e);
      }}
      onClick={() => {
        pinnedOrigin?.onLeave?.();
        if (ctx.suppressClickRef.current) {
          ctx.suppressClickRef.current = false;
          return;
        }
        ctx.onSelectTopic(t.id);
      }}
      onContextMenu={(e) => {
        if (e.target instanceof Element && e.target.closest("input, textarea")) return;
        pinnedOrigin?.onLeave?.();
        ctx.onOpenContextMenu(e, t);
      }}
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
        {treeRow?.hasChildren && (
          <button
            type="button"
            className={`sb-tree-twisty${treeRow.collapsed ? "" : " is-open"}`}
            aria-expanded={!treeRow.collapsed}
            title={treeRow.collapsed ? L("展开子话题", "Expand subtopics") : L("折叠子话题", "Collapse subtopics")}
            aria-label={treeRow.collapsed ? L("展开子话题", "Expand subtopics") : L("折叠子话题", "Collapse subtopics")}
            onClick={(e) => {
              e.stopPropagation();
              toggleBranch();
            }}
          >
            <ChevronRight size={11} />
          </button>
        )}
        {renderLeadingIndicator(
          t,
          st,
          { working: isWorking, urgent: isUrgentStatus, collapsedWorking, collapsedUrgent, statusHint },
          ctx.friendsByDeviceId,
        )}
        <TopicTitleContent topic={t} ctx={ctx} L={L} />
        <MultiProjBadge topic={t} count={extraProjectCount} L={L} />
        {pinnedOrigin?.showDuplicateTag && (
          <span className="topic-row-dup-origin">{pinnedOrigin.shortLabel}</span>
        )}
        <TopicRowTrailingMeta
          topic={t}
          hasActiveSchedule={hasActiveSchedule}
          hidePin={Boolean(pinnedOrigin)}
          L={L}
        />
        <TopicRowBadge
          pendingCount={pendingCount}
          ownUnreadCount={ownUnreadCount}
          collapsedDescUnread={collapsedDescUnread}
          muted={Boolean(t.muted)}
          L={L}
        />
        {showActions && <CompactTopicRowActions topic={t} ctx={ctx} L={L} />}
        {treeRow && <TreeCollapsedBadges row={treeRow} isWorking={isWorking} onExpand={toggleBranch} L={L} />}
      </div>
    </div>
  );
}
