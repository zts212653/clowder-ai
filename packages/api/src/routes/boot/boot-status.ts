/**
 * Read-only boot status route (Tier 0 reachability + legacy storage summary).
 *
 * Kept next to the health route so callers can register both as the kernel's
 * liveness surface. The handler returns a sanitized snapshot and never triggers
 * lazy subsystem initialization. Components that expose a different liveness
 * owner (for example a startup bulkhead) can inject their own status reader.
 *
 * `legacyStorage` is an optional, additive field: deployments without sealed
 * legacy sources report `{ activeEpoch: 1, detected: false, sources: [] }` and
 * nothing else in the boot payload changes.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import type { BootStatusSnapshot } from '../../infrastructure/boot/subsystem-supervisor.js';
import type { LegacyStorageStatus } from '../../infrastructure/legacy-migration-sources.js';

export interface BootStatusRoutesOptions {
  /** Optional base snapshot from the startup supervisor, merged as-is. */
  readBootStatus?: () => BootStatusSnapshot | Record<string, unknown>;
  /** Read the legacy storage summary. Implementations must be read-only and cheap. */
  readLegacyStorage?: () => Promise<LegacyStorageStatus>;
  now?: () => number;
}

const EMPTY_LEGACY: LegacyStorageStatus = {
  activeEpoch: 1,
  detected: false,
  sources: [],
};

export async function readLegacyStorageSafely(
  readLegacyStorage: (() => Promise<LegacyStorageStatus>) | undefined,
): Promise<LegacyStorageStatus> {
  if (!readLegacyStorage) return EMPTY_LEGACY;
  try {
    return await readLegacyStorage();
  } catch {
    // A broken legacy probe must never take the liveness surface down.
    return EMPTY_LEGACY;
  }
}

export function registerBootStatusRoutes(app: FastifyInstance, options: BootStatusRoutesOptions = {}): void {
  const handler = async (_request: unknown, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const legacyStorage = await readLegacyStorageSafely(options.readLegacyStorage);
    const base = options.readBootStatus?.() ?? {};
    return {
      status: 'ok' as const,
      timestamp: (options.now ?? Date.now)(),
      ...base,
      legacyStorage,
    };
  };
  // Root alias for direct API access, /api/* alias for same-origin deployments.
  app.get('/boot/status', handler);
  app.get('/api/boot/status', handler);
}
