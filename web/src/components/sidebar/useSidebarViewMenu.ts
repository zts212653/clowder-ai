import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { computeOverlayScrollMetrics } from "../../lib/paneWidth";
import {
  computeSidebarViewMenuPosition,
  SIDEBAR_VIEW_MENU_WIDTH,
  type SidebarViewMenuPosition,
} from "../../lib/sidebarView";
import type { TopicFilterState } from "../../lib/topicFilter";

const OVERLAY_SCROLL_HIDE_MS = 750;

export function useSidebarOverlayScroll(
  wrapRef: RefObject<HTMLDivElement | null>,
  listRef: RefObject<HTMLDivElement | null>,
  fadeTopRef: RefObject<HTMLDivElement | null>,
  fadeBottomRef: RefObject<HTMLDivElement | null>,
  thumbRef: RefObject<HTMLDivElement | null>,
  active: boolean,
) {
  useLayoutEffect(() => {
    const wrapEl = wrapRef.current;
    const listEl = listRef.current;
    if (!active || !wrapEl || !listEl) return;

    let rafId = 0;
    let hideTimer: number | null = null;

    const syncMetrics = () => {
      rafId = 0;
      const m = computeOverlayScrollMetrics(
        listEl.scrollTop,
        listEl.scrollHeight,
        listEl.clientHeight,
      );
      fadeTopRef.current?.classList.toggle("is-visible", m.showTopFade);
      fadeBottomRef.current?.classList.toggle("is-visible", m.showBottomFade);
      const thumbEl = thumbRef.current;
      if (thumbEl) {
        thumbEl.style.height = m.thumbHeight > 0 ? `${m.thumbHeight}px` : "0px";
        if (m.thumbHeight > 0) {
          thumbEl.style.transform = `translateY(${m.thumbTop}px)`;
        }
      }
      if (!m.scrollable) {
        wrapEl.classList.remove("is-scrolling");
      }
    };

    const scheduleSync = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(syncMetrics);
    };

    const onScroll = () => {
      scheduleSync();
      if (listEl.scrollHeight > listEl.clientHeight + 1) {
        wrapEl.classList.add("is-scrolling");
        if (hideTimer !== null) window.clearTimeout(hideTimer);
        hideTimer = window.setTimeout(() => {
          hideTimer = null;
          wrapEl.classList.remove("is-scrolling");
        }, OVERLAY_SCROLL_HIDE_MS);
      }
    };

    syncMetrics();
    listEl.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
    ro?.observe(listEl);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(scheduleSync) : null;
    mo?.observe(listEl, { childList: true, subtree: true });

    return () => {
      listEl.removeEventListener("scroll", onScroll);
      ro?.disconnect();
      mo?.disconnect();
      if (rafId) window.cancelAnimationFrame(rafId);
      if (hideTimer !== null) window.clearTimeout(hideTimer);
      wrapEl.classList.remove("is-scrolling");
    };
  }, [wrapRef, listRef, fadeTopRef, fadeBottomRef, thumbRef, active]);
}

export function useSidebarViewMenu({
  sidebarRef,
  listRef,
  filterBtnRef,
  popRef,
  width,
  filter,
  filterProjectsCount,
  agentsCount,
}: {
  sidebarRef: RefObject<HTMLElement | null>;
  listRef: RefObject<HTMLDivElement | null>;
  filterBtnRef: RefObject<HTMLButtonElement | null>;
  popRef: RefObject<HTMLDivElement | null>;
  width?: number;
  filter: TopicFilterState;
  filterProjectsCount: number;
  agentsCount: number;
}) {
  const [filterOpen, setFilterOpen] = useState(false);
  const [popPos, setPopPos] = useState<SidebarViewMenuPosition | null>(null);

  const updatePopoverPosition = useCallback(() => {
    const btn = filterBtnRef.current;
    if (!btn) return;
    const btnRect = btn.getBoundingClientRect();
    const sbRect = sidebarRef.current?.getBoundingClientRect();
    const popWidth = popRef.current?.offsetWidth || SIDEBAR_VIEW_MENU_WIDTH;
    const popHeight = popRef.current?.offsetHeight || 180;
    const next = computeSidebarViewMenuPosition(btnRect, {
      menuWidth: popWidth,
      menuHeight: popHeight,
      sidebarLeft: sbRect?.left ?? null,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setPopPos((prev) =>
      prev &&
      prev.left === next.left &&
      prev.top === next.top &&
      prev.flipSubLeft === next.flipSubLeft &&
      prev.subBelow === next.subBelow
        ? prev
        : next,
    );
  }, [filterBtnRef, sidebarRef, popRef]);

  useLayoutEffect(() => {
    if (!filterOpen) return;
    updatePopoverPosition();
  }, [filterOpen, updatePopoverPosition, width, filter, filterProjectsCount, agentsCount]);

  useEffect(() => {
    if (!filterOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (filterBtnRef.current?.contains(target)) return;
      if (popRef.current?.contains(target)) return;
      setFilterOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFilterOpen(false);
        filterBtnRef.current?.focus();
      }
    };
    const onScrollOrResize = () => updatePopoverPosition();
    const listEl = listRef.current;
    const popEl = popRef.current;
    const sbEl = sidebarRef.current;
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => updatePopoverPosition());
      if (popEl) ro.observe(popEl);
      if (sbEl) ro.observe(sbEl);
    }

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onScrollOrResize);
    listEl?.addEventListener("scroll", onScrollOrResize, { passive: true });
    return () => {
      ro?.disconnect();
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onScrollOrResize);
      listEl?.removeEventListener("scroll", onScrollOrResize);
    };
  }, [filterOpen, updatePopoverPosition, filterBtnRef, popRef, listRef, sidebarRef]);

  return {
    filterOpen,
    setFilterOpen,
    popPos,
  };
}
