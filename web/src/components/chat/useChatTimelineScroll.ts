import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { tr } from "../../lib/i18n";
import { toast } from "../../lib/toast";
import type { Message } from "../../lib/api";
import {
  HISTORY_WINDOW_STEP,
  type SeqLoadResult,
  createInitialWindowAnchor,
  expandStartIndexForTarget,
  findTimelineItemIndex,
  focusWindowStartIndex,
  makeWindowAnchorAtIndex,
  resolveWindowStartIndex,
  type TimelineWindowAnchor,
} from "../../lib/historyWindow";
import {
  flushTopicScrollSnapshots,
  getTopicScrollSnapshot,
  setTopicScrollSnapshot,
} from "../../lib/scrollMemory";
import {
  ANCHOR_SETTLE_MS,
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
  type TimelineScrollMachine,
} from "../../lib/timelineScrollState";
import { sortTimelineMessages } from "../../lib/topicStream";
import type { TimelineItem } from "../ChatTimelineRow";
import {
  applyRestoredDomScroll,
  applyTimelineAnchor,
  captureTimelineSnapshot,
  distanceFromBottom,
  groupTimelineItems,
  measureAnchorOffset,
  watchSmoothJumpSettlement,
  writeProgrammaticScrollTop,
} from "./chatTimelineScrollHelpers";

export { groupTimelineItems };

interface ScrollRuntime {
  timelineRef: MutableRefObject<HTMLDivElement | null>;
  timelineInnerRef: MutableRefObject<HTMLDivElement | null>;
  historyGateRef: MutableRefObject<HTMLDivElement | null>;
  machine: TimelineScrollMachine;
  lastScrollTop: number | null;
  restoredTopicId: string | null;
  restoredAuthoritative: boolean;
  pendingPrepend: {
    topicId: string;
    prevScrollHeight: number;
    prevScrollTop: number;
    source: "window" | "server";
  } | null;
  wasLoadingOlder: boolean;
  cancelPendingSmoothJump: (() => void) | null;
  pendingJump: {
    topicId: string;
    targetId: string;
    behavior: ScrollBehavior;
    block: ScrollLogicalPosition;
  } | null;
  highlightTimer: number | null;
  persistScrollTimer: number | null;
  prevTail: TailMessageMarker;
  timelineItems: TimelineItem[];
  visibleStartIndex: number;
  hasMoreOnServer: boolean;
  loadingOlderMessages: boolean;
  attemptedBackfillKey: string | null;
  backfillExhaustedKey: string | null;
  onLoadOlderMessages?: () => void;
  onEnsureAllMessagesLoaded?: () => void;
  onBackfillToAnchor?: (anchorId: string) => Promise<"found" | "exhausted" | "stale">;
  setHighlightedMsgId: Dispatch<SetStateAction<string | null>>;
  setShowJumpToBottom: Dispatch<SetStateAction<boolean>>;
  setHasUnreadBelow: Dispatch<SetStateAction<boolean>>;
  setWindowAnchor: Dispatch<SetStateAction<TimelineWindowAnchor>>;
}

function beginHistoryPrepend(
  rt: ScrollRuntime,
  el: HTMLElement,
  topicId: string,
  source: "window" | "server",
  nextStartIndex: number,
  revealOlderStep?: number,
) {
  rt.pendingPrepend = { topicId, prevScrollHeight: el.scrollHeight, prevScrollTop: el.scrollTop, source };
  rt.setWindowAnchor(makeWindowAnchorAtIndex(topicId, rt.timelineItems, nextStartIndex, revealOlderStep));
}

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
    rt.machine = transitionPinBottom(rt.machine);
    rt.setShowJumpToBottom(false);
    rt.setHasUnreadBelow(false);
    pinToBottomInstant();
    setTopicScrollSnapshot(
      topicIdRef.current,
      { atBottom: true, scrollTop: rt.timelineRef.current?.scrollHeight ?? 0 },
      true,
    );
  }, [rt, pinToBottomInstant, topicIdRef]);

  const handleJumpToBottom = useCallback(() => {
    const el = rt.timelineRef.current;
    if (!el) return;
    rt.cancelPendingSmoothJump?.();
    rt.cancelPendingSmoothJump = null;
    rt.machine = transitionPinBottom(rt.machine, {
      smoothUntil: performance.now() + SMOOTH_TO_BOTTOM_MS,
    });
    rt.setShowJumpToBottom(false);
    rt.setHasUnreadBelow(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setTopicScrollSnapshot(topicId, { atBottom: true, scrollTop: el.scrollHeight }, true);
  }, [rt, topicId]);

  const executeDomJump = useCallback(
    (targetId: string, behavior: ScrollBehavior, block: ScrollLogicalPosition = "center", onDone?: () => void) => {
      window.requestAnimationFrame(() => {
        const el = document.getElementById(`msg-${targetId}`);
        if (!el) return;
        const parentDetails = el.closest("details");
        if (parentDetails && !parentDetails.open) parentDetails.open = true;
        const timelineEl = rt.timelineRef.current;
        const beforeTop = timelineEl?.scrollTop ?? 0;
        const jumpTopicId = topicIdRef.current;
        rt.cancelPendingSmoothJump?.();
        rt.cancelPendingSmoothJump = null;
        rt.lastScrollTop = beforeTop;
        rt.machine = transitionFree(rt.machine);
        el.scrollIntoView({ behavior, block });

        const establishAnchor = () => {
          if (!timelineEl || !el.isConnected || topicIdRef.current !== jumpTopicId) return;
          const anchorEl = el.closest<HTMLElement>("[data-scroll-anchor]") ?? el;
          const anchorId = anchorEl.dataset.scrollAnchor;
          if (!anchorId) return;
          const anchorOffset = measureAnchorOffset(timelineEl, rt.timelineInnerRef.current, anchorEl);
          rt.machine = transitionAnchor(rt.machine, {
            topicId: jumpTopicId,
            anchorId,
            anchorOffset,
            settleUntil: performance.now() + ANCHOR_SETTLE_MS,
          });
        };

        if (behavior === "auto" && timelineEl) {
          const afterTop = timelineEl.scrollTop;
          rt.lastScrollTop = afterTop;
          if (Math.abs(afterTop - beforeTop) >= 0.5) {
            rt.machine = recordProgrammaticScroll(rt.machine, afterTop);
          }
          establishAnchor();
        } else if (timelineEl) {
          const cancel = watchSmoothJumpSettlement(timelineEl, () => {
            if (rt.cancelPendingSmoothJump === cancel) rt.cancelPendingSmoothJump = null;
            establishAnchor();
          });
          rt.cancelPendingSmoothJump = cancel;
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
      const idx = findTimelineItemIndex(rt.timelineItems, targetId);
      if (idx < 0) {
        if (rt.hasMoreOnServer && rt.onEnsureAllMessagesLoaded) {
          rt.pendingJump = { topicId: topicIdRef.current, targetId, behavior, block };
          rt.onEnsureAllMessagesLoaded();
        }
        return;
      }
      const nextStart = expandStartIndexForTarget(rt.visibleStartIndex, idx);
      if (nextStart !== null) {
        rt.pendingJump = { topicId: topicIdRef.current, targetId, behavior, block };
        rt.setWindowAnchor(makeWindowAnchorAtIndex(topicIdRef.current, rt.timelineItems, nextStart));
        return;
      }
      executeDomJump(targetId, behavior, block, onDone);
    },
    [rt, executeDomJump, topicIdRef],
  );

  const handleLoadEarlier = useCallback(() => {
    const el = rt.timelineRef.current;
    if (!el || rt.pendingPrepend) return;
    if (rt.visibleStartIndex > 0) {
      beginHistoryPrepend(rt, el, topicIdRef.current, "window", Math.max(0, rt.visibleStartIndex - HISTORY_WINDOW_STEP));
      return;
    }
    if (rt.hasMoreOnServer && !rt.loadingOlderMessages && rt.onLoadOlderMessages) {
      beginHistoryPrepend(rt, el, topicIdRef.current, "server", 0, HISTORY_WINDOW_STEP);
      rt.onLoadOlderMessages();
    }
  }, [rt, topicIdRef]);

  const handleUserScrollIntent = useCallback(() => {
    rt.restoredAuthoritative = true;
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
    if (!el || rt.restoredTopicId !== topicId) return;
    const prevScrollTop = rt.lastScrollTop ?? undefined;
    const dist = distanceFromBottom(el);
    rt.lastScrollTop = el.scrollTop;
    const outcome = transitionOnScroll(rt.machine, {
      scrollTop: el.scrollTop,
      distanceFromBottom: dist,
      now: performance.now(),
      prevScrollTop,
    });
    rt.machine = outcome.machine;
    if (outcome.ignored) return;
    rt.setShowJumpToBottom(outcome.showJumpToBottom);
    if (outcome.clearUnreadBelow) rt.setHasUnreadBelow(false);
    if (outcome.shouldPersistSnapshot) {
      setTopicScrollSnapshot(topicId, captureTimelineSnapshot(el, rt.timelineInnerRef.current), false);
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
    executeDomJump, handleJumpToMessage, handleLoadEarlier, handleUserScrollIntent, handleTimelineScroll,
  };
}

function useScrollObserversAndWindow(
  rt: ScrollRuntime,
  topicId: string,
  messagesLoaded: boolean,
  timelineLength: number,
  visibleLength: number,
  hiddenCount: number,
  hasMoreOnServer: boolean,
  loadingOlderMessages: boolean,
  actions: ReturnType<typeof useScrollActions>,
) {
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
      const startIdx = resolveWindowStartIndex(curr, topicId, rt.timelineItems);
      return makeWindowAnchorAtIndex(topicId, rt.timelineItems, startIdx);
    });
  }, [rt, topicId, messagesLoaded, timelineLength]);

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
    const delta = el.scrollHeight - prepend.prevScrollHeight;
    if (delta > 0) {
      const appliedTop = writeProgrammaticScrollTop(el, prepend.prevScrollTop + delta);
      rt.lastScrollTop = el.scrollTop;
      rt.machine = recordProgrammaticScroll(rt.machine, appliedTop);
    }
  }, [rt, topicId, visibleLength, loadingOlderMessages, actions.pinToBottomInstant]);

  useEffect(() => {
    const finishedServerLoad = rt.wasLoadingOlder && !loadingOlderMessages;
    rt.wasLoadingOlder = loadingOlderMessages;
    if (
      rt.pendingPrepend?.topicId === topicId &&
      rt.pendingPrepend.source === "server" &&
      (finishedServerLoad || (!loadingOlderMessages && !hasMoreOnServer && hiddenCount === 0))
    ) {
      rt.pendingPrepend = null;
    }
  }, [rt, topicId, loadingOlderMessages, hasMoreOnServer, hiddenCount]);

  useEffect(() => {
    const pending = rt.pendingJump;
    if (!pending || pending.topicId !== topicId) return;
    if (!document.getElementById(`msg-${pending.targetId}`)) {
      const idx = findTimelineItemIndex(rt.timelineItems, pending.targetId);
      const nextStart = expandStartIndexForTarget(rt.visibleStartIndex, idx);
      if (nextStart !== null) rt.setWindowAnchor(makeWindowAnchorAtIndex(topicId, rt.timelineItems, nextStart));
      return;
    }
    rt.pendingJump = null;
    actions.executeDomJump(pending.targetId, pending.behavior, pending.block);
  }, [rt, topicId, timelineLength, visibleLength, actions.executeDomJump]);

  useEffect(() => {
    const gate = rt.historyGateRef.current;
    const root = rt.timelineRef.current;
    if (!gate || !root || (hiddenCount <= 0 && !hasMoreOnServer) || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && rt.restoredTopicId === topicId) actions.handleLoadEarlier();
      },
      { root, rootMargin: "240px 0px 0px 0px" },
    );
    io.observe(gate);
    return () => io.disconnect();
  }, [rt, topicId, hiddenCount, hasMoreOnServer, actions.handleLoadEarlier]);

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
      rt.pendingPrepend = null;
      rt.wasLoadingOlder = false;
      rt.pendingJump = null;
      rt.machine = createInitialScrollMachine();
    };
  }, [rt, topicId]);

  useEffect(() => {
    const persist = () => {
      const el = rt.timelineRef.current;
      if (el && rt.restoredTopicId === topicId) {
        setTopicScrollSnapshot(topicId, captureTimelineSnapshot(el, rt.timelineInnerRef.current), true);
      }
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
      if (!el || rt.restoredTopicId !== topicId) return;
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

function useScrollRestoreAndFollow(
  rt: ScrollRuntime,
  topicId: string,
  topicIdRef: MutableRefObject<string>,
  messagesLoaded: boolean,
  messagesAuthoritative: boolean,
  messagesSyncEpoch: number,
  hasMoreOnServer: boolean,
  orderedMessages: Message[],
  timelineItems: TimelineItem[],
  redirects: Map<string, string>,
  visibleStartIndex: number,
  actions: ReturnType<typeof useScrollActions>,
  loadingOlderMessages: boolean,
  onSearchHit: (id: string, seq: number) => void,
  focusTargetSeq?: number,
  onLoadMessagesToSeq?: SeqLoader,
  focusMessageId?: string | null,
  focusMessageSeq = 0,
  onFocusMessageHandled?: (seq?: number) => void,
) {
  const lastMsg = orderedMessages[orderedMessages.length - 1];
  useEffect(() => () => toast.dismiss("chat-jump-seq"), [topicId]);
  const [backfillExhaustedKey, setBackfillExhaustedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!messagesLoaded || !messagesAuthoritative) return;
    if (rt.restoredTopicId === topicId && rt.restoredAuthoritative) return;
    if (focusTargetSeq || loadingOlderMessages || !hasMoreOnServer || !rt.onBackfillToAnchor) return;
    const saved = getTopicScrollSnapshot(topicId);
    const neededAnchorId = focusMessageId ?? (saved && !saved.atBottom ? saved.anchorId : undefined);
    if (!neededAnchorId || findTimelineItemIndex(timelineItems, neededAnchorId) >= 0) return;
    const key = `${topicId}:${messagesSyncEpoch}:${neededAnchorId}`;
    if (rt.attemptedBackfillKey === key || rt.backfillExhaustedKey === key) return;
    rt.attemptedBackfillKey = key;
    void rt.onBackfillToAnchor(neededAnchorId).then((outcome) => {
      if (topicIdRef.current !== topicId || outcome !== "exhausted") return;
      rt.backfillExhaustedKey = key;
      setBackfillExhaustedKey(key);
    });
  }, [
    rt, topicId, topicIdRef, messagesLoaded, messagesAuthoritative, messagesSyncEpoch,
    focusMessageId, timelineItems, hasMoreOnServer, focusTargetSeq, loadingOlderMessages,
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
        const key = `${topicId}:${messagesSyncEpoch}:${neededAnchorId}`;
        const waitingForAnchor =
          !messagesAuthoritative ||
          (hasMoreOnServer && Boolean(rt.onBackfillToAnchor) && rt.backfillExhaustedKey !== key);
        if (waitingForAnchor) return;
      } else {
        const nextStart = expandStartIndexForTarget(visibleStartIndex, idx);
        if (nextStart !== null) {
          rt.setWindowAnchor(makeWindowAnchorAtIndex(topicId, timelineItems, nextStart));
          return;
        }
      }
    }
    rt.restoredTopicId = topicId;
    rt.restoredAuthoritative = messagesAuthoritative;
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
    const dist = distanceFromBottom(el);
    rt.lastScrollTop = el.scrollTop;
    const restored = resolveRestoredScrollOutcome({
      topicId, saved, anchored, appliedScrollTop, distanceFromBottom: dist, now: performance.now(),
    });
    rt.machine = restored.machine;
    rt.setShowJumpToBottom(restored.showJumpToBottom);
    rt.setHasUnreadBelow(false);
  }, [
    rt, topicId, messagesLoaded, messagesAuthoritative, messagesSyncEpoch, hasMoreOnServer, backfillExhaustedKey,
    focusMessageId, orderedMessages.length, lastMsg?.id, lastMsg?.seq, timelineItems, visibleStartIndex,
  ]);

  useEffect(() => {
    if (!focusMessageId || !messagesLoaded) return;
    if (focusTargetSeq && findTimelineItemIndex(timelineItems, redirects.get(focusMessageId) ?? focusMessageId) < 0) {
      if (!messagesAuthoritative || loadingOlderMessages) return;
      const key = `search:${topicId}:${focusMessageSeq}`;
      if (rt.attemptedBackfillKey === key) return;
      rt.attemptedBackfillKey = key;
      rt.pendingJump = null;
      const finish = (result: SeqLoadResult) => {
        if (topicIdRef.current !== topicId || rt.attemptedBackfillKey !== key) return;
        if (result === "stale") rt.attemptedBackfillKey = null;
        if (result === "found" || result === "stale") return;
        onFocusMessageHandled?.(focusMessageSeq);
        const id = "chat-jump-seq";
        if (result === "missing") {
          toast.warning(tr("未找到目标消息，可能已被删除", "Target message not found; it may have been deleted"), { id });
          return;
        }
        const retry = result === "error";
        toast.show({
          id, tone: retry ? "error" : "info",
          title: retry ? tr("加载历史消息失败", "Failed to load history")
            : tr("单次最多补齐 2,000 条，目标仍在更早历史", "Loaded 2,000 messages; target is further back"),
          action: {
            label: retry ? tr("重试", "Retry") : tr("继续定位", "Continue"),
            onClick: () => { if (topicIdRef.current === topicId) onSearchHit(focusMessageId, focusTargetSeq); },
          },
        });
      };
      if (!onLoadMessagesToSeq || orderedMessages.some(m => m.seq === focusTargetSeq)) finish("missing");
      else void onLoadMessagesToSeq(focusTargetSeq).then(finish);
      return;
    }
    if (!focusTargetSeq && !orderedMessages.some((m) => m.id === focusMessageId)) {
      if (rt.hasMoreOnServer && rt.onEnsureAllMessagesLoaded) rt.onEnsureAllMessagesLoaded();
      return;
    }
    const { target, nextStartIndex } = focusWindowStartIndex(timelineItems, visibleStartIndex, focusMessageId, redirects);
    if (nextStartIndex !== null) {
      rt.setWindowAnchor(makeWindowAnchorAtIndex(topicId, timelineItems, nextStartIndex));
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
  }, [rt, topicIdRef, onSearchHit, focusMessageId, focusMessageSeq, focusTargetSeq, onLoadMessagesToSeq, messagesAuthoritative, loadingOlderMessages, messagesLoaded, orderedMessages, redirects, actions.handleJumpToMessage, onFocusMessageHandled, timelineItems, visibleStartIndex, topicId]);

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
  onEnsureAllMessagesLoaded,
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
  onEnsureAllMessagesLoaded?: () => void;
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
  const { items: timelineItems, redirects } = useMemo(
    () => groupTimelineItems(orderedMessages, topicExternalKey),
    [orderedMessages, topicExternalKey],
  );
  const visibleStartIndex = resolveWindowStartIndex(windowAnchor, topicId, timelineItems);
  const hiddenCount = visibleStartIndex;
  const visibleItems = useMemo(
    () => (hiddenCount > 0 ? timelineItems.slice(visibleStartIndex) : timelineItems),
    [timelineItems, hiddenCount, visibleStartIndex],
  );

  const rtRef = useRef<ScrollRuntime | null>(null);
  if (rtRef.current === null) {
    rtRef.current = {
      timelineRef: { current: null },
      timelineInnerRef: { current: null },
      historyGateRef: { current: null },
      machine: createInitialScrollMachine(),
      lastScrollTop: null,
      restoredTopicId: null,
      restoredAuthoritative: false,
      pendingPrepend: null,
      wasLoadingOlder: loadingOlderMessages,
      cancelPendingSmoothJump: null,
      pendingJump: null,
      highlightTimer: null,
      persistScrollTimer: null,
      prevTail: {
        topicId,
        id: orderedMessages[orderedMessages.length - 1]?.id ?? null,
        seq: orderedMessages[orderedMessages.length - 1]?.seq ?? 0,
        count: orderedMessages.length,
      },
      timelineItems,
      visibleStartIndex,
      hasMoreOnServer,
      loadingOlderMessages,
      attemptedBackfillKey: null,
      backfillExhaustedKey: null,
      onLoadOlderMessages,
      onEnsureAllMessagesLoaded,
      onBackfillToAnchor,
      setHighlightedMsgId,
      setShowJumpToBottom,
      setHasUnreadBelow,
      setWindowAnchor,
    };
  }
  const rt = rtRef.current;
  rt.timelineItems = timelineItems;
  rt.visibleStartIndex = visibleStartIndex;
  rt.hasMoreOnServer = hasMoreOnServer;
  rt.loadingOlderMessages = loadingOlderMessages;
  rt.onLoadOlderMessages = onLoadOlderMessages;
  rt.onEnsureAllMessagesLoaded = onEnsureAllMessagesLoaded;
  rt.onBackfillToAnchor = onBackfillToAnchor;

  useEffect(() => () => {
    if (rt.highlightTimer !== null) window.clearTimeout(rt.highlightTimer);
    if (rt.persistScrollTimer !== null) window.clearTimeout(rt.persistScrollTimer);
  }, [rt]);

  useEffect(() => { setShowJumpToBottom(false); setHasUnreadBelow(false); }, [topicId]);

  const actions = useScrollActions(rt, topicId, topicIdRef);
  useScrollObserversAndWindow(
    rt, topicId, messagesLoaded, timelineItems.length, visibleItems.length,
    hiddenCount, hasMoreOnServer, loadingOlderMessages, actions,
  );
  useScrollRestoreAndFollow(
    rt, topicId, topicIdRef, messagesLoaded, messagesAuthoritative, messagesSyncEpoch,
    hasMoreOnServer, orderedMessages, timelineItems, redirects,
    visibleStartIndex, actions, loadingOlderMessages, onSearchHit, focusTargetSeq, onLoadMessagesToSeq, focusMessageId, focusMessageSeq, onFocusMessageHandled,
  );

  return {
    timelineRef: rt.timelineRef, timelineInnerRef: rt.timelineInnerRef, historyGateRef: rt.historyGateRef,
    orderedMessages, timelineItems, redirects, visibleItems, visibleStartIndex, hiddenCount,
    highlightedMsgId, showJumpToBottom, hasUnreadBelow,
    releaseBottomPin: actions.releaseBottomPin, pinBottomForSend: actions.pinBottomForSend,
    handleJumpToMessage: actions.handleJumpToMessage, handleLoadEarlier: actions.handleLoadEarlier,
    handleJumpToBottom: actions.handleJumpToBottom, handleUserScrollIntent: actions.handleUserScrollIntent,
    handleTimelineScroll: actions.handleTimelineScroll,
  };
}
