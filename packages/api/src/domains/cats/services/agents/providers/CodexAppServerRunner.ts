import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import { codexAppServerRecovery } from '../../../../../infrastructure/telemetry/instruments.js';
import { sliceUnicodeSafe } from '../../../../../utils/unicode-safe-slice.js';
import {
  buildCodexActiveWriterDiagnostics,
  type CodexActiveWriterDetection,
  CodexActiveWriterRecoveryError,
  type CodexNativeResumeReplacementProvenance,
} from '../../runtime-session/CodexSessionReplacementProvenance.js';
import type { AgentCarrierSessionFactory, AgentCarrierSessionOptions } from '../../types.js';
import {
  CodexAppServerClient,
  type CodexAppServerClientDeps,
  type CodexAppServerLifecycleSnapshot,
  type CodexAppServerRunInput,
} from './CodexAppServerClient.js';
import {
  CodexAppServerCarrierReplacementRequiredError,
  CodexAppServerExactResumeRequiredError,
} from './CodexAppServerThreadResolver.js';
import {
  type CodexCapacityRecoveryAnchor,
  type CodexCapacityRecoveryBlockReason,
  CodexCapacityRecoveryCheckpoint,
  type CodexCapacityRecoveryCheckpointSnapshot,
} from './CodexCapacityRecoveryCheckpoint.js';
import { CodexRequiredToolsUnavailableError } from './CodexRequiredToolsPreflight.js';
import {
  canRetryBeforeTurn,
  canRetryModelCapacity,
  isActiveWriterError,
  isModelCapacityError,
  isModelCapacityNotice,
  isModelCapacityTurnFailure,
} from './codex-app-server-recovery-policy.js';
import {
  CodexStartupRecoveryBudget,
  type CodexStartupRecoveryOptions,
  withCodexStartupCancellation,
} from './codex-startup-recovery.js';

export interface CodexAppServerRecoveryEvent {
  type: 'app_server.recovery';
  reason: 'pre_turn_transport' | 'active_writer_retry' | 'model_capacity';
  attempt: number;
  /** null means the writer wait uses a deadline instead of a retry count. */
  retryBudget: number | null;
  delayMs?: number;
  /** Time since the first ownership conflict in this invocation. */
  elapsedMs?: number;
  threadId?: string;
  phase?: 'pre_tool' | 'post_tool';
  /** Present only for active_writer_retry; evidence never authorizes a replacement. */
  activeWriter?: CodexActiveWriterDetection;
}

export interface CodexAppServerRecoveryBlockedEvent {
  type: 'app_server.recovery_blocked';
  reason: CodexCapacityRecoveryBlockReason;
  retryBudget: number;
  attempt: number;
  checkpoint: CodexCapacityRecoveryCheckpointSnapshot;
}

export interface CodexAppServerRunnerOptions {
  sessionFactory: AgentCarrierSessionFactory;
  sessionOptions: AgentCarrierSessionOptions;
  runInput: CodexAppServerRunInput;
  clientDeps?: Omit<CodexAppServerClientDeps, 'wire' | 'onLifecycle'> & {
    onLifecycle?: CodexAppServerClientDeps['onLifecycle'];
  };
  retryBudget?: number;
  activeWriterRetryDelayMs?: number;
  activeWriterWaitTimeoutMs?: number;
  modelCapacityRetryDelaysMs?: readonly number[];
  recoveryAnchor?: CodexCapacityRecoveryAnchor;
  startupRecovery?: CodexStartupRecoveryOptions;
}

const DEFAULT_MODEL_CAPACITY_RETRY_DELAYS_MS = [1_000, 3_000, 8_000, 15_000] as const;
const DEFAULT_ACTIVE_WRITER_RETRY_DELAY_MS = 250;
const MAX_ACTIVE_WRITER_RETRY_DELAY_MS = 5_000;
const DEFAULT_ACTIVE_WRITER_WAIT_MS = 60_000;
const MAX_RECOVERY_STEP_CHARS = 160;
const log = createModuleLogger('codex-app-server-runner');

function buildModelCapacityRecoveryInstruction(checkpoint: CodexCapacityRecoveryCheckpoint): string {
  const recordedStep = checkpoint.nextIncompleteStep()?.step;
  const step = recordedStep ? sliceUnicodeSafe(recordedStep, 0, MAX_RECOVERY_STEP_CHARS) : undefined;
  return [
    'Continue only the interrupted turn.',
    ...(step ? [`Resume this recorded step: ${step}.`] : []),
    'Do not select other work.',
    'Verify current state before repeating any external side effect.',
    'Do not mention this recovery.',
  ].join(' ');
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Codex app-server recovery was aborted');
}

async function waitForRecoveryDelay(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) throw abortError(signal);
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(signal ? abortError(signal) : new Error('Codex app-server recovery was aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Owns recovery for Codex app-server.
 *
 * Transport recovery stays bounded and fenced before turn/start. Provider
 * ownership contention is different: an active writer is an internal wait on
 * the same native thread until that writer releases it or the invocation is
 * explicitly cancelled or the wait expires. The one accepted-turn recovery exception is the
 * provider's exact model-capacity terminal: it may resume the same thread only
 * with exact Clowder AI task coordinates. After tool surface, it additionally
 * requires recorded progress and a fully terminal tool ledger.
 */
export async function* runCodexAppServerWithRecovery(options: CodexAppServerRunnerOptions): AsyncGenerator<unknown> {
  const retryBudget = Math.max(0, options.retryBudget ?? 1);
  const capacityRetryDelays = (options.modelCapacityRetryDelaysMs ?? DEFAULT_MODEL_CAPACITY_RETRY_DELAYS_MS).map(
    (delayMs) => Math.max(0, delayMs),
  );
  const activeWriterRetryDelayMs = Math.min(
    MAX_ACTIVE_WRITER_RETRY_DELAY_MS,
    Math.max(1, options.activeWriterRetryDelayMs ?? DEFAULT_ACTIVE_WRITER_RETRY_DELAY_MS),
  );
  let transportAttempt = 0;
  let activeWriterAttempt = 0;
  let activeWriterWaitStartedAt: number | undefined;
  let activeWriterWaitSignal: AbortSignal | undefined;
  let activeWriterTimer: ReturnType<typeof setTimeout> | undefined;
  let capacityAttempt = 0;
  let recoveryAttempt = 0;
  let currentThread = options.runInput.thread;
  let resumeThreadId = currentThread.kind === 'resume' ? currentThread.threadId : undefined;
  let resumeReplacement: CodexNativeResumeReplacementProvenance | undefined;
  let recoveryInstruction: string | undefined;
  let imagePaths = options.runInput.imagePaths;
  const checkpoint = new CodexCapacityRecoveryCheckpoint(options.recoveryAnchor);
  checkpoint.setNativeThreadId(resumeThreadId);
  const startup = new CodexStartupRecoveryBudget(options.sessionOptions.invocationId, options.startupRecovery);
  const ever = { turnStartSent: false, turnAccepted: false, itemObserved: false };
  const neverStarted = () => !ever.turnStartSent && !ever.turnAccepted && !ever.itemObserved;
  const startupSignal = options.runInput.signal
    ? AbortSignal.any([options.runInput.signal, startup.controller.signal])
    : startup.controller.signal;

  const waitForActiveWriter = (threadId: string, error: Error) => {
    const detectedAt = Date.now();
    if (!activeWriterWaitSignal) {
      const deadline = new AbortController();
      activeWriterWaitStartedAt = detectedAt;
      activeWriterTimer = setTimeout(
        () => deadline.abort(new Error('Codex native thread writer wait timed out')),
        Math.max(1, options.activeWriterWaitTimeoutMs ?? DEFAULT_ACTIVE_WRITER_WAIT_MS),
      );
      activeWriterWaitSignal = options.runInput.signal
        ? AbortSignal.any([options.runInput.signal, deadline.signal])
        : deadline.signal;
    }
    const signal = activeWriterWaitSignal;
    signal.throwIfAborted();
    activeWriterAttempt++;
    const elapsedMs = Math.max(0, detectedAt - (activeWriterWaitStartedAt ?? detectedAt));
    const retryDelayMs = Math.min(
      MAX_ACTIVE_WRITER_RETRY_DELAY_MS,
      activeWriterRetryDelayMs * 2 ** Math.min(activeWriterAttempt - 1, 6),
    );
    const detection =
      error instanceof CodexActiveWriterRecoveryError
        ? error.detection
        : {
            previousNativeThreadId: threadId,
            detectedAt,
            diagnostics: buildCodexActiveWriterDiagnostics({
              threadId,
              observedAt: detectedAt,
              localLiveLease: false,
              threadRead: { outcome: 'failed' },
            }),
          };
    log.warn(
      {
        threadIdPrefix: threadId.slice(0, 8),
        attempt: activeWriterAttempt,
        elapsedMs,
        retryDelayMs,
        classification: detection.diagnostics.classification,
      },
      '[codex-app-server] native thread writer remains busy; waiting on the same session',
    );
    codexAppServerRecovery.add(1, { status: 'active_writer_retry' });
    const event: CodexAppServerRecoveryEvent = {
      type: 'app_server.recovery',
      reason: 'active_writer_retry',
      attempt: activeWriterAttempt,
      retryBudget: null,
      delayMs: retryDelayMs,
      elapsedMs,
      threadId,
      activeWriter: detection,
    };
    return { event, signal, wait: () => waitForRecoveryDelay(retryDelayMs, signal) };
  };

  try {
    for (;;) {
      let lifecycle: CodexAppServerLifecycleSnapshot | null = null;
      const terminalBuffer: unknown[] = [];
      const preTurnLifecycleTerminalBuffer: unknown[] = [];
      const preTurnLifecycleProjectionBuffer: CodexAppServerLifecycleSnapshot[] = [];
      let capacityTerminalObserved = false;
      let pendingCapacityNotice: unknown;
      let successfulTerminalObserved = false;
      let connected = false;
      const reconnecting = startup.waiting;
      try {
        if (reconnecting) {
          startupSignal.throwIfAborted();
          yield startup.begin();
        }
        activeWriterWaitSignal?.throwIfAborted();
        // Protocol cancellation is owned by CodexAppServerClient. Passing the
        // caller signal into the raw carrier would race turn/interrupt with SIGINT.
        const {
          signal: _transportSignal,
          sessionId: _configuredSessionId,
          ...transportOptions
        } = options.sessionOptions;
        const wire = await withCodexStartupCancellation(
          options.sessionFactory({
            ...transportOptions,
            ...(currentThread.kind === 'resume' ? { sessionId: currentThread.threadId } : {}),
          }),
          activeWriterWaitSignal ?? (startup.snapshot ? startupSignal : options.runInput.signal),
          (wire) => wire.close(),
        );
        connected = true;
        const client = new CodexAppServerClient({
          ...options.clientDeps,
          wire,
          onLifecycle: (snapshot) => {
            lifecycle = snapshot;
            ever.turnStartSent ||= snapshot.turnStartSent;
            ever.turnAccepted ||= snapshot.turnAccepted;
            ever.itemObserved ||= snapshot.itemObserved;
            if (isPreTurnLifecycleTerminalSnapshot(snapshot)) {
              preTurnLifecycleProjectionBuffer.push(snapshot);
            } else {
              projectLifecycle(options.clientDeps?.onLifecycle, snapshot);
            }
          },
        });
        const runInput: CodexAppServerRunInput = {
          ...options.runInput,
          ...(activeWriterWaitSignal
            ? { activeWriterWaitSignal, startupCheckSignal: activeWriterWaitSignal }
            : !options.runInput.live && neverStarted() && startup.snapshot?.stage !== 'ready'
              ? { startupCheckSignal: startupSignal }
              : {}),
          thread: currentThread,
          recoveryAttempt,
          activeWriterAttempt,
          ...(!options.runInput.live && currentThread.kind === 'resume'
            ? {
                waitForActiveWriter: (error: CodexActiveWriterRecoveryError) =>
                  waitForActiveWriter(error.detection.previousNativeThreadId, error),
              }
            : {}),
          ...(resumeReplacement ? { resumeReplacement } : { resumeReplacement: undefined }),
          ...(recoveryInstruction ? { recoveryInstruction } : { recoveryInstruction: undefined }),
          ...(imagePaths ? { imagePaths } : { imagePaths: undefined }),
        };
        for await (const event of client.run(runInput)) {
          if ((event as { type?: string })?.type === 'app_server.account_check') {
            if (!options.runInput.live && neverStarted() && startup.snapshot?.stage !== 'ready') {
              if ((event as { stage: string }).stage === 'checking') {
                if (!startup.checking) yield startup.begin();
              } else if (startup.checking) yield startup.ready();
            }
            continue;
          }
          if (isPreTurnLifecycleTerminal(event)) {
            // Ownership conflicts are provider preflight state. Do not project a
            // discarded probe's failed/closed lifecycle onto the invocation that
            // is still waiting to resume the same native thread.
            preTurnLifecycleTerminalBuffer.push(event);
            continue;
          }
          checkpoint.observe(event);
          if (isModelCapacityNotice(event)) {
            // The provider can announce an error before retrying it itself or
            // committing a failed terminal. A notice alone never authorizes replay.
            pendingCapacityNotice = event;
            continue;
          }
          if (isModelCapacityTurnFailure(event)) {
            pendingCapacityNotice = undefined; // The authoritative terminal carries the same cause.
            capacityTerminalObserved = true;
            terminalBuffer.push(event);
            continue;
          }
          if (capacityTerminalObserved) {
            terminalBuffer.push(event);
            continue;
          }
          if (isThreadStartedEvent(event)) {
            clearTimeout(activeWriterTimer);
            activeWriterWaitSignal = undefined;
            checkpoint.setNativeThreadId(event.thread_id);
            wire.rememberSession?.(event.thread_id);
          }
          if ((event as { type?: unknown; status?: unknown })?.type === 'turn.completed') {
            successfulTerminalObserved = (event as { status?: unknown }).status === 'completed';
            if (successfulTerminalObserved) pendingCapacityNotice = undefined;
          }
          yield event;
        }
        if (pendingCapacityNotice) yield pendingCapacityNotice;
        for (const snapshot of preTurnLifecycleProjectionBuffer) {
          projectLifecycle(options.clientDeps?.onLifecycle, snapshot);
        }
        for (const event of preTurnLifecycleTerminalBuffer) yield event;
        for (const event of terminalBuffer) yield event;
        if (capacityAttempt > 0 && successfulTerminalObserved) {
          codexAppServerRecovery.add(1, { status: 'recovered' });
        }
        return;
      } catch (error) {
        const failedAt = lifecycle as CodexAppServerLifecycleSnapshot | null;
        if (startup.checking && neverStarted() && !options.runInput.live && !activeWriterWaitSignal?.aborted) {
          const cancelled = options.runInput.signal?.aborted === true;
          const retry = !cancelled ? startup.retry(error, reconnecting && !connected) : null;
          if (retry) {
            yield retry;
            try {
              await waitForRecoveryDelay(
                Math.max(0, (retry.startupRecovery.nextRetryAt ?? Date.now()) - Date.now()),
                startupSignal,
              );
            } catch (waitError) {
              yield startup.finish(waitError, options.runInput.signal?.aborted === true);
              throw waitError;
            }
            recoveryAttempt++;
            continue;
          }
          yield startup.finish(error, cancelled);
          // This budget is final; never fall into the legacy transport retry.
          throw error;
        }
        if (failedAt?.threadId) {
          resumeThreadId = failedAt.threadId;
          currentThread = { kind: 'resume', threadId: resumeThreadId };
          checkpoint.setNativeThreadId(resumeThreadId);
        }

        const activeWriterThreadId = currentThread.kind === 'resume' ? currentThread.threadId : undefined;
        if (
          error instanceof CodexAppServerCarrierReplacementRequiredError &&
          !options.runInput.requireExactResume &&
          capacityAttempt === 0 &&
          activeWriterThreadId === error.replacement.previousNativeThreadId &&
          !capacityTerminalObserved &&
          transportAttempt < retryBudget &&
          canRetryBeforeTurn(failedAt, options.runInput.signal)
        ) {
          transportAttempt++;
          recoveryAttempt++;
          resumeReplacement = error.replacement;
          currentThread = { kind: 'start' };
          codexAppServerRecovery.add(1, { status: 'native_resume_replacement' });
          yield {
            type: 'app_server.recovery',
            reason: 'pre_turn_transport',
            attempt: transportAttempt,
            retryBudget,
            threadId: activeWriterThreadId,
          } satisfies CodexAppServerRecoveryEvent;
          continue;
        }

        if (
          // A Live handle has immediate, single-attempt semantics. Ownership
          // waiting is internal recovery for ordinary member execution only.
          !options.runInput.live &&
          activeWriterThreadId &&
          (activeWriterAttempt === 0 || !connected) &&
          error instanceof Error &&
          isActiveWriterError(error) &&
          !capacityTerminalObserved &&
          canRetryBeforeTurn(failedAt, options.runInput.signal)
        ) {
          recoveryAttempt++;
          const wait = waitForActiveWriter(activeWriterThreadId, error);
          yield wait.event;
          await wait.wait();
          continue;
        }

        if (
          isModelCapacityError(error) &&
          capacityTerminalObserved &&
          capacityAttempt < capacityRetryDelays.length &&
          canRetryModelCapacity(failedAt, options.runInput.signal, checkpoint)
        ) {
          const delayMs = capacityRetryDelays[capacityAttempt];
          const phase = failedAt?.toolSurfaceObserved ? 'post_tool' : 'pre_tool';
          capacityAttempt++;
          recoveryAttempt++;
          recoveryInstruction = buildModelCapacityRecoveryInstruction(checkpoint);
          imagePaths = undefined;
          codexAppServerRecovery.add(1, { status: `model_capacity_${phase}` });
          yield {
            type: 'app_server.recovery',
            reason: 'model_capacity',
            attempt: capacityAttempt,
            retryBudget: capacityRetryDelays.length,
            delayMs,
            phase,
            ...(resumeThreadId ? { threadId: resumeThreadId } : {}),
          } satisfies CodexAppServerRecoveryEvent;
          await waitForRecoveryDelay(delayMs, options.runInput.signal);
          continue;
        }

        if (
          !capacityTerminalObserved &&
          activeWriterAttempt === 0 &&
          !isActiveWriterError(error) &&
          !(error instanceof CodexAppServerExactResumeRequiredError) &&
          !(error instanceof CodexAppServerCarrierReplacementRequiredError) &&
          !(error instanceof CodexRequiredToolsUnavailableError) &&
          transportAttempt < retryBudget &&
          canRetryBeforeTurn(failedAt, options.runInput.signal)
        ) {
          transportAttempt++;
          recoveryAttempt++;
          codexAppServerRecovery.add(1, { status: 'pre_turn' });
          yield {
            type: 'app_server.recovery',
            reason: 'pre_turn_transport',
            attempt: transportAttempt,
            retryBudget,
            ...(resumeThreadId ? { threadId: resumeThreadId } : {}),
          } satisfies CodexAppServerRecoveryEvent;
          continue;
        }

        if (isModelCapacityError(error) && capacityTerminalObserved) {
          const reason: CodexCapacityRecoveryBlockReason =
            failedAt?.toolSurfaceObserved && checkpoint.hasInFlightTool()
              ? 'blocked_inflight_tool'
              : !checkpoint.hasExactAnchor()
                ? 'checkpoint_incomplete'
                : failedAt?.toolSurfaceObserved
                  ? checkpoint.canResumeAfterTools()
                    ? 'budget_exhausted'
                    : 'checkpoint_incomplete'
                  : 'budget_exhausted';
          codexAppServerRecovery.add(1, { status: reason });
          yield {
            type: 'app_server.recovery_blocked',
            reason,
            retryBudget: capacityRetryDelays.length,
            attempt: capacityAttempt,
            checkpoint: checkpoint.snapshot(),
          } satisfies CodexAppServerRecoveryBlockedEvent;
        }

        if (pendingCapacityNotice) yield pendingCapacityNotice;
        for (const snapshot of preTurnLifecycleProjectionBuffer) {
          projectLifecycle(options.clientDeps?.onLifecycle, snapshot);
        }
        for (const event of preTurnLifecycleTerminalBuffer) yield event;
        for (const event of terminalBuffer) yield event;
        throw error;
      }
    }
  } finally {
    clearTimeout(activeWriterTimer);
    startup.dispose();
  }
}

function isThreadStartedEvent(value: unknown): value is { type: 'thread.started'; thread_id: string } {
  if (!value || typeof value !== 'object') return false;
  const record = value as { type?: unknown; thread_id?: unknown };
  return record.type === 'thread.started' && typeof record.thread_id === 'string';
}

function isPreTurnLifecycleTerminal(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const event = value as {
    type?: unknown;
    lifecycle?: { stage?: unknown; turnAccepted?: unknown };
  };
  return event.type === 'app_server.lifecycle' && isPreTurnLifecycleTerminalSnapshot(event.lifecycle);
}

function isPreTurnLifecycleTerminalSnapshot(
  lifecycle: { stage?: unknown; turnAccepted?: unknown } | undefined,
): boolean {
  return (
    lifecycle?.turnAccepted === false &&
    (lifecycle.stage === 'failed' || lifecycle.stage === 'closing' || lifecycle.stage === 'closed')
  );
}

function projectLifecycle(
  onLifecycle: CodexAppServerClientDeps['onLifecycle'] | undefined,
  snapshot: CodexAppServerLifecycleSnapshot,
): void {
  try {
    onLifecycle?.(snapshot);
  } catch {
    // Lifecycle projection is observational; it cannot abort provider work.
  }
}
