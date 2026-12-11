/**
 * Reflect Route
 * POST /api/reflect — LLM-based reflection on stored memories.
 *
 * Phase 5.0: Manual-first reflect (ADR-005 §6).
 */

import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requirePrivilegedRouteOwner } from '../utils/privileged-route-guard.js';

const reflectSchema = z.object({
  query: z.string().trim().min(1),
});

export interface ReflectRoutesOptions {
  reflectMemory: import('../domains/plugin/host-surface/memory/memory-plugin-host.js').MemoryPluginHost['reflect'];
}

export interface ReflectResponse {
  reflection: string;
  degraded: boolean;
  degradeReason?: string;
  dispositionMode: 'off' | 'template_only';
}

export const reflectRoutes: FastifyPluginAsync<ReflectRoutesOptions> = async (app, opts) => {
  app.post('/api/reflect', async (request, reply) => {
    const parseResult = reflectSchema.safeParse(request.body);
    if (!parseResult.success) {
      reply.status(400);
      return { error: 'Invalid request body', details: parseResult.error.issues };
    }

    const { query } = parseResult.data;

    try {
      const owner = requirePrivilegedRouteOwner(request, reply, { surface: 'Memory reflection' });
      if (!owner.ok) return owner.response;
      return await opts.reflectMemory(query, { userId: owner.userId });
    } catch {
      return {
        reflection: '',
        degraded: true,
        degradeReason: 'reflection_service_error',
        dispositionMode: 'off' as const,
      } satisfies ReflectResponse;
    }
  });
};
