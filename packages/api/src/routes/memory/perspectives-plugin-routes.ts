import { governanceErrorSchema, perspectiveRunSchema } from '@clowder-ai/plugin-memory-contract/governance';
import type { FastifyPluginAsync } from 'fastify';
import type { MemoryPluginHost } from '../../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { isDirectLoopbackRequest, isTrustedLocalApiRequest } from '../../utils/loopback-request.js';
import { resolveSessionUserId } from '../../utils/request-identity.js';

export const perspectivesPluginRoutes: FastifyPluginAsync<{
  ownerUserId: string;
  provider: Pick<MemoryPluginHost, 'attempt'>;
}> = async (app, { ownerUserId, provider }) => {
  app.get<{
    Params: { featureId: string; slug: string };
    Querystring: { actorCatId?: string };
  }>('/api/perspectives/:featureId/:slug/run', async (request, reply) => {
    const local = isDirectLoopbackRequest(request) && isTrustedLocalApiRequest(request);
    const owner = resolveSessionUserId(request) ?? (local ? ownerUserId : null);
    if (!owner) return reply.code(401).send({ error: 'Session required' });
    if (owner !== ownerUserId) return reply.code(403).send({ error: 'The configured owner is required' });
    const input = perspectiveRunSchema.safeParse({
      operation: 'perspectives.run',
      input: { ...request.params, actorCatId: request.query.actorCatId },
    });
    if (!input.success) return reply.code(400).send({ error: 'Invalid perspective plan' });
    const outcome = await provider.attempt(input.data, {
      userId: owner,
      catId: 'user',
      threadId: 'default',
      invocationId: request.id,
      assertCurrent: async () => {
        if (request.raw.aborted || reply.raw.destroyed) throw new Error('Perspective request closed');
        request.assertSessionCurrent?.();
      },
    });
    if (outcome.status === 'failed') return reply.code(503).send({ error: 'Perspective unavailable' });
    const failure = governanceErrorSchema.safeParse(outcome.value);
    if (failure.success) return reply.code(failure.data.status).send({ error: failure.data.error });
    return reply.send(outcome.value);
  });
};
