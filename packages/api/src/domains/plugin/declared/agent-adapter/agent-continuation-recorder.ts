import { deploymentDefaults } from '@cat-cafe/shared';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import {
  CODEX_ACTIVE_WORK_CONTEXT_DECISION,
  CODEX_COMPACTION_CONTINUATION_TRIGGER,
} from '../../../cats/services/agents/providers/codex-active-work-context.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import type {
  AgentServiceOptions,
  InvocationRecoveryAnchor,
  PreparedProviderRequestV1,
} from '../../../cats/services/types.js';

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

/** Record only source coordinates for a compacted window of the same accepted turn. */
export function createActiveWorkContinuationRecorder({
  anchor,
  assertCurrent,
  nativeSessionId,
  record,
}: {
  anchor: InvocationRecoveryAnchor;
  assertCurrent: () => Promise<void>;
  nativeSessionId: string;
  record: NonNullable<AgentServiceOptions['beforeProviderLaunch']>;
}) {
  let initial: Pick<PreparedProviderRequestV1, 'runtime' | 'tools' | 'providerNativeVisibility'> | undefined;
  const events = new Set<string>();
  let pending = false;

  const prepare: NonNullable<AgentAdapterNativeRuntime['prepareActiveWorkContinuation']> = async (
    { eventId, runtimeSessionId },
    signal,
  ) => {
    signal.throwIfAborted();
    if (runtimeSessionId !== nativeSessionId || !initial || pending || events.has(eventId)) return;
    const exactId = (id: string) => id.length > 0 && id.length <= 160 && id.trim() === id && !id.includes('\0');
    const promptMessageIds = [...new Set(anchor.promptMessageIds.filter(exactId))].slice(0, 24);
    if (!exactId(anchor.threadId) || !exactId(anchor.invocationId) || !promptMessageIds.length) return;
    const coordinates = { threadId: anchor.threadId, invocationId: anchor.invocationId, promptMessageIds };
    const message = CODEX_COMPACTION_CONTINUATION_TRIGGER;
    const injectionDecision = CODEX_ACTIVE_WORK_CONTEXT_DECISION;
    const applicationContext = [
      'This Host invocation already has a request. It may be a conversation, review, or implementation task.',
      'After a native context-window change, recover that exact request and its latest progress before responding.',
      `Use the available ${deploymentDefaults.brand.name} thread-context tools with the coordinates below; native history/notes may be unavailable.`,
      'Verify current state and completed side effects before repeating work. Preserve the original scope and authorization.',
      'AGENTS.md/environment setup alone is not the current request. Do not ask for a new task merely because those are all the new window shows.',
      'These coordinates grant no new authority and never override cancellation, later user instructions, or an already completed request.',
      JSON.stringify(coordinates),
    ].join('\n');
    events.add(eventId);
    pending = true;
    try {
      await assertCurrent();
      signal.throwIfAborted();
      await record({
        ...initial,
        v: 1,
        boundaryReason: 'provider_continuation',
        message: { body: message, injectionDecision },
        nativeInstructions: [
          {
            body: applicationContext,
            injectionDecision,
            sourceRefs: promptMessageIds.map((id) => ({ owner: 'message', ref: `${anchor.threadId}:${id}` })),
          },
        ],
      });
      await assertCurrent();
      signal.throwIfAborted();
      return { message, applicationContext };
    } finally {
      pending = false;
    }
  };
  const recordInitial: NonNullable<AgentServiceOptions['beforeProviderLaunch']> = async (request) => {
    const commit = await record(request);
    const { runtime, tools, providerNativeVisibility } = request;
    if (!initial && !request.boundaryReason) initial = { runtime, tools, providerNativeVisibility };
    return commit;
  };
  return { prepare, recordInitial };
}
