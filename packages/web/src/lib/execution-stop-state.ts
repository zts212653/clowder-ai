import type { ActiveExecutionProjection } from '@cat-cafe/shared';
import { activeExecutionKey, useActiveExecutionStore } from '@/stores/activeExecutionStore';
import type { ChatMessage } from '@/stores/chat-types';
import { useChatStore } from '@/stores/chatStore';

type StopProjectionSlice = {
  executionsByKey: Readonly<Record<string, ActiveExecutionProjection>>;
  cancelPendingByKey: Readonly<Record<string, true>>;
  cancelingExecutionsByKey?: Readonly<Record<string, ActiveExecutionProjection>>;
};

type ExecutionIdentityCandidate = {
  kind: ActiveExecutionProjection['kind'];
  threadId: string;
  catId: string;
  executionId: string;
  turnInvocationId?: string;
};

type TargetExecutionIdentity = {
  parentExecutionId?: string;
  turnInvocationId?: string;
};

function isExecutionStopping(
  execution: ActiveExecutionProjection,
  cancelPendingByKey: Readonly<Record<string, true>>,
): boolean {
  if (cancelPendingByKey[activeExecutionKey(execution)] === true) return true;
  return (
    execution.cancelability.state === 'not_cancelable' && execution.cancelability.reason === 'cancellation_pending'
  );
}

function resolveTargetExecutionIdentity(
  responseMessage: ChatMessage | undefined,
  failure: { invocationId: string; at: number } | undefined,
  activeRunInvocationId?: string,
): TargetExecutionIdentity {
  const response = responseMessage?.lifecycle?.kind === 'response' ? responseMessage.lifecycle : undefined;
  const parentExecutionId = responseMessage?.extra?.stream?.invocationId;
  const turnInvocationId = response?.invocationId
    ? response.invocationId
    : responseMessage?.extra?.stream?.turnInvocationId
      ? responseMessage.extra.stream.turnInvocationId
      : failure?.invocationId
        ? failure.invocationId
        : activeRunInvocationId;
  return {
    ...(parentExecutionId ? { parentExecutionId } : {}),
    ...(turnInvocationId ? { turnInvocationId } : {}),
  };
}

function matchesTargetTurnExecution(
  execution: Pick<ExecutionIdentityCandidate, 'executionId' | 'turnInvocationId'>,
  identity: TargetExecutionIdentity,
): boolean {
  const { parentExecutionId, turnInvocationId } = identity;
  if (!parentExecutionId && !turnInvocationId) return false;
  if (turnInvocationId && execution.turnInvocationId) {
    return execution.turnInvocationId === turnInvocationId;
  }
  if (parentExecutionId) {
    if (execution.executionId === parentExecutionId) return true;
    if (execution.turnInvocationId === parentExecutionId) return true;
    if (!turnInvocationId) return false;
    return execution.executionId === turnInvocationId || execution.turnInvocationId === turnInvocationId;
  }
  if (!turnInvocationId) return false;
  return execution.turnInvocationId === turnInvocationId || execution.executionId === turnInvocationId;
}

function parsePendingCancelKey(key: string): ExecutionIdentityCandidate | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed.length === 4 &&
      parsed[0] === 'live_invocation' &&
      typeof parsed[1] === 'string' &&
      typeof parsed[2] === 'string' &&
      typeof parsed[3] === 'string'
    ) {
      return {
        kind: 'live_invocation',
        threadId: parsed[1],
        catId: parsed[2],
        executionId: parsed[3],
      };
    }
  } catch {
    return null;
  }
  return null;
}

function hasMatchingPendingCancelExecution(
  state: StopProjectionSlice,
  threadId: string,
  targetId: string,
  identity: TargetExecutionIdentity,
): boolean {
  for (const key of Object.keys(state.cancelPendingByKey)) {
    const retained = state.cancelingExecutionsByKey ? state.cancelingExecutionsByKey[key] : undefined;
    const candidate = retained ? retained : parsePendingCancelKey(key);
    if (!candidate) continue;
    if (candidate.kind !== 'live_invocation') continue;
    if (candidate.threadId !== threadId) continue;
    if (candidate.catId !== targetId) continue;
    if (matchesTargetTurnExecution(candidate, identity)) return true;
  }
  return false;
}

export function isResponseExecutionStopping(
  state: StopProjectionSlice,
  input: {
    threadId?: string | null;
    targetId?: string;
    responseMessage?: ChatMessage;
    activeRunInvocationId?: string;
  },
): boolean {
  const { threadId, targetId, responseMessage, activeRunInvocationId } = input;
  if (!threadId) return false;
  if (!targetId) return false;
  const response = responseMessage?.lifecycle?.kind === 'response' ? responseMessage.lifecycle : undefined;
  if (response && response.status !== 'processing') return false;
  const identity = resolveTargetExecutionIdentity(responseMessage, undefined, activeRunInvocationId);
  if (!identity.parentExecutionId && !identity.turnInvocationId) return false;
  for (const execution of Object.values(state.executionsByKey)) {
    if (execution.kind !== 'live_invocation') continue;
    if (execution.threadId !== threadId) continue;
    if (execution.catId !== targetId) continue;
    if (!matchesTargetTurnExecution(execution, identity)) continue;
    if (isExecutionStopping(execution, state.cancelPendingByKey)) return true;
  }
  return hasMatchingPendingCancelExecution(state, threadId, targetId, identity);
}

export function isRepeatBlockedByStoppingExecution(
  state: StopProjectionSlice,
  input: {
    threadId?: string | null;
    targetId?: string;
    responseMessage?: ChatMessage;
    failure?: { invocationId: string; at: number };
  },
): boolean {
  const { threadId, targetId, responseMessage, failure } = input;
  if (!threadId) return false;
  if (!targetId) return false;
  const identity = resolveTargetExecutionIdentity(responseMessage, failure);
  for (const execution of Object.values(state.executionsByKey)) {
    if (execution.kind !== 'live_invocation') continue;
    if (execution.threadId !== threadId) continue;
    if (execution.catId !== targetId) continue;
    if (isExecutionStopping(execution, state.cancelPendingByKey)) return true;
    if (matchesTargetTurnExecution(execution, identity)) return true;
  }
  return hasMatchingPendingCancelExecution(state, threadId, targetId, identity);
}

export function useEffectiveDispatchThreadId(threadId: string | undefined): string | undefined {
  const currentThreadId = useChatStore((state) => state.currentThreadId);
  return threadId ? threadId : currentThreadId ? currentThreadId : undefined;
}

export function useIsResponseExecutionStopping(
  threadId: string | undefined,
  targetId: string | undefined,
  responseMessage: ChatMessage | undefined,
  activeRunInvocationId?: string,
): boolean {
  const effectiveThreadId = useEffectiveDispatchThreadId(threadId);
  return useActiveExecutionStore((state) =>
    isResponseExecutionStopping(state, {
      threadId: effectiveThreadId,
      targetId,
      responseMessage,
      activeRunInvocationId,
    }),
  );
}

export function useIsRepeatBlockedByStoppingExecution(
  threadId: string | undefined,
  targetId: string | undefined,
  responseMessage: ChatMessage | undefined,
  failure: { invocationId: string; at: number } | undefined,
): boolean {
  const effectiveThreadId = useEffectiveDispatchThreadId(threadId);
  return useActiveExecutionStore((state) =>
    isRepeatBlockedByStoppingExecution(state, { threadId: effectiveThreadId, targetId, responseMessage, failure }),
  );
}
