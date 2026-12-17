import { randomUUID } from 'node:crypto';
import {
  captureCandidateIdSchema,
  peopleOwnerProposalStatusResultSchema,
  peopleProposalDecideInputSchema,
  peopleProposalDecideResultSchema,
  peopleProposeResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { InvocationRegistry } from '../../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveStrictUserId } from '../../utils/request-identity.js';
import { requireCallbackAuth } from '../callback-auth-prehandler.js';
import { assertCallbackResponseOpen } from '../callback-message-search-answer-publication.js';

const params = z.object({ proposalId: captureCandidateIdSchema }).strict();
const unavailable = { error: 'Person memory unavailable' };

export interface PeopleProposalRouteProvider {
  provider: Pick<MemoryPluginHost, 'attempt'>;
  ownerDisplayName(userId: string): string;
}

export function registerPeopleProposalCapture(
  app: FastifyInstance,
  { provider, ownerDisplayName }: PeopleProposalRouteProvider,
  registry: Pick<InvocationRegistry, 'isLatest' | 'verify'>,
) {
  app.post('/api/callbacks/propose-person-memory', async (request, reply) => {
    const actor = requireCallbackAuth(request, reply);
    if (!actor) return;
    const { userId, threadId, catId, invocationId, callbackToken, ownerAuthProvenance } = actor;
    const originTriggerMessageId = actor.originTriggerMessageId ?? actor.a2aTriggerMessageId;
    if (!originTriggerMessageId)
      return reply.code(400).send({ error: 'Exact source message is required for an approval proposal' });
    if (!(await registry.isLatest(invocationId))) return { status: 'stale_ignored' };
    const result = await provider.attempt(
      { operation: 'people.propose', input: request.body },
      {
        userId,
        threadId,
        catId,
        invocationId,
        ownerAuthProvenance,
        originTriggerMessageId,
        ownerDisplayName: ownerDisplayName(userId),
        assertCurrent: async () => {
          assertCallbackResponseOpen(request.raw, reply.raw);
          if (!(await registry.verify(invocationId, callbackToken)).ok || !(await registry.isLatest(invocationId)))
            throw new Error('People proposal callback is no longer current');
        },
      },
    );
    if (result.status === 'failed') return reply.code(503).send(unavailable);
    const value = peopleProposeResultSchema.parse(result.value);
    if (!('error' in value)) return value;
    const { error } = value;
    const status =
      error === unavailable.error || error === 'identity_resolution_unavailable'
        ? 503
        : error === 'not_available'
          ? 404
          : error === 'person_memory_preflight_failed' || error === 'duplicate_source_coordinate'
            ? 422
            : error.endsWith('_conflict') ||
                [
                  'identity_ambiguous',
                  'proposal_cannot_replace_itself',
                  'proposal_not_replaceable',
                  'delta_already_captured',
                  'source_drift',
                ].includes(error)
              ? 409
              : 400;
    return reply.code(status).send(value);
  });
}

export function registerPeopleProposalDecisions(
  app: FastifyInstance,
  provider: Pick<MemoryPluginHost, 'attempt'>,
  emit: (owner: string, status: Record<string, unknown>) => void,
) {
  function access(request: FastifyRequest, reply: FastifyReply) {
    const parsed = params.safeParse(request.params);
    if (!parsed.success) {
      reply.code(400).send({ error: 'invalid_proposal_id' });
      return;
    }
    const userId = resolveStrictUserId(request);
    if (!userId) {
      reply.code(401).send({ error: 'identity_required' });
      return;
    }
    return {
      proposalId: parsed.data.proposalId,
      actor: {
        userId,
        catId: 'user',
        threadId: 'default',
        invocationId: randomUUID(),
        ownerAuthProvenance: 'strict' as const,
        assertCurrent: async () => {
          assertCallbackResponseOpen(request.raw, reply.raw);
        },
      },
    };
  }

  async function status({ proposalId, actor }: NonNullable<ReturnType<typeof access>>) {
    const result = await provider.attempt(
      { operation: 'people.proposal.status', input: { proposalId, audience: 'browser_owner' } },
      actor,
    );
    return result.status === 'failed' ? null : peopleOwnerProposalStatusResultSchema.parse(result.value);
  }

  app.get('/api/person-memory-proposals/:proposalId', async (request, reply) => {
    const scoped = access(request, reply);
    if (!scoped) return;
    const value = await status(scoped);
    if (!value) return reply.code(503).send(unavailable);
    if ('error' in value) return reply.code(404).send(value);
    return value.view;
  });

  for (const [path, action] of [
    ['approve', 'approve'],
    ['undo', 'undo'],
    ['not-now', 'not_now'],
    ['reject', 'reject'],
    ['withdraw', 'withdraw'],
  ] as const) {
    app.post('/api/person-memory-proposals/:proposalId/' + path, async (request, reply) => {
      const scoped = access(request, reply);
      if (!scoped) return;
      const body = z.record(z.unknown()).safeParse(request.body);
      if (!body.success) return reply.code(400).send({ error: 'invalid_request', details: body.error.issues });
      const input = peopleProposalDecideInputSchema.safeParse({ ...body.data, action, proposalId: scoped.proposalId });
      if (!input.success) return reply.code(400).send({ error: 'invalid_request', details: input.error.issues });
      const result = await provider.attempt({ operation: 'people.proposal.decide', input: input.data }, scoped.actor);
      if (result.status === 'failed') return reply.code(503).send(unavailable);
      const outcome = peopleProposalDecideResultSchema.parse(result.value);
      if ('error' in outcome) {
        const error = action === 'undo' && outcome.error === 'decision_conflict' ? 'undo_conflict' : outcome.error;
        const code =
          error === 'not_available'
            ? 404
            : error === 'invalid_feedback'
              ? 400
              : error === 'disposition_invariant_failure'
                ? 500
                : 409;
        return reply.code(code).send({ ...outcome, error });
      }
      if (!('deduped' in outcome) || action === 'approve' || action === 'undo') {
        const value = await status(scoped);
        if (value && 'view' in value) {
          const { publicationState, approvalCardMessageId, decisionReceipt, undoReceipt } = value.view;
          emit(scoped.actor.userId, {
            proposalId: scoped.proposalId,
            sourceFeatureId: 'F276',
            status: outcome.status,
            publicationState,
            ...(approvalCardMessageId ? { approvalCardMessageId } : {}),
            ...(action === 'approve' && decisionReceipt ? { decisionReceipt } : {}),
            ...(action === 'undo' && undoReceipt ? { undoReceipt } : {}),
          });
        }
      }
      return outcome;
    });
  }
}
