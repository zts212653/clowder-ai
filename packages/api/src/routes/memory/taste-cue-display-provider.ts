import {
  type TasteCueDisplayResult,
  tasteCueDisplayDispatchSchema,
  tasteCueDisplayResultSchema,
} from '@clowder-ai/plugin-memory-contract/taste';
import type { FastifyRequest } from 'fastify';
import type { CueAvailabilityReader } from '../../domains/cats/services/session/transcript-index/request-generation-source-policy.js';
import { callMemoryOwner, type MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import {
  type RecallCueDisplayAuthority,
  type RecallCueDisplayScope,
  recallCueDisplayAuthority,
} from './people-recall-display-provider.js';

export type TasteCueDisplayReader = (
  input: { kind: 'metadata' | 'availability'; anchor: string; revision: string },
  scope: RecallCueDisplayScope,
) => Promise<TasteCueDisplayResult>;

export function createTasteCueDisplayReader(
  provider: Pick<MemoryPluginHost, 'attempt'>,
  { userId, browserAuthority, ownerAuthProvenance, signal, assertCurrent }: RecallCueDisplayAuthority,
): TasteCueDisplayReader {
  return async (input, scope) => {
    if (scope.ownerUserId !== userId || (!browserAuthority && !ownerAuthProvenance))
      return { status: 'not_available', invalidationReason: 'scope_revoked' };
    const command = tasteCueDisplayDispatchSchema.safeParse({ operation: 'taste.cue_display', input });
    if (!command.success) return { status: 'not_available' };
    return callMemoryOwner(provider, command.data, tasteCueDisplayResultSchema, userId, {
      threadId: scope.threadId,
      invocationId: scope.invocationId,
      privateOwnerAccess: true,
      browserAuthority,
      ownerAuthProvenance,
      signal,
      assertCurrent,
    });
  };
}

export function createTasteCueAvailabilityReader(
  provider: Pick<MemoryPluginHost, 'attempt'> | undefined,
  request: FastifyRequest,
  scope: RecallCueDisplayScope,
  signal: AbortSignal,
): CueAvailabilityReader | undefined {
  if (!provider) return;
  const read = createTasteCueDisplayReader(provider, recallCueDisplayAuthority(request, scope.ownerUserId, signal));
  return async ({ anchor, revision }) => {
    const result = await read({ kind: 'availability', anchor, revision }, scope);
    if (result.status === 'available') return { status: 'ok' };
    return result.status === 'not_available' ? result : { status: 'not_available' };
  };
}
