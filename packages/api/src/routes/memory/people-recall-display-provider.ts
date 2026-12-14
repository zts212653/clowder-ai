import type { RecallScopeV1 } from '@cat-cafe/shared';
import {
  type PeopleRecallDisplayResult,
  peopleRecallDisplayInputSchema,
  peopleRecallDisplayResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { CueAvailabilityReader } from '../../domains/cats/services/session/transcript-index/request-generation-source-policy.js';
import { callMemoryOwner, type MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveDirectLocalAuthorizationUserId, resolveSessionUserId } from '../../utils/request-identity.js';

export type RecallCueDisplayScope = Pick<RecallScopeV1, 'ownerUserId' | 'threadId'> &
  Partial<Pick<RecallScopeV1, 'invocationId'>>;

export type RecallPeopleDisplayReader = (
  input: z.input<typeof peopleRecallDisplayInputSchema>,
  scope: RecallCueDisplayScope,
) => Promise<PeopleRecallDisplayResult>;

export interface RecallCueDisplayAuthority {
  userId: string;
  browserAuthority?: 'session';
  ownerAuthProvenance?: 'strict';
  signal?: AbortSignal;
  assertCurrent?: () => void | Promise<void>;
}

export function recallCueDisplayAuthority(
  request: FastifyRequest,
  userId: string,
  signal: AbortSignal,
): RecallCueDisplayAuthority {
  return {
    userId,
    browserAuthority: resolveSessionUserId(request) === userId ? 'session' : undefined,
    ownerAuthProvenance: resolveDirectLocalAuthorizationUserId(request) === userId ? 'strict' : undefined,
    signal,
    assertCurrent: request.assertSessionCurrent,
  };
}

export function createRecallPeopleDisplayReader(
  provider: Pick<MemoryPluginHost, 'attempt'>,
  authority: RecallCueDisplayAuthority,
): RecallPeopleDisplayReader {
  const { userId, browserAuthority, ownerAuthProvenance, signal, assertCurrent } = authority;
  return async (input, scope) => {
    if (scope.ownerUserId !== userId || (!browserAuthority && !ownerAuthProvenance)) {
      return input.kind === 'availability'
        ? { status: 'not_available', invalidationReason: 'scope_revoked' }
        : { status: 'not_available' };
    }
    const parsed = peopleRecallDisplayInputSchema.safeParse(input);
    if (!parsed.success) return { status: 'not_available' };
    return callMemoryOwner(
      provider,
      { operation: 'people.recall_display', input: parsed.data },
      peopleRecallDisplayResultSchema,
      userId,
      {
        threadId: scope.threadId,
        invocationId: scope.invocationId,
        privateOwnerAccess: true,
        browserAuthority,
        ownerAuthProvenance,
        signal,
        assertCurrent,
      },
    );
  };
}

export function createPersonCueAvailabilityReader(
  provider: Pick<MemoryPluginHost, 'attempt'> | undefined,
  request: FastifyRequest,
  scope: RecallCueDisplayScope,
  signal: AbortSignal,
): CueAvailabilityReader | undefined {
  if (!provider) return;
  const display = createRecallPeopleDisplayReader(
    provider,
    recallCueDisplayAuthority(request, scope.ownerUserId, signal),
  );
  return async ({ anchor, revision }) => {
    if (!anchor.startsWith('person-memory:')) {
      return { status: 'not_available', invalidationReason: 'source_forgotten' };
    }
    const personId = anchor.slice('person-memory:'.length);
    const result = await display({ kind: 'availability', personId, revision }, scope);
    if (result.status === 'available') return { status: 'ok' };
    if (result.status === 'not_available') return result;
    return { status: 'not_available' };
  };
}
