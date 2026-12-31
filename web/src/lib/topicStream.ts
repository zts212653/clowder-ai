import type { Message, ToolEvent, Usage, WorkCardRef } from "./api.ts";

export type TopicStreamEvent =
  | { type: "message_created"; message: Message }
  | {
      type: "delta";
      delta: {
        messageId: string;
        agentId: string;
        kind: "text" | "thinking";
        text: string;
        stepId?: string;
        rev?: number;
        timestamp?: string;
      };
    }
  | {
      type: "tool_event";
      data: {
        messageId: string;
        agentId: string;
        event: ToolEvent;
        rev?: number;
      };
    }
  | {
      type: "tool_progress";
      data: {
        messageId: string;
        agentId: string;
        toolUseId: string;
        input?: string;
        output: string;
        rev?: number;
        timestamp?: string;
      };
    }
  | {
      type: "message_works_updated";
      data: { messageId: string; workRefs: WorkCardRef[] };
    }
  | {
      type: "message_usage_updated";
      data: { messageId: string; usage: Usage };
    }
  | { type: "message_done"; message: Message }
  | { type: "message_deleted"; messageId: string };

function isEmptyStreaming(m: Message): boolean {
  return (
    m.status === "streaming" &&
    !m.content &&
    !m.thinking &&
    !(m.toolEvents && m.toolEvents.length > 0)
  );
}

function compareTimelineMessages(a: Message, b: Message): number {
  const aWait = isEmptyStreaming(a) ? 1 : 0;
  const bWait = isEmptyStreaming(b) ? 1 : 0;
  if (aWait !== bWait) return aWait - bWait;
  const aUnassigned = a.seq <= 0 ? 1 : 0;
  const bUnassigned = b.seq <= 0 ? 1 : 0;
  if (aUnassigned !== bUnassigned) return aUnassigned - bUnassigned;
  return a.seq - b.seq;
}

export function sortTimelineMessages(list: Message[]): Message[] {
  for (let i = 1; i < list.length; i += 1) {
    if (compareTimelineMessages(list[i - 1], list[i]) > 0) {
      return [...list].sort(compareTimelineMessages);
    }
  }
  return list;
}

function applyDeltaEvent(
  items: Message[],
  d: Extract<TopicStreamEvent, { type: "delta" }>["delta"],
): Message[] {
  let changed = false;
  const next = items.map((m) => {
    if (m.id !== d.messageId || m.status !== "streaming") return m;
    if (typeof d.rev === "number" && d.rev <= (m.streamRev ?? 0)) return m;
    changed = true;
    const nextRev = typeof d.rev === "number" ? d.rev : m.streamRev;
    if (d.kind !== "thinking") {
      return { ...m, content: m.content + d.text, streamRev: nextRev };
    }
    const nextThinking = (m.thinking ?? "") + d.text;
    if (!d.text) return { ...m, thinking: nextThinking, streamRev: nextRev };
    const existing = m.toolEvents ?? [];
    const targetId = d.stepId;
    let nextEvents = existing;
    if (targetId) {
      const deltaTs = d.timestamp || new Date().toISOString();
      const deltaMs = Date.parse(deltaTs);
      const idx = existing.findIndex((x) => x.type === "thinking" && x.id === targetId);
      if (idx >= 0) {
        nextEvents = existing.map((x, i) => {
          if (i !== idx) return x;
          const startMs = Date.parse(x.timestamp);
          const dur =
            Number.isFinite(startMs) && Number.isFinite(deltaMs) && deltaMs > startMs
              ? Math.round(deltaMs - startMs)
              : x.durationMs;
          return { ...x, output: (x.output ?? "") + d.text, durationMs: dur };
        });
      } else {
        nextEvents = [
          ...existing,
          {
            id: targetId,
            type: "thinking",
            toolName: "Thinking",
            output: d.text,
            status: "ok",
            textOffset: m.content.length,
            timestamp: deltaTs,
          },
        ];
      }
    }
    return { ...m, thinking: nextThinking, toolEvents: nextEvents, streamRev: nextRev };
  });
  return changed ? next : items;
}

function findProgressTargetIndex(existing: ToolEvent[], toolUseId: string): number {
  if (toolUseId) {
    for (let i = existing.length - 1; i >= 0; i -= 1) {
      const te = existing[i];
      if (te.id !== toolUseId) continue;
      if (te.type === "tool_result") return -1;
      if (te.type === "tool_use") return i;
    }
    return -1;
  }
  const completed = new Set<string>();
  for (let i = existing.length - 1; i >= 0; i -= 1) {
    const te = existing[i];
    if (te.type === "tool_result") {
      if (te.id) completed.add(te.id);
      else break;
      continue;
    }
    if (te.type === "tool_use") {
      if (te.id && completed.has(te.id)) continue;
      return i;
    }
  }
  return -1;
}

function applyToolProgressEvent(
  items: Message[],
  d: Extract<TopicStreamEvent, { type: "tool_progress" }>["data"],
): Message[] {
  let changed = false;
  const next = items.map((m) => {
    if (m.id !== d.messageId || m.status !== "streaming") return m;
    if (typeof d.rev === "number" && d.rev <= (m.streamRev ?? 0)) return m;
    const existing = m.toolEvents ?? [];
    const targetIdx = findProgressTargetIndex(existing, d.toolUseId);
    if (targetIdx < 0) return m;
    changed = true;
    const nextEvents = existing.map((te, idx) =>
      idx === targetIdx ? { ...te, output: d.output, ...(d.input ? { input: d.input } : {}) } : te,
    );
    return {
      ...m,
      toolEvents: nextEvents,
      streamRev: typeof d.rev === "number" ? d.rev : m.streamRev,
    };
  });
  return changed ? next : items;
}

function shouldIgnoreStaleMessageCreated(existing: Message, incoming: Message): boolean {
  if (existing.status !== "streaming") return incoming.status === "streaming";
  if (incoming.status !== "streaming") return false;
  if (incoming.seq !== existing.seq) return incoming.seq < existing.seq;
  const prevRev = existing.streamRev ?? 0;
  const nextRev = incoming.streamRev ?? 0;
  if (nextRev !== prevRev) return nextRev < prevRev;
  return !isEmptyStreaming(existing) && isEmptyStreaming(incoming);
}

export function applyTopicStreamEvent(items: Message[], ev: TopicStreamEvent): Message[] {
  switch (ev.type) {
    case "message_created": {
      const msg = ev.message;
      const existing = items.find((x) => x.id === msg.id);
      if (existing && shouldIgnoreStaleMessageCreated(existing, msg)) return items;
      const next = existing ? items.map((x) => (x.id === msg.id ? msg : x)) : [...items, msg];
      return sortTimelineMessages(next);
    }
    case "message_done": {
      const msg = ev.message;
      const exists = items.some((x) => x.id === msg.id);
      const next = exists ? items.map((x) => (x.id === msg.id ? msg : x)) : [...items, msg];
      return sortTimelineMessages(next);
    }
    case "delta":
      return applyDeltaEvent(items, ev.delta);
    case "tool_event": {
      const d = ev.data;
      let changed = false;
      const next = items.map((m) => {
        if (m.id !== d.messageId || m.status !== "streaming") return m;
        if (typeof d.rev === "number" && d.rev <= (m.streamRev ?? 0)) return m;
        changed = true;
        return {
          ...m,
          toolEvents: [...(m.toolEvents ?? []), d.event],
          streamRev: typeof d.rev === "number" ? d.rev : m.streamRev,
        };
      });
      return changed ? next : items;
    }
    case "tool_progress":
      return applyToolProgressEvent(items, ev.data);
    case "message_works_updated": {
      const { messageId, workRefs } = ev.data;
      let changed = false;
      const next = items.map((m) => {
        if (m.id !== messageId || workRefs.length < (m.workRefs?.length ?? 0)) return m;
        changed = true;
        return { ...m, workRefs };
      });
      return changed ? next : items;
    }
    case "message_usage_updated": {
      const { messageId, usage } = ev.data;
      let changed = false;
      const next = items.map((m) => {
        if (m.id !== messageId) return m;
        changed = true;
        return { ...m, usage: { ...m.usage, ...usage } };
      });
      return changed ? next : items;
    }
    case "message_deleted":
      return items.some((m) => m.id === ev.messageId)
        ? items.filter((m) => m.id !== ev.messageId)
        : items;
  }
}

export function reconcileTopicMessagesSnapshot(
  snapshot: Message[],
  bufferedEvents: TopicStreamEvent[],
): Message[] {
  let next = sortTimelineMessages(snapshot);
  for (const ev of bufferedEvents) {
    next = applyTopicStreamEvent(next, ev);
  }
  return next;
}

function canReuseMessageSnapshot(prev: Message, next: Message): boolean {
  if (
    prev.id !== next.id ||
    prev.seq !== next.seq ||
    prev.status !== next.status ||
    prev.content !== next.content ||
    (prev.updatedAt ?? "") !== (next.updatedAt ?? "") ||
    (prev.eventMeta?.externalId ?? "") !== (next.eventMeta?.externalId ?? "") ||
    (prev.streamRev ?? 0) !== (next.streamRev ?? 0) ||
    (prev.errorText ?? "") !== (next.errorText ?? "") ||
    (prev.approvalId ?? "") !== (next.approvalId ?? "") ||
    (prev.pingReason ?? "") !== (next.pingReason ?? "") ||
    (prev.routingNote ?? "") !== (next.routingNote ?? "") ||
    (prev.workRefs?.length ?? 0) !== (next.workRefs?.length ?? 0) ||
    (prev.attachments?.length ?? 0) !== (next.attachments?.length ?? 0) ||
    (prev.action?.action ?? "") !== (next.action?.action ?? "") ||
    (prev.action?.targets?.length ?? 0) !== (next.action?.targets?.length ?? 0) ||
    (prev.action?.dispatches?.length ?? 0) !== (next.action?.dispatches?.length ?? 0) ||
    (prev.toolEvents?.length ?? 0) !== (next.toolEvents?.length ?? 0)
  ) {
    return false;
  }
  if (prev.status === "streaming") {
    return (prev.thinking ?? "") === (next.thinking ?? "");
  }
  // If we already hold full steps and the refresh returned slimmed steps, keep the fuller copy.
  if (!prev.toolEventsSlimmed && next.toolEventsSlimmed) {
    return true;
  }
  if (Boolean(prev.toolEventsSlimmed) !== Boolean(next.toolEventsSlimmed)) {
    return false;
  }
  return (prev.usage?.inputTokens ?? 0) === (next.usage?.inputTokens ?? 0) &&
    (prev.usage?.outputTokens ?? 0) === (next.usage?.outputTokens ?? 0);
}

/**
 * Preserves object and array identity for unchanged messages when a background snapshot
 * refreshes cached topic data, preventing unnecessary React.memo invalidation across rows.
 */
export function stabilizeReconciledMessages(
  prevItems: readonly Message[],
  nextItems: Message[],
): Message[] {
  if (prevItems.length === 0 || nextItems.length === 0) return nextItems;
  const prevById = new Map<string, Message>();
  for (const m of prevItems) prevById.set(m.id, m);

  let sameArray = prevItems.length === nextItems.length;
  let reusedAny = false;
  const out: Message[] = [];
  for (let i = 0; i < nextItems.length; i += 1) {
    const nextMsg = nextItems[i];
    const prevMsg = prevById.get(nextMsg.id);
    if (prevMsg && canReuseMessageSnapshot(prevMsg, nextMsg)) {
      out.push(prevMsg);
      reusedAny = true;
      if (sameArray && prevItems[i] !== prevMsg) sameArray = false;
    } else {
      out.push(nextMsg);
      sameArray = false;
    }
  }
  if (sameArray) return prevItems as Message[];
  return reusedAny ? out : nextItems;
}
