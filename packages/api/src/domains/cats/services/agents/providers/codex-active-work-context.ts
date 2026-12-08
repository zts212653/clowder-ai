import type { PreparedProviderRequestV1 } from '../../types.js';

export const CODEX_ACTIVE_WORK_CONTEXT_DECISION = 'app_server_active_work_context';
export const CODEX_COMPACTION_CONTINUATION_TRIGGER =
  'The Host attached source-linked continuation context for the same accepted request. This is not a new user request.';

/** A context-only follow-up must not redeliver old presentation/nudge bodies. */
export function isCodexCompactionContinuation(request: PreparedProviderRequestV1): boolean {
  return (
    request.runtime.provider === 'openai' &&
    request.runtime.carrier === 'app_server' &&
    request.boundaryReason === 'provider_continuation' &&
    'body' in request.message &&
    request.message.body === CODEX_COMPACTION_CONTINUATION_TRIGGER &&
    request.message.injectionDecision === CODEX_ACTIVE_WORK_CONTEXT_DECISION &&
    request.nativeInstructions.length === 1 &&
    request.nativeInstructions[0]?.injectionDecision === CODEX_ACTIVE_WORK_CONTEXT_DECISION &&
    Boolean(request.nativeInstructions[0].sourceRefs?.length)
  );
}
