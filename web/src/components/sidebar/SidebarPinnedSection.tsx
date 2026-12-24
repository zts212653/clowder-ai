import { Folder } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  collectDuplicatePinnedTitleIds,
  formatPinnedOriginInfo,
} from "../../lib/sidebarView";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import type { SidebarTopUnit } from "../../lib/topicTree";
import { SidebarTopicRow, type SidebarRowContext } from "./SidebarTopicRows";

interface PinnedHoverPreview {
  title: string;
  origin: string;
  left: number;
  top: number;
}

const HOVER_DELAY_MS = 160;
const POPOVER_MAX_WIDTH = 260;

export function SidebarPinnedSection({
  pinnedItems,
  urgentStyle,
  enableDrag,
  inFilter = false,
  hideHeader = false,
  sectionRef,
  rowCtx,
}: {
  pinnedItems: Topic[];
  urgentStyle: boolean;
  enableDrag: boolean;
  inFilter?: boolean;
  hideHeader?: boolean;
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
        const top = Math.max(8, Math.min(rect.top - 4, window.innerHeight - 72));
        setPreview({
          title: getTopicDisplayTitle(topic.title, L),
          origin: originTooltip,
          left,
          top,
        });
      }, HOVER_DELAY_MS);
    },
    [L],
  );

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

  const pinnedZoneUnits = useMemo<SidebarTopUnit[]>(
    () =>
      pinnedItems.map((tp) => ({
        key: `pin::${tp.id}`,
        kind: "topic",
        pinned: true,
        pinSortOrder: tp.sortOrder ?? 0,
        pinTopicIds: [tp.id],
        manualSortOrder: tp.sortOrder ?? 0,
        allTopicIds: [tp.id],
        latestCreatedAt: tp.createdAt || "",
        latestActivity: tp.lastActivityAt || tp.updatedAt || tp.createdAt || "",
        tieBreakId: tp.id,
        topic: tp,
        rows: [],
      })),
    [pinnedItems],
  );

  if (pinnedItems.length === 0) return null;

  const list = (
    <div className="sb-unit-list">
      {pinnedItems.map((topic, idx) => (
        <SidebarTopicRow
          key={topic.id}
          topic={topic}
          urgentStyle={urgentStyle}
          pinnedOrigin={{
            ...formatPinnedOriginInfo(topic),
            showDuplicateTag: duplicateTitleIds.has(topic.id),
            onHover: schedulePreview,
            onLeave: clearPreview,
          }}
          unitDrag={
            enableDrag
              ? {
                  zoneId: "unit:__global__:pin",
                  key: `global::pin::${topic.id}`,
                  index: idx,
                  zoneUnits: pinnedZoneUnits,
                  pinnedZone: true,
                }
              : undefined
          }
          ctx={rowCtx}
        />
      ))}
    </div>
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
      <div className="sb-section-head sb-pinned-head">
        <span className="sb-section-head-left">
          <span className="sb-section-head-primary">
            <span className="sb-section-head-title" title={L("置顶", "Pinned")}>
              {L("置顶", "Pinned")}
            </span>
            <span className="sb-count">{pinnedItems.length}</span>
          </span>
        </span>
      </div>
      {list}
      {popoverNode}
    </div>
  );
}
