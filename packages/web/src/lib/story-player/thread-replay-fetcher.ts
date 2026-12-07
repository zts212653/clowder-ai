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
}

type TranscriptSourcePlaceholder = { eventNo: number; oversized: true };

// ---------------------------------------------------------------------------
// API interaction (integration layer)
// ---------------------------------------------------------------------------

/**
 * Fetch all sealed session IDs for a thread.
 */
async function fetchThreadSessionIds(threadId: string): Promise<string[]> {
  const res = await apiFetch(`/api/threads/${threadId}/sessions`);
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
async function fetchSessionEvents(sessionId: string): Promise<ThreadReplayEvents> {
  const all: RawTranscriptEvent[] = [];
  let partial = false;
  let cursorEventNo: number | undefined;

  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const params = new URLSearchParams({ view: 'raw', limit: '200' });
      if (cursorEventNo != null) params.set('cursor', String(cursorEventNo));

      const res = await apiFetch(`/api/sessions/${sessionId}/events?${params.toString()}`);
      if (!res.ok) {
        throw new Error(`Failed to fetch session ${sessionId} events: ${res.status}`);
      }

      const data = (await res.json()) as {
        events: Array<RawTranscriptEvent | TranscriptSourcePlaceholder>;
        nextCursor?: { eventNo: number };
      };

      for (const event of data.events) {
        if ('oversized' in event) partial = true;
        else all.push(event);
      }
      if (!data.nextCursor) break;
      cursorEventNo = data.nextCursor.eventNo;
    }
  } catch {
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
async function fetchThreadMessages(threadId: string): Promise<ChatMessage[]> {
  const pages: ChatMessage[][] = [];
  const seenCursors = new Set<string>();
  let before: string | undefined;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const params = new URLSearchParams({ threadId, limit: '10000' });
    if (before) params.set('before', before);

    const res = await apiFetch(`/api/messages?${params.toString()}`);
    if (!res.ok) {
      throw new Error(`Failed to fetch thread messages: ${res.status}`);
    }
    const data = (await res.json()) as { messages?: ChatMessage[]; hasMore?: boolean };
    const messages = data.messages ?? [];

    if (messages.length > 0) pages.unshift(messages);
    if (!data.hasMore || messages.length === 0) break;

    const oldest = findEarliestMessageByCursor(messages);
    if (!oldest) break;
    const nextBefore = `${getMessageTimelineCursorTime(oldest)}:${oldest.id}`;
    if (seenCursors.has(nextBefore)) break;
    seenCursors.add(nextBefore);
    before = nextBefore;
  }

  return pages.flat();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Fetch canonical Hub messages plus available sealed-session detail. Optional
 * source failures are explicit partial results; message-history failures reject.
 */
export async function fetchThreadReplayEvents(threadId: string): Promise<ThreadReplayEvents> {
  const [messages, sessionEventSets] = await Promise.all([
    fetchThreadMessages(threadId),
    fetchThreadSessionIds(threadId)
      .then((ids) => Promise.all(ids.map(fetchSessionEvents)))
      .catch((): ThreadReplayEvents[] => [{ events: [], partial: true }]),
  ]);

  return {
    events: mergeHubMessagesWithTranscriptSupplements(
      messages,
      mergeSessionEvents(sessionEventSets.map((set) => set.events)),
      threadId,
    ),
    partial: sessionEventSets.some((set) => set.partial),
  };
}
