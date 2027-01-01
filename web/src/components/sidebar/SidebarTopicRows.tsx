import {
  ArchiveRestore,
  ChevronRight,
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

export type SidebarIndentLevel = 0 | 1 | 2;

export function computeTopicRowIndent(
  treeRow: SidebarTreeRow | undefined,
  hasTreeBranches: boolean,
  indentLevel: SidebarIndentLevel,
): { padLeft: number; twistyLeft: number; guides: number[] } {
  if (!hasTreeBranches) {
    const padLeft = indentLevel === 0 ? 8 : indentLevel === 1 ? 22 : 30;
    return { padLeft, twistyLeft: 0, guides: [] };
  }
  const base = indentLevel === 0 ? 22 : indentLevel === 1 ? 28 : 34;
  const maxDepth = indentLevel >= 2 ? 2 : 3;
  const depth = Math.min(treeRow?.visualDepth ?? 0, maxDepth);
  const padForDepth = (d: number) => {
    if (d <= 0) return base;
    if (d === 1) return base + 14;
    return base + 14 + (d - 1) * (indentLevel >= 2 ? 12 : 14);
  };
  const padLeft = padForDepth(depth);
  const guides: number[] = [];
  for (let g = 0; g < depth; g++) {
    guides.push(padForDepth(g) - 10);
  }
  return { padLeft, twistyLeft: padLeft - 20, guides };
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

function TopicRowSingleSlot({
  topic: t,
  st,
  pendingCount,
  ownUnreadCount,
  collapsedDescUnread = 0,
  treeRow,
  onExpand,
  L,
}: {
  topic: Topic;
  st: (typeof STATUS_META)[keyof typeof STATUS_META];
  pendingCount: number;
  ownUnreadCount: number;
  collapsedDescUnread?: number;
  treeRow?: SidebarTreeRow;
  onExpand?: () => void;
  L: LocalizeFn;
}) {
  const muted = Boolean(t.muted);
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

  if (pendingCount > 0) {
    const title = [
      L(`${pendingCount} 项待审批/拍板`, `${pendingCount} pending approvals/decisions`),
      totalUnreadCount > 0 && !muted ? unreadTitle : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <span className="topic-row-unread is-attention" title={title}>
        {pendingCount > 99 ? "99+" : pendingCount}
      </span>
    );
  }
  if (!t.archived && !muted && t.status === "needs_reply") {
    return (
      <span
        className="topic-row-status-dot is-attention"
        title={st.label}
        aria-label={st.label}
      />
    );
  }
  if (!t.archived && t.status === "error") {
    return (
      <span
        className="topic-row-status-dot is-error"
        title={st.label}
        aria-label={st.label}
      />
    );
  }
  if (!t.archived && !muted && totalUnreadCount > 0) {
    return (
      <span className="topic-row-unread" title={unreadTitle}>
        {totalUnreadCount > 99 ? "99+" : totalUnreadCount}
      </span>
    );
  }
  if (treeRow?.collapsed && treeRow.descendantCount > 0 && onExpand) {
    const n = treeRow.descendantCount;
    const tag =
      treeRow.descendantUrgent && treeRow.descendantWorking
        ? L("（含待回复/出错与干活中）", " (awaiting reply/error & working)")
        : treeRow.descendantUrgent
          ? L("（含待回复或出错）", " (awaiting reply or error)")
          : treeRow.descendantWorking
            ? L("（含干活中）", " (working)")
            : "";
    return (
      <button
        type="button"
        className={`sb-tree-sub-count${treeRow.descendantUrgent ? " is-urgent" : treeRow.descendantWorking ? " is-working" : ""}`}
        title={L(`${n} 个子话题${tag}`, `${n} subtopics${tag}`)}
        aria-label={L(`展开 ${n} 个子话题${tag}`, `Expand ${n} subtopics${tag}`)}
        onClick={(e) => {
          e.stopPropagation();
          onExpand();
        }}
      >
        {n}
      </button>
    );
  }
  return null;
}

function TopicRowTrailing({
  topic: t,
  st,
  pendingCount,
  ownUnreadCount,
  collapsedDescUnread = 0,
  treeRow,
  working,
  workingHint,
  onExpand,
  L,
}: {
  topic: Topic;
  st: (typeof STATUS_META)[keyof typeof STATUS_META];
  pendingCount: number;
  ownUnreadCount: number;
  collapsedDescUnread?: number;
  treeRow?: SidebarTreeRow;
  working: boolean;
  workingHint: string;
  onExpand?: () => void;
  L: LocalizeFn;
}) {
  const slot = TopicRowSingleSlot({
    topic: t,
    st,
    pendingCount,
    ownUnreadCount,
    collapsedDescUnread,
    treeRow,
    onExpand,
    L,
  });
  const showPaw = working && !t.archived;
  if (!slot && !showPaw) return null;
  return (
    <span className="topic-row-trail">
      {slot}
      {showPaw && <WorkingIndicator size={12} title={workingHint} aria-label={workingHint} />}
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
  isWorking,
  pinnedOrigin,
  indent,
  ctx,
  L,
}: {
  topic: Topic;
  st: (typeof STATUS_META)[keyof typeof STATUS_META];
  isSelected: boolean;
  isCtxOpen: boolean;
  pendingCount: number;
  ownUnreadCount: number;
  isWorking: boolean;
  pinnedOrigin?: PinnedOriginMeta;
  indent: { padLeft: number };
  ctx: SidebarRowContext;
  L: LocalizeFn;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const isRenaming = ctx.renamingTopicId === t.id;
  const isFriend = isFriendThreadTopic(t);
  const showActions = !isRenaming && (hovered || focused || isSelected || isCtxOpen);
  return (
    <div
      data-topic-id={t.id}
      tabIndex={isRenaming ? -1 : 0}
      aria-current={isSelected ? "true" : undefined}
      className={`topic-row${isFriend ? " has-friend-avatar" : ""}${isSelected ? " is-selected" : ""}${isCtxOpen ? " is-ctx-open" : ""}${isRenaming ? " is-renaming" : ""}${t.muted && !t.archived ? " is-muted" : ""}${t.archived ? " is-archived" : ""}`}
      style={indent.padLeft !== 8 ? { paddingLeft: `${indent.padLeft}px` } : undefined}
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
        {isFriend && (
          <FriendThreadAvatar topic={t} friendsByDeviceId={ctx.friendsByDeviceId} />
        )}
        <TopicTitleContent topic={t} ctx={ctx} L={L} />
        {pinnedOrigin?.showDuplicateTag && (
          <span className="topic-row-dup-origin">{pinnedOrigin.shortLabel}</span>
        )}
        <TopicRowTrailing
          topic={t}
          st={st}
          pendingCount={pendingCount}
          ownUnreadCount={ownUnreadCount}
          working={isWorking}
          workingHint={L("干活中", "Working")}
          L={L}
        />
        {showActions && <CompactTopicRowActions topic={t} ctx={ctx} L={L} />}
      </div>
      <div className={`topic-row-sub${t.status === "error" ? " is-error" : " is-urgent"}`}>
        {t.needsReplyNote || t.statusNote || st.label}
      </div>
    </div>
  );
}

export function SidebarTopicRow({
  topic: t,
  treeRow,
  hasTreeBranches = false,
  indentLevel = 0,
  urgentStyle,
  unitDrag,
  pinnedOrigin,
  ctx,
}: {
  topic: Topic;
  treeRow?: SidebarTreeRow;
  hasTreeBranches?: boolean;
  indentLevel?: SidebarIndentLevel;
  urgentStyle: boolean;
  unitDrag?: UnitDragMeta;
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

  const isDraggable = Boolean(unitDrag);
  const rowOwnDrag = !treeRow && isDraggable;
  const { isDragging, showDropBefore, showDropAfter, onPointerDown } = buildTopicDragProps(
    unitDrag,
    t,
    ctx,
  );
  const indent = computeTopicRowIndent(treeRow, hasTreeBranches || Boolean(treeRow), indentLevel);

  if (!treeRow && urgentStyle && isUrgentStatus) {
    return (
      <UrgentTopicRow
        topic={t}
        st={st}
        isSelected={isSelected}
        isCtxOpen={isCtxOpen}
        pendingCount={pendingCount}
        ownUnreadCount={ownUnreadCount}
        isWorking={isWorking}
        pinnedOrigin={pinnedOrigin}
        indent={indent}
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
  const collapsedWorking = Boolean(treeRow?.collapsed && treeRow.descendantWorking);
  const workingHint = isWorking
    ? collapsedWorking
      ? L("干活中（含干活中子话题）", "Working (with working subtopics)")
      : L("干活中", "Working")
    : L("包含干活中子话题", "Contains working subtopics");
  const toggleBranch = () => ctx.onToggleParentCollapsed(t.id, treeRow?.defaultCollapsed);
  const isFriend = isFriendThreadTopic(t);

  return (
    <div
      data-topic-id={t.id}
      data-drag-zone={rowOwnDrag ? unitDrag!.zoneId : undefined}
      tabIndex={isRenaming ? -1 : 0}
      aria-current={isSelected ? "true" : undefined}
      className={`topic-row is-compact${treeRow ? " sb-tree-topic-row" : ""}${treeRow && treeRow.depth > 0 ? " is-subtopic" : ""}${isFriend ? " has-friend-avatar" : ""}${isSelected ? " is-selected" : ""}${isCtxOpen ? " is-ctx-open" : ""}${isRenaming ? " is-renaming" : ""}${hasActiveCollapsed ? " has-active-collapsed" : ""}${unread && !t.muted ? " is-unread" : ""}${t.muted && !t.archived ? " is-muted" : ""}${t.archived ? " is-archived" : ""}${rowOwnDrag && isDragging ? " is-dragging" : ""}${rowOwnDrag && showDropBefore ? " is-drop-before" : ""}${rowOwnDrag && showDropAfter ? " is-drop-after" : ""}`}
      style={indent.padLeft !== 8 ? { paddingLeft: `${indent.padLeft}px` } : undefined}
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
      {indent.guides.map((left) => (
        <span
          key={left}
          className="sb-tree-guide"
          style={{ left: `${left}px` }}
          aria-hidden="true"
        />
      ))}
      {treeRow?.hasChildren && (
        <button
          type="button"
          className={`sb-tree-twisty is-hanging${treeRow.collapsed ? "" : " is-open"}`}
          style={{ left: `${indent.twistyLeft}px` }}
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
      <div className="topic-row-top">
        {isFriend && (
          <FriendThreadAvatar topic={t} friendsByDeviceId={ctx.friendsByDeviceId} />
        )}
        <TopicTitleContent topic={t} ctx={ctx} L={L} />
        {pinnedOrigin?.showDuplicateTag && (
          <span className="topic-row-dup-origin">{pinnedOrigin.shortLabel}</span>
        )}
        <TopicRowTrailing
          topic={t}
          st={st}
          pendingCount={pendingCount}
          ownUnreadCount={ownUnreadCount}
          collapsedDescUnread={collapsedDescUnread}
          treeRow={treeRow}
          working={isWorking || collapsedWorking}
          workingHint={workingHint}
          onExpand={toggleBranch}
          L={L}
        />
        {showActions && <CompactTopicRowActions topic={t} ctx={ctx} L={L} />}
      </div>
    </div>
  );
}
