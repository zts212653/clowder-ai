import { perspectiveRunSchema } from '@clowder-ai/plugin-memory-contract/governance';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { InvocationRegistry } from '../../domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveSessionUserId } from '../../utils/request-identity.js';
import { registerCallbackAuthHook } from '../callback-auth-prehandler.js';

const failure = z.object({ status: z.union([z.literal(400), z.literal(404), z.literal(503)]), error: z.string() });
const run = z
  .object({
    runId: z.string(),
    planId: z.string(),
    actorCatId: z.string(),
    startedAt: z.string(),
    steps: z.array(z.unknown()),
    candidateAnchors: z.array(z.unknown()),
  })
  .passthrough();

export const perspectivePluginRoutes: FastifyPluginAsync<{
  ownerUserId: string;
  registry: Pick<InvocationRegistry, 'verify'>;
  provider: Pick<MemoryPluginHost, 'attempt'>;
}> = async (app, { ownerUserId, registry, provider }) => {
  registerCallbackAuthHook(app, registry);
  app.get<{ Params: { featureId: string; slug: string }; Querystring: { actorCatId?: string } }>(
    '/api/perspectives/:featureId/:slug/run',
    async (request, reply) => {
      const callback = request.callbackAuth;
      const userId = callback?.userId ?? resolveSessionUserId(request);
      if (!userId) return reply.code(401).send({ error: 'Session required' });
      if (userId !== ownerUserId) return reply.code(403).send({ error: 'Owner required' });
      const input = perspectiveRunSchema.safeParse({
        operation: 'perspectives.run',
        input: { ...request.params, ...(request.query.actorCatId ? { actorCatId: request.query.actorCatId } : {}) },
      });
      if (!input.success) return reply.code(400).send({ error: 'Invalid perspective plan' });
      const { featureId, slug } = input.data.input;
      const outcome = await provider.attempt(input.data, {
        userId,
        catId: callback?.catId ?? 'user',
        threadId: callback?.threadId ?? 'default',
        invocationId: callback?.invocationId ?? request.id,
        memoryPerspectivePlanId: featureId + '/' + slug,
        assertCurrent: async () => {
          if (request.raw.aborted || reply.raw.destroyed) throw new Error('Perspective request closed');
          if (!callback) return;
          const current = await registry.verify(callback.invocationId, callback.callbackToken);
          if (
            !current.ok ||
            current.record.userId !== userId ||
            current.record.threadId !== callback.threadId ||
            current.record.catId !== callback.catId
          )
            throw new Error('Perspective callback changed');
        },
      });
      if (outcome.status === 'failed') return reply.code(503).send({ error: 'Perspective unavailable' });
      const error = failure.safeParse(outcome.value);
      if (error.success) return reply.code(error.data.status).send({ error: error.data.error });
      const data = run.safeParse(outcome.value);
      return data.success ? data.data : reply.code(503).send({ error: 'Perspective unavailable' });
    },
  );
};
