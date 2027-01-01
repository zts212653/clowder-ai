import { ChevronRight, Folder } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { summarizePinnedSection, type SidebarSectionSummary } from "../../lib/sidebarCatGroups";
import {
  collectDuplicatePinnedTitleIds,
  formatPinnedOriginInfo,
} from "../../lib/sidebarView";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import type { BuiltSidebarTree } from "../../lib/topicTree";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import type { SidebarRowContext } from "./SidebarTopicRows";
import { SidebarUnitsList } from "./SidebarUnitsList";

interface PinnedHoverPreview {
  title: string;
  origin: string;
  statusMeta: string;
  left: number;
  top: number;
}

const HOVER_DELAY_MS = 160;
const POPOVER_MAX_WIDTH = 260;

function SidebarPinnedHeader({
  canCollapse,
  isCollapsed,
  summary,
  onToggleCollapsed,
  L,
}: {
  canCollapse: boolean;
  isCollapsed: boolean;
  summary: SidebarSectionSummary;
  onToggleCollapsed?: () => void;
  L: (zh: string, en: string) => string;
}) {
  const unreadText = summary.totalUnread > 99 ? "99+" : String(summary.totalUnread);
  const showSummary =
    isCollapsed && (summary.hasWorking || summary.hasAttention || summary.totalUnread > 0);
  return (
    <div
      className={`sb-section-head sb-pinned-head${isCollapsed ? " is-collapsed" : ""}${isCollapsed && summary.hasActive ? " has-active-collapsed" : ""}${isCollapsed && (summary.totalUnread > 0 || summary.hasAttention) ? " has-unread-collapsed" : ""}`}
    >
      {canCollapse ? (
        <button
          type="button"
          className="sb-section-toggle"
          aria-expanded={!isCollapsed}
          title={isCollapsed ? L("展开置顶", "Expand Pinned") : L("折叠置顶", "Collapse Pinned")}
          onClick={onToggleCollapsed}
        >
          <span className="sb-section-head-title">{L("置顶", "Pinned")}</span>
          <span className={`sb-section-chevron${isCollapsed ? "" : " is-open"}`} aria-hidden="true">
            <ChevronRight size={11} />
          </span>
          {showSummary && (
            <span className="sb-section-summary">
              {summary.hasError ? (
                <span className="sb-group-unread is-error">
                  {summary.totalUnread > 0 ? unreadText : "!"}
                </span>
              ) : summary.hasNeedsReply ? (
                <span className="sb-group-unread is-attention">
                  {summary.totalUnread > 0 ? `@ ${unreadText}` : "@"}
                </span>
              ) : summary.pendingApprovals > 0 ? (
                <span className="sb-group-unread is-attention">
                  {summary.totalUnread > 0 ? unreadText : summary.pendingApprovals}
                </span>
              ) : summary.totalUnread > 0 ? (
                <span className="sb-group-unread">{unreadText}</span>
              ) : null}
              {summary.hasWorking && <WorkingIndicator size={12} />}
            </span>
          )}
        </button>
      ) : (
        <span className="sb-section-head-left">
          <span className="sb-section-head-primary">
            <span className="sb-section-head-title" title={L("置顶", "Pinned")}>
              {L("置顶", "Pinned")}
            </span>
          </span>
        </span>
      )}
    </div>
  );
}

export function SidebarPinnedSection({
  pinnedItems,
  pinnedTree,
  urgentStyle,
  enableDrag,
  inFilter = false,
  hideHeader = false,
  collapsed = false,
  onToggleCollapsed,
  sectionRef,
  rowCtx,
}: {
  pinnedItems: Topic[];
  pinnedTree: BuiltSidebarTree;
  urgentStyle: boolean;
  enableDrag: boolean;
  inFilter?: boolean;
  hideHeader?: boolean;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  sectionRef?: RefObject<HTMLDivElement | null>;
  rowCtx: SidebarRowContext;
}) {
  const { L } = useI18n();
  const [preview, setPreview] = useState<PinnedHoverPreview | null>(null);
  const hoverTimerRef = useRef<number | null>(null);

  const clearPreview = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setPreview((prev) => (prev === null ? prev : null));
  }, []);

  const descendantCountById = useMemo(
    () => new Map(pinnedTree.rows.map((r) => [r.topic.id, r.descendantCount])),
    [pinnedTree.rows],
  );

  const schedulePreview = useCallback(
    (el: HTMLElement, topic: Topic, originTooltip: string) => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
      }
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.right + 160 > window.innerWidth) return;
        const left = Math.min(rect.right + 10, window.innerWidth - POPOVER_MAX_WIDTH - 8);
        const top = Math.max(8, Math.min(rect.top - 4, window.innerHeight - 92));
        const subCount = descendantCountById.get(topic.id) ?? 0;
        const statusParts = [
          rowCtx.activeScheduleTopicIds?.has(topic.id) ? L("定时任务", "Scheduled") : "",
          topic.muted && !topic.archived ? L("已免打扰", "Muted") : "",
          topic.endlessMode && !topic.archived ? L("RSI 模式", "RSI mode") : "",
          subCount > 0 ? L(`${subCount} 个子话题`, `${subCount} subtopics`) : "",
        ].filter(Boolean);
        setPreview({
          title: getTopicDisplayTitle(topic.title, L),
          origin: originTooltip,
          statusMeta: statusParts.join(" · "),
          left,
          top,
        });
      }, HOVER_DELAY_MS);
    },
    [L, descendantCountById, rowCtx.activeScheduleTopicIds],
  );

  const pinnedIdsKey = useMemo(() => pinnedItems.map((t) => t.id).join(","), [pinnedItems]);
  useEffect(() => {
    clearPreview();
  }, [pinnedIdsKey, clearPreview]);

  useEffect(() => {
    if (rowCtx.draggingKey || rowCtx.renamingTopicId || rowCtx.ctxMenuTopicId) {
      clearPreview();
    }
  }, [rowCtx.draggingKey, rowCtx.renamingTopicId, rowCtx.ctxMenuTopicId, clearPreview]);

  useEffect(() => {
    if (!preview) return;
    const onScrollOrResize = () => clearPreview();
    window.addEventListener("scroll", onScrollOrResize, { capture: true, passive: true });
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScrollOrResize, { capture: true });
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [preview, clearPreview]);

  useEffect(() => clearPreview, [clearPreview]);

  const duplicateTitleIds = useMemo(
    () => collectDuplicatePinnedTitleIds(pinnedItems),
    [pinnedItems],
  );

  const summary = useMemo(() => {
    const base = summarizePinnedSection({
      pinnedItems,
      activeTopicId: rowCtx.activeTopicId,
      isTopicSelectionAllowed: rowCtx.isTopicSelectionAllowed,
      topicPendingCounts: rowCtx.topicPendingCounts,
    });
    if (base.hasActive || !rowCtx.isTopicSelectionAllowed) return base;
    return pinnedTree.rows.some((r) => r.descendantActive) ? { ...base, hasActive: true } : base;
  }, [pinnedItems, pinnedTree.rows, rowCtx.activeTopicId, rowCtx.isTopicSelectionAllowed, rowCtx.topicPendingCounts]);

  if (pinnedItems.length === 0) return null;

  const canCollapseSection = !hideHeader && !inFilter && Boolean(onToggleCollapsed);
  const isCollapsed = canCollapseSection && collapsed;

  const list = (
    <SidebarUnitsList
      units={pinnedTree.units}
      hasTreeBranches={pinnedTree.hasTreeBranches}
      groupId="__global__"
      disableDrag={!enableDrag}
      urgentStyle={urgentStyle}
      pinnedOriginFor={(topic) => ({
        ...formatPinnedOriginInfo(topic),
        showDuplicateTag: duplicateTitleIds.has(topic.id),
        onHover: schedulePreview,
        onLeave: clearPreview,
      })}
      ctx={rowCtx}
    />
  );

  const popoverNode =
    preview &&
    typeof document !== "undefined" &&
    createPortal(
      <div
        className="sb-pinned-popover"
        role="tooltip"
        style={{ left: preview.left, top: preview.top }}
      >
        <div className="sb-pinned-popover-title">{preview.title}</div>
        <div className="sb-pinned-popover-meta">
          <Folder size={11} className="sb-pinned-popover-ico" aria-hidden="true" />
          <span className="sb-pinned-popover-origin">{preview.origin}</span>
        </div>
        {preview.statusMeta && (
          <div className="sb-pinned-popover-status">{preview.statusMeta}</div>
        )}
      </div>,
      document.body,
    );

  if (hideHeader) {
    return (
      <div className="sb-pinned-section" ref={sectionRef}>
        {list}
        {popoverNode}
      </div>
    );
  }

  return (
    <div
      className={inFilter ? "sb-pinned-section sb-pinned-in-filter" : "sb-section sb-pinned-section"}
      ref={sectionRef}
    >
      <SidebarPinnedHeader
        canCollapse={canCollapseSection}
        isCollapsed={isCollapsed}
        summary={summary}
        onToggleCollapsed={onToggleCollapsed}
        L={L}
      />
      {!isCollapsed && list}
      {!isCollapsed && popoverNode}
    </div>
  );
}
