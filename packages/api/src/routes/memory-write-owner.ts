import type { FastifyReply, FastifyRequest } from 'fastify';
import { isTrustedLocalConsoleRequest } from '../utils/loopback-request.js';
import { resolveDirectLocalAuthorizationUserId, resolveSessionUserId } from '../utils/request-identity.js';

/** Production memory writers bind the same configured owner as the read projections. */
export function memoryWriteOwner(ownerUserId: string | undefined, localOnly = false) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    // Preserve the existing contract for legacy embedders; the application supplies its configured owner.
    if (ownerUserId === undefined) return;
    if (localOnly && !isTrustedLocalConsoleRequest(request))
      return reply.code(403).send({ error: 'Direct localhost required' });
    const userId = localOnly ? resolveDirectLocalAuthorizationUserId(request) : resolveSessionUserId(request);
    if (!userId) return reply.code(401).send({ error: 'Session required' });
    if (!ownerUserId.trim() || userId !== ownerUserId) return reply.code(403).send({ error: 'Owner required' });
  };
}
