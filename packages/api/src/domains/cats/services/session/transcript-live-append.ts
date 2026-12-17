/**
 * One active session's appends to events.live.jsonl, in append order.
 *
 * An event stays in memory only until its live line is written. Appends that
 * are in flight or failed stay pending, and later lines wait behind them, so
 * the live file plus the pending events is always the session's complete
 * ordered record without retaining the complete persisted history in memory.
 *
 * Readers that merge the live file with the pending events (seal, active reads)
 * hold those entries by reference through a watch, together with every append
 * that arrives while they run: an entry written meanwhile is matched on its
 * append number, and an entry given back meanwhile is left out. A failed append
 * is cut back off the file. If that fails, its retry resumes at the first byte
 * that did not reach the file.
 */

import { appendFile, type FileHandle, mkdir, open, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { transcriptEventFingerprint } from './TranscriptEventEnvelope.js';
import type { CompactTranscriptEvent } from './transcript-index/transcript-invocation-index-types.js';

export interface BufferedEvent {
  eventNo: number;
  timestamp: number;
  invocationId?: string;
  event: Record<string, unknown>;
}

/** An appended event, kept until its live line is written and no reader holds it. */
export interface PendingEvent {
  /**
   * Position in this log's append order, written into the live line. Never
   * reused: a given-back append leaves a gap that readers renumber away, and an
   * entry a reader took keeps matching its line once that is written.
   */
  readonly eventNo: number;
  readonly timestamp: number;
  readonly invocationId?: string;
  /** The live line, built when the event was appended (it is what the caller handed over). */
  readonly line: string;
  state: 'pending' | 'written' | 'dropped';
  /** File boundary before a failed write. Only this session's serialized writer can advance its tail. */
  retryFrom?: LiveTail;
  /** Decoded by the first read that needs it and shared by later reads, which must not modify it. */
  decoded?: BufferedEvent;
  /** The session-independent part of the invocation-index projection, computed by the first index read. */
  compact?: { hash: string; event: Record<string, unknown>; filesTouched: CompactTranscriptEvent['filesTouched'] };
}

export interface LiveAppendSession {
  sessionId: string;
  threadId: string;
  catId: string;
  cliSessionId?: string;
}

/** Entries a reader holds: those unwritten when it opened the watch, then every later append. */
export interface LiveAppendWatch {
  readonly entries: readonly PendingEvent[];
  close(): void;
}

interface LiveTail {
  size: number;
  /** The file ends inside a line: a process died mid-append, or a failed append could not be cut back. */
  partial: boolean;
}

async function readLiveTail(path: string): Promise<LiveTail> {
  let file: FileHandle;
  try {
    file = await open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { size: 0, partial: false };
    throw error;
  }
  try {
    const { size } = await file.stat();
    if (size === 0) return { size, partial: false };
    const last = Buffer.alloc(1);
    await file.read(last, 0, 1, size - 1);
    return { size, partial: last[0] !== 0x0a };
  } finally {
    await file.close();
  }
}

/** The entry as readers see it. */
export function bufferedEvent(entry: PendingEvent): BufferedEvent {
  entry.decoded ??= {
    eventNo: entry.eventNo,
    timestamp: entry.timestamp,
    ...(entry.invocationId !== undefined ? { invocationId: entry.invocationId } : {}),
    event: (JSON.parse(entry.line) as { event: Record<string, unknown> }).event,
  };
  return entry.decoded;
}

/** Released head slots are cut off the queue once there are this many and they are at least half of it. */
const QUEUE_COMPACT_AT = 1024;

export class LiveAppendLog {
  private nextEventNo = 0;
  private appended = 0;
  private changes = 0;
  /**
   * Append order. Slots before `head` are released (written or given back);
   * `queue[head]` is always pending.
   */
  private queue: (PendingEvent | undefined)[] = [];
  private head = 0;
  private writes: Promise<void> = Promise.resolve();
  /** Unknown until this log first writes, and again after a failed append it could not cut back. */
  private tail: LiveTail | undefined;
  private readonly watches = new Set<PendingEvent[]>();

  /** Events appended since the session was last sealed, given-back ones excluded. */
  get eventCount(): number {
    return this.appended;
  }

  /** Changes on every append and every give-back: a reader whose merge saw the same value saw the whole record. */
  get revision(): number {
    return this.changes;
  }

  /** Reserve the next position; throws before reserving when the event's line cannot be built. */
  reserve(session: LiveAppendSession, event: Record<string, unknown>, invocationId?: string): PendingEvent {
    const eventNo = this.nextEventNo;
    const timestamp = Date.now();
    const envelope = JSON.stringify({
      v: 1,
      t: timestamp,
      threadId: session.threadId,
      catId: session.catId,
      sessionId: session.sessionId,
      // Telemetry events stay under Host session identity only; neither the
      // live append nor the sealing rebuild may reintroduce the raw provider
      // session id.
      ...(session.cliSessionId && event.type !== 'tool_surface_telemetry'
        ? { cliSessionId: session.cliSessionId }
        : {}),
      invocationId,
      eventNo,
    });
    const entry: PendingEvent = {
      eventNo,
      timestamp,
      ...(invocationId !== undefined ? { invocationId } : {}),
      line: `${envelope.slice(0, -1)},"event":${JSON.stringify(event)}}`,
      state: 'pending',
    };
    this.nextEventNo += 1;
    this.appended += 1;
    this.changes += 1;
    this.queue.push(entry);
    for (const entries of this.watches) entries.push(entry);
    return entry;
  }

  /** Give back an append whose write failed. Its number is not reused. */
  rollback(entry: PendingEvent): void {
    if (entry.state !== 'pending') return;
    entry.state = 'dropped';
    this.appended -= 1;
    this.changes += 1;
    this.advance();
  }

  /** Write `entry` and every pending line before it. Rejects with the write error; the queue stays usable. */
  write(sessionDir: string, entry: PendingEvent): Promise<void> {
    return this.enqueue(() => this.writeThrough(sessionDir, entry));
  }

  /** Settles when every write queued so far has finished. */
  drained(): Promise<void> {
    return this.writes;
  }

  /** Events whose live lines are not written yet: the suffix of the session's record. */
  unwritten(): PendingEvent[] {
    const entries: PendingEvent[] = [];
    for (let index = this.head; index < this.queue.length; index += 1) {
      const entry = this.queue[index];
      if (entry?.state === 'pending') entries.push(entry);
    }
    return entries;
  }

  /** Hold the unwritten entries and every later append until `close`. */
  watch(): LiveAppendWatch {
    const entries = this.unwritten();
    this.watches.add(entries);
    return {
      entries,
      close: () => {
        this.watches.delete(entries);
      },
    };
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const attempt = this.writes.then(task);
    this.writes = attempt.catch(() => {});
    return attempt;
  }

  /** Release the slots of written and given-back entries at the head, so their events can be collected. */
  private advance(): void {
    while (this.head < this.queue.length && this.queue[this.head]?.state !== 'pending') {
      this.queue[this.head] = undefined;
      this.head += 1;
    }
    if (this.head === this.queue.length) {
      this.queue = [];
      this.head = 0;
    } else if (this.head >= QUEUE_COMPACT_AT && this.head * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
  }

  /** Write pending lines in order up to `entry`; stop at the first failure so order is kept. */
  private async writeThrough(sessionDir: string, entry: PendingEvent): Promise<void> {
    if (entry.state !== 'pending') return;
    const livePath = join(sessionDir, 'events.live.jsonl');
    await mkdir(sessionDir, { recursive: true });
    let tail = this.tail ?? (await readLiveTail(livePath));
    this.tail = tail;
    for (let next = this.queue[this.head]; next && next.eventNo <= entry.eventNo; next = this.queue[this.head]) {
      const start = next.retryFrom && next.retryFrom.size <= tail.size ? next.retryFrom : tail;
      const data = `${start.partial ? '\n' : ''}${next.line}\n`;
      const written = tail.size - start.size;
      const bytes = Buffer.byteLength(data);
      try {
        if (written < bytes) await appendFile(livePath, written ? Buffer.from(data).subarray(written) : data, 'utf-8');
      } catch (error) {
        next.retryFrom = start;
        await this.cutBack(livePath, start);
        throw error;
      }
      tail = { size: start.size + bytes, partial: false };
      this.tail = tail;
      next.state = 'written';
      this.advance();
    }
  }

  /**
   * A failed append may still have put part or all of its record on disk.
   * Cut the file back to its size before the append, so the retry writes the
   * record once and a given-back record is not left behind.
   */
  private async cutBack(livePath: string, before: LiveTail): Promise<void> {
    this.tail = undefined;
    try {
      const { size } = await stat(livePath);
      if (size < before.size) return;
      if (size > before.size) await truncate(livePath, before.size);
      this.tail = before;
    } catch {
      // The retry re-reads the file size and completes the record from its saved byte boundary.
    }
  }
}

function bufferedEventFingerprint(event: BufferedEvent): string {
  return transcriptEventFingerprint({
    t: event.timestamp,
    ...(event.invocationId !== undefined ? { invocationId: event.invocationId } : {}),
    event: event.event,
  });
}

/**
 * Complete the live record with the held entries whose lines it does not
 * contain. Lines are written strictly in append order, so those entries are
 * the record's suffix. A held entry whose line the read already saw matches it
 * on its append number and fingerprint; counts keep legitimately repeated
 * events. Given-back entries are left out.
 */
export function appendUnwrittenEvents(liveEvents: BufferedEvent[], entries: readonly PendingEvent[]): BufferedEvent[] {
  const held = entries.filter((entry) => entry.state !== 'dropped').map(bufferedEvent);
  const key = (event: BufferedEvent) => `${event.eventNo}\u0000${bufferedEventFingerprint(event)}`;
  const heldNumbers = new Set(held.map((event) => event.eventNo));
  const seenNumbers = new Set<number>();
  const seen = new Map<string, number>();
  for (const event of liveEvents) {
    if (!heldNumbers.has(event.eventNo)) continue;
    seenNumbers.add(event.eventNo);
    const eventKey = key(event);
    seen.set(eventKey, (seen.get(eventKey) ?? 0) + 1);
  }
  const unwritten = held.filter((event) => {
    if (!seenNumbers.has(event.eventNo)) return true;
    const eventKey = key(event);
    const count = seen.get(eventKey) ?? 0;
    if (count === 0) return true;
    seen.set(eventKey, count - 1);
    return false;
  });
  return [...liveEvents, ...unwritten].map((event, eventNo) => ({ ...event, eventNo }));
}

/** A cleanup failure can leave an older live prefix beside the complete archive. */
export function appendAfterPublishedEvents(published: BufferedEvent[], active: BufferedEvent[]): BufferedEvent[] {
  const remaining = new Map<string, number>();
  for (const event of published) {
    const key = bufferedEventFingerprint(event);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const suffix = active.filter((event) => {
    const key = bufferedEventFingerprint(event);
    const count = remaining.get(key) ?? 0;
    if (count === 0) return true;
    remaining.set(key, count - 1);
    return false;
  });
  return [...published, ...suffix].map((event, eventNo) => ({ ...event, eventNo }));
}
