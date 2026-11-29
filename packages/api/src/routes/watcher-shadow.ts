import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  qualifyShadowThreads,
  type ShadowSourceOwners,
} from '../domains/concierge/watcher/shadow/watcher-shadow-material.js';
import {
  ShadowRevisionConflict,
  type WatcherShadowStudy,
} from '../domains/concierge/watcher/shadow/watcher-shadow-study.js';
import { watcherOwner } from './watcher.js';

interface Options extends ShadowSourceOwners {
  study: WatcherShadowStudy;
  persistent?: boolean;
  now?(): number;
}
const start = z
  .object({
    expectedRevision: z.literal(0),
    enabled: z.literal(true),
    commandThreadIds: z.array(z.string().min(1).max(300)).max(200).default([]),
    exemptions: z
      .array(
        z
          .object({
            threadId: z.string().min(1).max(300),
            sourceMessageId: z.string().min(1).max(300),
            quote: z.string().min(1).max(2000),
          })
          .strict(),
      )
      .max(100)
      .default([]),
  })
  .strict();
const toggle = z.object({ expectedRevision: z.number().int().positive(), enabled: z.boolean() }).strict();

export const watcherShadowRoutes: FastifyPluginAsync<Options> = async (app, deps) => {
  const view = (state: Awaited<ReturnType<typeof deps.study.store.read>>) =>
    state ? { ...state, revision: state.controlRevision, ledgerRevision: state.revision } : null;
  app.get('/api/watcher/shadow-study', async (request, reply) => {
    const userId = watcherOwner(request, reply, false);
    if (!userId) return;
    return { study: view(await deps.study.store.read(userId)), available: deps.persistent !== false };
  });
  app.put('/api/watcher/shadow-study', async (request, reply) => {
    const userId = watcherOwner(request, reply, true);
    if (!userId) return;
    if (deps.persistent === false)
      return reply.code(503).send({ error: 'Persistent experiment storage is unavailable' });
    try {
      const update = toggle.safeParse(request.body);
      if (update.success)
        return { study: view(await deps.study.toggle(userId, update.data.expectedRevision, update.data.enabled)) };
      const input = start.safeParse(request.body);
      if (!input.success) return reply.code(400).send({ error: 'Invalid experiment control' });
      for (const exemption of input.data.exemptions) {
        const original = await deps.messages.getById(exemption.sourceMessageId);
        if (
          !original ||
          original.userId !== userId ||
          original.from?.kind !== 'user' ||
          !original.content.includes(exemption.quote)
        )
          return reply.code(400).send({ error: 'An exemption needs the owner’s original words' });
      }
      for (const id of [...input.data.commandThreadIds, ...input.data.exemptions.map((x) => x.threadId)]) {
        const thread = await deps.threads.get(id);
        if (!thread || thread.createdBy !== userId || thread.deletedAt)
          return reply.code(404).send({ error: 'Thread not found' });
      }
      const qualifications = await qualifyShadowThreads(
        deps,
        userId,
        (deps.now ?? Date.now)(),
        input.data.commandThreadIds,
      );
      return { study: view(await deps.study.start(userId, qualifications, input.data)) };
    } catch (error) {
      if (error instanceof ShadowRevisionConflict) return reply.code(409).send({ error: error.message });
      throw error;
    }
  });
  app.get('/api/watcher/shadow-study/cases/:caseId', async (request, reply) => {
    const userId = watcherOwner(request, reply, false);
    if (!userId) return;
    const parsed = z.object({ caseId: z.string().regex(/^[a-f0-9]{64}$/) }).safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid case ID' });
    const record = await deps.study.store.readCase(userId, parsed.data.caseId);
    return record ? { case: record } : reply.code(404).send({ error: 'Case not found' });
  });
};
