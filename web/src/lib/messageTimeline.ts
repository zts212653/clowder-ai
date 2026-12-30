import type { Message, ToolEvent } from "./api.ts";

export type MessageTimelineBlock =
  | {
      kind: "steps";
      id: string;
      events: ToolEvent[];
      includeLegacyThinking: boolean;
      hasTrailingContent: boolean;
      hasPendingTools: boolean;
      isLastSteps: boolean;
      elapsedMs?: number;
      startMs?: number;
    }
  | {
      kind: "text";
      id: string;
      text: string;
      isLastText: boolean;
    }
  | {
      kind: "steer";
      id: string;
      senderName: string;
      preview: string;
      refMessageId?: string;
      timestamp: string;
    };

function parseTimestampMs(raw?: string): number | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Formats a duration in milliseconds for process step summaries and individual rows.
 * Rounds total seconds cleanly so boundaries like 59.95s or 1m59.6s never render as "60.0s" or "1m60s".
 */
export function formatStepDuration(ms?: number): string {
  if (!ms || ms <= 0 || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 59950) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec >= 3600) {
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    return m > 0 ? `${h}h${m}m` : `${h}h`;
  }
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m${s}s`;
}

/**
 * Computes the wall-clock elapsed duration for a steps group from the preceding timeline anchor
 * (message creation or previous phase end) through the last event completion in the group.
 * Returns elapsedMs=undefined when no event timestamps are available so legacy callers can fall back.
 */
export function computeStepsElapsedMs(
  events: ToolEvent[],
  anchorMs: number | null,
): { elapsedMs?: number; startMs: number | null; endMs: number | null } {
  let minStart: number | null = null;
  let maxEnd: number | null = null;

  for (const ev of events) {
    const ts = parseTimestampMs(ev.timestamp);
    if (ts === null) continue;
    const dur =
      typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) && ev.durationMs > 0
        ? ev.durationMs
        : 0;
    let evStart: number;
    let evEnd: number;
    if (ev.type === "tool_result") {
      evEnd = ts;
      evStart = ts - dur;
    } else {
      evStart = ts;
      evEnd = ts + dur;
    }
    if (minStart === null || evStart < minStart) minStart = evStart;
    if (maxEnd === null || evEnd > maxEnd) maxEnd = evEnd;
  }

  if (minStart === null || maxEnd === null) {
    return { elapsedMs: undefined, startMs: null, endMs: null };
  }

  const startMs = anchorMs !== null ? Math.min(anchorMs, minStart) : minStart;
  const span = Math.round(maxEnd - startMs);
  return {
    elapsedMs: span > 0 ? span : undefined,
    startMs,
    endMs: maxEnd,
  };
}

function annotateTimelineBlocks(
  blocks: MessageTimelineBlock[],
  createdAt?: string,
): void {
  let seenTrailingContent = false;
  let markedLastSteps = false;
  let markedLastText = false;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.kind === "text") {
      if (!markedLastText) {
        b.isLastText = true;
        markedLastText = true;
      }
      seenTrailingContent = true;
    } else if (b.kind === "steer") {
      seenTrailingContent = true;
    } else if (b.kind === "steps") {
      b.hasTrailingContent = seenTrailingContent;
      b.hasPendingTools = stepsBlockHasPendingTools(b.events);
      if (!markedLastSteps) {
        b.isLastSteps = true;
        markedLastSteps = true;
      }
    }
  }

  let anchorMs = parseTimestampMs(createdAt);
  for (const b of blocks) {
    if (b.kind === "steer") {
      const steerTs = parseTimestampMs(b.timestamp);
      if (steerTs !== null) {
        anchorMs = anchorMs === null ? steerTs : Math.max(anchorMs, steerTs);
      }
    } else if (b.kind === "steps") {
      const span = computeStepsElapsedMs(b.events, anchorMs);
      b.elapsedMs = span.elapsedMs;
      b.startMs = span.startMs ?? anchorMs ?? undefined;
      if (span.endMs !== null) {
        anchorMs = anchorMs === null ? span.endMs : Math.max(anchorMs, span.endMs);
      }
    }
  }
}

/**
 * Splits a single agent message into an interleaved chronological timeline of
 * prose segments, process/tool groups, and human steer dividers.
 * Legacy messages (without textOffset metadata) degrade cleanly to [steps, text].
 */
export function buildMessageTimeline(
  message: Pick<Message, "content" | "thinking" | "toolEvents"> &
    Partial<Pick<Message, "createdAt">>,
): MessageTimelineBlock[] {
  const content = message.content ?? "";
  const events = message.toolEvents ?? [];
  const hasLegacyThinking = Boolean(
    message.thinking &&
      message.thinking.trim().length > 0 &&
      !events.some((ev) => ev.type === "thinking"),
  );

  const blocks: MessageTimelineBlock[] = [];
  const toolOwnerBlock = new Map<string, Extract<MessageTimelineBlock, { kind: "steps" }>>();
  const pendingToolIds = new Set<string>();
  let pendingSteps: ToolEvent[] = [];
  let cursor = 0;
  let stepsCounter = 0;
  let textCounter = 0;

  const flushSteps = () => {
    const includeLegacy = stepsCounter === 0 && hasLegacyThinking;
    if (pendingSteps.length === 0 && !includeLegacy) return;
    const block: Extract<MessageTimelineBlock, { kind: "steps" }> = {
      kind: "steps",
      id: `steps-${stepsCounter++}`,
      events: pendingSteps,
      includeLegacyThinking: includeLegacy,
      hasTrailingContent: false,
      hasPendingTools: false,
      isLastSteps: false,
    };
    for (const id of pendingToolIds) toolOwnerBlock.set(id, block);
    pendingToolIds.clear();
    pendingSteps = [];
    blocks.push(block);
  };

  const emitTextSlice = (endOffset: number) => {
    const clamped = Math.max(cursor, Math.min(endOffset, content.length));
    if (clamped <= cursor) return;
    const slice = content.slice(cursor, clamped);
    cursor = clamped;
    const trimmed = slice.trim();
    if (!trimmed) return;
    flushSteps();
    blocks.push({ kind: "text", id: `text-${textCounter++}`, text: trimmed, isLastText: false });
  };

  for (const ev of events) {
    if (ev.type === "tool_result" && ev.id) {
      const owner = toolOwnerBlock.get(ev.id);
      if (owner) {
        owner.events.push(ev);
        continue;
      }
      if (pendingToolIds.has(ev.id)) {
        pendingSteps.push(ev);
        continue;
      }
    }
    if (typeof ev.textOffset === "number" && ev.textOffset > cursor) {
      emitTextSlice(ev.textOffset);
    }
    if (ev.type === "steer") {
      flushSteps();
      blocks.push({
        kind: "steer",
        id: ev.id || `steer-${blocks.length}`,
        senderName: (ev.input ?? "").trim(),
        preview: (ev.output ?? "").trim(),
        refMessageId: ev.refMessageId || undefined,
        timestamp: ev.timestamp,
      });
      continue;
    }
    if (ev.type === "tool_use" && ev.id) pendingToolIds.add(ev.id);
    pendingSteps.push(ev);
  }

  flushSteps();
  if (cursor < content.length) {
    const tail = content.slice(cursor).trim();
    if (tail.length > 0) {
      blocks.push({ kind: "text", id: `text-${textCounter++}`, text: tail, isLastText: false });
    }
  }

  annotateTimelineBlocks(blocks, message.createdAt);
  return blocks;
}

/**
 * Separates leading process-only blocks before the first prose segment from the
 * message-level collapsible body so an agent reply renders at most one fold control
 * at the bottom instead of splitting mid-message when tools interleave with prose.
 */
export function splitLeadingProcessBlocks(blocks: readonly MessageTimelineBlock[]): {
  leading: MessageTimelineBlock[];
  body: MessageTimelineBlock[];
} {
  const firstTextIdx = blocks.findIndex((b) => b.kind === "text");
  if (firstTextIdx < 0) {
    return { leading: [...blocks], body: [] };
  }
  return {
    leading: blocks.slice(0, firstTextIdx),
    body: blocks.slice(firstTextIdx),
  };
}

export type AgentProcessSegment =
  | {
      kind: "fold";
      id: string;
      blocks: MessageTimelineBlock[];
      stepCount: number;
      toolCallCount: number;
      elapsedMs?: number;
      earlierStreaming: boolean;
    }
  | {
      kind: "block";
      block: MessageTimelineBlock;
      originalIndex: number;
    };

export interface PartitionAgentProcessOptions {
  streaming?: boolean;
  interrupted?: boolean;
  hasError?: boolean;
}

function summarizeFoldSlice(blocks: readonly MessageTimelineBlock[]): {
  stepCount: number;
  toolCallCount: number;
  elapsedMs?: number;
} {
  let stepCount = 0;
  let toolCallCount = 0;
  let minStart: number | null = null;
  let maxEnd: number | null = null;

  for (const b of blocks) {
    if (b.kind !== "steps") continue;
    stepCount++;
    for (const ev of b.events) {
      if (ev.type === "tool_use") toolCallCount++;
      const ts = parseTimestampMs(ev.timestamp);
      if (ts === null) continue;
      const dur =
        typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) && ev.durationMs > 0
          ? ev.durationMs
          : 0;
      const evStart = ev.type === "tool_result" ? ts - dur : ts;
      const evEnd = ev.type === "tool_result" ? ts : ts + dur;
      if (minStart === null || evStart < minStart) minStart = evStart;
      if (maxEnd === null || evEnd > maxEnd) maxEnd = evEnd;
    }
  }

  const elapsedMs =
    minStart !== null && maxEnd !== null && maxEnd > minStart
      ? Math.round(maxEnd - minStart)
      : undefined;

  return { stepCount, toolCallCount, elapsedMs };
}

/**
 * Single-pass O(N) partition of an agent message timeline into collapsible
 * multi-step process segments and always-visible blocks.
 * Never swallows steer dividers, pending/active tools, the final answer, or
 * (when there is no final prose / interrupted / errored) the latest readable
 * narration and trailing step. Single-group and legacy messages stay untouched.
 */
export function partitionAgentProcessBlocks(
  blocks: readonly MessageTimelineBlock[],
  opts: PartitionAgentProcessOptions = {},
): AgentProcessSegment[] {
  let totalSteps = 0;
  let lastTextIdx = -1;
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].kind === "steps") totalSteps++;
    else if (blocks[i].kind === "text") lastTextIdx = i;
  }
  if (totalSteps < 2) {
    return blocks.map((block, originalIndex) => ({ kind: "block", block, originalIndex }));
  }

  const isStreaming = Boolean(opts.streaming);
  const preserveLastStep = Boolean(opts.interrupted || opts.hasError);
  const out: AgentProcessSegment[] = [];

  const emitRun = (start: number, end: number, barrier: "steer" | "pending" | "none") => {
    if (start >= end) return;
    let keepFrom = end;

    if (barrier === "steer") {
      if (lastTextIdx >= start && lastTextIdx < end) {
        keepFrom = lastTextIdx;
      }
    } else if (barrier === "pending") {
      if (blocks[end - 1].kind === "text") {
        keepFrom = end - 1;
      }
    } else if (barrier === "none") {
      if (blocks[end - 1].kind === "text" && !preserveLastStep) {
        keepFrom = end - 1;
      } else {
        let lastStepIdx = -1;
        for (let i = end - 1; i >= start; i--) {
          if (blocks[i].kind === "steps") {
            lastStepIdx = i;
            break;
          }
        }
        if (lastStepIdx >= 0) {
          keepFrom = lastStepIdx;
          if (keepFrom > start && blocks[keepFrom - 1].kind === "text") {
            keepFrom -= 1;
          }
        }
      }
    }

    if (keepFrom > start) {
      const slice = blocks.slice(start, keepFrom);
      const stats = summarizeFoldSlice(slice);
      if (stats.stepCount >= 2) {
        out.push({
          kind: "fold",
          id: `process-fold-${start}`,
          blocks: slice,
          stepCount: stats.stepCount,
          toolCallCount: stats.toolCallCount,
          elapsedMs: stats.elapsedMs,
          earlierStreaming: isStreaming,
        });
      } else {
        for (let i = start; i < keepFrom; i++) {
          out.push({ kind: "block", block: blocks[i], originalIndex: i });
        }
      }
    }

    for (let i = keepFrom; i < end; i++) {
      out.push({ kind: "block", block: blocks[i], originalIndex: i });
    }
  };

  let runStart = 0;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind === "steer" || (b.kind === "steps" && b.hasPendingTools)) {
      emitRun(runStart, i, b.kind === "steer" ? "steer" : "pending");
      out.push({ kind: "block", block: b, originalIndex: i });
      runStart = i + 1;
    }
  }
  emitRun(runStart, blocks.length, "none");
  return out;
}

function stepsBlockHasPendingTools(events: ToolEvent[]): boolean {
  const pending: Array<{ id: string; toolName: string }> = [];
  for (const ev of events) {
    if (ev.type === "tool_use") {
      pending.push({ id: ev.id ?? "", toolName: ev.toolName ?? "" });
    } else if (ev.type === "tool_result") {
      let matchIdx = -1;
      if (ev.id) {
        for (let i = pending.length - 1; i >= 0; i--) {
          if (pending[i].id === ev.id) {
            matchIdx = i;
            break;
          }
        }
      }
      if (matchIdx < 0) {
        for (let i = pending.length - 1; i >= 0; i--) {
          if (!ev.toolName || pending[i].toolName === ev.toolName) {
            matchIdx = i;
            break;
          }
        }
      }
      if (matchIdx >= 0) {
        pending.splice(matchIdx, 1);
      }
    }
  }
  return pending.length > 0;
}
