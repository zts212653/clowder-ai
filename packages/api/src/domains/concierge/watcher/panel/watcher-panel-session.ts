import type { SessionRecord, WatcherPanelMemberEntry } from '@cat-cafe/shared';
import {
  classifyResumeFailure,
  isSessionNotFoundDiagnostic,
} from '../../../cats/services/agents/invocation/invoke-helpers.js';
import type { TranscriptWriter } from '../../../cats/services/session/TranscriptWriter.js';
import type { ISessionChainStore } from '../../../cats/services/stores/ports/SessionChainStore.js';
import type { ITurnExecutionStore } from '../../../cats/services/stores/ports/TurnExecutionStore.js';
import type { AgentMessage, AgentService, AgentServiceOptions } from '../../../cats/services/types.js';
import { persistWatcherLastInput } from './watcher-panel-sealing.js';
import { WatcherPanelUsageRecorder } from './watcher-panel-usage.js';

export type WatcherActionCounts = {
  proposed: number;
  broughtToDesk: number;
  remembered: number;
};

/** Proposals, desk deliveries and memory writes are counted from successful tool results, not self-report. */
const ACTION_TOOLS: Record<string, keyof NonNullable<WatcherPanelMemberEntry['actions']>> = {
  cat_cafe_offer_suggestion: 'proposed',
  cat_cafe_bring_to_desk: 'broughtToDesk',
  cat_cafe_remember: 'remembered',
};

function actionOf(toolName: string | undefined): keyof WatcherActionCounts | undefined {
  const name = toolName ? /cat_cafe_[a-z0-9_]+/u.exec(toolName)?.[0] : undefined;
  return name ? ACTION_TOOLS[name] : undefined;
}

export class WatcherPanelProviderError extends Error {
  constructor(
    message: string,
    readonly errorCode?: string,
    readonly metadata?: { cliDiagnostics?: { reasonCode?: string } },
  ) {
    super(message);
  }
}

export function shouldSealWatcherResumeFailure(error: unknown, fallbackMessage: string): boolean {
  if (error instanceof WatcherPanelProviderError) {
    if (error.errorCode === 'AGY_NATIVE_RESUME_MISMATCH') return true;
    if (isSessionNotFoundDiagnostic(error.metadata)) return true;
  }
  return classifyResumeFailure(fallbackMessage) === 'missing_session';
}

async function applyWatcherSessionInit(
  sessions: ISessionChainStore,
  activeSession: SessionRecord,
  message: AgentMessage,
  onSessionUpdated?: (session: SessionRecord) => void,
): Promise<SessionRecord> {
  let updated = activeSession;
  if (message.sessionId && message.sessionId !== updated.cliSessionId) {
    const bound = await sessions.bindCliSessionIdIfUnbound(updated.id, message.sessionId);
    if (!bound || bound.cliSessionId !== message.sessionId) throw new Error('watcher_panel_native_session_replaced');
    updated = bound;
    onSessionUpdated?.(updated);
  }
  if (message.nativeSessionBinding) {
    updated = (await sessions.update(updated.id, { nativeSessionBinding: message.nativeSessionBinding })) ?? updated;
    onSessionUpdated?.(updated);
  }
  return updated;
}

function recordWatcherToolProgress(
  message: AgentMessage,
  pending: Map<string, keyof WatcherActionCounts>,
  actions: WatcherActionCounts,
): void {
  const action = message.type === 'tool_use' ? actionOf(message.toolName) : undefined;
  if (action && message.toolUseId) pending.set(message.toolUseId, action);
  if (message.type === 'tool_result' && message.toolUseId && message.toolResultStatus === 'ok') {
    const done = pending.get(message.toolUseId);
    if (done) actions[done]++;
    pending.delete(message.toolUseId);
  }
}

function buildAttemptOptions(
  baseOptions: Omit<AgentServiceOptions, 'hostSessionId' | 'sessionId' | 'nativeSessionBinding'>,
  activeSession: SessionRecord,
  resume: string | undefined,
): AgentServiceOptions {
  return {
    ...baseOptions,
    hostSessionId: activeSession.id,
    ...(resume ? { sessionId: resume } : {}),
    ...(resume && activeSession.nativeSessionBinding
      ? { nativeSessionBinding: activeSession.nativeSessionBinding }
      : {}),
  };
}

function isPreLaunchAgyResumeMismatch(resume: string | undefined, progressed: boolean, message: AgentMessage): boolean {
  if (!resume || progressed) return false;
  if (message.type !== 'error' || message.errorCode !== 'AGY_NATIVE_RESUME_MISMATCH') return false;
  const agyDiag = message.metadata?.diagnostics?.agyNative as { resumeMismatchPhase?: string } | undefined;
  return agyDiag?.resumeMismatchPhase === 'pre_launch';
}

function didAttemptProgress(message: AgentMessage): boolean {
  return message.type === 'session_init' || message.type === 'tool_use' || message.type === 'text';
}

export async function consumeWatcherPanelMemberAttempt(input: {
  readonly service: AgentService;
  readonly sessions: ISessionChainStore;
  readonly transcript: TranscriptWriter;
  readonly executions: ITurnExecutionStore;
  readonly session: SessionRecord;
  readonly resume: string | undefined;
  readonly prompt: string;
  readonly invocationId: string;
  readonly threadId: string;
  readonly baseOptions: Omit<AgentServiceOptions, 'hostSessionId' | 'sessionId' | 'nativeSessionBinding'>;
  readonly actions: WatcherActionCounts;
  readonly pending: Map<string, keyof WatcherActionCounts>;
  readonly onSessionUpdated?: (session: SessionRecord) => void;
  readonly onContextInput?: (tokens: number | null, error?: string) => void;
}): Promise<{ readonly status: 'completed' | 'seal_and_retry'; readonly session: SessionRecord }> {
  let activeSession = input.session;
  let progressed = false;
  let sealForMismatch = false;
  let lastInput: number | undefined;
  let completed = false;
  const invokeOptions = buildAttemptOptions(input.baseOptions, activeSession, input.resume);
  const billing = new WatcherPanelUsageRecorder(
    input.executions,
    input.invocationId,
    `attempt:${input.session.id}`,
    Date.now(),
  );
  try {
    for await (const message of input.service.invoke(input.prompt, invokeOptions)) {
      if (sealForMismatch) continue;
      if (isPreLaunchAgyResumeMismatch(input.resume, progressed, message)) {
        sealForMismatch = true;
        continue;
      }
      progressed ||= didAttemptProgress(message);
      const reported = message.metadata?.usage?.lastTurnInputTokens;
      if (message.metadata?.usage) {
        lastInput =
          typeof reported === 'number' && Number.isSafeInteger(reported) && reported >= 0 ? reported : undefined;
      }
      await billing.observe(message);
      if (message.type === 'session_init') {
        activeSession = await applyWatcherSessionInit(input.sessions, activeSession, message, input.onSessionUpdated);
      }
      await input.transcript.appendDurableEvent(
        {
          sessionId: activeSession.id,
          threadId: input.threadId,
          catId: activeSession.catId,
          cliSessionId: activeSession.cliSessionId,
          seq: activeSession.seq,
        },
        message as unknown as Record<string, unknown>,
        input.invocationId,
      );
      if (message.type === 'error') {
        throw new WatcherPanelProviderError(
          message.error ?? message.content ?? 'watcher_panel_provider_failed',
          message.errorCode,
          message.metadata,
        );
      }
      recordWatcherToolProgress(message, input.pending, input.actions);
    }
    completed = true;
  } finally {
    if (!sealForMismatch) {
      if (!completed || input.baseOptions.signal?.aborted) lastInput = undefined;
      try {
        await billing.finish();
      } finally {
        try {
          activeSession = await persistWatcherLastInput(input.sessions, activeSession, lastInput);
          input.onSessionUpdated?.(activeSession);
          input.onContextInput?.(lastInput ?? null);
        } catch {
          // This optional cache cannot change the actual provider result. Policy reads the current ledger entry.
          input.onContextInput?.(null, 'watcher_context_usage_not_durable');
        }
      }
    }
  }
  return { status: sealForMismatch ? 'seal_and_retry' : 'completed', session: activeSession };
}
