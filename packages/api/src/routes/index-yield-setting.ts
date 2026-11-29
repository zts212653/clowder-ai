import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { type IndexYieldControl, IndexYieldRevisionConflict } from '../domains/memory/index-yield-control.js';
import { resolveSessionUserId } from '../utils/request-identity.js';

const revision = z.number().int().nonnegative();
const write = z
  .object({
    enabled: z.boolean(),
    expectedRevision: revision,
    reason: z.enum(['settings', 'formal-result', 'withdraw']).default('settings'),
  })
  .strict();
export const indexYieldRoutes: FastifyPluginAsync<{
  control: IndexYieldControl | undefined;
  ownerUserId: string;
}> = async (app, { control, ownerUserId }) => {
  app.addHook('preHandler', async (request, reply) => {
    const user = resolveSessionUserId(request);
    if (!user) return reply.code(401).send({ error: 'Authentication required' });
    if (user !== ownerUserId) return reply.code(403).send({ error: 'Owner required' });
    reply.header('cache-control', 'no-store');
    if (!control?.get().available) return reply.code(503).send({ error: 'Index yield audit unavailable' });
  });
  const path = '/api/config/index-yield';
  if (!control) {
    const unavailable = async (_req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) =>
      reply.code(503).send({ error: 'Index yield audit unavailable' });
    app.get(path, unavailable);
    app.get(`${path}/history`, unavailable);
    app.put(path, unavailable);
    app.post(`${path}/trial`, unavailable);
    return;
  }
  app.get(path, async () => control.get());
  app.get(`${path}/history`, async () => ({ events: control.history() }));
  const apply = (fn: () => unknown, reply: import('fastify').FastifyReply) => {
    try {
      const result = fn();
      return control.get().available
        ? result
        : reply.code(503).send({ error: 'Index yield change could not be confirmed' });
    } catch (error) {
      if (error instanceof IndexYieldRevisionConflict) return reply.code(409).send({ error: error.message });
      throw error;
    }
  };
  app.put(path, async (req, reply) => {
    const parsed = write.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid index yield setting' });
    const { enabled, expectedRevision, reason } = parsed.data;
    return apply(() => control.set(enabled, expectedRevision, 'owner-session', reason), reply);
  });
  app.post(`${path}/trial`, async (req, reply) => {
    const parsed = z.object({ expectedRevision: revision }).strict().safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid trial revision' });
    return apply(() => control.startTrial(parsed.data.expectedRevision, 'owner-session'), reply);
  });
};
