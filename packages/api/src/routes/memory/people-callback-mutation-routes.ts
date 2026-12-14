import {
  peopleOutputSchemas,
  peoplePersonForgetResultSchema,
  peopleProposalForgetWriteResultSchema,
  peopleProposalStatusResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { FastifyInstance } from 'fastify';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import {
  type AgentKeyAuthRegistry,
  type CallbackAuthRegistry,
  requireCallbackAuth,
  requireCallbackPrincipal,
} from '../callback-auth-prehandler.js';
import { derivePrincipal } from '../callback-scope-helpers.js';
import {
  amendSchema,
  correctSchema,
  exactSource,
  forgetProposalSchema,
  forgetSchema,
  invalid,
  proposalStatusParamsSchema,
  redactSchema,
  retireSchema,
} from '../person-memory-lifecycle-route-contract.js';
import { attemptPeopleCallback } from './people-callback-read-routes.js';

const unavailable = { error: 'person_memory_unavailable' };
const commands = {
  'correct-claim': correctSchema.transform((input) => ({ operation: 'people.claim.correct' as const, input })),
  'retire-claim': retireSchema.transform((input) => ({ operation: 'people.claim.retire' as const, input })),
  'amend-event': amendSchema.transform((input) => ({ operation: 'people.event.amend' as const, input })),
  redact: redactSchema.transform((input) => ({ operation: 'people.redact' as const, input })),
  forget: forgetSchema.transform((input) => ({
    operation: 'people.forget' as const,
    input: { kind: 'callback_person' as const, ...input },
  })),
  'forget-proposal': forgetProposalSchema.transform((input) => ({
    operation: 'people.forget' as const,
    input: { kind: 'callback_proposal' as const, ...input },
  })),
};

export function registerPeopleCallbackMutationRoutes(
  app: FastifyInstance,
  provider: Pick<MemoryPluginHost, 'attempt'>,
  registry: Pick<CallbackAuthRegistry, 'verify'>,
  agentKeys?: AgentKeyAuthRegistry,
) {
  const base = '/api/callbacks/person-memory';
  for (const [method, schema] of Object.entries(commands)) {
    app.post(`${base}/${method}`, async (request, reply) => {
      // The anchored mutations retain the existing body validation order.
      const anchored = method === 'correct-claim' || method === 'retire-claim' || method === 'amend-event';
      const auth = anchored ? request.callbackAuth : requireCallbackAuth(request, reply);
      if (!anchored && !auth) return;
      const parsed = schema.safeParse(request.body);
      if (!parsed.success) return invalid(reply, parsed.error);
      const command = parsed.data;
      if (
        command.operation === 'people.claim.correct' ||
        command.operation === 'people.claim.retire' ||
        command.operation === 'people.event.amend'
      ) {
        if (!exactSource(request, reply, command.input.sourceMessageId)) return;
      }
      if (!auth) return;
      const outcome = await attemptPeopleCallback(request, reply, provider, registry, derivePrincipal(auth), command);
      if (outcome?.status !== 'returned') return reply.code(503).send(unavailable);

      if (command.operation !== 'people.forget') {
        const result = peopleOutputSchemas[command.operation].safeParse(outcome.value);
        if (!result.success || 'error' in result.data) return reply.code(503).send(unavailable);
        return result.data;
      }
      if (command.input.kind === 'callback_person') {
        const result = peoplePersonForgetResultSchema.safeParse(outcome.value);
        if (!result.success) return reply.code(503).send(unavailable);
        if ('receipt' in result.data) return result.data.receipt;
        if (result.data.outcome === 'idempotency_conflict')
          return reply.code(409).send({ error: 'person_forget_conflict' });
        return reply.code(503).send(unavailable);
      }
      const result = peopleProposalForgetWriteResultSchema.safeParse(outcome.value);
      if (!result.success) return reply.code(503).send(unavailable);
      if ('receipt' in result.data) return { result: result.data.receipt };
      return reply.code(409).send({
        error: result.data.outcome === 'person_bound' ? 'person_bound_use_forget_person' : 'proposal_forget_conflict',
      });
    });
  }

  app.get(`${base}/proposals/:proposalId/status`, async (request, reply) => {
    const principal = requireCallbackPrincipal(request, reply);
    if (!principal) return;
    const params = proposalStatusParamsSchema.safeParse(request.params);
    if (!params.success) return invalid(reply, params.error);
    const outcome = await attemptPeopleCallback(
      request,
      reply,
      provider,
      registry,
      principal,
      { operation: 'people.proposal.status', input: params.data },
      agentKeys,
    );
    const result = outcome?.status === 'returned' && peopleProposalStatusResultSchema.safeParse(outcome.value);
    if (!result || !result.success) return reply.code(503).send(unavailable);
    if ('error' in result.data) {
      return result.data.error === 'not_available'
        ? reply.code(404).send({ error: 'not_available' })
        : reply.code(503).send(unavailable);
    }
    return result.data;
  });
}
