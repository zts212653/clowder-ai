/** Direct local-owner access for Workspace and project-directory routes. */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { isDirectLoopbackRequest } from '../utils/loopback-request.js';
import { resolveDirectLocalAuthorizationUserId } from '../utils/request-identity.js';

/**
 * Direct loopback with either a session minted for the local owner, or (non-browser callers only) an
 * explicit identity header. Anything forwarded — including by the web server — is refused, so pages
 * load workspace files from the API itself.
 */
export function resolveLocalOwnerUserId(request: FastifyRequest): string | null {
  if (!isDirectLoopbackRequest(request)) return null;
  return resolveDirectLocalAuthorizationUserId(request, { requireOwnerSession: true });
}

/**
 * Local console owner identity for legacy migration's local page proxy flow: preserves the
 * trusted-local-console identity check and owner-session requirement without the direct-only
 * workspace/project boundary.
 */
export function resolveLocalConsoleOwnerUserId(request: FastifyRequest): string | null {
  return resolveDirectLocalAuthorizationUserId(request, { requireOwnerSession: true });
}

/** Routes that authenticate with something else. Every other route of the guarded plugins is closed. */
const OWN_CREDENTIAL_ROUTES = new Set([
  // A cat's callback principal, or the owner; checked by the handler.
  '/api/workspace/navigate',
  // A capability URL issued to an owner session: the sandboxed preview frame sends no cookie.
  '/api/workspace/html-preview/:id/*',
  // The bootstrap handler returns its own 401 shape; the gate below still enforces direct-local owner.
  '/api/projects/bootstrap',
]);

/** Call at the top of a route plugin, before it registers routes. */
export function addLocalOwnerGate(app: FastifyInstance, identityError = 'identity_required'): void {
  app.addHook('onRequest', async (request, reply) => {
    const route = request.routeOptions.url ?? '';
    if (OWN_CREDENTIAL_ROUTES.has(route)) {
      // The bootstrap handler shares the trusted-local-console resolver, so enforce the direct-local
      // owner boundary here without editing that handler.
      if (route !== '/api/projects/bootstrap' || resolveLocalOwnerUserId(request)) return;
      return reply.code(401).send({ error: identityError, code: 'AUTHENTICATION_REQUIRED' });
    }
    if (resolveLocalOwnerUserId(request)) return;
    // The web client answers 401 by renewing the session and retrying. A session that is not the owner's
    // would only be issued again, so that is 403.
    return request.sessionUserId
      ? reply.code(403).send({ error: 'owner_required', code: 'OWNER_REQUIRED' })
      : reply.code(401).send({ error: identityError, code: 'AUTHENTICATION_REQUIRED' });
  });
}
