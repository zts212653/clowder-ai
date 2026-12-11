import type { FileHandle } from 'node:fs/promises';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { InvocationTrajectorySummary } from '@cat-cafe/shared';
import { normalizeTranscriptEvent } from '../TranscriptEventEnvelope.js';
import type { TranscriptEvent } from '../TranscriptReader.js';
import { InvocationSummaryAccumulator } from './InvocationSummaryAccumulator.js';
import { compactTranscriptEvent } from './transcript-invocation-compact-event.js';
import type {
  CompactTranscriptEvent,
  IndexedSession,
  InvocationIndexDiagnostics,
  InvocationIndexRequest,
  InvocationListBoundary,
  SessionIndexInput,
} from './transcript-invocation-index-types.js';

/** One reverse read; a page only needs the transcript tail. */
const CHUNK_BYTES = 8 * 1024 * 1024;
/** A single interactive list never reads more than this from one session. */
const BYTE_BUDGET = 512 * 1024 * 1024;
/**
 * The canonical scan is retained for bounded transcripts so its exact totals and
 * derived-cache warmth are unchanged. Only sources large enough that a full scan
 * approaches the worker deadline take the tail path.
 */
export const TAIL_SCAN_MIN_SOURCE_BYTES = 512 * 1024 * 1024;

const NEWLINE = 10;

const compare = (a: InvocationListBoundary, b: InvocationListBoundary) =>
  b.startedAt - a.startedAt || a.invocationId.localeCompare(b.invocationId) || a.sessionId.localeCompare(b.sessionId);

type ListQuery = Extract<InvocationIndexRequest['query'], { kind: 'list' }>;

export interface TailScanResult {
  invocations: InvocationTrajectorySummary[];
  total: number;
}

/** The tail cannot prove a summary; the caller must keep the canonical semantics. */
class TailScanUnsupportedError extends Error {}

/** True when a full canonical scan of this session could approach the worker deadline. */
export async function hasOversizedTranscript(input: SessionIndexInput): Promise<boolean> {
  const paths = [join(input.directory, 'events.jsonl')];
  if (input.includeLive) paths.push(join(input.directory, 'events.live.jsonl'));
  for (const path of paths) {
    const size = await stat(path).then(
      (entry) => entry.size,
      () => 0,
    );
    if (size >= TAIL_SCAN_MIN_SOURCE_BYTES) return true;
  }
  return false;
}

async function readExact(file: FileHandle, position: number, length: number, scanned: { bytes: number }) {
  const bytes = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(bytes, offset, length - offset, position + offset);
    if (bytesRead === 0) throw new TailScanUnsupportedError('transcript changed during tail scan');
    offset += bytesRead;
  }
  scanned.bytes += length;
  return bytes;
}

/**
 * Yields newline-terminated records from the end of the file in reverse append
 * order. A record still being written at the end is yielded once so the caller
 * accepts it only when it is already valid JSON, mirroring the forward index.
 */
async function* linesBackwards(file: FileHandle, size: number, scanned: { bytes: number }): AsyncGenerator<Buffer> {
  let boundary = -1;
  let tail = Buffer.alloc(0);
  for (let end = size; end > 0; end -= CHUNK_BYTES) {
    const start = Math.max(0, end - CHUNK_BYTES);
    const chunk = await readExact(file, start, end - start, scanned);
    const newline = chunk.lastIndexOf(NEWLINE);
    if (newline >= 0) {
      boundary = start + newline;
      tail = chunk.subarray(newline + 1);
      break;
    }
    tail = Buffer.concat([chunk, tail]);
    if (start === 0) break;
  }
  if (boundary < 0) {
    if (tail.length > 0) yield tail;
    return;
  }
  if (tail.length > 0) yield tail;

  let pending = Buffer.alloc(0);
  for (let end = boundary + 1; end > 0; end -= CHUNK_BYTES) {
    const start = Math.max(0, end - CHUNK_BYTES);
    const chunk = await readExact(file, start, end - start, scanned);
    const data = pending.length > 0 ? Buffer.concat([chunk, pending]) : chunk;
    const newlines: number[] = [];
    for (let at = data.indexOf(NEWLINE); at >= 0; at = data.indexOf(NEWLINE, at + 1)) newlines.push(at);
    // `data` always ends with a newline: the first chunk ends at the final one and
    // the carried partial line is kept together with its terminator.
    for (let index = newlines.length - 1; index >= 1; index -= 1) {
      yield data.subarray(newlines[index - 1] + 1, newlines[index]);
    }
    if (start === 0) {
      yield data.subarray(0, newlines[0]);
      return;
    }
    pending = data.subarray(0, newlines[0] + 1);
  }
}

function groupBuffered(buffered: readonly CompactTranscriptEvent[]): Map<string, CompactTranscriptEvent[]> {
  const groups = new Map<string, CompactTranscriptEvent[]>();
  for (const entry of buffered) {
    const invocationId = entry.projection.invocationId;
    if (!invocationId) continue;
    const group = groups.get(invocationId);
    if (group) group.push(entry);
    else groups.set(invocationId, [entry]);
  }
  return groups;
}

/**
 * Replay one invocation's compact events into the shared accumulator, so the
 * summary keeps exactly the full-scan projection semantics. `events` arrives
 * newest first; buffered entries are the not-yet-written tail of the same run.
 */
function summarize(
  session: IndexedSession,
  events: CompactTranscriptEvent[],
  buffered?: CompactTranscriptEvent[],
): InvocationTrajectorySummary | undefined {
  const ordered = [...events].reverse();
  if (buffered && buffered.length > 0) {
    const known = new Set(ordered.map((entry) => `${entry.projection.eventNo}:${entry.hash}`));
    for (const entry of buffered) {
      const key = `${entry.projection.eventNo}:${entry.hash}`;
      if (known.has(key)) continue;
      known.add(key);
      ordered.push(entry);
    }
  }
  ordered.sort((a, b) => a.projection.eventNo - b.projection.eventNo);
  const accumulator = new InvocationSummaryAccumulator(session);
  for (const entry of ordered) accumulator.add(entry.projection);
  const [summary] = [...accumulator.values()];
  return summary;
}

/**
 * Reads only the tail of a session's sources and returns its newest invocation
 * summaries. Never writes the canonical index. Throws TailScanUnsupportedError
 * (or an I/O error) when the layout cannot be proven contiguous, so the caller
 * can fall back to the full canonical scan.
 */
export async function scanLatestInvocations(
  input: SessionIndexInput,
  query: ListQuery,
  diagnostics: InvocationIndexDiagnostics,
): Promise<TailScanResult> {
  const paths = input.includeLive
    ? [join(input.directory, 'events.live.jsonl'), join(input.directory, 'events.jsonl')]
    : [join(input.directory, 'events.jsonl')];
  const buffered = groupBuffered(input.buffered);
  const wanted = query.limit + 1;
  const completed = new Map<string, { file: number; first: number; last: number }>();
  const found: InvocationTrajectorySummary[] = [];
  let discovered = 0;
  let fileIndex = -1;
  let current: { id: string; file: number; first: number; last: number; events: CompactTranscriptEvent[] } | undefined;
  let stopped = false;
  const scanned = { bytes: 0 };

  const finish = (): void => {
    const group = current;
    current = undefined;
    if (!group) return;
    completed.set(group.id, { file: group.file, first: group.first, last: group.last });
    discovered += 1;
    const summary = summarize(input.session, group.events, buffered.get(group.id));
    if (summary && (!query.before || compare(summary, query.before) > 0)) found.push(summary);
    if (found.length >= wanted) stopped = true;
  };

  const visit = (event: TranscriptEvent): boolean => {
    const invocationId = event.invocationId;
    if (!invocationId) return true;
    const seen = completed.get(invocationId);
    if (seen) {
      // A repeated identity in the same file is not an append-contiguous run.
      // Across sources it is the archived copy of a run already read from live.
      if (seen.file === fileIndex)
        throw new TailScanUnsupportedError('an invocation is not contiguous in its transcript file');
      if (event.eventNo < seen.first || event.eventNo > seen.last)
        throw new TailScanUnsupportedError('an invocation is split across transcript files');
      return true;
    }
    if (current && current.id !== invocationId) {
      finish();
      if (stopped) return false;
    }
    if (!current)
      current = { id: invocationId, file: fileIndex, first: event.eventNo, last: event.eventNo, events: [] };
    current.first = Math.min(current.first, event.eventNo);
    current.last = Math.max(current.last, event.eventNo);
    current.events.push(compactTranscriptEvent(event));
    return true;
  };

  // Hold every present source open and size it before reading, so the "oldest
  // source" boundary is decided once and cannot move with a concurrent append.
  const handles: { file: FileHandle; size: number }[] = [];
  try {
    for (const path of paths) {
      const file = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!file) continue;
      const size = Number((await file.stat({ bigint: true })).size);
      if (size === 0) {
        await file.close();
        continue;
      }
      handles.push({ file, size });
    }

    for (let index = 0; index < handles.length; index += 1) {
      if (stopped) break;
      fileIndex += 1;
      const { file, size } = handles[index];
      for await (const line of linesBackwards(file, size, scanned)) {
        if (scanned.bytes >= BYTE_BUDGET) {
          stopped = true;
          break;
        }
        if (line.length === 0) continue;
        let event: ReturnType<typeof normalizeTranscriptEvent>;
        try {
          event = normalizeTranscriptEvent(JSON.parse(line.toString('utf8')));
        } catch {
          continue;
        }
        if (!event) continue;
        if (!visit(event)) break;
      }
      // A run reaching a source start may continue in the older source, or may be
      // its archived duplicate. Neither can be proven from the tail alone.
      if (index < handles.length - 1 && !stopped && current)
        throw new TailScanUnsupportedError('an invocation spans transcript sources');
    }
  } finally {
    await Promise.all(handles.map(({ file }) => file.close()));
  }
  // Only the beginning of the oldest source proves the oldest run complete.
  if (!stopped) finish();

  for (const [invocationId, entries] of buffered) {
    if (completed.has(invocationId) || current?.id === invocationId) continue;
    completed.set(invocationId, { file: Number.MAX_SAFE_INTEGER, first: 0, last: 0 });
    discovered += 1;
    const summary = summarize(input.session, [], entries);
    if (summary && (!query.before || compare(summary, query.before) > 0)) found.push(summary);
  }

  diagnostics.sourceBytesScanned += scanned.bytes;
  found.sort(compare);
  return { invocations: found.slice(0, wanted), total: discovered };
}
