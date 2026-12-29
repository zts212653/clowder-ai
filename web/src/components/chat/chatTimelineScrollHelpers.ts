import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { Message } from "../../lib/api.ts";
import {
  HISTORY_WINDOW_INITIAL,
  HISTORY_WINDOW_STEP,
  findTimelineItemIndex,
  makeWindowAnchorAtRange,
  resolveJumpWindowRange,
  stepWindowEarlier,
  stepWindowNewer,
  type TimelineWindowAnchor,
  type TimelineWindowRange,
  type WindowableItem,
} from "../../lib/historyWindow.ts";
import { groupTimelineItems as groupTimelineItemsCore } from "../../lib/messagePresentation.ts";
import type { TopicScrollSnapshot } from "../../lib/scrollMemory.ts";
import {
  BOTTOM_PIN_THRESHOLD,
  createInitialScrollMachine,
  type TailMessageMarker,
  type TimelineScrollMachine,
} from "../../lib/timelineScrollState.ts";

export function groupTimelineItems(messages: Message[], topicExternalKey?: string) {
  return groupTimelineItemsCore(messages, { topicExternalKey, withWorkRedirects: true });
}

export function distanceFromBottom(el: HTMLElement): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

/**
 * Reads any active CSS translateY (e.g. topic-switch glide animation on `.timeline-inner`)
 * so layout-relative anchor measurements stay immune to transient visual transforms.
 */
export function readElementTranslateY(el: HTMLElement | null): number {
  if (!el || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return 0;
  }
  const transform = window.getComputedStyle(el).transform;
  if (!transform || transform === "none") return 0;
  const match = transform.match(/^matrix\(([^)]+)\)$/);
  if (!match) return 0;
  const ty = Number(match[1].split(",")[5]);
  return Number.isFinite(ty) ? ty : 0;
}

export function measureAnchorOffset(
  scroller: HTMLElement,
  inner: HTMLElement | null,
  anchorEl: HTMLElement,
): number {
  const translateY = readElementTranslateY(inner);
  return Math.round(anchorEl.getBoundingClientRect().top - translateY - scroller.getBoundingClientRect().top);
}

/**
 * Synchronously writes `el.scrollTop` and returns the effective `scrollTop` only when the
 * browser actually changed scroll position (meaning an async `scroll` event will follow).
 */
export function writeProgrammaticScrollTop(el: HTMLElement, nextTop: number): number | null {
  const before = el.scrollTop;
  el.scrollTop = nextTop;
  const after = el.scrollTop;
  return Math.abs(after - before) >= 0.5 ? after : null;
}

export function hasSelectionInContainer(container: HTMLElement | null): boolean {
  if (!container || typeof window === "undefined") return false;
  const sel = window.getSelection?.();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  return Boolean(
    (sel.anchorNode && container.contains(sel.anchorNode)) ||
      (sel.focusNode && container.contains(sel.focusNode)),
  );
}

export function captureTimelineSnapshot(
  el: HTMLElement,
  inner: HTMLElement | null,
  hasHiddenTail = false,
  pinnedBottom = false,
): Omit<TopicScrollSnapshot, "updatedAt"> {
  if (pinnedBottom && !hasHiddenTail) {
    return { atBottom: true, scrollTop: Math.max(0, Math.round(el.scrollHeight)) };
  }
  const atBottom = !hasHiddenTail && distanceFromBottom(el) <= BOTTOM_PIN_THRESHOLD;
  const scrollTop = Math.max(0, Math.round(el.scrollTop));
  if (atBottom) return { atBottom: true, scrollTop };

  let anchorId: string | undefined;
  let anchorOffset: number | undefined;
  if (inner && inner.children.length > 0) {
    const translateY = readElementTranslateY(inner);
    const containerTop = el.getBoundingClientRect().top;
    const threshold = containerTop + 4 + translateY;
    const children = inner.children;
    let lo = 0;
    let hi = children.length;
    let matchedIdx = -1;
    let matchedTop = 0;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const rect = (children[mid] as HTMLElement).getBoundingClientRect();
      if (rect.bottom > threshold) {
        matchedIdx = mid;
        matchedTop = rect.top;
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    for (let i = lo; i < children.length; i += 1) {
      const child = children[i] as HTMLElement;
      const id = child.dataset.scrollAnchor;
      if (!id) continue;
      if (i === matchedIdx) {
        anchorId = id;
        anchorOffset = Math.round(matchedTop - translateY - containerTop);
        break;
      }
      const rect = child.getBoundingClientRect();
      if (rect.bottom > threshold) {
        anchorId = id;
        anchorOffset = Math.round(rect.top - translateY - containerTop);
        break;
      }
    }
  }
  return { atBottom: false, scrollTop, anchorId, anchorOffset };
}

export function applyTimelineAnchor(
  el: HTMLElement,
  inner: HTMLElement | null,
  anchorId: string,
  anchorOffset: number,
): { found: boolean; appliedScrollTop: number | null } {
  if (!inner) return { found: false, appliedScrollTop: null };
  const translateY = readElementTranslateY(inner);
  for (let i = 0; i < inner.children.length; i += 1) {
    const child = inner.children[i] as HTMLElement;
    if (child.dataset.scrollAnchor !== anchorId) continue;
    const delta =
      child.getBoundingClientRect().top - translateY - el.getBoundingClientRect().top - anchorOffset;
    return {
      found: true,
      appliedScrollTop:
        Math.abs(delta) >= 1 ? writeProgrammaticScrollTop(el, Math.max(0, el.scrollTop + delta)) : null,
    };
  }
  return { found: false, appliedScrollTop: null };
}

export function applyRestoredDomScroll(
  el: HTMLElement,
  inner: HTMLElement | null,
  saved: TopicScrollSnapshot | null | undefined,
): { anchored: boolean; appliedScrollTop: number | null } {
  if (!saved || saved.atBottom) {
    return { anchored: false, appliedScrollTop: writeProgrammaticScrollTop(el, el.scrollHeight) };
  }
  if (saved.anchorId !== undefined && saved.anchorOffset !== undefined) {
    const res = applyTimelineAnchor(el, inner, saved.anchorId, saved.anchorOffset);
    if (res.found) return { anchored: true, appliedScrollTop: res.appliedScrollTop };
  }
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
  return { anchored: false, appliedScrollTop: writeProgrammaticScrollTop(el, Math.min(saved.scrollTop, maxTop)) };
}

export interface PendingWindowShift {
  topicId: string;
  prevScrollHeight: number;
  prevScrollTop: number;
  source: "window" | "server";
  anchorId?: string;
  anchorOffset?: number;
}

export interface ScrollRuntime {
  timelineRef: MutableRefObject<HTMLDivElement | null>;
  timelineInnerRef: MutableRefObject<HTMLDivElement | null>;
  historyGateRef: MutableRefObject<HTMLDivElement | null>;
  tailGateRef: MutableRefObject<HTMLDivElement | null>;
  machine: TimelineScrollMachine;
  lastScrollTop: number | null;
  restoredTopicId: string | null;
  restoredAuthoritative: boolean;
  pendingPrepend: PendingWindowShift | null;
  pendingTailSnap: string | null;
  cancelPendingSmoothJump: (() => void) | null;
  pendingJump: {
    topicId: string;
    targetId: string;
    behavior: ScrollBehavior;
    block: ScrollLogicalPosition;
    seenLoading?: boolean;
  } | null;
  focusPending: boolean;
  highlightTimer: number | null;
  persistScrollTimer: number | null;
  prevTail: TailMessageMarker;
  timelineItems: readonly WindowableItem[];
  visibleRange: TimelineWindowRange;
  hasMoreOnServer: boolean;
  loadingOlderMessages: boolean;
  attemptedBackfillKey: string | null;
  backfillExhaustedKey: string | null;
  onLoadOlderMessages?: () => void;
  onBackfillToAnchor?: (anchorId: string) => Promise<"found" | "exhausted" | "stale">;
  setHighlightedMsgId: Dispatch<SetStateAction<string | null>>;
  setShowJumpToBottom: Dispatch<SetStateAction<boolean>>;
  setHasUnreadBelow: Dispatch<SetStateAction<boolean>>;
  setWindowAnchor: Dispatch<SetStateAction<TimelineWindowAnchor>>;
}

export function hasHiddenTimelineTail(rt: Pick<ScrollRuntime, "timelineItems" | "visibleRange">): boolean {
  return rt.visibleRange.endIndex < rt.timelineItems.length;
}

export function createScrollRuntime(init: {
  topicId: string;
  lastMsg?: Pick<Message, "id" | "seq">;
  orderedCount: number;
  timelineItems: readonly WindowableItem[];
  visibleRange: TimelineWindowRange;
  hasMoreOnServer: boolean;
  loadingOlderMessages: boolean;
  focusPending: boolean;
  onLoadOlderMessages?: () => void;
  onBackfillToAnchor?: (anchorId: string) => Promise<"found" | "exhausted" | "stale">;
  setHighlightedMsgId: Dispatch<SetStateAction<string | null>>;
  setShowJumpToBottom: Dispatch<SetStateAction<boolean>>;
  setHasUnreadBelow: Dispatch<SetStateAction<boolean>>;
  setWindowAnchor: Dispatch<SetStateAction<TimelineWindowAnchor>>;
}): ScrollRuntime {
  return {
    timelineRef: { current: null },
    timelineInnerRef: { current: null },
    historyGateRef: { current: null },
    tailGateRef: { current: null },
    machine: createInitialScrollMachine(),
    lastScrollTop: null,
    restoredTopicId: null,
    restoredAuthoritative: false,
    pendingPrepend: null,
    pendingTailSnap: null,
    cancelPendingSmoothJump: null,
    pendingJump: null,
    focusPending: init.focusPending,
    highlightTimer: null,
    persistScrollTimer: null,
    prevTail: {
      topicId: init.topicId,
      id: init.lastMsg?.id ?? null,
      seq: init.lastMsg?.seq ?? 0,
      count: init.orderedCount,
    },
    timelineItems: init.timelineItems,
    visibleRange: init.visibleRange,
    hasMoreOnServer: init.hasMoreOnServer,
    loadingOlderMessages: init.loadingOlderMessages,
    attemptedBackfillKey: null,
    backfillExhaustedKey: null,
    onLoadOlderMessages: init.onLoadOlderMessages,
    onBackfillToAnchor: init.onBackfillToAnchor,
    setHighlightedMsgId: init.setHighlightedMsgId,
    setShowJumpToBottom: init.setShowJumpToBottom,
    setHasUnreadBelow: init.setHasUnreadBelow,
    setWindowAnchor: init.setWindowAnchor,
  };
}

function beginWindowShift(
  rt: ScrollRuntime,
  el: HTMLElement,
  topicId: string,
  source: "window" | "server",
  nextStartIndex: number,
  nextEndIndex?: number,
  revealOlderStep?: number,
) {
  const snap = captureTimelineSnapshot(el, rt.timelineInnerRef.current, true);
  rt.pendingPrepend = {
    topicId,
    prevScrollHeight: el.scrollHeight,
    prevScrollTop: el.scrollTop,
    source,
    anchorId: snap.anchorId,
    anchorOffset: snap.anchorOffset,
  };
  rt.setWindowAnchor(
    makeWindowAnchorAtRange(topicId, rt.timelineItems, nextStartIndex, nextEndIndex, revealOlderStep),
  );
}

export function refreshPendingServerShift(rt: ScrollRuntime, el: HTMLElement) {
  const pending = rt.pendingPrepend;
  if (!pending || pending.source !== "server") return;
  const snap = captureTimelineSnapshot(el, rt.timelineInnerRef.current, true);
  pending.prevScrollHeight = el.scrollHeight;
  pending.prevScrollTop = el.scrollTop;
  pending.anchorId = snap.anchorId;
  pending.anchorOffset = snap.anchorOffset;
}

export function tryAdjustWindowForTarget(
  rt: ScrollRuntime,
  topicId: string,
  targetId: string,
): "missing" | "adjusted" | "ready" {
  const idx = findTimelineItemIndex(rt.timelineItems, targetId);
  if (idx < 0) return "missing";
  const nextRange = resolveJumpWindowRange(rt.visibleRange, idx, rt.timelineItems.length);
  if (nextRange !== null) {
    rt.pendingPrepend = null;
    rt.setWindowAnchor(makeWindowAnchorAtRange(topicId, rt.timelineItems, nextRange.startIndex, nextRange.endIndex));
    return "adjusted";
  }
  return "ready";
}

export function snapWindowToTail(rt: ScrollRuntime, topicId: string): boolean {
  if (!hasHiddenTimelineTail(rt)) return false;
  rt.pendingJump = null;
  rt.pendingPrepend = null;
  rt.pendingTailSnap = topicId;
  const tailStart = Math.max(0, rt.timelineItems.length - HISTORY_WINDOW_INITIAL);
  rt.setWindowAnchor(makeWindowAnchorAtRange(topicId, rt.timelineItems, tailStart));
  return true;
}

export function stepTimelineWindow(rt: ScrollRuntime, topicId: string, dir: "earlier" | "newer") {
  const el = rt.timelineRef.current;
  if (!el || rt.pendingPrepend) return;
  const allowTrim = !hasSelectionInContainer(rt.timelineInnerRef.current);
  if (dir === "earlier") {
    if (rt.visibleRange.startIndex > 0) {
      const next = stepWindowEarlier(rt.visibleRange, rt.timelineItems.length, allowTrim);
      beginWindowShift(rt, el, topicId, "window", next.startIndex, next.endIndex);
    } else if (rt.hasMoreOnServer && !rt.loadingOlderMessages && rt.onLoadOlderMessages) {
      beginWindowShift(rt, el, topicId, "server", 0, rt.visibleRange.endIndex, HISTORY_WINDOW_STEP);
      rt.onLoadOlderMessages();
    }
    return;
  }
  if (!hasHiddenTimelineTail(rt)) return;
  const next = stepWindowNewer(rt.visibleRange, rt.timelineItems.length, allowTrim);
  if (next.startIndex > rt.visibleRange.startIndex) {
    beginWindowShift(rt, el, topicId, "window", next.startIndex, next.endIndex);
  } else {
    rt.setWindowAnchor(makeWindowAnchorAtRange(topicId, rt.timelineItems, next.startIndex, next.endIndex));
  }
}

export function applyWindowShiftCompensation(
  el: HTMLElement,
  inner: HTMLElement | null,
  shift: PendingWindowShift,
): number | null {
  if (shift.anchorId !== undefined && shift.anchorOffset !== undefined) {
    const applied = applyTimelineAnchor(el, inner, shift.anchorId, shift.anchorOffset);
    if (applied.found) return applied.appliedScrollTop;
  }
  const delta = el.scrollHeight - shift.prevScrollHeight;
  return delta > 0 ? writeProgrammaticScrollTop(el, shift.prevScrollTop + delta) : null;
}

export function scrollMessageIntoView(
  el: HTMLElement,
  timelineEl: HTMLElement | null,
  innerEl: HTMLElement | null,
  behavior: ScrollBehavior,
  block: ScrollLogicalPosition,
  onAnchorReady: (anchorId: string, anchorOffset: number) => void,
): { appliedScrollTop: number | null; cancelSmooth: (() => void) | null } {
  const parentDetails = el.closest("details");
  if (parentDetails && !parentDetails.open) parentDetails.open = true;
  const beforeTop = timelineEl?.scrollTop ?? 0;
  el.scrollIntoView({ behavior, block });

  const captureAnchor = () => {
    if (!timelineEl || !el.isConnected) return;
    const anchorEl = el.closest<HTMLElement>("[data-scroll-anchor]") ?? el;
    const anchorId = anchorEl.dataset.scrollAnchor;
    if (!anchorId) return;
    onAnchorReady(anchorId, measureAnchorOffset(timelineEl, innerEl, anchorEl));
  };

  if (behavior === "auto" && timelineEl) {
    const afterTop = timelineEl.scrollTop;
    captureAnchor();
    return {
      appliedScrollTop: Math.abs(afterTop - beforeTop) >= 0.5 ? afterTop : null,
      cancelSmooth: null,
    };
  }
  if (timelineEl) {
    return {
      appliedScrollTop: null,
      cancelSmooth: watchSmoothJumpSettlement(timelineEl, captureAnchor),
    };
  }
  return { appliedScrollTop: null, cancelSmooth: null };
}

/**
 * Waits for a browser smooth scrollIntoView animation to finish (via `scrollend` with
 * an idle/max-timeout fallback) and runs `onSettle` unless canceled earlier.
 */
export function watchSmoothJumpSettlement(
  scroller: HTMLElement,
  onSettle: () => void,
): () => void {
  let done = false;
  let idleTimer: number | null = null;
  let maxTimer: number | null = null;
  const cancel = () => {
    if (done) return;
    done = true;
    scroller.removeEventListener("scrollend", finish);
    scroller.removeEventListener("scroll", onTick);
    if (idleTimer !== null) window.clearTimeout(idleTimer);
    if (maxTimer !== null) window.clearTimeout(maxTimer);
  };
  const finish = () => {
    if (done) return;
    cancel();
    onSettle();
  };
  const onTick = () => {
    if (idleTimer !== null) window.clearTimeout(idleTimer);
    idleTimer = window.setTimeout(finish, 140);
  };
  scroller.addEventListener("scrollend", finish, { once: true });
  scroller.addEventListener("scroll", onTick, { passive: true });
  idleTimer = window.setTimeout(finish, 140);
  maxTimer = window.setTimeout(finish, 900);
  return cancel;
}
