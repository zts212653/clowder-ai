import { publishedEvidenceSourceResultSchema } from '@clowder-ai/plugin-memory-contract/library';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { callMemoryOwner, type MemoryPluginHost } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import { resolveDirectLocalAuthorizationUserId } from '../utils/request-identity.js';

const querySchema = z
  .object({
    anchor: z.string().min(1).max(1000),
    sourceHash: z.string().regex(/^[a-f0-9]{16}$/u),
    startLine: z.coerce.number().int().min(1),
    endLine: z.coerce.number().int().min(1),
    charOffset: z.coerce.number().int().min(0).default(0),
  })
  .refine((input) => input.endLine >= input.startLine && input.endLine - input.startLine < 400);

export function registerPublishedEvidenceSource(
  app: FastifyInstance,
  provider?: Pick<MemoryPluginHost, 'attempt'>,
  ownerUserId?: string,
): void {
  app.get('/api/evidence/published-source', async (request, reply) => {
    const userId = resolveDirectLocalAuthorizationUserId(request);
    if (!userId) return reply.code(401).send({ error: 'Source identity required' });
    if (!ownerUserId || userId !== ownerUserId) return reply.code(403).send({ error: 'Source is not accessible' });
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid source coordinates' });
    if (!provider) return reply.code(503).send({ error: 'Published source unavailable' });
    try {
      const result = await callMemoryOwner(
        provider,
        { operation: 'evidence.published_source', input: parsed.data },
        publishedEvidenceSourceResultSchema,
        userId,
        {
          privateOwnerAccess: true,
          ownerAuthProvenance: 'strict',
          assertCurrent: () => request.assertSessionCurrent?.(),
        },
      );
      if ('status' in result) {
        const { status, ...failure } = result;
        return reply.code(status).send(failure);
      }
      return result;
    } catch (error) {
      request.log.warn({ err: error }, 'Published source read unavailable');
      return reply.code(503).send({ error: 'Published source read unavailable' });
    }
  });
}
