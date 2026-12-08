import { type ChildProcess, fork } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { EntityConflictContext } from '@cat-cafe/shared';
import { EntityConflictInvalidResolutionError, EntityConflictStaleError } from './entity-conflict-mutation.js';
import { type EntitySurfaceConflictDetails, EntitySurfaceConflictError } from './entity-registry-mutation.js';
import type { IEmbeddingService } from './interfaces.js';
import { MemoryProcessDiagnostics } from './memory-process-diagnostics.js';
import {
  type ChildMessage,
  encodeProcessError,
  type MemoryProcessJob,
  type ParentMessage,
  type ProcessError,
  type WalCheckpointResult,
} from './memory-process-protocol.js';
import { MemoryReadExecution, type MemoryReadSnapshot } from './memory-read-execution.js';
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
      onReadSnapshot?: (snapshot: MemoryReadSnapshot) => void;
      onVectorStart?: () => void;
      /** Receives the worker's degrade reports instead of the shared channel; the caller then publishes them. */
      onVectorDegrade?: (record: VectorSearchDegradeRecord) => void;
    },
  ): Promise<T> {
    if (this.pending >= 64) return Promise.reject(new Error('Memory process queue is full'));
    this.pending++;
    const execution = job.kind === 'message-search' ? new MemoryReadExecution(job.kind) : undefined;
    const ownsNativeWrite =
      job.kind === 'checkpoint' ||
      job.kind === 'vector-repack' ||
      job.kind === 'vector-generation-reconcile' ||
      job.kind === 'publish-entity-approval' ||
      job.kind === 'record-profile-read' ||
      job.kind === 'record-memory-cue' ||
      job.kind === 'persist-embedded-recall';
    return new Promise<T>((resolve, reject) => {
      const controller = new AbortController();
      let settled = false;
      let active: ChildProcess | undefined;
      let cleanupActive = () => {};
      const complete = (error?: unknown, value?: T) => {
        if (settled) return;
        settled = true;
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
          execution?.dispatched(child.pid);
          active = child;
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
                // Existing CJK progress/finish, plus at most one native-input start and final completion.
                if (
                  message.type === 'read-diagnostic' &&
                  message.id === id &&
                  (message.diagnostic.phase === 'cjk-read' ||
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
                void this.handleEmbedding(child, message, options?.embedding, controller.signal).finally(() =>
                  execution?.embeddingFinished(message.id),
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

  private async handleEmbedding(
    child: ChildProcess,
    message: Extract<ChildMessage, { type: 'embedding' }>,
    embedding?: IEmbeddingService,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      if (!embedding) throw new Error('Embedding service unavailable');
      const value =
        message.method === 'embed'
          ? await embedding.embed(message.texts ?? [], signal)
          : await embedding[message.method](signal);
      if (child.connected)
        child.send(
          {
            type: 'embedding-result',
            id: message.id,
            value,
            ready: embedding.isReady(),
            model: embedding.getModelInfo(),
          } satisfies ParentMessage,
          () => {},
        );
    } catch (error) {
      if (child.connected)
        child.send(
          {
            type: 'embedding-result',
            id: message.id,
            ready: false,
            error: encodeProcessError(error),
          } satisfies ParentMessage,
          () => {},
        );
    }
  }
}

const reads = [new MemoryProcess(), new MemoryProcess()] as const;
const projections = new MemoryProcess();
const scans = new MemoryProcess();
export function runMemoryRead<T>(
  job: Extract<MemoryProcessJob, { kind: 'search' | 'message-search' }>,
  options?: Parameters<MemoryProcess['run']>[1],
): Promise<T> {
  const [first, second] = reads;
  // Fewer jobs first. With equal loads, the one whose worker is already running: the other may
  // have been killed by a cancelled job, or never started, and would fork before it reads.
  const idle =
    first.load !== second.load
      ? first.load < second.load
        ? first
        : second
      : second.warm && !first.warm
        ? second
        : first;
  return idle.run<T>(job, options);
}
export function runMemoryProjection<T>(job: Extract<MemoryProcessJob, { kind: 'project-mentions' }>): Promise<T> {
  return projections.run<T>(job);
}
export function runMemoryEntityApproval(
  job: Extract<MemoryProcessJob, { kind: 'publish-entity-approval' }>,
): Promise<void> {
  return projections.run<void>(job);
}
export function runMemoryRecallRecording(
  job: Extract<MemoryProcessJob, { kind: 'persist-embedded-recall' }>,
): Promise<void> {
  return projections.run(job, { deadlineAt: Date.now() + 15_000 });
}

export function runMemoryCueRecording<T>(job: Extract<MemoryProcessJob, { kind: 'record-memory-cue' }>): Promise<T> {
  return projections.run<T>(job, { deadlineAt: Date.now() + 15_000 });
}

export function runMemoryProfileReadRecording(
  job: Extract<MemoryProcessJob, { kind: 'record-profile-read' }>,
): Promise<'recorded' | 'conflict'> {
  return projections.run(job, { deadlineAt: Date.now() + 15_000 });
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
export function runMemoryScan<T>(job: Extract<MemoryProcessJob, { kind: 'scan' }>, signal?: AbortSignal): Promise<T> {
  return scans.run<T>(job, { signal });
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
