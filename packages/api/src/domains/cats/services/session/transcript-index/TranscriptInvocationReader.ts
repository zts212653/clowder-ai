import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { InvocationTrajectorySummary } from '@cat-cafe/shared';
import { runModuleWorker } from '../../../../../utils/run-module-worker.js';
import type { TranscriptEvent, TranscriptReader } from '../TranscriptReader.js';
import type { TranscriptWriter } from '../TranscriptWriter.js';
import { projectRequestGenerationEvidence } from './request-generation-evidence.js';
import type {
  IndexedSession,
  InvocationIndexRequest,
  InvocationIndexResponse,
  InvocationListBoundary,
  SessionIndexInput,
} from './transcript-invocation-index-types.js';
import {
  createTranscriptReadMetrics,
  notifyTranscriptRead,
  type TranscriptReadMetrics,
  type TranscriptReadObserver,
} from './transcript-read-observer.js';

export interface InvocationReadPage {
  events: TranscriptEvent[];
  total: number;
  nextCursor?: { eventNo: number };
  summary?: InvocationTrajectorySummary;
}

/** Static worker target stays in this module so TS development and compiled JS use the same URL. */
export async function readInvocationIndexInWorker(input: InvocationIndexRequest): Promise<InvocationIndexResponse> {
  const { readTranscriptInvocationIndex } = await import('./transcript-invocation-index-worker.js');
  return readTranscriptInvocationIndex(input);
}

export class TranscriptInvocationReader {
  private readonly sealedLists = new Map<
    string,
    {
      fingerprint: string;
      invocations: InvocationTrajectorySummary[];
      total: number;
      pinned?: InvocationTrajectorySummary[];
    }
  >();

  constructor(
    private readonly reader: TranscriptReader,
    private readonly writer?: TranscriptWriter,
    private readonly ephemeralIndex?: true,
  ) {}

  private async read(
    sessions: readonly IndexedSession[],
    query: InvocationIndexRequest['query'],
    signal?: AbortSignal,
    observer?: TranscriptReadObserver,
    metrics?: TranscriptReadMetrics,
  ) {
    const prepareStarted = metrics ? performance.now() : 0;
    signal?.throwIfAborted();
    const snapshots = new Map<string, TranscriptEvent[]>();
    const inputs: SessionIndexInput[] = [];
    const cached: Array<{
      invocations: InvocationTrajectorySummary[];
      total: number;
      pinned?: InvocationTrajectorySummary[];
    }> = [];
    const fingerprints = new Map<string, { key: string; value: string }>();
    for (const session of sessions) {
      signal?.throwIfAborted();
      // Session rollover seals metadata atomically; transcript publication is a separate owner boundary.
      const includeLive =
        session.status !== 'sealed' ||
        !(await this.reader.hasCompleteArchive(session.id, session.threadId, session.catId));
      const directory = this.reader.getSessionDir(session.threadId, session.catId, session.id);
      if (!includeLive && query.kind === 'list' && query.limit <= 64) {
        const file = await stat(join(directory, 'events.jsonl')).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        });
        if (file) {
          const key = JSON.stringify([session.id, directory, query.limit, query.before]);
          const value = JSON.stringify([file.mtimeMs, file.ctimeMs, file.size]);
          const previous = this.sealedLists.get(key);
          if (previous?.fingerprint === value) {
            this.sealedLists.delete(key);
            this.sealedLists.set(key, previous);
            cached.push(previous);
            continue;
          }
          fingerprints.set(session.id, { key, value });
        }
      }
      const snapshot =
        includeLive && this.writer
          ? await this.writer.readBufferedSnapshot({
              sessionId: session.id,
              threadId: session.threadId,
              catId: session.catId,
              seq: session.seq,
              ...(session.cliSessionId ? { cliSessionId: session.cliSessionId } : {}),
            })
          : { events: [], compact: [] };
      snapshots.set(session.id, snapshot.events);
      inputs.push({
        session,
        directory,
        ...(fingerprints.has(session.id) ? { cacheList: true } : {}),
        buffered: snapshot.compact,
        includeLive,
      });
    }
    if (metrics) metrics.prepareMs = performance.now() - prepareStarted;
    const workerStarted = metrics ? performance.now() : 0;
    let result: InvocationIndexResponse;
    try {
      result = inputs.length
        ? await runModuleWorker<InvocationIndexResponse>({
            moduleUrl: new URL(import.meta.url),
            exportName: 'readInvocationIndexInWorker',
            isolation: 'process',
            input: {
              sessions: inputs,
              query,
              ...(this.ephemeralIndex ? { ephemeralIndex: true } : {}),
            } satisfies InvocationIndexRequest,
            ...(signal ? { signal } : {}),
            timeoutMs: 120_000,
            ...(observer ? { onTiming: observer.onWorkerTiming } : {}),
          })
        : {
            invocations: [],
            total: 0,
            pages: [],
            filesTouched: [],
            diagnostics: { sourceBytesScanned: 0, hydratedBytes: 0, summaryCacheHits: 0 },
          };
    } finally {
      if (metrics) metrics.workerAwaitMs = performance.now() - workerStarted;
    }
    if (metrics) {
      metrics.sourceBytesScanned = result.diagnostics.sourceBytesScanned;
      metrics.hydratedBytes = result.diagnostics.hydratedBytes;
      metrics.summaryCacheHits = result.diagnostics.summaryCacheHits;
    }
    for (const page of result.sealedLists ?? []) {
      const fingerprint = fingerprints.get(page.sessionId);
      if (!fingerprint) continue;
      this.sealedLists.delete(fingerprint.key);
      this.sealedLists.set(fingerprint.key, {
        fingerprint: fingerprint.value,
        invocations: page.invocations,
        total: page.total,
        ...(page.pinned?.length ? { pinned: page.pinned } : {}),
      });
      if (this.sealedLists.size > 128) {
        const oldest = this.sealedLists.keys().next();
        if (!oldest.done) this.sealedLists.delete(oldest.value);
      }
    }
    if (query.kind === 'list' && cached.length) {
      const compare = (a: InvocationListBoundary, b: InvocationListBoundary) =>
        b.startedAt - a.startedAt ||
        a.invocationId.localeCompare(b.invocationId) ||
        a.sessionId.localeCompare(b.sessionId);
      for (const page of cached) {
        result.total += page.total;
        if (!query.before && page.pinned?.length) {
          (result.pinned ??= []).push(...page.pinned);
        }
        const last = result.invocations.at(-1);
        if (
          result.invocations.length === query.limit &&
          last &&
          page.invocations[0] &&
          compare(page.invocations[0], last) >= 0
        )
          continue;
        result.invocations.push(...page.invocations);
        result.invocations.sort(compare);
        result.invocations.length = Math.min(result.invocations.length, query.limit);
      }
    }
    return { result, snapshots };
  }

  async list(
    sessions: readonly IndexedSession[],
    limit: number,
    signal?: AbortSignal,
    before?: InvocationListBoundary,
  ) {
    const { result } = await this.read(sessions, { kind: 'list', limit: limit + 1, before }, signal);
    const compare = (a: InvocationListBoundary, b: InvocationListBoundary) =>
      b.startedAt - a.startedAt ||
      a.invocationId.localeCompare(b.invocationId) ||
      a.sessionId.localeCompare(b.sessionId);
    // Keep invocations and nextCursor strictly chronological; return unfinished runs
    // separately on page 1 so callers can surface them without breaking limit/cursor order.
    const invocations = result.invocations.slice(0, limit);
    const last = invocations.at(-1);
    const nextCursor =
      last && result.invocations.length > limit
        ? Buffer.from(JSON.stringify([last.startedAt, last.invocationId, last.sessionId])).toString('base64url')
        : undefined;
    const returnedKeys = new Set(invocations.map((s) => `${s.sessionId}\u0000${s.invocationId}`));
    const pinned: InvocationTrajectorySummary[] = [];
    if (!before && result.pinned?.length) {
      const seen = new Set<string>();
      let inspected = 0;
      for (const summary of [...result.pinned].sort(compare)) {
        const key = `${summary.sessionId}\u0000${summary.invocationId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        inspected++;
        if (!returnedKeys.has(key)) pinned.push(summary);
        if (inspected >= limit) break;
      }
    }
    return {
      invocations,
      ...(pinned.length ? { pinned } : {}),
      total: result.total,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  async readFiles(session: IndexedSession, signal?: AbortSignal, observer?: TranscriptReadObserver) {
    if (!observer) {
      const { result } = await this.read([session], { kind: 'files' }, signal);
      return result.filesTouched;
    }
    const started = performance.now();
    const metrics = createTranscriptReadMetrics(1);
    try {
      const { result } = await this.read([session], { kind: 'files' }, signal, observer, metrics);
      metrics.rows = result.filesTouched.length;
      metrics.status = 'success';
      return result.filesTouched;
    } finally {
      metrics.elapsedMs = performance.now() - started;
      if (metrics.workerAwaitMs === 0) metrics.prepareMs = metrics.elapsedMs;
      if (signal?.aborted) metrics.status = 'aborted';
      notifyTranscriptRead(observer, metrics);
    }
  }

  async readInvocation(
    sessions: readonly IndexedSession[],
    invocationId: string,
    page: { cursor?: number; limit?: number; generationEvidenceOnly?: boolean } = {},
    signal?: AbortSignal,
    observer?: TranscriptReadObserver,
  ): Promise<Map<string, InvocationReadPage>> {
    if (!observer) {
      const { result, snapshots } = await this.read(sessions, { kind: 'invocation', invocationId, ...page }, signal);
      return this.materializePages(result, snapshots, invocationId, page.generationEvidenceOnly);
    }
    const started = performance.now();
    const metrics = createTranscriptReadMetrics(sessions.length);
    try {
      const { result, snapshots } = await this.read(
        sessions,
        { kind: 'invocation', invocationId, ...page },
        signal,
        observer,
        metrics,
      );
      const materializeStarted = performance.now();
      let pages: Map<string, InvocationReadPage>;
      try {
        pages = this.materializePages(result, snapshots, invocationId, page.generationEvidenceOnly);
      } finally {
        metrics.materializeMs = performance.now() - materializeStarted;
      }
      metrics.rows = [...pages.values()].reduce((sum, value) => sum + value.events.length, 0);
      metrics.status = 'success';
      return pages;
    } finally {
      metrics.elapsedMs = performance.now() - started;
      if (metrics.workerAwaitMs === 0) metrics.prepareMs = metrics.elapsedMs;
      if (signal?.aborted) metrics.status = 'aborted';
      notifyTranscriptRead(observer, metrics);
    }
  }

  /** Exact session coordinates share the invocation index, including live-only recovery. */
  async readEvents(
    session: IndexedSession,
    page: { cursor?: number; limit: number },
    signal?: AbortSignal,
  ): Promise<InvocationReadPage> {
    signal?.throwIfAborted();
    if (
      session.status === 'sealed' &&
      (await this.reader.hasCompleteArchive(session.id, session.threadId, session.catId))
    ) {
      return this.reader.readEvents(
        session.id,
        session.threadId,
        session.catId,
        page.cursor === undefined ? undefined : { eventNo: page.cursor },
        page.limit,
        signal,
        this.ephemeralIndex,
      );
    }
    const { result, snapshots } = await this.read([session], { kind: 'events', ...page }, signal);
    const materialized = this.materializePages(result, snapshots).get(session.id);
    if (!materialized) throw new Error('Transcript index omitted the requested session');
    return materialized;
  }

  /** Bulk/full consumers keep row limits without inheriting the interactive Raw byte bound. */
  async readTranscriptEvents(
    session: IndexedSession,
    page: { cursor?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<InvocationReadPage> {
    const { result, snapshots } = await this.read([session], { kind: 'transcriptEvents', ...page }, signal);
    const materialized = this.materializePages(result, snapshots).get(session.id);
    if (!materialized) throw new Error('Transcript index omitted the requested session');
    return materialized;
  }

  async readAllEvents(session: IndexedSession, signal?: AbortSignal): Promise<TranscriptEvent[]> {
    return (await this.readTranscriptEvents(session, {}, signal)).events;
  }

  private materializePages(
    result: InvocationIndexResponse,
    snapshots: Map<string, TranscriptEvent[]>,
    invocationId?: string,
    generationEvidenceOnly = false,
  ): Map<string, InvocationReadPage> {
    return new Map(
      result.pages.map((indexed) => [
        indexed.sessionId,
        {
          ...indexed,
          events: indexed.events.map((item) => {
            if ('event' in item) return item.event;
            const event = snapshots.get(indexed.sessionId)?.[item.bufferIndex];
            if (!event || (invocationId !== undefined && event.invocationId !== invocationId))
              throw new Error('Transcript buffer changed during indexed read');
            const envelope = { ...event, eventNo: item.eventNo };
            return generationEvidenceOnly ? projectRequestGenerationEvidence(envelope) : envelope;
          }),
        },
      ]),
    );
  }
}
