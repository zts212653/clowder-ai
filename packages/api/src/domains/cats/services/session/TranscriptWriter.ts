/**
 * TranscriptWriter — F24 Phase C
 * Appends invocation events to the active session's live JSONL, publishes them as JSONL on seal.
 *
 * File structure per session:
 *   <dataDir>/threads/<threadId>/<catId>/sessions/<sessionId>/
 *     events.jsonl           — NDJSON events with envelope (canonical, written at seal)
 *     events.live.jsonl      — every appended event of the active session, in append order
 *     index.json             — sparse byte-offset index for pagination
 *     digest.extractive.json — rule-based extractive digest
 *
 * An event stays in memory only until its live line is written. Appends that are
 * still in flight or failed are kept, and later lines wait behind them, so the
 * live file plus those events is always the session's complete ordered record.
 * Seal publishes that record and, before forgetting the session, also what was
 * appended while it ran (see `flush`).
 *
 * events.jsonl envelope:
 *   { v:1, t:number, threadId, catId, sessionId, cliSessionId?, invocationId?, eventNo, event }
 */

import { createHmac, randomBytes } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createModuleLogger } from '../../../../infrastructure/logger.js';
import { createTranscriptReadDiagnostics } from '../../../../infrastructure/transcript-read-diagnostics.js';
import { sliceUnicodeSafe } from '../../../../utils/unicode-safe-slice.js';
import {
  type CollaborationContinuityCapsuleV1,
  extractContinuityCapsuleFromSystemInfo,
} from '../agents/invocation/CollaborationContinuityCapsule.js';
import { stripLeakedToolCallPayload } from '../agents/routing/route-helpers.js';
import { materializeFilesTouched, recordFilesTouched } from './file-evidence/transcript-file-touches.js';
import { normalizeTranscriptEvent } from './TranscriptEventEnvelope.js';
import { type TranscriptEvent, TranscriptReader } from './TranscriptReader.js';
import { TranscriptInvocationReader } from './transcript-index/TranscriptInvocationReader.js';
import { compactTranscriptEvent } from './transcript-index/transcript-invocation-compact-event.js';
import type { CompactTranscriptEvent } from './transcript-index/transcript-invocation-index-types.js';
import {
  appendAfterPublishedEvents,
  appendUnwrittenEvents,
  type BufferedEvent,
  bufferedEvent,
  LiveAppendLog,
  type PendingEvent,
} from './transcript-live-append.js';

/**
 * Seal republishes from memory when appends arrive during a round (they are
 * few: lifecycle events that fall back to the sealing session, in-flight output).
 * After this many rounds it stops and keeps the live file and append state.
 */
const MAX_SEAL_ROUNDS = 3;

interface SealTailLine {
  offset: number;
  line: string;
}

/** Restore the failed tail at its original byte boundaries, consuming any copies subsequently written to live. */
function restoreSealTail(bytes: Buffer, tail: SealTailLine[]): string[] {
  const lines: string[] = [];
  const restored = new Map<string, number>();
  let offset = 0;
  const copyDisk = (end: number) => {
    for (const line of bytes.subarray(offset, end).toString('utf8').split('\n')) {
      if (!line) continue;
      const count = restored.get(line) ?? 0;
      if (count) restored.set(line, count - 1);
      else lines.push(line);
    }
    offset = end;
  };
  for (const entry of [...tail].sort((a, b) => a.offset - b.offset)) {
    copyDisk(Math.min(entry.offset, bytes.length));
    lines.push(entry.line);
    restored.set(entry.line, (restored.get(entry.line) ?? 0) + 1);
  }
  copyDisk(bytes.length);
  return lines;
}

export interface TranscriptSessionInfo {
  sessionId: string;
  threadId: string;
  catId: string;
  /** Provider runtime ID, absent for a logical session that has not been late-bound. */
  cliSessionId?: string;
  seq: number;
}

export interface ExtractiveDigestV1 {
  v: 1;
  sessionId: string;
  threadId: string;
  catId: string;
  seq: number;
  time: { createdAt: number; sealedAt: number };
  sealReason?: string;
  invocations: Array<{
    invocationId?: string;
    toolNames?: string[];
  }>;
  filesTouched: Array<{
    path: string;
    ops: string[];
  }>;
  errors: Array<{
    at: number;
    invocationId?: string;
    message: string;
  }>;
  diagnostics?: {
    noise?: DigestNoiseSummary[];
  };
  /** Last visible assistant text messages, carried verbatim as reference data for continuity. */
  recentMessages?: Array<{
    role: 'assistant';
    invocationId?: string;
    content: string;
  }>;
  /** Latest structured collaboration control-flow state captured at a seal boundary. */
  continuityCapsule?: CollaborationContinuityCapsuleV1;
}

export type DigestNoiseKind = 'context_canceled' | 'mcp_refused' | 'canceled_step';

export interface DigestNoiseSummary {
  kind: DigestNoiseKind;
  count: number;
  sample: string;
  invocationIds: string[];
  firstAt: number;
  lastAt: number;
  outcome: 'recovered' | 'terminal';
}

interface DigestErrorRecord {
  order: number;
  at: number;
  invocationId?: string;
  message: string;
}

interface DigestNoiseGroup {
  kind: DigestNoiseKind;
  count: number;
  sample: string;
  invocationIds: Set<string>;
  firstAt: number;
  lastAt: number;
  recovered: boolean;
  errors: DigestErrorRecord[];
}

export interface TranscriptWriterOptions {
  dataDir: string;
  /** Sparse index stride (default 100) */
  indexStride?: number;
}

export class TranscriptWriter {
  private filesReadDiagnostics?: ReturnType<typeof createTranscriptReadDiagnostics>;
  private readonly dataDir: string;
  private readonly indexStride: number;
  /** sessionId → append order and the events whose live lines are not written yet. */
  private readonly appendLogs = new Map<string, LiveAppendLog>();
  private readonly sealing = new Map<string, Promise<void>>();
  private contentDigestKey?: Promise<Buffer>;

  constructor(opts: TranscriptWriterOptions) {
    this.dataDir = opts.dataDir;
    this.indexStride = opts.indexStride ?? 100;
  }

  private async loadContentDigestKey(): Promise<Buffer> {
    const keyPath = join(this.dataDir, '.request-envelope-hmac-key');
    try {
      const existing = await readFile(keyPath);
      if (existing.byteLength !== 32) throw new Error('request_envelope_hmac_key_invalid');
      return existing;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await mkdir(this.dataDir, { recursive: true });
    const created = randomBytes(32);
    try {
      await writeFile(keyPath, created, { flag: 'wx', mode: 0o600 });
      return created;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const winner = await readFile(keyPath);
      if (winner.byteLength !== 32) throw new Error('request_envelope_hmac_key_invalid');
      return winner;
    }
  }

  /** Stable owner-local digest for sensitive transcript content. */
  async keyedContentDigest(content: string): Promise<string> {
    this.contentDigestKey ??= this.loadContentDigestKey();
    const key = await this.contentDigestKey;
    return `hmac-sha256:${createHmac('sha256', key).update(content).digest('hex')}`;
  }

  private appendLog(sessionId: string): LiveAppendLog {
    let log = this.appendLogs.get(sessionId);
    if (!log) {
      log = new LiveAppendLog();
      this.appendLogs.set(sessionId, log);
    }
    return log;
  }

  /** Append a raw event to the session's live transcript (best-effort). */
  appendEvent(session: TranscriptSessionInfo, event: Record<string, unknown>, invocationId?: string): void {
    const log = this.appendLog(session.sessionId);
    let entry: PendingEvent;
    try {
      entry = log.reserve(session, event, invocationId);
    } catch (error) {
      // Such an event could never be written or sealed; keep the rest of the session flowing.
      createModuleLogger('transcript-writer').error(
        { err: error, sessionId: session.sessionId, type: event.type },
        'transcript event cannot be built into a live line; skipped',
      );
      return;
    }

    // Incremental disk append (F232 disk fallback). The event stays in memory
    // until its line is written; a failed write is retried before later lines.
    void log.write(this.sessionDir(session), entry).catch(() => {
      // Best-effort: the unwritten event stays pending for reads and seal.
    });
  }

  /**
   * Append an event only after its active-session JSONL record is durable.
   *
   * F299 request generations call this before provider launch. The event is
   * reserved in append order, but a failed disk write rolls that reservation
   * back and rejects the caller. Unlike ordinary transcript output, this path
   * must never degrade to best-effort.
   */
  async appendDurableEvent(
    session: TranscriptSessionInfo,
    event: Record<string, unknown>,
    invocationId?: string,
  ): Promise<void> {
    const log = this.appendLog(session.sessionId);
    const entry = log.reserve(session, event, invocationId);
    try {
      await log.write(this.sessionDir(session), entry);
    } catch (error) {
      log.rollback(entry);
      throw error;
    }
  }

  /** Events this process appended to the session since it was last sealed. */
  getEventCount(sessionId: string): number {
    return this.appendLogs.get(sessionId)?.eventCount ?? 0;
  }

  /** Wait for all pending incremental disk writes to complete. Primarily for testing. */
  async drainPendingWrites(sessionId?: string): Promise<void> {
    if (sessionId) {
      await this.appendLogs.get(sessionId)?.drained();
    } else {
      await Promise.all([...this.appendLogs.values()].map((log) => log.drained()));
    }
  }

  /**
   * The session's complete record: its live file plus the appends whose lines
   * that read did not see. The watch holds the unwritten appends, and those
   * arriving during the read, by reference (12-02 review F1/F2).
   */
  private async readSessionEvents(session: TranscriptSessionInfo): Promise<BufferedEvent[]> {
    const log = this.appendLogs.get(session.sessionId);
    await log?.drained();
    const watch = log?.watch();
    try {
      return appendUnwrittenEvents(
        (await this.readEventsFromFile(this.sessionDir(session), 'events.live.jsonl')) ?? [],
        watch?.entries ?? [],
      );
    } finally {
      watch?.close();
    }
  }

  /** Events not yet written to the live file, with compact metadata for the invocation index. */
  async readBufferedSnapshot(session: TranscriptSessionInfo): Promise<{
    events: TranscriptEvent[];
    compact: CompactTranscriptEvent[];
  }> {
    const log = this.appendLogs.get(session.sessionId);
    await log?.drained();
    const events: TranscriptEvent[] = [];
    const compact: CompactTranscriptEvent[] = [];
    for (const entry of log?.unwritten() ?? []) {
      const event = bufferedEvent(entry).event;
      const envelope: TranscriptEvent = {
        v: 1,
        t: entry.timestamp,
        threadId: session.threadId,
        catId: session.catId,
        sessionId: session.sessionId,
        eventNo: entry.eventNo,
        event,
        // Telemetry events stay under Host session identity only; neither the
        // live append nor the sealing rebuild may reintroduce the raw provider
        // session id.
        ...(session.cliSessionId && event.type !== 'tool_surface_telemetry'
          ? { cliSessionId: session.cliSessionId }
          : {}),
        ...(entry.invocationId !== undefined ? { invocationId: entry.invocationId } : {}),
      };
      // During a disk outage every index read sees the same backlog: decode and hash each entry once.
      if (!entry.compact) {
        const { hash, projection, filesTouched } = compactTranscriptEvent(envelope);
        entry.compact = { hash, event: projection.event, filesTouched };
      }
      events.push(envelope);
      compact.push({
        hash: entry.compact.hash,
        projection: { ...envelope, event: entry.compact.event },
        filesTouched: entry.compact.filesTouched,
      });
    }
    return { events, compact };
  }

  /**
   * Read an active session through the same merge rule used by seal.
   *
   * `events.live.jsonl` holds every written event, including those from before
   * a restart; appends whose lines are not written yet complete it. This is a
   * read projection — it does not promote the live file into a second
   * canonical transcript.
   */
  async readActiveEvents(session: TranscriptSessionInfo): Promise<TranscriptEvent[]> {
    return (await this.readSessionEvents(session)).map((entry) => ({
      v: 1,
      t: entry.timestamp,
      threadId: session.threadId,
      catId: session.catId,
      sessionId: session.sessionId,
      ...(session.cliSessionId && entry.event.type !== 'tool_surface_telemetry'
        ? { cliSessionId: session.cliSessionId }
        : {}),
      ...(entry.invocationId ? { invocationId: entry.invocationId } : {}),
      eventNo: entry.eventNo,
      event: entry.event,
    }));
  }

  /**
   * Get the current session's touched files: the live file (including
   * pre-restart events) plus appends whose lines are not written yet.
   * The merge is idempotent on file paths via Map key deduplication.
   */
  async getFilesTouched(
    sessionId: string,
    sessionMeta: { threadId: string; catId: string },
  ): Promise<ExtractiveDigestV1['filesTouched']> {
    this.filesReadDiagnostics ??= createTranscriptReadDiagnostics({
      operation: 'TranscriptWriter.getFilesTouched',
      onEvent: (event) => createModuleLogger('transcript-files').info(event, 'Transcript file projection'),
    });
    return new TranscriptInvocationReader(new TranscriptReader({ dataDir: this.dataDir }), this).readFiles(
      { id: sessionId, ...sessionMeta, seq: 0, status: 'active' },
      undefined,
      this.filesReadDiagnostics.beginRead(sessionId, 'files'),
    );
  }

  /** Read a transcript source in append order. A missing file has no events. */
  private async readEventsFromFile(
    sessionDir: string,
    name: string,
    tail?: SealTailLine[],
  ): Promise<BufferedEvent[] | undefined> {
    let lines: string[];
    try {
      const path = join(sessionDir, name);
      lines = tail?.length ? restoreSealTail(await readFile(path), tail) : (await readFile(path, 'utf-8')).split('\n');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (!tail?.length) return undefined;
      lines = restoreSealTail(Buffer.alloc(0), tail);
    }
    const events: BufferedEvent[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const envelope = normalizeTranscriptEvent(JSON.parse(line));
        if (!envelope) continue;
        events.push({
          // The number recorded with the line; appendUnwrittenEvents matches on it, then renumbers.
          eventNo: envelope.eventNo,
          timestamp: envelope.t,
          ...(envelope.invocationId !== undefined ? { invocationId: envelope.invocationId } : {}),
          event: envelope.event,
        });
      } catch {
        // Skip malformed lines
      }
    }
    return events;
  }

  /**
   * Publish the session's events as events.jsonl + generate index + extractive digest,
   * then remove the live file and forget the session's append state.
   *
   * Appends can still arrive for a session being sealed (request-generation
   * lifecycle events fall back to it; PreCompact and unseal replacement do not
   * wait for the invocation), and a durable append in flight can be given back.
   * Prepare all files asynchronously. Only a stable revision becomes canonical.
   * When appends keep arriving, readers recover from disk until seal is retried.
   */
  flush(
    session: TranscriptSessionInfo,
    sealTimestamps?: { createdAt: number; sealedAt: number; sealReason?: string },
  ): Promise<void> {
    const current = this.sealing.get(session.sessionId);
    if (current) return current;
    const operation = this.flushOnce(session, sealTimestamps).finally(() => this.sealing.delete(session.sessionId));
    this.sealing.set(session.sessionId, operation);
    return operation;
  }

  private async flushOnce(
    session: TranscriptSessionInfo,
    sealTimestamps?: { createdAt: number; sealedAt: number; sealReason?: string },
  ): Promise<void> {
    const sessionDir = this.sessionDir(session);
    const log = this.appendLog(session.sessionId);
    await log.drained();
    const watch = log.watch();
    try {
      // Establish the read boundary before opening either source: even a transient
      // read error on a reopened session must leave its durable live suffix visible.
      await mkdir(sessionDir, { recursive: true });
      const marker = join(sessionDir, '.seal-pending');
      let saved: SealTailLine[] = [];
      try {
        await writeFile(marker, '', { flag: 'wx' });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const content = await readFile(marker, 'utf8');
        if (content) saved = JSON.parse(content) as SealTailLine[];
      }
      try {
        const [liveEvents, previous] = await Promise.all([
          this.readEventsFromFile(sessionDir, 'events.live.jsonl', saved),
          this.readEventsFromFile(sessionDir, 'events.jsonl'),
        ]);
        for (let round = 0; round < MAX_SEAL_ROUNDS; round += 1) {
          const revision = log.revision;
          const active = appendUnwrittenEvents(liveEvents ?? [], watch.entries);
          if (active.length === 0) {
            rmSync(join(sessionDir, '.seal-pending'), { force: true });
            this.forgetAppendLog(session.sessionId, log);
            return;
          }
          // Restoring an already sealed session reuses its ID. A retry can also see
          // the same line in both files, so preserve counted overlaps in order.
          const events = previous?.length ? appendAfterPublishedEvents(previous, active) : active;
          if (await this.publish(session, sessionDir, events, log, revision, sealTimestamps)) return;
        }
        throw new Error('Transcript seal is still receiving appends');
      } catch (error) {
        // A partial seal is terminal in the session store. Keep the unwritten tail
        // with its marker so a new process can reconstruct it after the live lock clears.
        await log.drained();
        const known = new Set(saved.map((row) => row.line));
        const missing = log.unwritten().filter((entry) => !known.has(entry.line));
        if (missing.length) {
          const offset =
            missing[0].retryFrom?.size ??
            (await stat(join(sessionDir, 'events.live.jsonl')).then(
              (entry) => entry.size,
              (err: NodeJS.ErrnoException) => {
                if (err.code === 'ENOENT') return 0;
                throw err;
              },
            ));
          const staged = `${marker}.${randomBytes(8).toString('hex')}.tmp`;
          try {
            await writeFile(staged, JSON.stringify([...saved, ...missing.map(({ line }) => ({ offset, line }))]));
            renameSync(staged, marker);
          } finally {
            await unlink(staged).catch(() => {});
          }
        }
        throw error;
      }
    } finally {
      watch.close();
    }
  }

  private forgetAppendLog(sessionId: string, log: LiveAppendLog): void {
    if (this.appendLogs.get(sessionId) === log) this.appendLogs.delete(sessionId);
  }

  /** Write events.jsonl (atomically), index.json and, when sealing, digest.extractive.json. */
  private async publish(
    session: TranscriptSessionInfo,
    sessionDir: string,
    buf: readonly BufferedEvent[],
    log: LiveAppendLog,
    revision: number,
    sealTimestamps?: { createdAt: number; sealedAt: number; sealReason?: string },
  ): Promise<boolean> {
    // 1. Write events.jsonl
    const jsonlLines: string[] = [];
    const offsets: number[] = [];
    let byteOffset = 0;

    for (const entry of buf) {
      if (entry.eventNo % this.indexStride === 0) {
        offsets.push(byteOffset);
      }

      const envelope = {
        v: 1,
        t: entry.timestamp,
        threadId: session.threadId,
        catId: session.catId,
        sessionId: session.sessionId,
        // Telemetry events stay under Host session identity only; neither the
        // live append nor the sealing rebuild may reintroduce the raw provider
        // session id.
        ...(session.cliSessionId && entry.event.type !== 'tool_surface_telemetry'
          ? { cliSessionId: session.cliSessionId }
          : {}),
        invocationId: entry.invocationId,
        eventNo: entry.eventNo,
        event: entry.event,
      };

      const line = JSON.stringify(envelope);
      jsonlLines.push(line);
      byteOffset += Buffer.byteLength(line, 'utf-8') + 1; // +1 for newline
    }

    const suffix = `${randomBytes(8).toString('hex')}.tmp`;
    const archive = join(sessionDir, `.events.${suffix}`);
    const index = join(sessionDir, `index.json.${suffix}`);
    const digest = join(sessionDir, `digest.extractive.json.${suffix}`);
    let committed = false;
    try {
      await writeFile(archive, `${jsonlLines.join('\n')}\n`, 'utf-8');
      await writeFile(
        index,
        JSON.stringify({ v: 1, eventCount: buf.length, stride: this.indexStride, offsets }, null, 2),
      );
      if (sealTimestamps) {
        await writeFile(digest, JSON.stringify(this.extractDigest(session, sealTimestamps, buf), null, 2));
      }
      await log.drained(); // A failed durable append may have given its reservation back.
      if (log.revision !== revision) return false;

      // No JS turn between checking the revision, publishing and retiring this log.
      // Only metadata operations need this boundary; all file content was written above.
      renameSync(index, join(sessionDir, 'index.json'));
      renameSync(archive, join(sessionDir, 'events.jsonl'));
      if (sealTimestamps) renameSync(digest, join(sessionDir, 'digest.extractive.json'));
      // Once all three sealed artifacts exist, a leftover live copy is retired.
      // A Windows handle may still deny delete after permitting the entire publication.
      try {
        rmSync(join(sessionDir, 'events.live.jsonl'), { force: true });
      } catch (error) {
        if (!sealTimestamps) throw error;
      }
      rmSync(join(sessionDir, '.seal-pending'), { force: true });
      this.forgetAppendLog(session.sessionId, log);
      committed = true;
      return true;
    } finally {
      if (!committed) {
        await Promise.all([archive, index, digest].map((path) => unlink(path).catch(() => {})));
      }
    }
  }

  /**
   * Generate the extractive digest of the session's current events, as seal would.
   * Rule-based extraction: no LLM, deterministic, zero cost.
   */
  async generateExtractiveDigest(
    session: TranscriptSessionInfo,
    sealTimestamps: { createdAt: number; sealedAt: number; sealReason?: string },
  ): Promise<ExtractiveDigestV1> {
    return this.extractDigest(session, sealTimestamps, await this.readSessionEvents(session));
  }

  private extractDigest(
    session: TranscriptSessionInfo,
    sealTimestamps: { createdAt: number; sealedAt: number; sealReason?: string },
    buf: readonly BufferedEvent[],
  ): ExtractiveDigestV1 {
    // Extract tool names (deduplicated per invocation group)
    const toolNames = new Set<string>();
    const filePaths = new Map<string, Set<string>>(); // path → ops
    const errors: DigestErrorRecord[] = [];
    const noiseGroups: DigestNoiseGroup[] = [];
    const recentMessages: NonNullable<ExtractiveDigestV1['recentMessages']> = [];
    const recentMessageByStream = new Map<string, NonNullable<ExtractiveDigestV1['recentMessages']>[number]>();
    let continuityCapsule: CollaborationContinuityCapsuleV1 | undefined;

    for (const entry of buf) {
      const evt = entry.event;
      const evtType = evt.type;
      // R11 P1-2: Support both AgentMessage fields (toolName/toolInput) and
      // raw NDJSON fields (name/input). In production, appendEvent receives
      // AgentMessage objects, which use toolName/toolInput.
      const evtName = (evt.toolName ?? evt.name) as string | undefined;

      // Tool use events
      if (evtType === 'tool_use' && typeof evtName === 'string') {
        toolNames.add(evtName);
        recordFilesTouched(filePaths, evt, evtName);
      }

      // Error events — AgentMessage uses type='error'+error field;
      // raw NDJSON uses type='tool_result'+is_error+content
      if (evtType === 'tool_result' && evt.is_error) {
        const evtContent = evt.content;
        const message = typeof evtContent === 'string' ? evtContent : JSON.stringify(evtContent);
        recordDigestErrorOrNoise(noiseGroups, errors, {
          order: entry.eventNo,
          at: entry.timestamp,
          ...(entry.invocationId !== undefined ? { invocationId: entry.invocationId } : {}),
          message: sliceUnicodeSafe(message, 0, 500),
        });
      }
      if (evtType === 'error' && typeof evt.error === 'string') {
        recordDigestErrorOrNoise(noiseGroups, errors, {
          order: entry.eventNo,
          at: entry.timestamp,
          ...(entry.invocationId !== undefined ? { invocationId: entry.invocationId } : {}),
          message: sliceUnicodeSafe(evt.error as string, 0, 500),
        });
      }
      if (evtType === 'system_info' && typeof evt.content === 'string') {
        continuityCapsule = extractContinuityCapsuleFromSystemInfo(evt.content) ?? continuityCapsule;
      }

      const streamKey =
        evtType === 'text' && entry.invocationId !== undefined
          ? `${entry.invocationId}:${typeof evt.catId === 'string' ? evt.catId : session.catId}`
          : null;
      const visibleText = extractVisibleAssistantText(evt, { trim: streamKey === null });
      if (visibleText) {
        markDigestNoiseRecovered(noiseGroups, entry.timestamp, entry.invocationId);
        if (streamKey) {
          const existing = recentMessageByStream.get(streamKey);
          if (existing && recentMessages[recentMessages.length - 1] === existing) {
            const content = normalizeVisibleText(coalesceVisibleText(existing.content, visibleText, evt.textMode), {
              trim: false,
            });
            if (content) {
              existing.content = sliceUnicodeSafe(content, 0, 1200);
              moveToEnd(recentMessages, existing);
            } else {
              removeItem(recentMessages, existing);
              recentMessageByStream.delete(streamKey);
            }
          } else {
            const message = {
              role: 'assistant' as const,
              ...(entry.invocationId !== undefined ? { invocationId: entry.invocationId } : {}),
              content: sliceUnicodeSafe(visibleText, 0, 1200),
            };
            recentMessages.push(message);
            recentMessageByStream.set(streamKey, message);
          }
        } else {
          recentMessages.push({
            role: 'assistant',
            ...(entry.invocationId !== undefined ? { invocationId: entry.invocationId } : {}),
            content: sliceUnicodeSafe(visibleText, 0, 1200),
          });
        }
      }
    }

    const noiseSummaries = finalizeDigestNoise(noiseGroups, errors);
    const digestErrors: ExtractiveDigestV1['errors'] = errors.map(({ order: _order, ...error }) => error);

    return {
      v: 1,
      sessionId: session.sessionId,
      threadId: session.threadId,
      catId: session.catId,
      seq: session.seq,
      time: { createdAt: sealTimestamps.createdAt, sealedAt: sealTimestamps.sealedAt },
      ...(sealTimestamps.sealReason ? { sealReason: sealTimestamps.sealReason } : {}),
      invocations: [
        {
          toolNames: [...toolNames],
        },
      ],
      filesTouched: materializeFilesTouched(filePaths),
      errors: digestErrors,
      ...(noiseSummaries.length > 0 ? { diagnostics: { noise: noiseSummaries } } : {}),
      recentMessages: recentMessages.slice(-5),
      ...(continuityCapsule ? { continuityCapsule } : {}),
    };
  }

  /** Compute session directory path. */
  private sessionDir(session: TranscriptSessionInfo): string {
    return join(this.dataDir, 'threads', session.threadId, session.catId, 'sessions', session.sessionId);
  }
}

function extractVisibleAssistantText(evt: Record<string, unknown>, opts?: { trim?: boolean }): string | null {
  if (evt.type === 'text' && typeof evt.content === 'string') {
    return normalizeVisibleText(evt.content, opts);
  }

  if (evt.type === 'assistant') {
    const content = evt.content;
    if (typeof content === 'string') {
      return normalizeVisibleText(content, opts);
    }
    if (Array.isArray(content)) {
      const text = content
        .map((part) => {
          if (!part || typeof part !== 'object') return '';
          const maybeText = (part as { text?: unknown }).text;
          return typeof maybeText === 'string' ? maybeText : '';
        })
        .filter(Boolean)
        .join('\n');
      return normalizeVisibleText(text, opts);
    }
  }

  return null;
}

function normalizeVisibleText(text: string, opts?: { trim?: boolean }): string | null {
  const sanitized = stripLeakedToolCallPayload(text.replace(/[\x00-\x08\x0b-\x1f]/g, ''));
  if (sanitized.trim().length === 0) return null;
  return opts?.trim === false ? sanitized : sanitized.trim();
}

function coalesceVisibleText(existing: string, next: string, textMode: unknown): string {
  if (textMode === 'replace') {
    return next;
  }
  return `${existing}${next}`;
}

function moveToEnd<T>(items: T[], item: T): void {
  const index = items.indexOf(item);
  if (index >= 0 && index !== items.length - 1) {
    items.splice(index, 1);
    items.push(item);
  }
}

function removeItem<T>(items: T[], item: T): void {
  const index = items.indexOf(item);
  if (index >= 0) {
    items.splice(index, 1);
  }
}

function recordDigestErrorOrNoise(
  noiseGroups: DigestNoiseGroup[],
  errors: DigestErrorRecord[],
  error: DigestErrorRecord,
): void {
  const kind = classifyDigestNoise(error.message);
  if (!kind) {
    errors.push(error);
    return;
  }

  const latest = noiseGroups.at(-1);
  const group =
    latest && latest.kind === kind && !latest.recovered && noiseGroupMatchesInvocation(latest, error.invocationId)
      ? latest
      : {
          kind,
          count: 0,
          sample: error.message,
          invocationIds: new Set<string>(),
          firstAt: error.at,
          lastAt: error.at,
          recovered: false,
          errors: [],
        };

  if (group.count === 0) {
    noiseGroups.push(group);
  }

  group.count += 1;
  group.lastAt = error.at;
  group.errors.push(error);
  if (error.invocationId) group.invocationIds.add(error.invocationId);
}

function classifyDigestNoise(message: string): DigestNoiseKind | null {
  if (/context cancell?ed/i.test(message)) return 'context_canceled';
  if (/\bmcp\b/i.test(message) && /refus|status:\s*refused/i.test(message)) return 'mcp_refused';
  if (/cancell?ed step|step .* cancell?ed|user_cancel/i.test(message)) return 'canceled_step';
  return null;
}

function noiseGroupMatchesInvocation(group: DigestNoiseGroup, invocationId?: string): boolean {
  if (!invocationId) return group.invocationIds.size === 0;
  return group.invocationIds.size === 1 && group.invocationIds.has(invocationId);
}

function noiseGroupCanRecoverFromInvocation(group: DigestNoiseGroup, invocationId?: string): boolean {
  if (group.invocationIds.size === 0) return true;
  return invocationId !== undefined && group.invocationIds.has(invocationId);
}

function markDigestNoiseRecovered(noiseGroups: DigestNoiseGroup[], recoveredAt: number, invocationId?: string): void {
  for (const group of noiseGroups) {
    if (!group.recovered && group.lastAt <= recoveredAt && noiseGroupCanRecoverFromInvocation(group, invocationId)) {
      group.recovered = true;
    }
  }
}

function finalizeDigestNoise(noiseGroups: DigestNoiseGroup[], errors: DigestErrorRecord[]): DigestNoiseSummary[] {
  const summaries: DigestNoiseSummary[] = [];
  for (const group of noiseGroups) {
    if (group.count < 2) {
      errors.push(...group.errors);
      continue;
    }

    const outcome = group.recovered ? 'recovered' : 'terminal';
    summaries.push({
      kind: group.kind,
      count: group.count,
      sample: group.sample,
      invocationIds: [...group.invocationIds],
      firstAt: group.firstAt,
      lastAt: group.lastAt,
      outcome,
    });

    if (outcome === 'terminal') {
      const representative = group.errors[0];
      if (representative) errors.push(representative);
    }
  }
  errors.sort((left, right) => left.order - right.order);
  return summaries;
}
