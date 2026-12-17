import {
  type DistillationDispatchInput,
  distillationDispatchSchema,
  governanceErrorSchema,
} from '@clowder-ai/plugin-memory-contract/governance';
import type { FastifyPluginAsync } from 'fastify';
import { requirePrivilegedRouteOwner } from '../../utils/privileged-route-guard.js';

interface DistillationPluginRoutesOptions {
  ownerUserId: string;
  run(request: DistillationDispatchInput, userId: string): Promise<Record<string, unknown>>;
}

const routes = [
  ['PATCH', '/api/evidence/:anchor/generalizable', 'distillation.mark_generalizable'],
  ['POST', '/api/distillation/nominate', 'distillation.nominate'],
  ['POST', '/api/distillation/:id/review', 'distillation.review'],
  ['GET', '/api/distillation/candidates', 'distillation.candidates'],
] as const;

export const distillationPluginRoutes: FastifyPluginAsync<DistillationPluginRoutesOptions> = async (app, options) => {
  for (const [method, url, operation] of routes) {
    app.route({
      method,
      url,
      async handler(request, reply) {
        const owner = requirePrivilegedRouteOwner(request, reply, { surface: 'Distillation' });
        if (!owner.ok) return owner.response;
        if (owner.userId !== options.ownerUserId)
          return reply.status(403).send({ error: 'The configured owner is required' });
        const validated = distillationDispatchSchema.safeParse({
          operation,
          input: { ...(request.body ?? {}), ...(request.params ?? {}) },
        });
        if (!validated.success) {
          return reply.status(400).send({ error: 'Invalid distillation request', details: validated.error.issues });
        }
        const result = await options.run(validated.data, owner.userId);
        const error = governanceErrorSchema.safeParse(result);
        return error.success ? reply.status(error.data.status).send({ error: error.data.error }) : result;
      },
    });
  }
};
