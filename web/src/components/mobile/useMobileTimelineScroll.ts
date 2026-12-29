import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Message } from "../../lib/api";
import {
  type SeqLoadResult,
  dismissSeqJumpToast,
  maxPositiveSeq,
  runSeqJumpBackfill,
} from "../../lib/historyWindow";
import { SMOOTH_TO_BOTTOM_MS } from "../../lib/timelineScrollState.ts";

const BOTTOM_PIN_THRESHOLD = 56;
const JUMP_BTN_THRESHOLD = 140;

type Viewport = Pick<HTMLElement, "clientWidth" | "clientHeight" | "scrollTop">;

function snapshot({ clientWidth, clientHeight, scrollTop }: Viewport): Viewport {
  return { clientWidth, clientHeight, scrollTop };
}

export function timelinePosition(
  prev: Viewport | null, el: Viewport & { scrollHeight: number }, pinned: boolean, observing: boolean,
) {
  const { clientHeight: height, clientWidth: width, scrollHeight } = el;
  if (!height || !width) return null;
  const max = Math.max(0, scrollHeight - height);
  const resized = prev && prev.clientHeight > 0 && prev.clientWidth === width && prev.clientHeight !== height;
  let top = el.scrollTop;
  if (pinned && (observing || resized)) top = max;
  else if (resized) {
    // Blink may already have clamped scrollTop before delivering either event.
    top = Math.min(max, Math.max(0, prev.scrollTop + prev.clientHeight - height));
  }
  const distance = max - top;
  return { top, pinned: distance <= BOTTOM_PIN_THRESHOLD, showJump: distance > JUMP_BTN_THRESHOLD };
}

type Anchor = Pick<HTMLElement, "scrollHeight" | "scrollTop">;

export function historyPosition(anchor: Anchor | null, scrollHeight: number, newTopic: boolean) {
  if (newTopic) return scrollHeight;
  if (anchor && scrollHeight > anchor.scrollHeight) return anchor.scrollTop + scrollHeight - anchor.scrollHeight;
  return null;
}

export function hasNewTimelineMessage(previousId: string, tail: Pick<Message, "id" | "channel"> | undefined, pinned: boolean) {
  return !pinned && !!tail?.id && tail.id !== previousId && tail.channel !== "dm";
}

export function shouldIgnoreSmoothScrollFlight(
  distanceFromBottom: number,
  now: number,
  smoothUntil: number,
): boolean {
  return smoothUntil > 0 && now < smoothUntil && distanceFromBottom > BOTTOM_PIN_THRESHOLD;
}

export function observeTimeline(el: HTMLElement, inner: HTMLElement | null, onResize: () => void) {
  const ro = new ResizeObserver(onResize);
  ro.observe(el);
  if (inner) ro.observe(inner);
  return () => ro.disconnect();
}

export interface UseMobileTimelineScrollOptions {
  activeTopicId: string;
  messagesTopicId: string;
  initialSyncPending?: boolean;
  messages: Message[];
  hasMoreMessages: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => Promise<boolean | void>;
  onLoadMessagesToSeq?: (seq: number) => Promise<SeqLoadResult>;
  onSearchHit?: (messageId: string, targetSeq: number) => void;
  focusMessageId?: string | null;
  focusTargetSeq?: number;
  focusMessageSeq?: number;
  redirects?: ReadonlyMap<string, string>;
  onFocusMessageHandled?: (seq?: number) => void;
}

function useTimelineViewportObservers({
  timelineRef,
  inner,
  topSentinelRef,
  scrolledTopicRef,
  applyContainerResize,
  activeTopicId,
  hasMoreMessages,
  loadingOlder,
  onLoadOlder,
}: {
  timelineRef: React.MutableRefObject<HTMLElement | null>;
  inner: HTMLDivElement | null;
  topSentinelRef: React.MutableRefObject<HTMLDivElement | null>;
  scrolledTopicRef: React.MutableRefObject<string>;
  applyContainerResize: (el: HTMLElement, observing: boolean) => void;
  activeTopicId: string;
  hasMoreMessages: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => Promise<boolean | void>;
}) {
  useEffect(() => {
    const root = timelineRef.current;
    const sentinel = topSentinelRef.current;
    if (!root || !sentinel || !hasMoreMessages || loadingOlder) return;
    if (typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && scrolledTopicRef.current === activeTopicId) {
          void onLoadOlder();
        }
      },
      { root, rootMargin: "160px 0px 0px 0px" },
    );
    io.observe(sentinel);
    return () => io.disconnect();
  }, [inner, timelineRef, topSentinelRef, scrolledTopicRef, hasMoreMessages, loadingOlder, activeTopicId, onLoadOlder]);

  useEffect(() => {
    const el = timelineRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    return observeTimeline(el, inner, () => {
      if (scrolledTopicRef.current === activeTopicId) applyContainerResize(el, true);
    });
  }, [timelineRef, inner, scrolledTopicRef, applyContainerResize, activeTopicId]);
}

function useTimelineLayoutScrollSync({
  timelineRef,
  scrolledTopicRef,
  lastTailIdRef,
  prevViewportRef,
  isPinnedBottomRef,
  prependAnchorRef,
  activeTopicId,
  messagesTopicId,
  messages,
  focusMessageId,
  setShowJumpToBottom,
  setHasUnreadBelow,
}: {
  timelineRef: React.MutableRefObject<HTMLElement | null>;
  scrolledTopicRef: React.MutableRefObject<string>;
  prevViewportRef: React.MutableRefObject<Viewport | null>;
  lastTailIdRef: React.MutableRefObject<string>;
  isPinnedBottomRef: React.MutableRefObject<boolean>;
  prependAnchorRef: React.MutableRefObject<{ scrollHeight: number; scrollTop: number } | null>;
  activeTopicId: string;
  messagesTopicId: string;
  messages: Message[];
  focusMessageId?: string | null;
  setShowJumpToBottom: React.Dispatch<React.SetStateAction<boolean>>;
  setHasUnreadBelow: React.Dispatch<React.SetStateAction<boolean>>;
}) {
  useLayoutEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    if (!activeTopicId || messagesTopicId !== activeTopicId || messages.length === 0) return;
    const newTopic = scrolledTopicRef.current !== activeTopicId;
    const anchor = prependAnchorRef.current;
    prependAnchorRef.current = null;
    if (newTopic && focusMessageId) {
      scrolledTopicRef.current = activeTopicId;
      lastTailIdRef.current = messages[messages.length - 1]?.id ?? "";
      isPinnedBottomRef.current = false;
      setShowJumpToBottom(false);
      setHasUnreadBelow(false);
      return;
    }
    const top = anchor || newTopic ? historyPosition(anchor, el.scrollHeight, newTopic) : null;
    if (top !== null) {
      el.scrollTop = top;
      prevViewportRef.current = snapshot(el);
    }
    if (anchor && !newTopic) return;
    const tailMsg = messages[messages.length - 1];
    const tailId = tailMsg?.id ?? "";
    if (newTopic) {
      scrolledTopicRef.current = activeTopicId;
      lastTailIdRef.current = tailId;
      isPinnedBottomRef.current = true;
      setShowJumpToBottom(false);
      setHasUnreadBelow(false);
      const raf = window.requestAnimationFrame(() => {
        if (timelineRef.current && scrolledTopicRef.current === activeTopicId) {
          timelineRef.current.scrollTop = timelineRef.current.scrollHeight;
          prevViewportRef.current = snapshot(timelineRef.current);
        }
      });
      return () => window.cancelAnimationFrame(raf);
    }
    if (tailId && lastTailIdRef.current !== tailId) {
      if (hasNewTimelineMessage(lastTailIdRef.current, tailMsg, isPinnedBottomRef.current)) {
        setHasUnreadBelow(true);
      }
      lastTailIdRef.current = tailId;
      if (isPinnedBottomRef.current) {
        el.scrollTop = el.scrollHeight;
        prevViewportRef.current = snapshot(el);
      }
    }
  }, [
    timelineRef, scrolledTopicRef, lastTailIdRef, prevViewportRef, isPinnedBottomRef, prependAnchorRef,
    activeTopicId, messagesTopicId, messages, focusMessageId, setShowJumpToBottom, setHasUnreadBelow,
  ]);
}

function useMobileFocusMessage(p: UseMobileTimelineScrollOptions & {
  timelineRef: React.MutableRefObject<HTMLElement | null>;
  prevViewportRef: React.MutableRefObject<Viewport | null>;
  isPinnedBottomRef: React.MutableRefObject<boolean>;
}) {
  const {
    timelineRef, prevViewportRef, isPinnedBottomRef, activeTopicId, messagesTopicId,
    initialSyncPending = false, messages, hasMoreMessages, loadingOlder, onLoadOlder,
    onLoadMessagesToSeq, onSearchHit, focusMessageId, focusTargetSeq,
    focusMessageSeq = 0, redirects, onFocusMessageHandled,
  } = p;
  const highlightRef = useRef<{ el: HTMLElement | null; timer: number | null }>({ el: null, timer: null });
  const activeTopicIdRef = useRef(activeTopicId);
  activeTopicIdRef.current = activeTopicId;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const attemptedJumpKeyRef = useRef<string | null>(null);
  const latestFocusTokenRef = useRef("");
  const failedLegacyTokenRef = useRef("");
  const [jumpRetryTick, setJumpRetryTick] = useState(0);

  const focusToken = focusMessageId ? `${activeTopicId}:${focusMessageSeq}:${focusMessageId}` : "";
  if (focusToken && focusToken !== latestFocusTokenRef.current) {
    latestFocusTokenRef.current = focusToken;
    failedLegacyTokenRef.current = "";
    dismissSeqJumpToast();
  }

  useEffect(() => () => {
    attemptedJumpKeyRef.current = null;
    latestFocusTokenRef.current = "";
    failedLegacyTokenRef.current = "";
    dismissSeqJumpToast();
  }, [activeTopicId]);

  useEffect(() => {
    return () => {
      if (highlightRef.current.timer !== null) window.clearTimeout(highlightRef.current.timer);
      highlightRef.current.el?.classList.remove("is-jump-highlight");
    };
  }, []);

  useEffect(() => {
    if (!focusMessageId || !activeTopicId || messagesTopicId !== activeTopicId) return;
    if (focusTargetSeq && initialSyncPending) return;
    if (!messages.some((m) => m.id === focusMessageId)) {
      if (focusTargetSeq && onLoadMessagesToSeq) {
        if (loadingOlder) return;
        const key = `search:${activeTopicId}:${focusMessageSeq}`;
        if (attemptedJumpKeyRef.current === key) return;
        attemptedJumpKeyRef.current = key;
        runSeqJumpBackfill({
          targetSeq: focusTargetSeq,
          hasSeqLoaded: messages.some((m) => m.seq === focusTargetSeq),
          loadToSeq: onLoadMessagesToSeq,
          isCurrent: () =>
            activeTopicIdRef.current === activeTopicId &&
            latestFocusTokenRef.current === focusToken &&
            attemptedJumpKeyRef.current === key,
          onStale: () => {
            attemptedJumpKeyRef.current = null;
            setJumpRetryTick((n) => n + 1);
          },
          onHandled: () => onFocusMessageHandled?.(focusMessageSeq),
          getMaxLoadedSeq: () => maxPositiveSeq(messagesRef.current),
          onRetry: onSearchHit
            ? () => { if (activeTopicIdRef.current === activeTopicId) onSearchHit(focusMessageId, focusTargetSeq); }
            : undefined,
        });
        return;
      }
      if (hasMoreMessages && !loadingOlder && failedLegacyTokenRef.current !== focusToken) {
        void onLoadOlder().then((ok) => {
          if (ok === false && latestFocusTokenRef.current === focusToken) {
            failedLegacyTokenRef.current = focusToken;
          }
        });
      }
      return;
    }
    let cancelled = false;
    const raf = window.requestAnimationFrame(() => {
      if (cancelled) return;
      const resolvedFocusId = redirects?.get(focusMessageId) ?? focusMessageId;
      const el = document.getElementById(`msg-${resolvedFocusId}`);
      if (!el) return;
      const parentDetails = el.closest("details");
      if (parentDetails && !parentDetails.open) parentDetails.open = true;
      isPinnedBottomRef.current = false;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      if (timelineRef.current) prevViewportRef.current = snapshot(timelineRef.current);

      if (highlightRef.current.timer !== null) window.clearTimeout(highlightRef.current.timer);
      highlightRef.current.el?.classList.remove("is-jump-highlight");
      el.classList.remove("is-jump-highlight");
      void el.offsetWidth;
      el.classList.add("is-jump-highlight");
      highlightRef.current.el = el;
      highlightRef.current.timer = window.setTimeout(() => {
        el.classList.remove("is-jump-highlight");
        if (highlightRef.current.el === el) highlightRef.current = { el: null, timer: null };
      }, 1800);
      onFocusMessageHandled?.(focusMessageSeq);
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf);
    };
  }, [
    focusMessageId, focusTargetSeq, focusMessageSeq, focusToken, jumpRetryTick, activeTopicId,
    messagesTopicId, initialSyncPending, messages, hasMoreMessages, loadingOlder, onLoadOlder,
    onLoadMessagesToSeq, onSearchHit, redirects, onFocusMessageHandled, timelineRef, prevViewportRef, isPinnedBottomRef,
  ]);
}

export function useMobileTimelineScroll({
  activeTopicId,
  messagesTopicId,
  initialSyncPending,
  messages,
  hasMoreMessages,
  loadingOlder,
  onLoadOlder,
  onLoadMessagesToSeq,
  onSearchHit,
  focusMessageId,
  focusTargetSeq,
  focusMessageSeq,
  redirects,
  onFocusMessageHandled,
}: UseMobileTimelineScrollOptions) {
  const timelineRef = useRef<HTMLElement | null>(null);
  const [inner, timelineInnerRef] = useState<HTMLDivElement | null>(null);
  const prevViewportRef = useRef<Viewport | null>(null);
  const topSentinelRef = useRef<HTMLDivElement | null>(null);
  const scrolledTopicRef = useRef("");
  const lastTailIdRef = useRef("");
  const isPinnedBottomRef = useRef(true);
  const smoothUntilRef = useRef(0);
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);

  const capturePrependAnchor = useCallback(() => {
    const el = timelineRef.current;
    if (el) {
      prependAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
    }
  }, []);

  const clearPrependAnchor = useCallback(() => {
    prependAnchorRef.current = null;
  }, []);

  const pinToBottomNext = useCallback(() => {
    smoothUntilRef.current = 0;
    isPinnedBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
    const el = timelineRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      prevViewportRef.current = snapshot(el);
    }
  }, []);

  const resetScrollForTopic = useCallback(() => {
    prevViewportRef.current = null;
    prependAnchorRef.current = null;
    scrolledTopicRef.current = "";
    lastTailIdRef.current = "";
    smoothUntilRef.current = 0;
    isPinnedBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
  }, []);

  const applyContainerResize = useCallback((el: HTMLElement, observing: boolean) => {
    if (observing && isPinnedBottomRef.current) smoothUntilRef.current = 0;
    const next = timelinePosition(prevViewportRef.current, el, isPinnedBottomRef.current, observing);
    if (!next) {
      prevViewportRef.current = null;
      return;
    }
    if (next.top !== el.scrollTop) el.scrollTop = next.top;
    prevViewportRef.current = snapshot(el);
    isPinnedBottomRef.current = next.pinned;
    setShowJumpToBottom(next.showJump);
    if (next.pinned) setHasUnreadBelow(false);
  }, []);

  const handleUserScrollIntent = useCallback(() => {
    if (smoothUntilRef.current > 0) {
      smoothUntilRef.current = 0;
      isPinnedBottomRef.current = false;
    }
  }, []);

  const handleTimelineScroll = useCallback(() => {
    const el = timelineRef.current;
    if (!el) return;
    const distance = Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
    if (shouldIgnoreSmoothScrollFlight(distance, performance.now(), smoothUntilRef.current)) {
      prevViewportRef.current = snapshot(el);
      return;
    }
    smoothUntilRef.current = 0;
    applyContainerResize(el, false);
  }, [applyContainerResize]);

  const jumpToBottom = useCallback((smooth = true) => {
    const el = timelineRef.current;
    if (!el) return;
    isPinnedBottomRef.current = true;
    smoothUntilRef.current = smooth ? performance.now() + SMOOTH_TO_BOTTOM_MS : 0;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    prevViewportRef.current = snapshot(el);
  }, []);

  useTimelineViewportObservers({
    timelineRef, inner, topSentinelRef, scrolledTopicRef, applyContainerResize,
    activeTopicId, hasMoreMessages, loadingOlder, onLoadOlder,
  });

  useTimelineLayoutScrollSync({
    timelineRef, scrolledTopicRef, lastTailIdRef, prevViewportRef, isPinnedBottomRef, prependAnchorRef,
    activeTopicId, messagesTopicId, messages, focusMessageId, setShowJumpToBottom, setHasUnreadBelow,
  });

  useMobileFocusMessage({
    timelineRef, prevViewportRef, isPinnedBottomRef, activeTopicId, messagesTopicId, initialSyncPending,
    messages, hasMoreMessages, loadingOlder, onLoadOlder, onLoadMessagesToSeq, onSearchHit,
    focusMessageId, focusTargetSeq, focusMessageSeq, redirects, onFocusMessageHandled,
  });

  return {
    timelineRef, timelineInnerRef, topSentinelRef, showJumpToBottom, hasUnreadBelow,
    handleTimelineScroll, handleUserScrollIntent, jumpToBottom, capturePrependAnchor, clearPrependAnchor,
    pinToBottomNext, resetScrollForTopic,
  };
}
