import { type ChildProcess, fork } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { EntityConflictContext } from '@cat-cafe/shared';
import { EntityConflictInvalidResolutionError, EntityConflictStaleError } from './entity-conflict-mutation.js';
import { type EntitySurfaceConflictDetails, EntitySurfaceConflictError } from './entity-registry-mutation.js';
import { bindIndexYieldMember } from './index-yield-workload.js';
import type { IEmbeddingService } from './interfaces.js';
import { MemoryProcessDiagnostics } from './memory-process-diagnostics.js';
import { handleMemoryEmbeddingRequest } from './memory-process-embedding.js';
import {
  type ChildMessage,
  type MemoryProcessJob,
  type ParentMessage,
  type ProcessError,
  type WalCheckpointResult,
} from './memory-process-protocol.js';
import { MemoryReadExecution, type MemoryReadSnapshot } from './memory-read-execution.js';
import type { MessageHanBatch } from './message-han-index.js';
import { MESSAGE_SEARCH_ADMISSION_RESERVE_MS } from './message-search-time-budgets.js';
import { ReadStopError } from './read-stop-diagnostics.js';
import type { VectorRepackResult } from './repack-passage-vectors.js';
import type { TastePullRecallRow } from './taste/taste-pull-recall-rows.js';
import { publishVectorSearchDegrade, type VectorSearchDegradeRecord } from './vector-search-degrade-report.js';

function decodeError(error: ProcessError): Error {
  const details = error.details;
  if (error.name === 'EntitySurfaceConflictError')
    return new EntitySurfaceConflictError(details as unknown as EntitySurfaceConflictDetails);
  if (error.name === 'EntityConflictStaleError')
    return new EntityConflictStaleError(details.conflict as EntityConflictContext | null);
  if (error.name === 'EntityConflictInvalidResolutionError')
    return new EntityConflictInvalidResolutionError(error.message, details.conflict as EntityConflictContext);
  return Object.assign(new Error(error.message), { name: error.name, stack: error.stack }, details);
}

/** Native SQLite work must be killable even while sqlite3_step owns a native stack.
 * A fixed process pool bounds parallel CPU/memory; no query falls back to API-thread SQL. */
class MemoryProcess {
  private child?: ChildProcess;
  private readonly diagnostics = new WeakMap<ChildProcess, MemoryProcessDiagnostics>();
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;
  private sequence = 0;
  private idleTimer?: NodeJS.Timeout;

  get load(): number {
    return this.pending;
  }

  /** A worker process is running: a job sent here does not wait for a fork. */
  get warm(): boolean {
    return this.child?.connected === true;
  }

  run<T>(
    job: MemoryProcessJob,
    options?: {
      signal?: AbortSignal;
      deadlineAt?: number;
      embedding?: IEmbeddingService;
      /** Only the chosen reader knows whether a predecessor is actually ahead of this job. */
      prepareQueuedRefresh?: () => (() => boolean) | undefined;
      onReadSnapshot?: (snapshot: MemoryReadSnapshot) => void;
      onVectorStart?: () => void;
      /** Receives the worker's degrade reports instead of the shared channel; the caller then publishes them. */
      onVectorDegrade?: (record: VectorSearchDegradeRecord) => void;
    },
  ): Promise<T> {
    if (this.pending >= 64) return Promise.reject(new Error('Memory process queue is full'));
    const refreshBeforeSend = this.pending > 0 ? options?.prepareQueuedRefresh?.() : undefined;
    this.pending++;
    const memberContext = bindIndexYieldMember();
    const execution = job.kind === 'message-search' ? new MemoryReadExecution(job.kind) : undefined;
    const ownsNativeWrite =
      job.kind === 'schema-initialize' ||
      job.kind === 'message-han-batch' ||
      job.kind === 'checkpoint' ||
      job.kind === 'vector-repack' ||
      job.kind === 'vector-generation-reconcile';
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      let settled = false;
      let active: ChildProcess | undefined;
      let cleanupActive = () => {};
      const complete = (error?: unknown, value?: T) => {
        if (settled) return;
        settled = true;
        execution?.settled();
        execution?.annotate(error);
        if (execution) {
          try {
            options?.onReadSnapshot?.(execution.snapshot(error === undefined ? 'fulfilled' : 'rejected'));
          } catch {
            /* An observer cannot replace completion. */
          }
        }
        if (timer) clearTimeout(timer);
        options?.signal?.removeEventListener('abort', abort);
        cleanupActive();
        error === undefined ? resolve(value as T) : reject(error);
      };
      const abort = () => {
        execution?.cancelled();
        const reason =
          options?.signal?.reason ?? new ReadStopError('deadline_exceeded', 'Memory search deadline exceeded');
        controller.abort(reason);
        if (active) {
          // SIGKILL also interrupts native SQLite. Its open transaction rolls back.
          active.kill('SIGKILL');
          if (this.child === active) this.child = undefined;
          // Native maintenance owns I/O resources. Do not release its scope
          // until the killed process has actually closed its SQLite handles.
          if (ownsNativeWrite) return;
        }
        complete(reason);
      };
      const timer =
        options?.deadlineAt == null ? undefined : setTimeout(abort, Math.max(0, options.deadlineAt - Date.now()));
      options?.signal?.addEventListener('abort', abort, { once: true });
      if (options?.signal?.aborted || (options?.deadlineAt != null && options.deadlineAt <= Date.now())) abort();
      this.tail = this.tail
        .then(async () => {
          if (settled) return;
          const child = this.getChild();
          child.ref();
          child.channel?.ref();
          if (child.stderr instanceof Socket) child.stderr.ref();
          await new Promise<void>((finished) => {
            const id = ++this.sequence;
            const diagnostics = this.diagnostics.get(child)!;
            diagnostics.begin(id);
            const onError = (error: Error) => {
              if (!ownsNativeWrite) return complete(error);
              controller.abort(error);
              child.kill('SIGKILL');
              if (this.child === child) this.child = undefined;
            };
            const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
              complete(
                controller.signal.aborted
                  ? controller.signal.reason
                  : Object.assign(new Error(`Memory process exited (${signal ?? code})`), {
                      stderrTail: diagnostics.tail(id),
                    }),
              );
            let nativeStartObserved = false;
            const onMessage = (message: ChildMessage) => {
              if (ownsNativeWrite && controller.signal.aborted) return;
              if (message.type === 'message-vectors-started' && message.id === id) {
                execution?.onMessage(message, id);
                options?.onVectorStart?.();
                return;
              }
              // The worker's stderr is dropped on success, and a degraded search succeeds.
              if (message.type === 'read-diagnostic' && message.diagnostic.phase === 'vector-degrade') {
                if (message.id === id)
                  (options?.onVectorDegrade ?? publishVectorSearchDegrade)(message.diagnostic.degrade);
                return;
              }
              if (execution?.onMessage(message, id)) {
                // Bounded CJK/native progress, safe scope end, result preparation and final completion.
                if (
                  message.type === 'read-diagnostic' &&
                  message.id === id &&
                  (message.diagnostic.phase === 'cjk-read' ||
                    message.diagnostic.phase === 'read-window-finished' ||
                    message.diagnostic.phase === 'result-ready' ||
                    (message.diagnostic.phase === 'sql-start' && message.diagnostic.sql.native && !nativeStartObserved))
                ) {
                  if (message.diagnostic.phase === 'sql-start') nativeStartObserved = true;
                  try {
                    options?.onReadSnapshot?.(execution.snapshot('pending'));
                  } catch {
                    /* Optional private progress. */
                  }
                }
                return;
              }
              if (message.type === 'started') {
                channel('cat-cafe.memory-process').publish({ kind: job.kind, pid: message.pid, id });
              } else if (message.type === 'embedding') {
                void memberContext(() =>
                  handleMemoryEmbeddingRequest(child, message, options?.embedding, controller.signal, execution),
                );
              } else if (message.type === 'result' && message.id === id) {
                complete(message.error ? decodeError(message.error) : undefined, message.value as T);
              }
            };
            cleanupActive = () => {
              child.removeListener('error', onError);
              child.removeListener('close', onClose);
              diagnostics.finish(id);
              child.removeListener('message', onMessage);
              child.unref();
              child.channel?.unref();
              if (child.stderr instanceof Socket) child.stderr.unref();
              this.idleTimer = setTimeout(() => {
                if (this.child === child) {
                  child.kill();
                  this.child = undefined;
                }
              }, 30_000);
              this.idleTimer.unref();
              finished();
            };
            child.once('error', onError);
            child.once('close', onClose);
            child.on('message', onMessage);
            const sourceRefreshed = refreshBeforeSend?.() === true;
            if (
              refreshBeforeSend &&
              (settled || options?.signal?.aborted || (options?.deadlineAt != null && options.deadlineAt <= Date.now()))
            ) {
              if (!settled) abort();
              return;
            }
            execution?.dispatched(child.pid, sourceRefreshed);
            active = child;
            child.send({ type: 'run', id, job, stderrToken: diagnostics.token } satisfies ParentMessage, (error) => {
              if (error) onError(error);
            });
          });
        })
        .catch((error) => complete(error))
        .finally(() => {
          this.pending--;
        });
    });
  }

  private getChild(): ChildProcess {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.child?.connected) return this.child;
    const source = import.meta.url.endsWith('.ts');
    const entry = new URL(`./memory-process-entry.${source ? 'ts' : 'js'}`, import.meta.url);
    const child = fork(fileURLToPath(entry), [], {
      execArgv: source ? ['--import', 'tsx'] : [],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    this.diagnostics.set(child, new MemoryProcessDiagnostics(child.stderr!));
    child.on('exit', () => {
      if (this.child === child) this.child = undefined;
    });
    this.child = child;
    return child;
  }
}

const reads = [new MemoryProcess(), new MemoryProcess()] as const;
const projections = new MemoryProcess();
const scans = new MemoryProcess();
/** Startup shares the native writer pool; cancellation settles only after its child closes. */
export function runMemorySchemaInitialization(dbPath: string, signal: AbortSignal): Promise<void> {
  return projections.run<void>({ kind: 'schema-initialize', dbPath }, { signal });
}
export function runMemoryRead<T>(
  job: Extract<MemoryProcessJob, { kind: 'search' | 'message-search' }>,
  options?: Parameters<MemoryProcess['run']>[1],
): Promise<T> {
  const [first, second] = reads;
  // Fewer jobs first. With equal loads, the one whose worker is already running: the other may
  // have been killed by a cancelled job, or never started, and would fork before it reads.
  const reader =
    first.load !== second.load
      ? first.load < second.load
        ? first
        : second
      : second.warm && !first.warm
        ? second
        : first;
  if (reader.load > 0 && scans.load === 0 && job.kind === 'message-search' && job.options.mode !== 'semantic') {
    // A request already within the final admission reserve cannot start optional vectors.
    // Bound the loan by both the original request and the parent-enforced worker deadline.
    const requestDeadline = job.options.requestDeadlineAt ?? job.options.deadlineAt ?? Infinity;
    const workerDeadline = options?.deadlineAt ?? Infinity;
    if (Math.max(requestDeadline, workerDeadline) <= Date.now() + MESSAGE_SEARCH_ADMISSION_RESERVE_MS) {
      // load includes queued scans. Once one arrives, the next reader cannot get ahead of it.
      return scans.run<T>(job, options);
    }
  }
  return reader.run<T>(job, options);
}
export function runMemoryProjection<T>(job: Extract<MemoryProcessJob, { kind: 'project-mentions' }>): Promise<T> {
  return projections.run<T>(job);
}
export function runMemoryCheckpoint(
  dbPath: string,
  options: { signal?: AbortSignal; deadlineAt?: number } = {},
): Promise<WalCheckpointResult> {
  return projections.run<WalCheckpointResult>(
    { kind: 'checkpoint', dbPath },
    { ...options, deadlineAt: options.deadlineAt ?? Date.now() + 15_000 },
  );
}
export function runMemoryVectorRepack(
  dbPath: string,
  options: {
    signal?: AbortSignal;
    deadlineAt?: number;
    generationId?: import('./vector-generation-tables.js').VectorGenerationId;
  } = {},
): Promise<VectorRepackResult> {
  return projections.run<VectorRepackResult>(
    { kind: 'vector-repack', dbPath, generationId: options.generationId },
    { ...options, deadlineAt: options.deadlineAt ?? Date.now() + 120_000 },
  );
}
export function tryRunMessageHanBatch(dbPath: string, signal: AbortSignal): Promise<MessageHanBatch> | undefined {
  // A background batch must never hold the primary writer queue while waiting behind other maintenance.
  if (projections.load) return undefined;
  // A stalled child also owns that queue slot. Its transaction rolls back on close, so the
  // next ordinary writer can commit before the background retry resumes its durable cursor.
  return projections.run<MessageHanBatch>(
    { kind: 'message-han-batch', dbPath },
    { signal, deadlineAt: Date.now() + 2_000 },
  );
}
export function runMemoryScan<T>(job: Extract<MemoryProcessJob, { kind: 'scan' }>): Promise<T> {
  return scans.run<T>(job);
}

/** Observatory scans share the existing scan child, without occupying foreground readers or the vector writer. */
export function runMemoryTasteRecallRead(dbPath: string): Promise<readonly TastePullRecallRow[]> {
  return scans.run({ kind: 'taste-recall-read', dbPath }, { deadlineAt: Date.now() + 5_000 });
}

/** Maintenance reads share the existing serial child, keeping both foreground read slots available. */
export function runMemoryVectorGenerationRead<T>(
  job: Extract<MemoryProcessJob, { kind: 'vector-generation-read' }>,
  options: { signal?: AbortSignal; deadlineAt: number },
): Promise<T> {
  return projections.run<T>(job, options);
}

export function runMemoryVectorGenerationReconcile(
  dbPath: string,
  generationId: import('./vector-generation-tables.js').VectorGenerationId,
  options: { signal?: AbortSignal; deadlineAt: number },
): Promise<void> {
  return projections.run<void>({ kind: 'vector-generation-reconcile', dbPath, generationId }, options);
}
