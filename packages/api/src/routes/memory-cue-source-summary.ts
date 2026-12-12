import { RECALL_RESOLVER_FAMILIES, type RecallResolverFamily } from '@cat-cafe/shared';
import { cueSourceSummaryInputSchema, cueSourceSummaryResultSchema } from '@clowder-ai/plugin-memory-contract/cue';
import type { FastifyPluginAsync } from 'fastify';
import {
  callMemoryOwner,
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveDirectLocalAuthorizationUserId } from '../utils/request-identity.js';

export interface MemoryCueSourceSummaryOptions {
  provider: MemoryPluginHost;
}

/** F321 A1b: owner-local, content-free source-anchor read model. */
export const memoryCueSourceSummaryRoutes: FastifyPluginAsync<MemoryCueSourceSummaryOptions> = async (app, opts) => {
  app.get<{ Querystring: { resolverFamily?: string; sourceAnchor?: string } }>(
    '/api/memory/cues/source-summary',
    async (request, reply) => {
      const ownerUserId = resolveDirectLocalAuthorizationUserId(request);
      if (!ownerUserId) return reply.status(401).send({ error: 'Owner authentication required' });

      const { resolverFamily, sourceAnchor } = request.query;
      if (!resolverFamily || !RECALL_RESOLVER_FAMILIES.includes(resolverFamily as RecallResolverFamily)) {
        return reply.status(400).send({ error: 'Invalid resolverFamily' });
      }
      const input = cueSourceSummaryInputSchema.safeParse({ resolverFamily, sourceAnchor });
      if (!input.success) return reply.status(400).send({ error: 'Invalid sourceAnchor' });
      try {
        const result = await callMemoryOwner(
          opts.provider,
          { operation: 'cue.source_summary', input: input.data },
          cueSourceSummaryResultSchema,
          ownerUserId,
          {
            privateOwnerAccess: true,
            invocationId: request.id,
            assertCurrent() {
              if (request.raw.aborted || reply.raw.destroyed) throw new Error('Cue summary request closed');
              request.assertSessionCurrent?.();
            },
          },
        );
        if ('error' in result) return reply.status(result.status).send({ error: result.error });
        return result;
      } catch (error) {
        if (error instanceof MemoryProviderCallError)
          return reply.status(503).send({ error: 'Cue source unavailable' });
        throw error;
      }
    },
  );
};
