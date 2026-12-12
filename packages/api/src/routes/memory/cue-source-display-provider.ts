import {
  type CueSourceDisplayResult,
  cueSourceDisplayDispatchSchema,
  cueSourceDisplayResultSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { CueAvailabilityReader } from '../../domains/cats/services/session/transcript-index/request-generation-source-policy.js';
import { callMemoryOwner, type MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import {
  type RecallCueDisplayAuthority,
  type RecallCueDisplayScope,
  recallCueDisplayAuthority,
} from './people-recall-display-provider.js';

export type CueSourceDisplayReader = (
  input: z.input<typeof cueSourceDisplayDispatchSchema.shape.input>,
  scope: RecallCueDisplayScope & { invocationId: string },
) => Promise<CueSourceDisplayResult>;

export function createCueSourceDisplayReader(
  provider: Pick<MemoryPluginHost, 'attempt'>,
  { userId, browserAuthority, ownerAuthProvenance, signal, assertCurrent }: RecallCueDisplayAuthority,
): CueSourceDisplayReader {
  return async (input, { ownerUserId, threadId, invocationId }) => {
    if (ownerUserId !== userId || (!browserAuthority && !ownerAuthProvenance))
      return { status: 'not_available', invalidationReason: 'scope_revoked' };
    const command = cueSourceDisplayDispatchSchema.safeParse({ operation: 'cue.source_display', input });
    if (!command.success) return { status: 'not_available' };
    return callMemoryOwner(provider, command.data, cueSourceDisplayResultSchema, userId, {
      threadId,
      invocationId,
      privateOwnerAccess: true,
      browserAuthority,
      ownerAuthProvenance,
      conversationRead: { userId, threadId },
      ...(input.family === 'matter' ? { publicReply: true } : {}),
      signal,
      assertCurrent,
    });
  };
}

export function createCueAvailabilityReader(
  provider: Pick<MemoryPluginHost, 'attempt'> | undefined,
  request: FastifyRequest,
  scope: RecallCueDisplayScope & { invocationId: string },
  signal: AbortSignal,
  target:
    | { family: 'event' | 'profile' | 'evidence' }
    | { family: 'matter' | 'thread_overview'; consumerCatId: string },
): CueAvailabilityReader | undefined {
  if (!provider) return;
  const display = createCueSourceDisplayReader(provider, recallCueDisplayAuthority(request, scope.ownerUserId, signal));
  return async ({ anchor, revision }) => {
    const result = await display({ kind: 'availability', ...target, anchor, revision }, scope);
    if (result.status === 'available') return { status: 'ok' };
    return result.status === 'not_available' ? result : { status: 'not_available' };
  };
}
