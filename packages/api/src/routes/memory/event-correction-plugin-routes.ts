import {
  eventCorrectionCaptureDispatchSchema,
  eventCorrectionCaptureResultSchema,
  eventCorrectionDecideResultSchema,
  eventCorrectionDecisionInputSchema,
  eventCorrectionGetResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { InvocationRegistry } from '../../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { PluginCallContext } from '../../domains/plugin/carrier/plugin-call-context.js';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveSessionUserId } from '../../utils/request-identity.js';
import { registerCallbackAuthHook, requireCallbackAuth } from '../callback-auth-prehandler.js';
import { authorizeOwnerBrowserAction } from '../owner-memory-browser-auth.js';

const params = z.object({ proposalId: z.string().trim().min(1).max(200) });
const rejectionBody = eventCorrectionDecisionInputSchema.options[1].omit({ action: true, proposalId: true });

export const eventCorrectionPluginRoutes: FastifyPluginAsync<{
  provider: Pick<MemoryPluginHost, 'attempt'>;
  registry: Pick<InvocationRegistry, 'verify' | 'isLatest'>;
  notifyDecision?(owner: string, decision: { proposalId: string; status: 'approved' | 'rejected' }): void;
}> = async (app, { provider, registry, notifyDecision }) => {
  await app.register(async (callbacks) => {
    registerCallbackAuthHook(callbacks, registry);
    callbacks.post('/api/callbacks/propose-event-memory-correction', async (request, reply) => {
      const actor = requireCallbackAuth(request, reply);
      if (!actor) return;
      const command = eventCorrectionCaptureDispatchSchema.safeParse({
        operation: 'event.correction.propose',
        input: request.body,
      });
      if (!command.success)
        return reply.code(400).send({ error: 'Invalid request body', details: command.error.issues });
      const { userId, threadId, catId, invocationId, callbackToken, ownerAuthProvenance } = actor;
      const result = await provider.attempt(command.data, {
        userId,
        threadId,
        catId,
        invocationId,
        ownerAuthProvenance,
        invocationLatest: await registry.isLatest(invocationId),
        originTriggerMessageId: actor.originTriggerMessageId ?? actor.a2aTriggerMessageId,
        assertCurrent: async () => {
          if (request.raw.aborted || reply.raw.destroyed || !(await registry.verify(invocationId, callbackToken)).ok)
            throw new Error('Proposal callback is no longer current');
        },
      });
      if (result.status === 'failed')
        return reply.code(503).send({ error: 'memory_unavailable', effect: result.effect });
      const value = eventCorrectionCaptureResultSchema.parse(result.value);
      if (!('statusCode' in value)) return value;
      const { statusCode, retryAfter, ...body } = value;
      if (retryAfter !== undefined) reply.header('retry-after', String(retryAfter));
      return reply.code(statusCode).send(body);
    });
  });

  for (const action of ['get', 'approve', 'reject'] as const) {
    app.route({
      method: action === 'get' ? 'GET' : 'POST',
      url: '/api/event-memory-corrections/:proposalId' + (action === 'get' ? '' : '/' + action),
      async handler(request, reply) {
        const parsed = params.safeParse(request.params);
        if (!parsed.success) return reply.code(400).send({ error: 'Invalid proposal id' });
        const confirmed = action !== 'get' && Boolean(authorizeOwnerBrowserAction(request));
        if (action !== 'get' && !confirmed) return reply.code(403).send({ error: 'invalid_action' });
        const userId = resolveSessionUserId(request);
        if (!userId) return reply.code(401).send({ error: 'Identity required' });
        const { proposalId } = parsed.data;
        const caller: PluginCallContext = {
          userId,
          catId: 'user',
          threadId: 'default',
          invocationId: request.id,
          browserAuthority: confirmed ? 'confirmed' : 'session',
          assertCurrent: async () => {
            if (request.raw.aborted || reply.raw.destroyed) throw new Error('Proposal request is no longer current');
            request.assertSessionCurrent?.();
          },
        };
        async function readProposal() {
          const result = await provider.attempt({ operation: 'event.correction.get', input: { proposalId } }, caller);
          return result.status === 'failed'
            ? { status: 503 as const, error: 'Event correction unavailable' }
            : eventCorrectionGetResultSchema.parse(result.value);
        }
        if (action === 'get') {
          const value = await readProposal();
          return 'error' in value ? sendFailure(value) : value;
        }

        const decision = rejectionBody.safeParse(action === 'reject' ? (request.body ?? {}) : {});
        if (!decision.success) {
          const owned = await readProposal();
          if ('error' in owned) return sendFailure(owned);
          return reply.code(400).send({ error: 'Invalid request body', details: decision.error.issues });
        }
        const input = action === 'reject' ? { proposalId, action, ...decision.data } : { proposalId, action };
        const result = await provider.attempt({ operation: 'event.correction.decide', input }, caller);
        if (result.status === 'failed') return reply.code(503).send({ error: 'Event correction unavailable' });
        const value = eventCorrectionDecideResultSchema.parse(result.value);
        if ('error' in value) return sendFailure(value);
        if (value.status === 'rejected' || value.replayed !== undefined)
          notifyDecision?.(userId, { proposalId, status: value.status });
        return value;

        function sendFailure({
          status,
          proposalStatus,
          ...body
        }: {
          status: number;
          proposalStatus?: string;
          error: string;
        }) {
          return reply.code(status).send(proposalStatus === undefined ? body : { ...body, status: proposalStatus });
        }
      },
    });
  }
};
