import { useEffect, useRef, useState } from "react";

export type TopicSwitchDirection = "down" | "up";
export type TopicSwitchPhase = "idle" | "exiting" | "entering";

export const SWITCH_BEAM_DELAY_MS = 95;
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
  if (typeof document === "undefined" || !topicId) return null;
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
  currentView: TView;
}): {
  displayView: TView;
  phase: TopicSwitchPhase;
  direction: TopicSwitchDirection;
  enterSeq: number;
  showBeam: boolean;
  onEnterAnimationEnd: () => void;
} {
  const { topicId, messagesLoaded, currentView } = params;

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
  const [showBeam, setShowBeam] = useState(false);

  // Measure direction synchronously from current sidebar geometry when switching topics.
  if (committedTopicIdRef.current !== topicId) {
    directionRef.current = compareTopicVerticalOrder(
      measureTopicRowTop(committedTopicIdRef.current),
      measureTopicRowTop(topicId),
    );
    committedTopicIdRef.current = topicId;
  }

  const isColdWaiting =
    !messagesLoaded &&
    retainedRef.current !== null &&
    retainedRef.current.topicId !== topicId;

  if (messagesLoaded) {
    retainedRef.current = { topicId, view: currentView };
  }

  const needsEnter = messagesLoaded && enteredTopicIdRef.current !== topicId;
  const resolvedSeq = needsEnter ? enterState.seq + 1 : enterState.seq;
  const effectivePhase: TopicSwitchPhase = isColdWaiting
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
    const timer = window.setTimeout(() => {
      setEnterState((prev) => (prev.active ? { ...prev, active: false } : prev));
    }, SWITCH_ENTER_DURATION_MS + 40);
    return () => window.clearTimeout(timer);
  }, [effectivePhase, topicId, resolvedSeq]);

  useEffect(() => {
    if (!isColdWaiting) {
      setShowBeam(false);
      return;
    }
    const timer = window.setTimeout(() => setShowBeam(true), SWITCH_BEAM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [isColdWaiting, topicId]);

  const onEnterAnimationEnd = () => {
    setEnterState((prev) => (prev.active ? { ...prev, active: false } : prev));
  };

  return {
    displayView: isColdWaiting && retainedRef.current ? retainedRef.current.view : currentView,
    phase: effectivePhase,
    direction: directionRef.current,
    enterSeq: resolvedSeq,
    showBeam,
    onEnterAnimationEnd,
  };
}
