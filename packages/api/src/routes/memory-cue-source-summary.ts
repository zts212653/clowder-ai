import { RECALL_RESOLVER_FAMILIES, type RecallResolverFamily } from '@cat-cafe/shared';
import { cueSourceSummaryResultSchema } from '@clowder-ai/plugin-memory-contract/cue';
import type Database from 'better-sqlite3';
import type { FastifyPluginAsync } from 'fastify';
import { MemoryCueSourceSummaryReader } from '../domains/memory/cue/MemoryCueSourceSummaryReader.js';
import {
  type MemoryPluginHost,
  MemoryProviderCallError,
} from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveDirectLocalAuthorizationUserId } from '../utils/request-identity.js';
import type { createMatterCueReadProvider } from './memory-matter-provider.js';

export interface MemoryCueSourceSummaryOptions {
  provider?: Pick<MemoryPluginHost, 'attempt'>;
  evidenceDb: Database.Database;
  projectMatter?: ReturnType<typeof createMatterCueReadProvider>['projectMatter'];
}

/** F321 A1b: owner-local, content-free source-anchor read model. */
export const memoryCueSourceSummaryRoutes: FastifyPluginAsync<MemoryCueSourceSummaryOptions> = async (app, opts) => {
  const reader = new MemoryCueSourceSummaryReader(opts.evidenceDb);
  app.get<{ Querystring: { resolverFamily?: string; sourceAnchor?: string } }>(
    '/api/memory/cues/source-summary',
    async (request, reply) => {
      const ownerUserId = resolveDirectLocalAuthorizationUserId(request);
      if (!ownerUserId) return reply.status(401).send({ error: 'Owner authentication required' });

      const { resolverFamily, sourceAnchor } = request.query;
      if (!resolverFamily || !RECALL_RESOLVER_FAMILIES.includes(resolverFamily as RecallResolverFamily)) {
        return reply.status(400).send({ error: 'Invalid resolverFamily' });
      }
      if (typeof sourceAnchor !== 'string' || !sourceAnchor.trim() || sourceAnchor.length > 500) {
        return reply.status(400).send({ error: 'Invalid sourceAnchor' });
      }
      if (opts.provider) {
        const outcome = await opts.provider.attempt(
          {
            operation: 'cue.source_summary',
            input: { resolverFamily: resolverFamily as RecallResolverFamily, sourceAnchor },
          },
          {
            catId: 'user',
            userId: ownerUserId,
            threadId: 'default',
            invocationId: request.id,
            memoryPrivateOwnerAccess: true,
            assertCurrent: async () => {
              if (request.raw.aborted || reply.raw.destroyed) throw new Error('Cue source request closed');
              request.assertSessionCurrent?.();
            },
          },
        );
        const parsed = cueSourceSummaryResultSchema.safeParse(outcome.status === 'failed' ? undefined : outcome.value);
        if (!parsed.success) return reply.code(503).send({ error: 'Cue source unavailable' });
        if ('status' in parsed.data) return reply.code(parsed.data.status).send({ error: parsed.data.error });
        return parsed.data;
      }
      if (resolverFamily === 'matter') {
        const matterId = sourceAnchor.startsWith('matter:') ? sourceAnchor.slice('matter:'.length) : '';
        if (!matterId || matterId !== matterId.trim() || matterId.length > 200)
          return reply.status(404).send({ error: 'not_available' });
        try {
          if (!(await opts.projectMatter?.(ownerUserId, matterId)))
            return reply.status(404).send({ error: 'not_available' });
        } catch (error) {
          if (error instanceof MemoryProviderCallError)
            return reply.status(503).send({ error: 'Cue source unavailable' });
          throw error;
        }
      }
      return reader.summarize(ownerUserId, resolverFamily as RecallResolverFamily, sourceAnchor.trim());
    },
  );
};
