import { randomUUID } from 'node:crypto';
import {
  entityProposalCaptureDispatchSchema,
  entityProposalCaptureResultSchema,
  entityProposalDecisionDispatchSchema,
  entityProposalDecisionResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { entityOutputSchemas } from '@clowder-ai/plugin-memory-contract/entity';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { InvocationRegistry } from '../../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveStrictUserId } from '../../utils/request-identity.js';
import { registerCallbackAuthHook, requireCallbackAuth } from '../callback-auth-prehandler.js';

const params = z.object({ proposalId: z.string().min(1).max(200) });
const unavailable = { error: 'Entity proposal unavailable' };

export const entityProposalPluginRoutes: FastifyPluginAsync<{
  provider: Pick<MemoryPluginHost, 'attempt'>;
  registry: Pick<InvocationRegistry, 'verify'>;
  notifyDecision?(owner: string, decision: { proposalId: string; status: 'approved' | 'rejected' }): void;
}> = async (app, { provider, registry, notifyDecision }) => {
  await app.register(async (callbacks) => {
    registerCallbackAuthHook(callbacks, registry);
    callbacks.post('/api/callbacks/propose-entity', async (request, reply) => {
      const caller = requireCallbackAuth(request, reply);
      if (!caller) return;
      const input = entityProposalCaptureDispatchSchema.safeParse({ operation: 'entity.propose', input: request.body });
      if (!input.success) return reply.code(400).send({ error: 'Invalid request body', details: input.error.issues });
      const { userId, threadId, catId, invocationId, callbackToken, ownerAuthProvenance } = caller;
      const result = await provider.attempt(input.data, {
        userId,
        threadId,
        catId,
        invocationId,
        ownerAuthProvenance,
        originTriggerMessageId: caller.originTriggerMessageId ?? caller.a2aTriggerMessageId,
        assertCurrent: async () => {
          if (request.raw.aborted || reply.raw.destroyed || !(await registry.verify(invocationId, callbackToken)).ok)
            throw new Error('Proposal callback is no longer current');
        },
      });
      if (result.status === 'failed') return reply.code(503).send(unavailable);
      const value = entityProposalCaptureResultSchema.parse(result.value);
      if (!('statusCode' in value)) return value;
      const { statusCode, retryAfter, ...body } = value;
      if (retryAfter !== undefined) reply.header('retry-after', String(retryAfter));
      return reply.code(statusCode).send(body);
    });
  });

  for (const action of ['approve', 'resolve', 'reject'] as const) {
    app.post('/api/entity-proposals/:proposalId/' + action, async (request, reply) => {
      const parsed = params.safeParse(request.params);
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid proposal ID' });
      const userId = resolveStrictUserId(request);
      if (!userId) return reply.code(401).send({ error: 'Identity required' });

      const decision = { action, proposalId: parsed.data.proposalId, decidedAt: Date.now() };
      const content = request.body ?? {};
      const command =
        action === 'resolve'
          ? { ...decision, resolution: content }
          : action === 'reject'
            ? typeof content === 'object' && !Array.isArray(content)
              ? { ...content, ...decision }
              : null
            : decision;
      const input = entityProposalDecisionDispatchSchema.safeParse({
        operation: 'entity.proposal.decide',
        input: command,
      });
      if (!input.success) return reply.code(400).send({ error: 'Invalid request body', details: input.error.issues });

      const actor = {
        userId,
        threadId: 'default',
        catId: 'user',
        invocationId: randomUUID(),
        ownerAuthProvenance: 'strict' as const,
        assertCurrent: async () => {
          if (request.raw.aborted || reply.raw.destroyed) throw new Error('Proposal request is no longer current');
        },
      };
      const result = await provider.attempt(input.data, actor);
      if (result.status === 'failed') return reply.code(503).send(unavailable);
      const value = entityProposalDecisionResultSchema.parse(result.value);
      if (typeof value.status === 'number') {
        const { status, proposalStatus, ...body } = value;
        return reply.code(status).send(proposalStatus === undefined ? body : { ...body, status: proposalStatus });
      }
      // A decided approval is only reported as success once the entity directory
      // actually contains the entity. Without this read-back a plugin success
      // receipt whose write never reached storage lets the Hub drop the card and
      // decrement the count while the approved entity stays invisible (P24).
      if (value.status === 'approved') {
        const readBack = await provider.attempt(
          { operation: 'entity.get', input: { entityId: value.entityId } },
          actor,
        );
        const stored =
          readBack.status === 'returned'
            ? entityOutputSchemas['entity.get'].safeParse(readBack.value)
            : { success: false as const };
        if (!stored.success || !stored.data) {
          return reply.code(500).send({ error: 'entity_approval_not_persisted' });
        }
      }
      if (!('deduped' in value)) notifyDecision?.(userId, { proposalId: value.proposalId, status: value.status });
      return value;
    });
  }
};
