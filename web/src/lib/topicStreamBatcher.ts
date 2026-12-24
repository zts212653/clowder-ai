import type { TopicStreamEvent } from "./topicStream.ts";

export interface StreamAgentTouch {
  agentId: string;
  timestamp?: string;
  messageId: string;
}

export interface TopicStreamBatcherOptions {
  scheduleFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
  onFlush: (events: TopicStreamEvent[], touches: StreamAgentTouch[]) => void;
}

export interface TopicStreamBatcher {
  enqueue: (ev: TopicStreamEvent, touch?: StreamAgentTouch) => void;
  flush: () => void;
  clearPending: () => void;
  dispose: () => void;
}

function defaultScheduleFrame(cb: () => void): number {
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    return window.requestAnimationFrame(cb);
  }
  cb();
  return 0;
}

function defaultCancelFrame(id: number): void {
  if (id !== 0 && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(id);
  }
}

function isNewerTouch(prev: StreamAgentTouch | undefined, next: StreamAgentTouch): boolean {
  if (!prev) return true;
  if (!next.timestamp) return false;
  if (!prev.timestamp) return true;
  const prevMs = Date.parse(prev.timestamp);
  const nextMs = Date.parse(next.timestamp);
  if (!Number.isFinite(nextMs)) return false;
  if (!Number.isFinite(prevMs)) return true;
  return nextMs >= prevMs;
}

function updateSeenTextDeltas(
  seenTextDeltaMsgIds: Set<string>,
  ev: TopicStreamEvent,
): boolean {
  if (ev.type === "delta") {
    if (
      ev.delta.kind === "text" &&
      ev.delta.text.length > 0 &&
      !seenTextDeltaMsgIds.has(ev.delta.messageId)
    ) {
      seenTextDeltaMsgIds.add(ev.delta.messageId);
      return true;
    }
    return false;
  }
  if (ev.type === "tool_progress") return false;
  if (ev.type === "message_created" || ev.type === "message_done") {
    seenTextDeltaMsgIds.delete(ev.message.id);
  } else if (ev.type === "message_deleted") {
    seenTextDeltaMsgIds.delete(ev.messageId);
  }
  return true;
}

/**
 * Coalesces high-frequency streaming deltas/tool progress into a single animation frame while
 * keeping strict event ordering, raw streamRev values, immediate first-token rendering, and
 * synchronous settlement for lifecycle/control events (created, tool_event, done, deleted).
 */
export function createTopicStreamBatcher(
  options: TopicStreamBatcherOptions,
): TopicStreamBatcher {
  const scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame;
  const cancelFrame = options.cancelFrame ?? defaultCancelFrame;
  const { onFlush } = options;

  let pendingEvents: TopicStreamEvent[] = [];
  const pendingTouches = new Map<string, StreamAgentTouch>();
  const seenTextDeltaMsgIds = new Set<string>();
  let frameId: number | null = null;
  let disposed = false;

  const cancelPendingFrame = () => {
    if (frameId !== null) {
      cancelFrame(frameId);
      frameId = null;
    }
  };

  const flush = () => {
    cancelPendingFrame();
    if (disposed || (pendingEvents.length === 0 && pendingTouches.size === 0)) return;
    const events = pendingEvents;
    pendingEvents = [];
    const touches = Array.from(pendingTouches.values());
    pendingTouches.clear();
    onFlush(events, touches);
  };

  const scheduleOnce = () => {
    if (disposed || frameId !== null) return;
    let ranSync = false;
    const id = scheduleFrame(() => {
      ranSync = true;
      frameId = null;
      flush();
    });
    if (!ranSync && !disposed) frameId = id;
  };

  const enqueue = (ev: TopicStreamEvent, touch?: StreamAgentTouch) => {
    if (disposed) return;
    pendingEvents.push(ev);
    if (touch?.agentId && isNewerTouch(pendingTouches.get(touch.agentId), touch)) {
      pendingTouches.set(touch.agentId, touch);
    }
    if (updateSeenTextDeltas(seenTextDeltaMsgIds, ev)) flush();
    else scheduleOnce();
  };

  const clearPending = () => {
    cancelPendingFrame();
    pendingEvents = [];
    pendingTouches.clear();
  };

  const dispose = () => {
    disposed = true;
    clearPending();
    seenTextDeltaMsgIds.clear();
  };

  return { enqueue, flush, clearPending, dispose };
}

/**
 * Adaptive re-parse interval for long streaming Markdown replies.
 * Short replies render with zero extra delay (single rAF only); very long replies throttle
 * full-document Markdown re-parsing so main-thread frame budgets stay responsive.
 */
export function resolveStreamingMarkdownThrottleMs(contentLength: number): number {
  if (contentLength < 2400) return 0;
  if (contentLength < 6000) return 48;
  if (contentLength < 12000) return 80;
  return 120;
}
