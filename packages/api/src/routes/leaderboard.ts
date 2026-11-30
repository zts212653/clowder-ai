/**
 * F075 — Leaderboard API routes
 */

import type { FastifyPluginAsync } from 'fastify';
import { getLeaderboardStats, type LeaderboardReadSources } from '../domains/leaderboard/leaderboard-service.js';
import { resolveDirectLocalAuthorizationUserId, resolveSessionUserId } from '../utils/request-identity.js';

export const leaderboardRoutes: FastifyPluginAsync<LeaderboardReadSources> = async (app, sources) => {
  app.get<{ Querystring: { range?: string } }>('/api/leaderboard/stats', async (req, reply) => {
    // A Host-issued owner session can travel through a proxy. Proxy bootstrap sessions carry no owner proof.
    const userId = req.sessionIsLocalOwner
      ? resolveSessionUserId(req)
      : resolveDirectLocalAuthorizationUserId(req, { requireOwnerSession: true });
    if (!userId) {
      return reply.status(401).send({ error: 'A Host owner session is required to view the leaderboard' });
    }

    const range = req.query.range ?? 'all';
    if (range !== 'all' && range !== '7d' && range !== '30d') {
      return reply.status(400).send({ error: 'Invalid range. Use: all, 7d, 30d' });
    }

    reply.header('cache-control', 'private, no-store');
    return getLeaderboardStats(sources, userId, range);
  });
};
