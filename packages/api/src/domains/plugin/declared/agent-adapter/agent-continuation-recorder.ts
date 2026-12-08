import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type { AgentServiceOptions, PreparedProviderRequestV1 } from '../../../cats/services/types.js';

/** The adapter interprets the protocol. Host owns the invocation, budget and request evidence. */
export function createAgentContinuationRecorder({
  signal,
  invocationId,
  prepared,
  assertCurrent,
  record,
  onRecorded,
}: {
  signal: AbortSignal;
  invocationId: string;
  prepared: Pick<PreparedProviderRequestV1, 'runtime' | 'tools' | 'providerNativeVisibility'>;
  assertCurrent: () => Promise<void>;
  record: NonNullable<AgentServiceOptions['beforeProviderLaunch']>;
  onRecorded?: () => void;
}): NonNullable<AgentAdapterNativeRuntime['recordContinuation']> {
  let remaining = 4;
  let pending = false;
  return async ({ boundaryReason, nativeInstruction }, requested) => {
    const active = AbortSignal.any([signal, requested]);
    active.throwIfAborted();
    if (!remaining || pending)
      throw new HostProviderLaunchRejected('Provider continuation is outside the current invocation budget');
    remaining -= 1;
    pending = true;
    try {
      await assertCurrent();
      active.throwIfAborted();
      await record({
        ...prepared,
        v: 1,
        boundaryReason,
        message: { body: '' },
        nativeInstructions: [
          {
            body: nativeInstruction,
            injectionDecision: boundaryReason,
            sourceRefs: [{ owner: 'runtime_context', ref: `capacity-recovery:${invocationId}` }],
          },
        ],
      });
      await assertCurrent();
      active.throwIfAborted();
      onRecorded?.();
    } finally {
      pending = false;
    }
  };
}
