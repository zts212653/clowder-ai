import { watcherSealingThresholdSchema } from '@cat-cafe/shared';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { IConciergeConfigStore } from '../domains/concierge/ConciergeConfigStore.js';
import {
  WatcherSealingConflict,
  type WatcherSealingStudy,
} from '../domains/concierge/watcher/sealing/watcher-sealing-study.js';
import { watcherOwner } from './watcher.js';

const body = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    enabled: z.boolean(),
    thresholdTokens: watcherSealingThresholdSchema.optional(),
  })
  .strict();
export const watcherSealingRoutes: FastifyPluginAsync<{
  study: WatcherSealingStudy;
  configs: IConciergeConfigStore;
  persistent?: boolean;
}> = async (app, deps) => {
  app.get('/api/watcher/session-sealing', async (request, reply) => {
    const owner = watcherOwner(request, reply, false);
    if (!owner) return;
    return { study: deps.study.view(await deps.study.store.read(owner)), available: deps.persistent !== false };
  });
  app.put('/api/watcher/session-sealing', async (request, reply) => {
    const owner = watcherOwner(request, reply, true);
    if (!owner) return;
    const input = body.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid sealing settings' });
    if (deps.persistent === false) return reply.code(503).send({ error: '对照记录暂时无法持久保存，尚不能开启' });
    if (input.data.enabled && !(await deps.configs.get(owner)).watcher?.enabled)
      return reply.code(409).send({ error: '守望猫目前关闭，重开后才可开始对照' });
    try {
      return { study: deps.study.view(await deps.study.update(owner, input.data.expectedRevision, input.data)) };
    } catch (error) {
      if (error instanceof WatcherSealingConflict) return reply.code(409).send({ error: error.message });
      throw error;
    }
  });
};
