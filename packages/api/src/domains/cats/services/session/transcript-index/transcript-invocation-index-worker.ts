import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { InvocationTrajectorySummary } from '@cat-cafe/shared';
import Database from 'better-sqlite3';
import { materializeFilesTouched, type TranscriptFileTouch } from '../file-evidence/transcript-file-touches.js';
import { normalizeTranscriptEvent } from '../TranscriptEventEnvelope.js';
import type { TranscriptEvent } from '../TranscriptReader.js';
import { projectRequestGenerationEvidence } from './request-generation-evidence.js';
import { updateCanonicalInvocationIndex } from './transcript-invocation-canonical-index.js';
import {
  beginTranscriptIndexUpdate,
  TRANSCRIPT_INVOCATION_INDEX_SCHEMA,
} from './transcript-invocation-index-schema.js';
import type {
  IndexedEventPointer,
  IndexedInvocationPage,
  InvocationIndexDiagnostics,
  InvocationIndexRequest,
  InvocationIndexResponse,
  InvocationListBoundary,
  SessionIndexInput,
} from './transcript-invocation-index-types.js';
import { type IndexedSource, updateTranscriptSourceIndex } from './transcript-invocation-source-index.js';
import { hasOversizedTranscript, scanLatestInvocations } from './transcript-invocation-tail-scan.js';

const compare = (a: InvocationListBoundary, b: InvocationListBoundary) =>
  b.startedAt - a.startedAt || a.invocationId.localeCompare(b.invocationId) || a.sessionId.localeCompare(b.sessionId);

function collectLatest(
  db: Database.Database,
  { limit, before }: Extract<InvocationIndexRequest['query'], { kind: 'list' }>,
  output: InvocationIndexResponse,
): void {
  output.total += (db.prepare('SELECT COUNT(*) AS count FROM summaries').get() as { count: number }).count;
  // A first page pins the runs that have not reached a terminal state, so a reader
  // finds the current execution before older history without expanding anything.
  // Older pages stay purely chronological: the pinned block belongs to page one.
  if (!before) {
    const running = db
      .prepare(
        `SELECT projection FROM summaries WHERE json_extract(projection, '$.status') = 'running'
         ORDER BY started_at DESC LIMIT ?`,
      )
      .iterate(limit) as Iterable<{ projection: string }>;
    for (const row of running) (output.pinned ??= []).push(JSON.parse(row.projection) as InvocationTrajectorySummary);
  }
  const rows = before
    ? db
        .prepare('SELECT projection FROM summaries WHERE started_at <= ? ORDER BY started_at DESC')
        .iterate(before.startedAt)
    : db.prepare('SELECT projection FROM summaries ORDER BY started_at DESC').iterate();
  for (const row of rows as Iterable<{ projection: string }>) {
    const summary = JSON.parse(row.projection) as InvocationTrajectorySummary;
    if (before && compare(summary, before) <= 0) continue;
    const last = output.invocations.at(-1);
    if (output.invocations.length === limit && last && summary.startedAt < last.startedAt) break;
    output.invocations.push(summary);
    output.invocations.sort(compare);
    if (output.invocations.length > limit) output.invocations.pop();
  }
}

type EventPageQuery = Extract<InvocationIndexRequest['query'], { kind: 'invocation' | 'events' | 'transcriptEvents' }>;

function selectEventPage(
  db: Database.Database,
  sessionId: string,
  query: EventPageQuery,
): { page: IndexedInvocationPage; rows: Iterable<IndexedEventPointer> } {
  const invocationId = query.kind === 'invocation' ? query.invocationId : undefined;
  const limit = query.limit;
  const bindings = invocationId === undefined ? [] : [invocationId];
  const scope = invocationId === undefined ? '' : 'invocation_id = ? AND ';
  const total = (
    db
      .prepare(`SELECT COUNT(*) AS count FROM canonical${invocationId === undefined ? '' : ' WHERE invocation_id = ?'}`)
      .get(...bindings) as { count: number }
  ).count;
  const page: IndexedInvocationPage = { sessionId, events: [], total };
  if (invocationId !== undefined) {
    const summary = db.prepare('SELECT projection FROM summaries WHERE invocation_id = ?').get(invocationId) as
      | { projection: string }
      | undefined;
    if (summary) page.summary = JSON.parse(summary.projection) as InvocationTrajectorySummary;
  }
  const start = db
    .prepare(`SELECT MIN(logical_no) AS start FROM canonical
    WHERE ${scope}event_no >= ?`)
    .get(...bindings, query.cursor ?? 0) as { start: number | null };
  if (start.start === null) return { page, rows: [] };
  const rows = db
    .prepare(`SELECT source, seq, event_no, byte_offset, byte_length FROM canonical
    WHERE ${scope}logical_no >= ? ORDER BY logical_no LIMIT ?`)
    .iterate(...bindings, start.start, limit === undefined ? -1 : limit + 1) as Iterable<IndexedEventPointer>;
  return { page, rows };
}

async function hydrateDiskEvent(
  row: IndexedEventPointer,
  input: SessionIndexInput,
  sources: IndexedSource[],
  diagnostics: InvocationIndexDiagnostics,
  invocationId?: string,
): Promise<TranscriptEvent> {
  const file = sources[row.source]?.file;
  if (!file) throw new Error('Transcript source disappeared during indexed read');
  const bytes = Buffer.alloc(row.byte_length);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, row.byte_offset + offset);
    if (bytesRead === 0) throw new Error('Transcript changed during indexed read');
    offset += bytesRead;
  }
  diagnostics.hydratedBytes += bytes.length;
  const event = normalizeTranscriptEvent(JSON.parse(bytes.toString('utf8')));
  if (!event || (invocationId !== undefined && event.invocationId !== invocationId))
    throw new Error('Transcript index no longer matches its source');
  if (row.source !== 1) return { ...event, eventNo: row.event_no };
  const { cliSessionId: _, ...rest } = event;
  return {
    ...rest,
    v: 1,
    threadId: input.session.threadId,
    catId: input.session.catId,
    sessionId: input.session.id,
    eventNo: row.event_no,
    ...(input.session.cliSessionId ? { cliSessionId: input.session.cliSessionId } : {}),
  };
}

async function readEventPage(
  db: Database.Database,
  input: SessionIndexInput,
  sources: IndexedSource[],
  query: EventPageQuery,
  diagnostics: InvocationIndexDiagnostics,
): Promise<IndexedInvocationPage> {
  const { page, rows } = selectEventPage(db, input.session.id, query);
  const limit = query.limit;
  let hydratedPageBytes = 0;
  for (const row of rows) {
    // A Raw page stops before hydrating another large record. The first record
    // remains reachable through the existing exact-event character drill.
    if (
      (limit !== undefined && page.events.length === limit) ||
      (query.kind === 'events' && page.events.length > 0 && hydratedPageBytes + row.byte_length > 64 * 1024)
    ) {
      page.nextCursor = { eventNo: row.event_no };
      break;
    }
    if (row.source === 2) {
      page.events.push({ bufferIndex: row.seq, eventNo: row.event_no });
      continue;
    }
    const event = await hydrateDiskEvent(
      row,
      input,
      sources,
      diagnostics,
      query.kind === 'invocation' ? query.invocationId : undefined,
    );
    hydratedPageBytes += row.byte_length;
    page.events.push({
      event:
        query.kind === 'invocation' && query.generationEvidenceOnly ? projectRequestGenerationEvidence(event) : event,
    });
  }
  return page;
}

function collectLiveFileTouches(db: Database.Database, input: SessionIndexInput): TranscriptFileTouch[] {
  const files = new Map<string, Set<string>>();
  const add = (touches: TranscriptFileTouch[]) => {
    for (const touch of touches) {
      const ops = files.get(touch.path) ?? new Set<string>();
      for (const op of touch.ops) ops.add(op);
      files.set(touch.path, ops);
    }
  };
  const rows = db
    .prepare('SELECT files_touched FROM source_events WHERE source = 1 ORDER BY seq')
    .iterate() as Iterable<{
    files_touched: string;
  }>;
  for (const row of rows) add(JSON.parse(row.files_touched) as TranscriptFileTouch[]);
  for (const buffered of input.buffered) add(buffered.filesTouched);
  return materializeFilesTouched(files);
}

/**
 * A first read of an oversized live transcript cannot finish inside the worker
 * deadline by rebuilding the canonical index. Listing only needs the newest
 * summaries, so read the transcript tail instead and keep the canonical path
 * untouched for every other query kind.
 *
 * Only the first page takes this path. A cursor asks for a page behind the newest
 * one, which a bounded tail cannot locate, and `total` here counts only the runs
 * the tail proved, so paging and exact totals stay on the canonical index.
 */
async function readTailList(
  input: SessionIndexInput,
  query: Extract<InvocationIndexRequest['query'], { kind: 'list' }>,
): Promise<InvocationIndexResponse | undefined> {
  if (query.before) return undefined;
  try {
    if (!(await hasOversizedTranscript(input))) return undefined;
    const output = emptyResponse();
    const tail = await scanLatestInvocations(input, query, output.diagnostics);
    output.invocations = tail.invocations;
    const pinned = tail.invocations.filter((r) => r.status === 'running');
    if (pinned.length) output.pinned = pinned;
    output.total = tail.total;
    return output;
  } catch {
    // Any unprovable layout or I/O failure keeps the existing full-scan semantics.
    return undefined;
  }
}

async function readSessionIndex(
  input: SessionIndexInput,
  query: InvocationIndexRequest['query'],
  persistent: boolean,
): Promise<InvocationIndexResponse> {
  if (query.kind === 'list') {
    const tail = await readTailList(input, query);
    if (tail) return tail;
  }
  if (persistent) await mkdir(input.directory, { recursive: true });
  const db = new Database(persistent ? join(input.directory, 'invocations.v1.sqlite') : ':memory:', { timeout: 0 });
  const output = emptyResponse();
  const sources: IndexedSource[] = [];
  try {
    await beginTranscriptIndexUpdate(db);
    db.exec(TRANSCRIPT_INVOCATION_INDEX_SCHEMA);
    // Seal publishes canonical before deleting live. Observe live first so a seal
    // between the two opens cannot make both sources appear absent. Keep the
    // opened live handle until hydration finishes, even after the writer unlinks it.
    sources[1] = input.includeLive
      ? await updateTranscriptSourceIndex(db, 1, join(input.directory, 'events.live.jsonl'), output.diagnostics)
      : { file: null, signature: 'not-read' };
    sources[0] =
      query.kind === 'files'
        ? { file: null, signature: 'not-read' }
        : await updateTranscriptSourceIndex(db, 0, join(input.directory, 'events.jsonl'), output.diagnostics);
    if (query.kind === 'files') {
      output.filesTouched.push(...collectLiveFileTouches(db, input));
    } else {
      updateCanonicalInvocationIndex(
        db,
        input,
        sources.map((source) => source.signature),
        output.diagnostics,
      );
      if (query.kind === 'list') collectLatest(db, query, output);
      else output.pages.push(await readEventPage(db, input, sources, query, output.diagnostics));
    }
    db.exec('COMMIT');
    return output;
  } finally {
    if (db.inTransaction) db.exec('ROLLBACK');
    db.close();
    await Promise.all(sources.map((source) => source.file?.close()));
  }
}

function emptyResponse(): InvocationIndexResponse {
  return {
    invocations: [],
    total: 0,
    pages: [],
    diagnostics: { sourceBytesScanned: 0, hydratedBytes: 0, summaryCacheHits: 0 },
    filesTouched: [],
  };
}

async function readSession(input: SessionIndexInput, query: InvocationIndexRequest['query']) {
  try {
    return await readSessionIndex(input, query, true);
  } catch (error) {
    const code = (error as { code?: string }).code ?? '';
    if (!/^(SQLITE_(CORRUPT|NOTADB|READONLY|CANTOPEN)(_|$)|EACCES$|EPERM$)/.test(code)) throw error;
    // The cache is disposable; a corrupt or unwritable cache must never hide intact source records.
    // Do not unlink a cache another reader may have open, or mutate the canonical JSONL to repair it.
    return readSessionIndex(input, query, false);
  }
}

/** Called in one bounded worker for the entire authorized request, not one worker per session. */
export async function readTranscriptInvocationIndex(request: InvocationIndexRequest): Promise<InvocationIndexResponse> {
  const output = emptyResponse();
  for (const session of request.sessions) {
    const result = request.ephemeralIndex
      ? await readSessionIndex(session, request.query, false)
      : await readSession(session, request.query);
    output.total += result.total;
    if (session.cacheList && request.query.kind === 'list') {
      (output.sealedLists ??= []).push({
        sessionId: session.session.id,
        invocations: result.invocations,
        total: result.total,
        ...(result.pinned?.length ? { pinned: result.pinned } : {}),
      });
    }
    output.pages.push(...result.pages);
    if (result.pinned) (output.pinned ??= []).push(...result.pinned);
    output.filesTouched.push(...result.filesTouched);
    output.invocations.push(...result.invocations);
    output.invocations.sort(compare);
    if (request.query.kind === 'list')
      output.invocations.length = Math.min(output.invocations.length, request.query.limit);
    output.diagnostics.sourceBytesScanned += result.diagnostics.sourceBytesScanned;
    output.diagnostics.hydratedBytes += result.diagnostics.hydratedBytes;
    output.diagnostics.summaryCacheHits += result.diagnostics.summaryCacheHits;
  }
  return output;
}
