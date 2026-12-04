import { agentAccessDetectionSchema, agentAccessDetectRequestSchema } from '@clowder-ai/agent-contract';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { dshDesktopAdapterRef, type OfficialDshAdapter } from '../domains/plugin/declared/official-dsh-adapter.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { discoverNativeRuntimesWithReadiness } from './native-runtimes.js';
import { requestLifetime } from './plugin/plugin-webhook-forwarding-routes.js';
import { pluginAccessError, requirePluginReadAccess } from './plugin-access-guards.js';

const detectionRequest = agentAccessDetectRequestSchema.extend({
  adapterRef: z.literal(dshDesktopAdapterRef).optional(),
});

export function registerAgentAccessDetectionRoutes(
  app: FastifyInstance,
  adapter: OfficialDshAdapter,
  discover = discoverNativeRuntimesWithReadiness,
) {
  app.post('/api/agent-access/v1/detect', async (request, reply) => {
    const access = requirePluginReadAccess(request);
    if ('error' in access) return pluginAccessError(reply, access);
    const parsed = detectionRequest.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid Agent access detection request' });
    const lifetime = requestLifetime(request, reply);
    const { refresh, adapterRef } = parsed.data;
    const detected = adapter.observe(lifetime.signal, refresh).catch(() => {
      request.log.warn('DSH adapter detection unavailable');
      return undefined;
    });
    return (async () => {
      if (adapterRef) {
        const observed = await detected;
        return observed?.candidate
          ? {
              readiness: { state: 'ready' },
              candidates: observed.detection.candidates,
              adapterOrigin: observed.binding,
            }
          : reply.code(503).send({ readiness: { state: 'unavailable' }, candidates: [] });
      }
      const [native, observed] = await Promise.all([discover(resolveActiveProjectRoot(), refresh), detected]);
      const ownsDesktop = observed?.ownsDesktop ?? (await adapter.ownsDesktop());
      const candidates = native.runtimes.filter((item) => !ownsDesktop || !('dshDesktop' in item && item.dshDesktop));
      return {
        readiness: { state: 'ready' },
        ...agentAccessDetectionSchema.parse({
          candidates: observed?.candidate ? [...candidates, observed.candidate] : candidates,
          ...(ownsDesktop && !observed?.candidate ? { partialFailures: [{ id: dshDesktopAdapterRef }] } : {}),
        }),
      };
    })().finally(lifetime.close);
  });
}
