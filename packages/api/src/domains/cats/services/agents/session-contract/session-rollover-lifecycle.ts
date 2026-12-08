/**
 * Provider-neutral session rollover lifecycle notice.
 *
 * Lives outside `invoke-single-cat.ts` so every carrier that replaces a native
 * session (Codex native resume rollover, ACP binding-rejected resume) can emit the
 * same event id/status vocabulary without the invocation layer owning the shape.
 * This is a *transport* envelope, not a seal authority: only the invocation layer
 * commits seal + rebind.
 */
import type { CatId } from '@cat-cafe/shared';
import type { AgentMessage } from '../../types.js';

export type SessionRolloverStatus = 'pending' | 'succeeded' | 'failed';

/** Causes a provider may declare. Both already exist in the lifecycle vocabulary. */
export type SessionRolloverReason = 'oversized_retire' | 'resume_rejected';

export type SessionRolloverFailureStage = 'seal_request' | 'seal_finalize' | 'replacement_create' | 'replacement_bind';

export function buildSessionRolloverLifecycleMessage(input: {
  catId: CatId;
  rolloverId: string;
  status: SessionRolloverStatus;
  reason: SessionRolloverReason;
  failureStage?: SessionRolloverFailureStage;
}): AgentMessage {
  return {
    type: 'system_info',
    catId: input.catId,
    content: JSON.stringify({
      type: 'session_rollover_lifecycle',
      v: 1,
      rolloverId: input.rolloverId,
      status: input.status,
      reason: input.reason,
      ...(input.failureStage ? { failureStage: input.failureStage } : {}),
    }),
    timestamp: Date.now(),
  };
}
