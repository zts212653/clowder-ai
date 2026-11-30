/**
 * F252 Phase C — Story rendering BFF route.
 *
 * GET /api/story/:storyId/rendering
 *
 * 消费 F233 FeatTrajectoryProjection → FeatureStoryRenderingDTO（泳道 + 因果边 + 里程碑）。
 * 前端 Birdseye 视图直接消费此 DTO。
 *
 * storyId 格式：
 * - `feat:<featId>` → Feature Story（Phase C 泳道视图）
 * - `session:<sessionId>` → Single Session（Phase A 回放，不走 rendering BFF）
 */

import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { type FeatureStoryReadSources, readFeatureStoryRendering } from '../domains/story/feature-story-reader.js';
import type { AgentKeyAuthRegistry, CallbackAuthRegistry } from './callback-auth-prehandler.js';
import { registerCallbackAuthHook } from './callback-auth-prehandler.js';

export interface StoryRenderingRoutesOptions {
  sources: FeatureStoryReadSources;
  callbackRegistry?: CallbackAuthRegistry;
  agentKeyRegistry?: AgentKeyAuthRegistry;
}

/** 鉴权检查 — session 或 callback principal 任一通过。 */
function isAuthenticated(request: FastifyRequest): boolean {
  const r = request as FastifyRequest & { sessionUserId?: string; callbackPrincipal?: unknown };
  return Boolean(r.sessionUserId) || Boolean(r.callbackPrincipal);
}

const FEAT_ID_PATTERN = /^[Ff]\d{2,4}$/;

export const storyRenderingRoutes: FastifyPluginAsync<StoryRenderingRoutesOptions> = async (app, opts) => {
  // Register callback auth so MCP tools + agent-key callers can reach this route.
  if (opts.callbackRegistry) {
    registerCallbackAuthHook(app, opts.callbackRegistry, { agentKeyRegistry: opts.agentKeyRegistry });
  }

  app.get<{ Params: { storyId: string } }>('/api/story/:storyId/rendering', async (request, reply) => {
    if (!isAuthenticated(request)) {
      return reply.status(401).send({ error: 'unauthorized' });
    }

    const { storyId } = request.params;

    // Parse storyId — only `feat:<featId>` supported for rendering
    if (!storyId.startsWith('feat:')) {
      return reply.status(400).send({
        error: 'invalid_story_id',
        message: 'Rendering endpoint only supports feat:<featId> story IDs',
      });
    }

    const featId = storyId.slice(5).toUpperCase(); // 'feat:f252' → 'F252'
    if (!FEAT_ID_PATTERN.test(featId)) {
      return reply.status(400).send({
        error: 'invalid_feat_id',
        message: `Invalid feature ID format: ${featId}`,
      });
    }

    const rendering = await readFeatureStoryRendering(featId, opts.sources);
    if (!rendering) {
      return reply.status(404).send({ error: 'not_found', message: `No trajectory for ${featId}` });
    }

    return reply.send(rendering);
  });
};
