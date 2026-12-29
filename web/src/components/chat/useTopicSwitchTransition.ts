import { useEffect, useRef, useState } from "react";

export type TopicSwitchDirection = "down" | "up";
export type TopicSwitchPhase = "idle" | "exiting" | "entering";

export const SWITCH_BEAM_DELAY_MS = 95;
export const SWITCH_EXIT_MAX_WAIT_MS = 600;
const SWITCH_RETRY_AFTER_MS = 4_000;
export const SWITCH_ENTER_DURATION_MS = 230;

export function compareTopicVerticalOrder(
  prevTop: number | null,
  nextTop: number | null,
): TopicSwitchDirection {
  if (prevTop !== null && nextTop !== null && nextTop < prevTop) {
    return "up";
  }
  return "down";
}

function measureTopicRowTop(topicId: string): number | null {
  if (typeof document === "undefined" || typeof document.querySelector !== "function" || !topicId) return null;
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(topicId)
      : topicId.replace(/["\\]/g, "\\$&");
  const el = document.querySelector<HTMLElement>(`[data-topic-id="${escaped}"]`);
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  return rect.height > 0 ? rect.top : null;
}

export function resolveTopicSwitchEnterClass(
  phase: TopicSwitchPhase,
  direction: TopicSwitchDirection,
  seq: number,
): string {
  if (phase !== "entering") return "";
  if (direction === "up") {
    return seq % 2 === 0 ? "is-switch-enter-up-a" : "is-switch-enter-up-b";
  }
  return seq % 2 === 0 ? "is-switch-enter-down-a" : "is-switch-enter-down-b";
}

export function resolveTopicSwitchExitClass(
  phase: TopicSwitchPhase,
  direction: TopicSwitchDirection,
): string {
  if (phase !== "exiting") return "";
  return direction === "up" ? "is-switch-exit-up" : "is-switch-exit-down";
}

/**
 * Coordinates the directional glide transition when switching between topics:
 * - While a cold (uncached) topic is fetching, retains the previous topic's rendered snapshot
 *   in a soft blurred directional exit state instead of flashing a blank white pane.
 * - Shows a hairline top progress beam only if loading exceeds 95ms.
 * - When the target topic is ready (instant cache hit or fetch completion), plays a 220ms
 *   opposite-side glide-in on the timeline content without remounting DOM nodes.
 */
export function useTopicSwitchTransition<TView>(params: {
  topicId: string;
  messagesLoaded: boolean;
  loadFailed?: boolean;
  currentView: TView;
}): {
  displayView: TView;
  phase: TopicSwitchPhase;
  direction: TopicSwitchDirection;
  enterSeq: number;
  showBeam: boolean;
  showRetry: boolean;
  restartWait: () => void;
  onEnterAnimationEnd: () => void;
} {
  const { topicId, messagesLoaded, loadFailed = false, currentView } = params;

  const retainedRef = useRef<{ topicId: string; view: TView } | null>(
    messagesLoaded ? { topicId, view: currentView } : null,
  );
  const committedTopicIdRef = useRef<string>(topicId);
  const enteredTopicIdRef = useRef<string>(topicId);
  const directionRef = useRef<TopicSwitchDirection>("down");

  const [enterState, setEnterState] = useState<{
    topicId: string;
    active: boolean;
    seq: number;
  }>({ topicId, active: false, seq: 0 });
  const [releasedTopicId, setReleasedTopicId] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ topicId: string; slow: boolean } | null>(null);

  // Measure direction synchronously from current sidebar geometry when switching topics.
  if (committedTopicIdRef.current !== topicId) {
    directionRef.current = compareTopicVerticalOrder(
      measureTopicRowTop(committedTopicIdRef.current),
      measureTopicRowTop(topicId),
    );
    committedTopicIdRef.current = topicId;
  }

  const isColdLoading = !messagesLoaded && !loadFailed;
  const showRetry = isColdLoading && progress?.topicId === topicId && progress.slow;
  const isExitHolding =
    isColdLoading &&
    releasedTopicId !== topicId &&
    retainedRef.current !== null &&
    retainedRef.current.topicId !== topicId;

  if (messagesLoaded) {
    retainedRef.current = { topicId, view: currentView };
  } else if (loadFailed || releasedTopicId === topicId) {
    retainedRef.current = null;
  }

  const needsEnter = messagesLoaded && enteredTopicIdRef.current !== topicId;
  const resolvedSeq = needsEnter ? enterState.seq + 1 : enterState.seq;
  const effectivePhase: TopicSwitchPhase = isExitHolding
    ? "exiting"
    : needsEnter || (enterState.active && enterState.topicId === topicId)
      ? "entering"
      : "idle";

  useEffect(() => {
    if (!needsEnter) return;
    enteredTopicIdRef.current = topicId;
    setEnterState((prev) =>
      prev.topicId === topicId && prev.active
        ? prev
        : { topicId, active: true, seq: prev.seq + 1 },
    );
  }, [needsEnter, topicId]);

  useEffect(() => {
    if (effectivePhase !== "entering") return;
    const timer = setTimeout(() => {
      setEnterState((prev) => (prev.active ? { ...prev, active: false } : prev));
    }, SWITCH_ENTER_DURATION_MS + 40);
    return () => clearTimeout(timer);
  }, [effectivePhase, topicId, resolvedSeq]);

  useEffect(() => {
    if (releasedTopicId !== null && (releasedTopicId !== topicId || messagesLoaded)) {
      setReleasedTopicId(null);
    }
  }, [releasedTopicId, topicId, messagesLoaded]);

  useEffect(() => {
    if (!isExitHolding) return;
    const timer = setTimeout(() => {
      setReleasedTopicId(topicId);
    }, SWITCH_EXIT_MAX_WAIT_MS);
    return () => clearTimeout(timer);
  }, [isExitHolding, topicId]);

  useEffect(() => {
    if (showRetry) return;
    setProgress(null);
    if (!isColdLoading) return;
    const beam = setTimeout(() => setProgress({ topicId, slow: false }), SWITCH_BEAM_DELAY_MS);
    const retry = setTimeout(() => setProgress({ topicId, slow: true }), SWITCH_RETRY_AFTER_MS);
    return () => {
      clearTimeout(beam);
      clearTimeout(retry);
    };
  }, [isColdLoading, topicId, showRetry]);

  const onEnterAnimationEnd = () => {
    setEnterState((prev) => (prev.active ? { ...prev, active: false } : prev));
  };

  return {
    displayView: isExitHolding && retainedRef.current ? retainedRef.current.view : currentView,
    phase: effectivePhase,
    direction: directionRef.current,
    enterSeq: resolvedSeq,
    showBeam: isColdLoading && progress?.topicId === topicId && !progress.slow,
    showRetry,
    restartWait: () => setProgress(null),
    onEnterAnimationEnd,
  };
}
