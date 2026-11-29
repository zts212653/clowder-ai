import type { CatInvocationInfo } from '@/stores/chat-types';
import type { AgentMsg } from './types';

/** Late events on an older response cannot clear a newer turn's warning. */
export function resumedStream(
  event: Pick<AgentMsg, 'invocationId' | 'turnInvocationId' | 'timestamp'>,
  current: CatInvocationInfo | undefined,
): Partial<CatInvocationInfo> | undefined {
  const { invocationId, turnInvocationId, timestamp } = event;
  const warning = current?.livenessWarning;
  if (
    (turnInvocationId && warning?.turnInvocationId && warning.turnInvocationId !== turnInvocationId) ||
    (invocationId && warning?.invocationId && warning.invocationId !== invocationId)
  )
    return undefined;
  return {
    livenessWarning: undefined,
    ...((invocationId || turnInvocationId) && typeof timestamp === 'number' && Number.isFinite(timestamp)
      ? { lastStreamActivity: { invocationId, turnInvocationId, occurredAt: timestamp } }
      : {}),
  };
}
