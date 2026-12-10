/**
 * F252 Phase E — Thread-level Replay Event Fetcher
 *
 * Fetches all sealed sessions for a thread and merges their events
 * into a single time-sorted stream for thread-level replay.
 *
 * AC-E2: "同一 thread 下所有 session 按时间串联"
 */

import type { ChatMessage } from '@/stores/chat-types';
import { findEarliestMessageByCursor, getMessageTimelineCursorTime } from '@/stores/message-timeline';
import { apiFetch } from '@/utils/api-client';
import { mergeSessionEvents } from './merge-session-events';
import { mergeHubMessagesWithTranscriptSupplements } from './thread-message-events';
import type { RawTranscriptEvent } from './types';

// Re-export for convenience
export { mergeSessionEvents } from './merge-session-events';

export interface ThreadReplayEvents {
  events: RawTranscriptEvent[];
  /** Some optional transcript detail could not be loaded. */
  partial: boolean;
  /** Cursor for loading an older canonical message window. */
  nextBefore?: string;
  /** Optional transcript supplements were capped or unavailable. */
  transcriptPartial?: boolean;
}

export interface ThreadReplayOptions {
  signal?: AbortSignal;
  maxEventsPerSession?: number;
  maxMessages?: number;
  before?: string;
  includeSessions?: boolean;
  onProgress?: (result: ThreadReplayEvents) => void;
}

type TranscriptSourcePlaceholder = { eventNo: number; oversized: true };

// ---------------------------------------------------------------------------
// API interaction (integration layer)
// ---------------------------------------------------------------------------

/**
 * Fetch all sealed session IDs for a thread.
 */
async function fetchThreadSessionIds(threadId: string, signal?: AbortSignal): Promise<string[]> {
  const res = await apiFetch(`/api/threads/${encodeURIComponent(threadId)}/sessions`, { signal });
  if (!res.ok) {
    throw new Error(`Failed to fetch thread sessions: ${res.status}`);
  }
  const data = (await res.json()) as {
    sessions?: Array<{ id: string; status: 'active' | 'sealing' | 'sealed' }>;
  };
  // Only replay sealed sessions — active/sealing sessions have incomplete events
  return (data.sessions ?? []).filter((s) => s.status === 'sealed').map((s) => s.id);
}

/**
 * Fetch all events for a single session (handles pagination).
 */
async function fetchSessionEvents(
  sessionId: string,
  signal: AbortSignal | undefined,
  maxEvents: number,
): Promise<ThreadReplayEvents> {
  const all: RawTranscriptEvent[] = [];
  let partial = false;
  let cursorEventNo: number | undefined;
  const seenCursors = new Set<number>();
  let fetched = 0;

  try {
    for (let page = 0; page < 10 && fetched < maxEvents; page++) {
      const params = new URLSearchParams({ view: 'raw', limit: String(Math.min(200, maxEvents - fetched)) });
      if (cursorEventNo != null) params.set('cursor', String(cursorEventNo));

      const res = await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/events?${params.toString()}`, {
        signal,
      });
      if (!res.ok) {
        throw new Error(`Failed to fetch session ${sessionId} events: ${res.status}`);
      }

      const data = (await res.json()) as {
        events: Array<RawTranscriptEvent | TranscriptSourcePlaceholder>;
        nextCursor?: { eventNo: number };
      };

      fetched += data.events.length;
      for (const event of data.events) {
        if ('oversized' in event) partial = true;
        else all.push(event);
      }
      if (!data.nextCursor) break;
      if (seenCursors.has(data.nextCursor.eventNo) || fetched >= maxEvents || page === 9) {
        partial = true;
        break;
      }
      seenCursors.add(data.nextCursor.eventNo);
      cursorEventNo = data.nextCursor.eventNo;
    }
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error;
    // Retain any readable pages from this session; the Hub conversation is
    // fetched independently and still fails hard if its source is unavailable.
    partial = true;
  }

  return { events: all, partial };
}

/**
 * Fetch Hub message history for a thread.
 *
 * This is the canonical conversation timeline: it includes user turns and all
 * cat bubbles. Session transcripts are per-cat runtime logs and are used only
 * as supplemental event detail.
 */
async function fetchThreadMessages(
  threadId: string,
  signal: AbortSignal | undefined,
  maxMessages: number,
  initialBefore?: string,
): Promise<{ messages: ChatMessage[]; nextBefore?: string }> {
  const pages: ChatMessage[][] = [];
  const seenCursors = new Set<string>();
  let before = initialBefore;
  if (before) seenCursors.add(before);

  let count = 0;
  let nextBefore: string | undefined;
  while (count < maxMessages) {
    const params = new URLSearchParams({ threadId, limit: '200' });
    if (before) params.set('before', before);

    const res = await apiFetch(`/api/messages?${params.toString()}`, { signal });
    if (!res.ok) {
      throw new Error(`Failed to fetch thread messages: ${res.status}`);
    }
    const data = (await res.json()) as { messages?: ChatMessage[]; hasMore?: boolean };
    const messages = data.messages ?? [];
    count += messages.length;

    if (messages.length > 0) pages.unshift(messages);
    if (count >= maxMessages) {
      const visible = pages.flat().slice(-maxMessages);
      const oldest = findEarliestMessageByCursor(visible);
      if (oldest && (data.hasMore || count > maxMessages)) {
        nextBefore = `${getMessageTimelineCursorTime(oldest)}:${oldest.id}`;
      }
      break;
    }
    if (!data.hasMore || messages.length === 0) break;

    const oldest = findEarliestMessageByCursor(messages);
    if (!oldest) break;
    const cursor = `${getMessageTimelineCursorTime(oldest)}:${oldest.id}`;
    if (seenCursors.has(cursor)) break;
    seenCursors.add(cursor);
    before = cursor;
  }

  return { messages: pages.flat().slice(-maxMessages), nextBefore };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Fetch canonical Hub messages plus available sealed-session detail. Optional
 * source failures are explicit partial results; message-history failures reject.
 */
export async function fetchThreadReplayEvents(
  threadId: string,
  {
    signal,
    maxEventsPerSession = 1_000,
    maxMessages = 200,
    before,
    includeSessions = true,
    onProgress,
  }: ThreadReplayOptions = {},
): Promise<ThreadReplayEvents> {
  const eventLimit = Math.max(1, Math.min(maxEventsPerSession, 5_000));
  const messageLimit = Math.max(1, Math.min(maxMessages, 1_000));
  const messageWindow = await fetchThreadMessages(threadId, signal, messageLimit, before);
  const sessionEventSets: ThreadReplayEvents[] = [];
  const result = (): ThreadReplayEvents => ({
    events: mergeHubMessagesWithTranscriptSupplements(
      messageWindow.messages,
      mergeSessionEvents(sessionEventSets.map((set) => set.events)),
      threadId,
    ),
    partial: messageWindow.nextBefore !== undefined || sessionEventSets.some((set) => set.partial),
    nextBefore: messageWindow.nextBefore,
    transcriptPartial: sessionEventSets.some((set) => set.partial),
  });
  if (!includeSessions) return result();

  onProgress?.(result());
  try {
    const ids = await fetchThreadSessionIds(threadId, signal);
    for (let i = 0; i < ids.length; i += 2) {
      signal?.throwIfAborted();
      const batch = await Promise.all(ids.slice(i, i + 2).map((id) => fetchSessionEvents(id, signal, eventLimit)));
      signal?.throwIfAborted();
      sessionEventSets.push(...batch);
      if (i + 2 < ids.length && batch.some((set) => set.events.length)) onProgress?.(result());
    }
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error;
    sessionEventSets.push({ events: [], partial: true });
  }
  return result();
}

export async function fetchOlderThreadReplayEvents(
  threadId: string,
  before: string,
  { signal, maxMessages = 200 }: Pick<ThreadReplayOptions, 'signal' | 'maxMessages'> = {},
): Promise<ThreadReplayEvents> {
  const messageLimit = Math.max(1, Math.min(maxMessages, 1_000));
  const messageWindow = await fetchThreadMessages(threadId, signal, messageLimit, before);
  return {
    events: mergeHubMessagesWithTranscriptSupplements(messageWindow.messages, [], threadId),
    partial: messageWindow.nextBefore !== undefined,
    nextBefore: messageWindow.nextBefore,
  };
}
