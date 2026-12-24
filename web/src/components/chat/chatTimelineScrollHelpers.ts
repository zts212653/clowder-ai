import type { Message } from "../../lib/api.ts";
import { groupTimelineItems as groupTimelineItemsCore } from "../../lib/messagePresentation.ts";
import type { TopicScrollSnapshot } from "../../lib/scrollMemory.ts";
import { BOTTOM_PIN_THRESHOLD } from "../../lib/timelineScrollState.ts";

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

export function captureTimelineSnapshot(
  el: HTMLElement,
  inner: HTMLElement | null,
): Omit<TopicScrollSnapshot, "updatedAt"> {
  const atBottom = distanceFromBottom(el) <= BOTTOM_PIN_THRESHOLD;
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
