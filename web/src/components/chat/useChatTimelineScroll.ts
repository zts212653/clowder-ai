import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import type { Message } from "../../lib/api";
import {
  HISTORY_WINDOW_INITIAL,
  type SeqLoadResult,
  createInitialWindowAnchor,
  dismissSeqJumpToast,
  findTimelineItemIndex,
  focusWindowRange,
  makeWindowAnchorAtRange,
  maxPositiveSeq,
  resolveJumpWindowRange,
  resolveWindowRange,
  runSeqJumpBackfill,
  type TimelineWindowAnchor,
  type TimelineWindowRange,
} from "../../lib/historyWindow";
import {
  flushTopicScrollSnapshots,
  getTopicScrollSnapshot,
  setTopicScrollSnapshot,
} from "../../lib/scrollMemory";
import {
  ANCHOR_SETTLE_MS,
  BOTTOM_PIN_THRESHOLD,
  JUMP_BTN_THRESHOLD,
  SMOOTH_TO_BOTTOM_MS,
  createInitialScrollMachine,
  hasTailMessageAppended,
  recordProgrammaticScroll,
  resolveResizeAction,
  resolveRestoredScrollOutcome,
  resolveTailAppendAction,
  transitionAnchor,
  transitionFree,
  transitionOnScroll,
  transitionPinBottom,
  transitionUserIntent,
  type TailMessageMarker,
} from "../../lib/timelineScrollState";
import { sortTimelineMessages } from "../../lib/topicStream";
import type { TimelineItem } from "../ChatTimelineRow";
import {
  applyRestoredDomScroll,
  applyTimelineAnchor,
  applyWindowShiftCompensation,
  captureTimelineSnapshot,
  createScrollRuntime,
  distanceFromBottom,
  groupTimelineItems,
  hasHiddenTimelineTail,
  refreshPendingServerShift,
  scrollMessageIntoView,
  snapWindowToTail,
  stepTimelineWindow,
  tryAdjustWindowForTarget,
  writeProgrammaticScrollTop,
  type ScrollRuntime,
} from "./chatTimelineScrollHelpers";

export { groupTimelineItems };

function useScrollActions(rt: ScrollRuntime, topicId: string, topicIdRef: MutableRefObject<string>) {
  const pinToBottomInstant = useCallback(() => {
    const el = rt.timelineRef.current;
    if (!el) return;
    const appliedTop = writeProgrammaticScrollTop(el, el.scrollHeight);
    rt.lastScrollTop = el.scrollTop;
    rt.machine = recordProgrammaticScroll(rt.machine, appliedTop);
  }, [rt]);

  const releaseBottomPin = useCallback(() => {
    rt.machine = transitionFree(rt.machine);
  }, [rt]);

  const pinBottomForSend = useCallback(() => {
    rt.cancelPendingSmoothJump?.();
    rt.cancelPendingSmoothJump = null;
    rt.hasUserScrollIntent = false;
    rt.machine = transitionPinBottom(rt.machine);
    rt.setShowJumpToBottom(false);
    rt.setHasUnreadBelow(false);
    setTopicScrollSnapshot(
      topicIdRef.current,
      { atBottom: true, scrollTop: rt.timelineRef.current?.scrollHeight ?? 0 },
      true,
    );
    if (snapWindowToTail(rt, topicIdRef.current)) return;
    pinToBottomInstant();
  }, [rt, pinToBottomInstant, topicIdRef]);

  const handleJumpToBottom = useCallback(() => {
    const el = rt.timelineRef.current;
    if (!el) return;
    rt.cancelPendingSmoothJump?.();
    rt.cancelPendingSmoothJump = null;
    rt.hasUserScrollIntent = false;
    rt.setShowJumpToBottom(false);
    rt.setHasUnreadBelow(false);
    setTopicScrollSnapshot(topicId, { atBottom: true, scrollTop: el.scrollHeight }, true);
    if (snapWindowToTail(rt, topicId)) {
      rt.machine = transitionPinBottom(rt.machine);
      return;
    }
    rt.machine = transitionPinBottom(rt.machine, {
      smoothUntil: performance.now() + SMOOTH_TO_BOTTOM_MS,
    });
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [rt, topicId]);

  const executeDomJump = useCallback(
    (targetId: string, behavior: ScrollBehavior, block: ScrollLogicalPosition = "center", onDone?: () => void) => {
      window.requestAnimationFrame(() => {
        const el = document.getElementById(`msg-${targetId}`);
        if (!el) return;
        const timelineEl = rt.timelineRef.current;
        const jumpTopicId = topicIdRef.current;
        rt.cancelPendingSmoothJump?.();
        rt.cancelPendingSmoothJump = null;
        rt.pendingPrepend = null;
        rt.lastScrollTop = timelineEl?.scrollTop ?? 0;
        rt.machine = transitionFree(rt.machine);

        const settled = scrollMessageIntoView(
          el,
          timelineEl,
          behavior,
          block,
          (anchorId, anchorOffset) => {
            if (topicIdRef.current !== jumpTopicId) return;
            rt.cancelPendingSmoothJump = null;
            const hasHiddenTail = hasHiddenTimelineTail(rt);
            const atBottom =
              Boolean(timelineEl) &&
              !hasHiddenTail &&
              distanceFromBottom(timelineEl!) <= BOTTOM_PIN_THRESHOLD;
            rt.machine = atBottom
              ? transitionPinBottom(rt.machine)
              : transitionAnchor(rt.machine, {
                  topicId: jumpTopicId,
                  anchorId,
                  anchorOffset,
                  settleUntil: performance.now() + ANCHOR_SETTLE_MS,
                });
            if (timelineEl) {
              setTopicScrollSnapshot(
                jumpTopicId,
                captureTimelineSnapshot(timelineEl, rt.timelineInnerRef.current, hasHiddenTail, atBottom),
                true,
              );
            }
          },
        );
        if (timelineEl) {
          rt.lastScrollTop = timelineEl.scrollTop;
          if (settled.appliedScrollTop !== null) {
            rt.machine = recordProgrammaticScroll(rt.machine, settled.appliedScrollTop);
          }
          if (behavior === "auto") {
            rt.setShowJumpToBottom(hasHiddenTimelineTail(rt) || distanceFromBottom(timelineEl) > JUMP_BTN_THRESHOLD);
          }
          rt.cancelPendingSmoothJump = settled.cancelSmooth;
        }

        rt.setHighlightedMsgId(null);
        window.requestAnimationFrame(() => rt.setHighlightedMsgId(targetId));
        if (rt.highlightTimer !== null) window.clearTimeout(rt.highlightTimer);
        rt.highlightTimer = window.setTimeout(() => {
          rt.setHighlightedMsgId((curr) => (curr === targetId ? null : curr));
        }, 1800);
        onDone?.();
      });
    },
    [rt, topicIdRef],
  );

  const handleJumpToMessage = useCallback(
    (targetId: string, behavior: ScrollBehavior = "smooth", block: ScrollLogicalPosition = "center", onDone?: () => void) => {
      const status = tryAdjustWindowForTarget(rt, topicIdRef.current, targetId);
      if (status === "missing") {
        if (rt.hasMoreOnServer && rt.onBackfillToAnchor) {
          rt.pendingJump = {
            topicId: topicIdRef.current,
            targetId,
            behavior,
            block,
            seenLoading: rt.loadingOlderMessages,
          };
          void rt.onBackfillToAnchor(targetId);
        }
        return;
      }
      if (status === "adjusted") {
        rt.pendingJump = { topicId: topicIdRef.current, targetId, behavior, block };
        return;
      }
      executeDomJump(targetId, behavior, block, onDone);
    },
    [rt, executeDomJump, topicIdRef],
  );

  const handleLoadEarlier = useCallback(() => stepTimelineWindow(rt, topicIdRef.current, "earlier"), [rt, topicIdRef]);
  const handleLoadNewer = useCallback(() => stepTimelineWindow(rt, topicIdRef.current, "newer"), [rt, topicIdRef]);

  const handleUserScrollIntent = useCallback(() => {
    rt.hasUserScrollIntent = true;
    rt.restoredAuthoritative = true;
    rt.pendingJump = null;
    const hadSmoothAnimation =
      (rt.machine.state.mode === "pinned-bottom" && rt.machine.state.smoothUntil !== undefined) ||
      rt.cancelPendingSmoothJump !== null;
    rt.cancelPendingSmoothJump?.();
    rt.cancelPendingSmoothJump = null;
    rt.machine = transitionUserIntent(rt.machine);
    if (hadSmoothAnimation) {
      const el = rt.timelineRef.current;
      if (el) {
        el.scrollTo({ top: el.scrollTop, behavior: "instant" });
        rt.lastScrollTop = el.scrollTop;
      }
    }
  }, [rt]);

  const handleTimelineScroll = useCallback(() => {
    const el = rt.timelineRef.current;
    if (!el || el.clientHeight <= 0 || rt.restoredTopicId !== topicId) return;
    const prevScrollTop = rt.lastScrollTop ?? undefined;
    const hasHiddenTail = hasHiddenTimelineTail(rt);
    const dist = hasHiddenTail ? Number.POSITIVE_INFINITY : distanceFromBottom(el);
    rt.lastScrollTop = el.scrollTop;
    const outcome = transitionOnScroll(rt.machine, {
      scrollTop: el.scrollTop,
      distanceFromBottom: dist,
      now: performance.now(),
      prevScrollTop,
      hasUserIntent: rt.hasUserScrollIntent,
    });
    rt.machine = outcome.machine;
    if (outcome.ignored) return;
    refreshPendingServerShift(rt, el);
    rt.setShowJumpToBottom(hasHiddenTail || outcome.showJumpToBottom);
    if (outcome.clearUnreadBelow) rt.setHasUnreadBelow(false);
    if (outcome.shouldPersistSnapshot) {
      setTopicScrollSnapshot(topicId, captureTimelineSnapshot(el, rt.timelineInnerRef.current, hasHiddenTail), false);
      if (rt.persistScrollTimer === null) {
        rt.persistScrollTimer = window.setTimeout(() => {
          rt.persistScrollTimer = null;
          flushTopicScrollSnapshots();
        }, 150);
      }
    }
  }, [rt, topicId]);

  return {
    pinToBottomInstant, releaseBottomPin, pinBottomForSend, handleJumpToBottom,
    executeDomJump, handleJumpToMessage, handleLoadEarlier, handleLoadNewer, handleUserScrollIntent, handleTimelineScroll,
  };
}

type ScrollActions = ReturnType<typeof useScrollActions>;

/** Resolved per-render inputs shared by the scroll sub-hooks. */
interface TimelineScrollView {
  topicId: string;
  topicIdRef: MutableRefObject<string>;
  messagesLoaded: boolean;
  messagesAuthoritative: boolean;
  messagesSyncEpoch: number;
  hasMoreOnServer: boolean;
  loadingOlderMessages: boolean;
  orderedMessages: Message[];
  timelineItems: TimelineItem[];
  redirects: Map<string, string>;
  visibleRange: TimelineWindowRange;
  onSearchHit: (id: string, seq: number) => void;
  focusTargetSeq?: number;
  onLoadMessagesToSeq?: SeqLoader;
  focusMessageId?: string | null;
  focusMessageSeq: number;
  onFocusMessageHandled?: (seq?: number) => void;
}

function useScrollObserversAndWindow(rt: ScrollRuntime, actions: ScrollActions, view: TimelineScrollView) {
  const { topicId, messagesLoaded, visibleRange, hasMoreOnServer, loadingOlderMessages } = view;
  const timelineLength = view.timelineItems.length;
  const hiddenCount = visibleRange.startIndex;
  const hiddenTailCount = timelineLength - visibleRange.endIndex;

  useLayoutEffect(() => {
    if (!messagesLoaded || timelineLength === 0) return;
    rt.setWindowAnchor((curr) => {
      if (curr.topicId === topicId && curr.startId !== null && !curr.revealOlderStep) {
        return curr;
      }
      if (curr.topicId === topicId && curr.revealOlderStep) {
        const prevIdx = curr.startId ? findTimelineItemIndex(rt.timelineItems, curr.startId) : -1;
        if (prevIdx <= 0) return curr;
      }
      const range = resolveWindowRange(curr, topicId, rt.timelineItems);
      return makeWindowAnchorAtRange(topicId, rt.timelineItems, range.startIndex, range.endIndex);
    });
  }, [rt, topicId, messagesLoaded, timelineLength]);

  useLayoutEffect(() => {
    if (rt.pendingTailSnap !== topicId || hiddenTailCount > 0) return;
    rt.pendingTailSnap = null;
    actions.pinToBottomInstant();
    const el = rt.timelineRef.current;
    if (el) setTopicScrollSnapshot(topicId, { atBottom: true, scrollTop: el.scrollHeight }, true);
  }, [rt, topicId, hiddenTailCount, visibleRange.startIndex, visibleRange.endIndex, actions.pinToBottomInstant]);

  useLayoutEffect(() => {
    const prepend = rt.pendingPrepend;
    if (!prepend || prepend.topicId !== topicId) return;
    if (prepend.source === "server" && loadingOlderMessages) return;
    rt.pendingPrepend = null;
    const el = rt.timelineRef.current;
    if (!el) return;
    if (rt.machine.state.mode === "pinned-bottom") {
      actions.pinToBottomInstant();
      return;
    }
    const appliedTop = applyWindowShiftCompensation(el, rt.timelineInnerRef.current, prepend);
    rt.lastScrollTop = el.scrollTop;
    rt.machine = recordProgrammaticScroll(rt.machine, appliedTop);
  }, [rt, topicId, visibleRange.startIndex, visibleRange.endIndex, loadingOlderMessages, actions.pinToBottomInstant]);

  useEffect(() => {
    const pending = rt.pendingJump;
    if (!pending || pending.topicId !== topicId) return;
    if (loadingOlderMessages) pending.seenLoading = true;
    if (!document.getElementById(`msg-${pending.targetId}`)) {
      const status = tryAdjustWindowForTarget(rt, topicId, pending.targetId);
      if (status === "adjusted") return;
      if (status === "ready" || (!loadingOlderMessages && (!hasMoreOnServer || pending.seenLoading))) {
        rt.pendingJump = null;
      }
      return;
    }
    rt.pendingJump = null;
    actions.executeDomJump(pending.targetId, pending.behavior, pending.block);
  }, [
    rt, topicId, timelineLength, visibleRange.startIndex, visibleRange.endIndex,
    hasMoreOnServer, loadingOlderMessages, actions.executeDomJump,
  ]);

  useEffect(() => {
    const root = rt.timelineRef.current;
    const topGate = hiddenCount > 0 || hasMoreOnServer ? rt.historyGateRef.current : null;
    const botGate = hiddenTailCount > 0 ? rt.tailGateRef.current : null;
    if (!root || (!topGate && !botGate) || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (rt.restoredTopicId !== topicId || rt.pendingJump || rt.focusPending) return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          if (entry.target === topGate) actions.handleLoadEarlier();
          else if (entry.target === botGate) actions.handleLoadNewer();
        }
      },
      { root, rootMargin: "240px 0px 240px 0px" },
    );
    if (topGate) io.observe(topGate);
    if (botGate) io.observe(botGate);
    return () => io.disconnect();
  }, [rt, topicId, hiddenCount, hiddenTailCount, hasMoreOnServer, actions.handleLoadEarlier, actions.handleLoadNewer]);

  useLayoutEffect(() => {
    return () => {
      if (rt.persistScrollTimer !== null) {
        window.clearTimeout(rt.persistScrollTimer);
        rt.persistScrollTimer = null;
      }
      flushTopicScrollSnapshots();
      rt.cancelPendingSmoothJump?.();
      rt.cancelPendingSmoothJump = null;
      rt.restoredTopicId = null;
      rt.restoredAuthoritative = false;
      rt.attemptedBackfillKey = null;
      rt.backfillExhaustedKey = null;
      rt.lastScrollTop = null;
      rt.hasUserScrollIntent = false;
      rt.pendingPrepend = null;
      rt.pendingTailSnap = null;
      rt.pendingJump = null;
      rt.machine = createInitialScrollMachine();
    };
  }, [rt, topicId]);

  useEffect(() => {
    const persist = () => {
      const el = rt.timelineRef.current;
      if (!el || rt.restoredTopicId !== topicId) return;
      const pinnedBottom = rt.machine.state.mode === "pinned-bottom";
      if (!pinnedBottom && el.clientHeight <= 0) return;
      setTopicScrollSnapshot(
        topicId,
        captureTimelineSnapshot(el, rt.timelineInnerRef.current, hasHiddenTimelineTail(rt), pinnedBottom),
        true,
      );
    };
    const onVis = () => { if (document.visibilityState === "hidden") persist(); };
    window.addEventListener("pagehide", persist);
    window.addEventListener("beforeunload", persist);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("pagehide", persist);
      window.removeEventListener("beforeunload", persist);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [rt, topicId]);

  useEffect(() => {
    const inner = rt.timelineInnerRef.current;
    const scroller = rt.timelineRef.current;
    if ((!inner && !scroller) || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const el = rt.timelineRef.current;
      if (!el || el.clientHeight <= 0 || rt.restoredTopicId !== topicId) return;
      const resolved = resolveResizeAction(rt.machine, topicId, performance.now());
      rt.machine = resolved.machine;
      if (resolved.action.kind === "pin-bottom") {
        actions.pinToBottomInstant();
      } else if (resolved.action.kind === "reapply-anchor") {
        const applied = applyTimelineAnchor(el, rt.timelineInnerRef.current, resolved.action.anchorId, resolved.action.anchorOffset);
        rt.lastScrollTop = el.scrollTop;
        rt.machine = recordProgrammaticScroll(rt.machine, applied.appliedScrollTop);
      }
    });
    if (scroller) ro.observe(scroller);
    if (inner) ro.observe(inner);
    return () => ro.disconnect();
  }, [rt, topicId, actions.pinToBottomInstant]);
}

export type SeqLoader = (seq: number) => Promise<SeqLoadResult>;

function useScrollRestoreAndFollow(rt: ScrollRuntime, actions: ScrollActions, view: TimelineScrollView) {
  const {
    topicId, topicIdRef, messagesLoaded, messagesAuthoritative, messagesSyncEpoch, hasMoreOnServer, loadingOlderMessages,
    orderedMessages, timelineItems, redirects, visibleRange,
    onSearchHit, focusTargetSeq, onLoadMessagesToSeq, focusMessageId, focusMessageSeq, onFocusMessageHandled,
  } = view;
  const lastMsg = orderedMessages[orderedMessages.length - 1];
  const [backfillExhaustedKey, setBackfillExhaustedKey] = useState<string | null>(null);
  const [jumpRetryTick, setJumpRetryTick] = useState(0);
  const orderedMessagesRef = useRef(orderedMessages);
  orderedMessagesRef.current = orderedMessages;
  const latestFocusTokenRef = useRef("");
  const anchorKeyPrefix = `${topicId}:${messagesSyncEpoch}:${focusMessageSeq}:`;
  const focusToken = focusMessageId ? `${topicId}:${focusMessageSeq}:${focusMessageId}` : "";
  if (focusToken && focusToken !== latestFocusTokenRef.current) {
    latestFocusTokenRef.current = focusToken;
    dismissSeqJumpToast();
  }
  useEffect(() => () => {
    latestFocusTokenRef.current = "";
    dismissSeqJumpToast();
  }, [topicId]);

  useEffect(() => {
    if (!messagesLoaded || !messagesAuthoritative) return;
    if (!focusMessageId && rt.restoredTopicId === topicId && rt.restoredAuthoritative) return;
    if (focusTargetSeq || loadingOlderMessages || !hasMoreOnServer || !rt.onBackfillToAnchor) return;
    const saved = getTopicScrollSnapshot(topicId);
    const neededAnchorId = focusMessageId ?? (saved && !saved.atBottom ? saved.anchorId : undefined);
    if (!neededAnchorId || findTimelineItemIndex(timelineItems, neededAnchorId) >= 0) return;
    const key = anchorKeyPrefix + neededAnchorId;
    if (rt.attemptedBackfillKey === key || rt.backfillExhaustedKey === key) return;
    rt.attemptedBackfillKey = key;
    void rt.onBackfillToAnchor(neededAnchorId).then((outcome) => {
      if (topicIdRef.current !== topicId || outcome !== "exhausted") return;
      rt.backfillExhaustedKey = key;
      setBackfillExhaustedKey(key);
    });
  }, [
    rt, topicId, topicIdRef, messagesLoaded, messagesAuthoritative, messagesSyncEpoch,
    focusMessageId, anchorKeyPrefix, timelineItems, hasMoreOnServer, focusTargetSeq, loadingOlderMessages,
  ]);

  useLayoutEffect(() => {
    if (!messagesLoaded) return;
    const el = rt.timelineRef.current;
    if (!el) return;
    const saved = getTopicScrollSnapshot(topicId);
    const neededAnchorId = focusMessageId ?? (saved && !saved.atBottom ? saved.anchorId : undefined);
    if (rt.restoredTopicId === topicId) {
      if (!messagesAuthoritative || rt.restoredAuthoritative) return;
      // Cache-only positioning must re-verify once authoritative snapshot lands: if replacement
      // evicted the saved anchor, unlock restoration so bounded backfill can recover it.
      if (neededAnchorId && findTimelineItemIndex(timelineItems, neededAnchorId) < 0 && hasMoreOnServer) {
        rt.restoredTopicId = null;
      } else {
        rt.restoredAuthoritative = true;
        return;
      }
    }
    if (neededAnchorId) {
      const idx = findTimelineItemIndex(timelineItems, neededAnchorId);
      if (idx < 0) {
        const key = anchorKeyPrefix + neededAnchorId;
        const waitingForAnchor =
          !messagesAuthoritative ||
          (hasMoreOnServer && Boolean(rt.onBackfillToAnchor) && rt.backfillExhaustedKey !== key);
        if (waitingForAnchor) return;
      } else {
        const nextRange = resolveJumpWindowRange(visibleRange, idx, timelineItems.length);
        if (nextRange !== null) {
          rt.setWindowAnchor(makeWindowAnchorAtRange(topicId, timelineItems, nextRange.startIndex, nextRange.endIndex));
          return;
        }
      }
    } else if (visibleRange.endIndex < timelineItems.length) {
      const tailStart = Math.max(0, timelineItems.length - HISTORY_WINDOW_INITIAL);
      rt.setWindowAnchor(makeWindowAnchorAtRange(topicId, timelineItems, tailStart));
      return;
    }
    rt.restoredTopicId = topicId;
    rt.restoredAuthoritative = messagesAuthoritative;
    rt.hasUserScrollIntent = false;
    rt.prevTail = {
      topicId,
      id: lastMsg?.id ?? null,
      seq: lastMsg?.seq ?? 0,
      count: orderedMessages.length,
    };
    if (focusMessageId) {
      rt.machine = transitionFree(rt.machine);
      return;
    }
    const { anchored, appliedScrollTop } = applyRestoredDomScroll(el, rt.timelineInnerRef.current, saved);
    const dist = visibleRange.endIndex < timelineItems.length ? Number.POSITIVE_INFINITY : distanceFromBottom(el);
    rt.lastScrollTop = el.scrollTop;
    const restored = resolveRestoredScrollOutcome({
      topicId, saved, anchored, appliedScrollTop, distanceFromBottom: dist, now: performance.now(),
    });
    rt.machine = restored.machine;
    if (restored.machine.state.mode === "pinned-bottom" && saved && !saved.atBottom) {
      setTopicScrollSnapshot(
        topicId,
        { atBottom: true, scrollTop: Math.max(0, Math.round(el.scrollHeight)) },
        true,
      );
    }
    rt.setShowJumpToBottom(restored.showJumpToBottom);
    rt.setHasUnreadBelow(false);
  }, [
    rt, topicId, messagesLoaded, messagesAuthoritative, messagesSyncEpoch, hasMoreOnServer, backfillExhaustedKey,
    focusMessageId, anchorKeyPrefix, orderedMessages.length, lastMsg?.id, lastMsg?.seq, timelineItems, visibleRange.startIndex, visibleRange.endIndex,
  ]);

  useEffect(() => {
    if (!focusMessageId || !messagesLoaded) return;
    if (focusTargetSeq && findTimelineItemIndex(timelineItems, redirects.get(focusMessageId) ?? focusMessageId) < 0) {
      if (!messagesAuthoritative || loadingOlderMessages) return;
      const key = `search:${topicId}:${focusMessageSeq}`;
      if (rt.attemptedBackfillKey === key) return;
      rt.attemptedBackfillKey = key;
      rt.pendingJump = null;
      runSeqJumpBackfill({
        targetSeq: focusTargetSeq,
        hasSeqLoaded: orderedMessages.some((m) => m.seq === focusTargetSeq),
        loadToSeq: onLoadMessagesToSeq,
        isCurrent: () =>
          topicIdRef.current === topicId &&
          latestFocusTokenRef.current === focusToken &&
          rt.attemptedBackfillKey === key,
        onStale: () => {
          rt.attemptedBackfillKey = null;
          setJumpRetryTick((n) => n + 1);
        },
        onHandled: () => onFocusMessageHandled?.(focusMessageSeq),
        getMaxLoadedSeq: () => maxPositiveSeq(orderedMessagesRef.current),
        onRetry: () => { if (topicIdRef.current === topicId) onSearchHit(focusMessageId, focusTargetSeq); },
      });
      return;
    }
    if (!focusTargetSeq && !orderedMessages.some((m) => m.id === focusMessageId)) {
      if (messagesAuthoritative && (!hasMoreOnServer || backfillExhaustedKey === anchorKeyPrefix + focusMessageId)) {
        onFocusMessageHandled?.(focusMessageSeq);
      }
      return;
    }
    const { target, nextRange } = focusWindowRange(timelineItems, visibleRange, focusMessageId, redirects);
    if (nextRange !== null) {
      rt.pendingPrepend = null;
      rt.setWindowAnchor(makeWindowAnchorAtRange(topicId, timelineItems, nextRange.startIndex, nextRange.endIndex));
      return;
    }
    let cancelled = false;
    const raf = window.requestAnimationFrame(() => {
      if (!cancelled) {
        actions.handleJumpToMessage(target, "auto", "center", () => {
          if (!cancelled) onFocusMessageHandled?.(focusMessageSeq);
        });
      }
    });
    return () => { cancelled = true; window.cancelAnimationFrame(raf); };
  }, [rt, topicIdRef, onSearchHit, hasMoreOnServer, backfillExhaustedKey, anchorKeyPrefix, focusMessageId, focusMessageSeq, focusTargetSeq, focusToken, jumpRetryTick, onLoadMessagesToSeq, messagesAuthoritative, loadingOlderMessages, messagesLoaded, orderedMessages, redirects, actions.handleJumpToMessage, onFocusMessageHandled, timelineItems, visibleRange.startIndex, visibleRange.endIndex, topicId]);

  useLayoutEffect(() => {
    const nextTail: TailMessageMarker = {
      topicId,
      id: lastMsg?.id ?? null,
      seq: lastMsg?.seq ?? 0,
      count: orderedMessages.length,
    };
    if (!messagesLoaded || rt.restoredTopicId !== topicId) {
      rt.prevTail = nextTail;
      return;
    }
    if (hasTailMessageAppended(rt.prevTail, nextTail)) {
      const action = resolveTailAppendAction(rt.machine, lastMsg?.channel);
      if (action === "pin-bottom") actions.pinToBottomInstant();
      else if (action === "mark-unread") rt.setHasUnreadBelow(true);
    }
    rt.prevTail = nextTail;
  }, [rt, orderedMessages.length, lastMsg?.id, lastMsg?.seq, lastMsg?.channel, topicId, messagesLoaded, actions.pinToBottomInstant]);
}

export function useChatTimelineScroll({
  topicId,
  topicExternalKey,
  topicIdRef,
  messages,
  messagesLoaded,
  messagesAuthoritative = messagesLoaded,
  messagesSyncEpoch = 0,
  hasMoreOnServer = false,
  loadingOlderMessages = false,
  onLoadOlderMessages,
  onBackfillToAnchor,
  focusMessageId,
  focusMessageSeq = 0, onSearchHit, focusTargetSeq, onLoadMessagesToSeq,
  onFocusMessageHandled,
}: {
  topicId: string;
  topicExternalKey?: string;
  topicIdRef: MutableRefObject<string>;
  messages: Message[];
  messagesLoaded: boolean;
  messagesAuthoritative?: boolean;
  messagesSyncEpoch?: number;
  hasMoreOnServer?: boolean;
  loadingOlderMessages?: boolean;
  onLoadOlderMessages?: () => void;
  onBackfillToAnchor?: (anchorId: string) => Promise<"found" | "exhausted" | "stale">;
  focusMessageId?: string | null;
  onSearchHit: (id: string, seq: number) => void;
  focusTargetSeq?: number;
  onLoadMessagesToSeq?: SeqLoader;
  focusMessageSeq?: number;
  onFocusMessageHandled?: (seq?: number) => void;
}) {
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const [windowAnchor, setWindowAnchor] = useState<TimelineWindowAnchor>(() =>
    createInitialWindowAnchor(topicId),
  );

  const orderedMessages = useMemo(() => sortTimelineMessages(messages), [messages]);
  const prevWorkRefsByMsgRef = useRef<Map<string, NonNullable<Extract<TimelineItem, { kind: "message" }>["workRefs"]>>>(new Map());
  const { items: timelineItems, redirects } = useMemo(() => {
    const grouped = groupTimelineItems(orderedMessages, topicExternalKey);
    const prevByMsg = prevWorkRefsByMsgRef.current;
    const nextByMsg = new Map<string, NonNullable<Extract<TimelineItem, { kind: "message" }>["workRefs"]>>();
    for (const it of grouped.items) {
      if (it.kind !== "message" || !it.workRefs) continue;
      const prev = prevByMsg.get(it.message.id);
      const same =
        prev &&
        prev.length === it.workRefs.length &&
        prev.every(
          (w, i) =>
            w.workId === it.workRefs![i].workId &&
            w.version === it.workRefs![i].version &&
            w.slug === it.workRefs![i].slug &&
            w.title === it.workRefs![i].title,
        );
      const stable = same ? prev : it.workRefs;
      it.workRefs = stable;
      nextByMsg.set(it.message.id, stable);
    }
    prevWorkRefsByMsgRef.current = nextByMsg;
    return grouped;
  }, [orderedMessages, topicExternalKey]);
  const visibleRange = resolveWindowRange(windowAnchor, topicId, timelineItems);
  const hasHiddenTail = visibleRange.endIndex < timelineItems.length;
  const visibleItems = useMemo(
    () =>
      visibleRange.startIndex > 0 || visibleRange.endIndex < timelineItems.length
        ? timelineItems.slice(visibleRange.startIndex, visibleRange.endIndex)
        : timelineItems,
    [timelineItems, visibleRange.startIndex, visibleRange.endIndex],
  );

  const rtRef = useRef<ScrollRuntime | null>(null);
  if (rtRef.current === null) {
    rtRef.current = createScrollRuntime({
      topicId,
      lastMsg: orderedMessages[orderedMessages.length - 1],
      orderedCount: orderedMessages.length,
      timelineItems,
      visibleRange,
      hasMoreOnServer,
      loadingOlderMessages,
      focusPending: Boolean(focusMessageId),
      onLoadOlderMessages,
      onBackfillToAnchor,
      setHighlightedMsgId,
      setShowJumpToBottom,
      setHasUnreadBelow,
      setWindowAnchor,
    });
  }
  const rt = rtRef.current;
  rt.timelineItems = timelineItems;
  rt.visibleRange = visibleRange;
  rt.focusPending = Boolean(focusMessageId);
  rt.hasMoreOnServer = hasMoreOnServer;
  rt.loadingOlderMessages = loadingOlderMessages;
  rt.onLoadOlderMessages = onLoadOlderMessages;
  rt.onBackfillToAnchor = onBackfillToAnchor;

  useEffect(() => () => {
    if (rt.highlightTimer !== null) window.clearTimeout(rt.highlightTimer);
    if (rt.persistScrollTimer !== null) window.clearTimeout(rt.persistScrollTimer);
  }, [rt]);

  useLayoutEffect(() => { setShowJumpToBottom(false); setHasUnreadBelow(false); }, [topicId]);

  const actions = useScrollActions(rt, topicId, topicIdRef);
  const view: TimelineScrollView = {
    topicId, topicIdRef, messagesLoaded, messagesAuthoritative, messagesSyncEpoch, hasMoreOnServer, loadingOlderMessages,
    orderedMessages, timelineItems, redirects, visibleRange,
    onSearchHit, focusTargetSeq, onLoadMessagesToSeq, focusMessageId, focusMessageSeq, onFocusMessageHandled,
  };
  useScrollObserversAndWindow(rt, actions, view);
  useScrollRestoreAndFollow(rt, actions, view);

  return {
    timelineRef: rt.timelineRef, timelineInnerRef: rt.timelineInnerRef, historyGateRef: rt.historyGateRef, tailGateRef: rt.tailGateRef,
    orderedMessages, timelineItems, redirects, visibleItems, visibleRange,
    highlightedMsgId, showJumpToBottom: showJumpToBottom || hasHiddenTail, hasUnreadBelow,
    releaseBottomPin: actions.releaseBottomPin, pinBottomForSend: actions.pinBottomForSend,
    handleJumpToMessage: actions.handleJumpToMessage, handleLoadEarlier: actions.handleLoadEarlier, handleLoadNewer: actions.handleLoadNewer,
    handleJumpToBottom: actions.handleJumpToBottom, handleUserScrollIntent: actions.handleUserScrollIntent,
    handleTimelineScroll: actions.handleTimelineScroll,
  };
}
