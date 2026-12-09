import { knowledgeDispatchSchema } from '@clowder-ai/plugin-memory-contract/library';
import type { FastifyPluginAsync } from 'fastify';
import { resolveSessionUserId } from '../../utils/request-identity.js';
import type { libraryReadProvider } from './library-read-provider.js';

export const knowledgePluginRoutes: FastifyPluginAsync<{
  ownerUserId: string;
  run: ReturnType<typeof libraryReadProvider>;
}> = async (app, { ownerUserId, run }) => {
  for (const [path, operation] of [
    ['feed', 'knowledge.feed'],
    ['stats', 'knowledge.stats'],
  ] as const) {
    app.get('/api/knowledge/' + path, (request, reply) => run({ operation, input: {} }, request, reply));
  }

  for (const [path, operation] of [
    ['approve', 'knowledge.approve'],
    ['undo', 'knowledge.undo'],
    ['reject', 'knowledge.reject'],
  ] as const) {
    app.post('/api/knowledge/' + path, (request, reply) => {
      const owner = resolveSessionUserId(request);
      if (!owner) return reply.code(401).send({ error: 'Session required' });
      if (owner !== ownerUserId) return reply.code(403).send({ error: 'Owner required' });
      const parsed = knowledgeDispatchSchema.safeParse({ operation, input: request.body });
      if (!parsed.success) {
        return reply.code(400).send({
          error: (request.body as { markerId?: unknown } | undefined)?.markerId
            ? 'Invalid candidate request'
            : 'markerId required',
        });
      }
      return run(parsed.data, request, reply);
    });
  }
};
