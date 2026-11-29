import { timingSafeEqual } from 'node:crypto';
import { catRegistry } from '@cat-cafe/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { SelfEffortSettingsService } from '../domains/cats/services/self-effort/SelfEffortSettingsService.js';
import { resolveDirectLocalAuthorizationUserId } from '../utils/request-identity.js';

export type SelfEffortSettingsPort = Pick<SelfEffortSettingsService, 'get' | 'set'>;

function owner(request: FastifyRequest): string | null {
  const userId = resolveDirectLocalAuthorizationUserId(request, { requireOwnerSession: true });
  return userId && request.sessionUserId && request.sessionIsLocalOwner === true && request.assertSessionCurrent
    ? userId
    : null;
}

/** F262 Phase C: the owner's per-member switch for "let this cat set its own next-turn effort". */
export async function selfEffortSettingsRoutes(app: FastifyInstance, settings: SelfEffortSettingsPort): Promise<void> {
  app.get<{ Params: { catId: string } }>('/api/cats/:catId/self-effort', async (request, reply) => {
    const userId = owner(request);
    if (!userId) return reply.code(401).send({ error: 'Local owner session required' });
    if (!catRegistry.tryGet(request.params.catId)) return reply.code(404).send({ error: 'Member not found' });
    request.assertSessionCurrent!();
    return settings.get(userId, request.params.catId);
  });

  app.put<{ Params: { catId: string } }>('/api/cats/:catId/self-effort', async (request, reply) => {
    const userId = owner(request);
    if (!userId) return reply.code(401).send({ error: 'Local owner session required' });
    const token = request.headers['x-csrf-token'];
    const expected = request.sessionCsrfToken;
    if (
      typeof token !== 'string' ||
      !expected ||
      Buffer.byteLength(token) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(token), Buffer.from(expected))
    )
      return reply.code(403).send({ error: 'Session CSRF proof required' });
    const parsed = z.object({ enabled: z.boolean() }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Only the enabled preference can be changed' });
    if (!catRegistry.tryGet(request.params.catId)) return reply.code(404).send({ error: 'Member not found' });
    request.assertSessionCurrent!();
    try {
      const status = await settings.set(userId, request.params.catId, parsed.data.enabled);
      request.assertSessionCurrent!();
      return status;
    } catch (error) {
      if (error instanceof Error && error.message === 'self_effort_unsupported_member')
        return reply.code(409).send({ error: 'This member is not on the self-effort trial list' });
      throw error;
    }
  });
}
