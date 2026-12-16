/**
 * Liveness routes shared by the API entrypoint and the packaged-layout smoke suite.
 *
 * Kept in its own module so a test can register the real handler instead of a copy:
 * the packaged layout's failure mode is "route registration crashes before /api/health
 * is reachable", and a hand-written stand-in would never reproduce it.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { RuntimeDeploymentProcessContext } from '../../domains/runtime-deployment/RuntimeDeploymentBootstrap.js';
import { runtimeDeploymentSubjectRef } from '../../domains/runtime-deployment/RuntimeDeploymentObservationProvider.js';
import type { BootMode } from '../../infrastructure/boot/subsystem-supervisor.js';

export interface CallbackAuthCapability {
  backend: 'initializing' | 'redis' | 'memory';
  durability: 'initializing' | 'durable' | 'degraded_memory';
}

export interface HealthRoutesOptions {
  /** Set when the desktop launches the API; echoed only to the startup probe. */
  desktopStartupId?: string;
  readDeploymentRevision?: () => string | null | undefined;
  readRuntimeDeploymentContext?: () => RuntimeDeploymentProcessContext | undefined;
  readCallbackAuthCapability?: () => CallbackAuthCapability;
  /** Boot bulkhead summary: safe mode and the number of degraded subsystems. */
  readBootSummary?: () => { mode: BootMode; degradedCount: number };
}

export function registerHealthRoutes(app: FastifyInstance, options: HealthRoutesOptions = {}): void {
  const healthHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    if (options.desktopStartupId && request.headers['x-clowder-desktop-probe'] === '1') {
      reply.header('x-clowder-desktop-startup-id', options.desktopStartupId);
    }
    const runtimeDeploymentContext = options.readRuntimeDeploymentContext?.();
    const bootSummary = options.readBootSummary?.() ?? { mode: 'normal' as const, degradedCount: 0 };
    return {
      status: 'ok' as const,
      timestamp: Date.now(),
      bootMode: bootSummary.mode,
      degradedCount: bootSummary.degradedCount,
      deploymentRevision: options.readDeploymentRevision?.(),
      ...(runtimeDeploymentContext
        ? {
            deploymentSubjectRef: runtimeDeploymentSubjectRef(
              runtimeDeploymentContext.installationId,
              runtimeDeploymentContext.deploymentId,
            ),
            deploymentBootId: runtimeDeploymentContext.bootId,
            deploymentBootSequence: runtimeDeploymentContext.bootSequence,
          }
        : {}),
      callbackAuth: options.readCallbackAuthCapability?.() ?? {
        backend: 'initializing' as const,
        durability: 'initializing' as const,
      },
    };
  };
  // Keep root paths for direct API access and expose /api/* aliases for
  // same-origin reverse-proxy deployments.
  app.get('/health', healthHandler);
  app.get('/api/health', healthHandler);
}
