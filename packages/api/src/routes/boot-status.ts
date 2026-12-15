/**
 * Read-only boot status route (Tier 0 reachability).
 *
 * Kept next to the health route so callers can register both as the kernel's
 * liveness surface. The handler only returns a sanitized snapshot; it never
 * triggers lazy subsystem initialization.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import type { BootStatusSnapshot } from '../infrastructure/boot/subsystem-supervisor.js';

export interface BootStatusRoutesOptions {
  readBootStatus: () => BootStatusSnapshot;
}

export function registerBootStatusRoutes(app: FastifyInstance, options: BootStatusRoutesOptions): void {
  const handler = async (_request: unknown, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    return options.readBootStatus();
  };
  // Root alias for direct API access, /api/* alias for same-origin deployments.
  app.get('/boot/status', handler);
  app.get('/api/boot/status', handler);
}
