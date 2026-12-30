import type { TopicScrollSnapshot } from "./scrollMemory.ts";

export const BOTTOM_PIN_THRESHOLD = 48;
export const SCROLL_UP_EPSILON = 2;
export const JUMP_BTN_THRESHOLD = 160;
export const ANCHOR_SETTLE_MS = 800;
export const SMOOTH_TO_BOTTOM_MS = 1500;
export const PROGRAMMATIC_SCROLL_TOLERANCE = 2;

export type TimelineScrollState =
  | { mode: "pinned-bottom"; smoothUntil?: number }
  | {
      mode: "anchored";
      topicId: string;
      anchorId: string;
      anchorOffset: number;
      settleUntil?: number;
    }
  | { mode: "free" };

export interface TimelineScrollMachine {
  state: TimelineScrollState;
  /** Expected scrollTop of the latest synchronous programmatic write whose async scroll echo has not arrived yet. */
  programmaticScrollTop: number | null;
}

export interface ScrollEventMetrics {
  scrollTop: number;
  distanceFromBottom: number;
  now: number;
  /** Previous scrollTop before this event; distinguishes genuine upward user scroll from layout shrink/growth. */
  prevScrollTop?: number;
  /** False when no user scroll gesture occurred since the last pin/restore, guarding pinned-bottom from shrink-then-grow clamps. */
  hasUserIntent?: boolean;
}

export interface ScrollEventOutcome {
  machine: TimelineScrollMachine;
  ignored: boolean;
  showJumpToBottom: boolean;
  clearUnreadBelow: boolean;
  shouldPersistSnapshot: boolean;
}

export type TimelineResizeAction =
  | { kind: "pin-bottom" }
  | { kind: "reapply-anchor"; anchorId: string; anchorOffset: number }
  | { kind: "none" };

export type TimelineTailAppendAction = "pin-bottom" | "mark-unread" | "none";

export function createInitialScrollMachine(): TimelineScrollMachine {
  return { state: { mode: "pinned-bottom" }, programmaticScrollTop: null };
}

export function recordProgrammaticScroll(
  machine: TimelineScrollMachine,
  appliedScrollTop: number | null,
): TimelineScrollMachine {
  return appliedScrollTop === null ? machine : { ...machine, programmaticScrollTop: appliedScrollTop };
}

export function transitionPinBottom(
  machine: TimelineScrollMachine,
  opts?: { smoothUntil?: number },
): TimelineScrollMachine {
  return {
    state:
      opts?.smoothUntil !== undefined
        ? { mode: "pinned-bottom", smoothUntil: opts.smoothUntil }
        : { mode: "pinned-bottom" },
    programmaticScrollTop: machine.programmaticScrollTop,
  };
}

export function transitionFree(machine: TimelineScrollMachine): TimelineScrollMachine {
  return { state: { mode: "free" }, programmaticScrollTop: machine.programmaticScrollTop };
}

export function transitionAnchor(
  machine: TimelineScrollMachine,
  anchor: { topicId: string; anchorId: string; anchorOffset: number; settleUntil?: number },
): TimelineScrollMachine {
  return {
    state: { mode: "anchored", ...anchor },
    programmaticScrollTop: machine.programmaticScrollTop,
  };
}

/**
 * Real user input (wheel / touch / pointerdown / keydown) cancels any programmatic echo guard,
 * releases anchored settling, and interrupts smooth jump-to-bottom.
 * Plain pinned-bottom stays pinned until an actual scroll moves strictly upward.
 */
export function transitionUserIntent(machine: TimelineScrollMachine): TimelineScrollMachine {
  if (
    machine.state.mode === "anchored" ||
    (machine.state.mode === "pinned-bottom" && machine.state.smoothUntil !== undefined)
  ) {
    return { state: { mode: "free" }, programmaticScrollTop: null };
  }
  return machine.programmaticScrollTop === null
    ? machine
    : { state: machine.state, programmaticScrollTop: null };
}

export function transitionOnScroll(
  machine: TimelineScrollMachine,
  metrics: ScrollEventMetrics,
): ScrollEventOutcome {
  let working = machine;
  if (working.programmaticScrollTop !== null) {
    if (Math.abs(metrics.scrollTop - working.programmaticScrollTop) <= PROGRAMMATIC_SCROLL_TOLERANCE) {
      return {
        machine: { state: working.state, programmaticScrollTop: null },
        ignored: true,
        showJumpToBottom: false,
        clearUnreadBelow: false,
        shouldPersistSnapshot: false,
      };
    }
    working = { state: working.state, programmaticScrollTop: null };
  }

  const nearBottom = metrics.distanceFromBottom <= BOTTOM_PIN_THRESHOLD;
  if (
    working.state.mode === "pinned-bottom" &&
    working.state.smoothUntil !== undefined &&
    !nearBottom &&
    metrics.now < working.state.smoothUntil
  ) {
    return {
      machine: working,
      ignored: true,
      showJumpToBottom: false,
      clearUnreadBelow: false,
      shouldPersistSnapshot: false,
    };
  }

  // Conservation law for scrollTop vs maxScrollTop (= scrollTop + distanceFromBottom):
  // - Layout shrink clamps scrollTop to maxScrollTop -> scrollTop >= min(prevScrollTop, maxScrollTop).
  // - Layout growth increases maxScrollTop without lowering scrollTop -> scrollTop >= min(prevScrollTop, maxScrollTop).
  // - Only genuine upward user scroll (wheel / touch / key / native scrollbar drag) lowers scrollTop strictly below that floor.
  const maxScrollTop = metrics.scrollTop + metrics.distanceFromBottom;
  const userMovedUp =
    metrics.hasUserIntent !== false &&
    metrics.prevScrollTop !== undefined &&
    metrics.scrollTop < Math.min(metrics.prevScrollTop, maxScrollTop) - SCROLL_UP_EPSILON;

  if (working.state.mode === "pinned-bottom" && working.state.smoothUntil === undefined && !userMovedUp) {
    if (!nearBottom) {
      return {
        machine: working,
        ignored: true,
        showJumpToBottom: false,
        clearUnreadBelow: false,
        shouldPersistSnapshot: false,
      };
    }
    return {
      machine: { state: { mode: "pinned-bottom" }, programmaticScrollTop: null },
      ignored: false,
      showJumpToBottom: false,
      clearUnreadBelow: true,
      shouldPersistSnapshot: true,
    };
  }

  const shouldPinBottom = nearBottom && !userMovedUp;
  return {
    machine: { state: shouldPinBottom ? { mode: "pinned-bottom" } : { mode: "free" }, programmaticScrollTop: null },
    ignored: false,
    showJumpToBottom: metrics.distanceFromBottom > JUMP_BTN_THRESHOLD,
    clearUnreadBelow: shouldPinBottom,
    shouldPersistSnapshot: true,
  };
}

export function resolveResizeAction(
  machine: TimelineScrollMachine,
  topicId: string,
  now: number,
): { machine: TimelineScrollMachine; action: TimelineResizeAction } {
  if (machine.state.mode === "pinned-bottom") {
    const next =
      machine.state.smoothUntil !== undefined
        ? { ...machine, state: { mode: "pinned-bottom" as const } }
        : machine;
    return { machine: next, action: { kind: "pin-bottom" } };
  }
  if (machine.state.mode === "anchored") {
    const settling =
      machine.state.topicId === topicId &&
      (machine.state.settleUntil === undefined || now <= machine.state.settleUntil);
    if (settling) {
      return {
        machine,
        action: {
          kind: "reapply-anchor",
          anchorId: machine.state.anchorId,
          anchorOffset: machine.state.anchorOffset,
        },
      };
    }
    return { machine: { ...machine, state: { mode: "free" } }, action: { kind: "none" } };
  }
  return { machine, action: { kind: "none" } };
}

export interface TailMessageMarker {
  topicId: string;
  id: string | null;
  seq: number;
  count: number;
}

export function hasTailMessageAppended(
  prev: TailMessageMarker,
  next: TailMessageMarker,
): boolean {
  if (prev.topicId !== next.topicId || next.id === null || next.id === prev.id) {
    return false;
  }
  return next.count > prev.count || next.seq > prev.seq;
}

export function resolveTailAppendAction(
  machine: TimelineScrollMachine,
  channel?: string,
): TimelineTailAppendAction {
  if (machine.state.mode === "pinned-bottom") return "pin-bottom";
  return channel !== "dm" ? "mark-unread" : "none";
}

export function resolveRestoredScrollOutcome({
  topicId,
  saved,
  anchored,
  appliedScrollTop,
  distanceFromBottom,
  now,
}: {
  topicId: string;
  saved: TopicScrollSnapshot | null | undefined;
  anchored: boolean;
  appliedScrollTop: number | null;
  distanceFromBottom: number;
  now: number;
}): { machine: TimelineScrollMachine; showJumpToBottom: boolean } {
  if (!saved || saved.atBottom || distanceFromBottom <= BOTTOM_PIN_THRESHOLD) {
    return {
      machine: { state: { mode: "pinned-bottom" }, programmaticScrollTop: appliedScrollTop },
      showJumpToBottom: false,
    };
  }
  if (anchored && saved.anchorId !== undefined && saved.anchorOffset !== undefined) {
    return {
      machine: {
        state: {
          mode: "anchored",
          topicId,
          anchorId: saved.anchorId,
          anchorOffset: saved.anchorOffset,
          settleUntil: now + ANCHOR_SETTLE_MS,
        },
        programmaticScrollTop: appliedScrollTop,
      },
      showJumpToBottom: distanceFromBottom > JUMP_BTN_THRESHOLD,
    };
  }
  return {
    machine: { state: { mode: "free" }, programmaticScrollTop: appliedScrollTop },
    showJumpToBottom: distanceFromBottom > JUMP_BTN_THRESHOLD,
  };
}
