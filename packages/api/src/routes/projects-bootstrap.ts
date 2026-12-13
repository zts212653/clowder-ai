import type { FastifyPluginAsync } from 'fastify';
import { MemoryProviderCallError } from '../domains/plugin/host-surface/memory/memory-plugin-host.js';
import type {
  ProjectBootstrapStarter,
  ProjectIndexProvider,
} from '../domains/plugin/host-surface/memory/project-index-provider.js';
import { resolvePersistentProjectPath } from '../utils/persistent-project-path.js';
import { resolveDirectLocalAuthorizationUserId, resolveHeaderUserId } from '../utils/request-identity.js';
import { addLocalOwnerGate } from './local-owner-gate.js';

interface SocketManagerLike {
  emitToUser(userId: string, event: string, data: unknown): void;
}

export interface BootstrapRoutesOptions {
  stateManager: ProjectIndexProvider;
  bootstrapService: { bootstrap: ProjectBootstrapStarter };
  isMemoryReady?: () => boolean;
  waitForMemory?: () => Promise<void>;
  socketManager: SocketManagerLike;
  getFingerprint?: (projectPath: string) => string | Promise<string>;
}

export const projectsBootstrapRoutes: FastifyPluginAsync<BootstrapRoutesOptions> = async (app, opts) => {
  addLocalOwnerGate(app, 'Identity required');
  const { stateManager, bootstrapService, socketManager } = opts;

  app.get<{ Querystring: { projectPath?: string; fingerprint?: string } }>(
    '/api/projects/index-state',
    async (request, reply) => {
      const userId = resolveHeaderUserId(request);
      if (!userId) {
        reply.status(401);
        return { error: 'Identity required' };
      }

      const projectPath = request.query.projectPath;
      if (!projectPath) {
        reply.status(400);
        return { error: 'projectPath query parameter is required' };
      }

      const validated = await resolvePersistentProjectPath(projectPath);
      if (!validated) {
        reply.status(403);
        return { error: 'Project path not allowed' };
      }

      const fingerprint = request.query.fingerprint ?? (await opts.getFingerprint?.(validated));
      await opts.waitForMemory?.();
      try {
        request.assertSessionCurrent?.();
      } catch {
        return reply.code(401).send({ error: 'Identity required', code: 'AUTHENTICATION_REQUIRED' });
      }
      try {
        return await stateManager.getState(validated, fingerprint, userId);
      } catch (error) {
        if (!(error instanceof MemoryProviderCallError)) throw error;
        return reply.code(503).send({ error: 'memory_unavailable' });
      }
    },
  );

  app.post<{ Body: { projectPath?: string } }>('/api/projects/bootstrap', async (request, reply) => {
    const userId = resolveDirectLocalAuthorizationUserId(request, { requireOwnerSession: true });
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const projectPath = (request.body as { projectPath?: string } | null)?.projectPath;
    if (!projectPath) {
      reply.status(400);
      return { error: 'projectPath is required' };
    }

    const validated = await resolvePersistentProjectPath(projectPath);
    if (!validated) {
      reply.status(403);
      return { error: 'Project path not allowed' };
    }
    if (opts.isMemoryReady?.() === false) return reply.code(503).send({ error: 'memory_unavailable' });

    // Fire-and-forget: respond immediately, bootstrap runs async
    bootstrapService
      .bootstrap(validated, {
        ownerUserId: userId,
        onProgress: (p) => {
          socketManager.emitToUser(userId, 'index:progress', { projectPath: validated, ...p });
        },
      })
      .then((result) => {
        if (result.status === 'ready') {
          socketManager.emitToUser(userId, 'index:complete', {
            projectPath: validated,
            summary: result.summary,
            durationMs: result.durationMs,
          });
        } else if (result.status === 'failed') {
          socketManager.emitToUser(userId, 'index:failed', {
            projectPath: validated,
            error: result.error,
          });
        }
      })
      .catch((err) => {
        app.log.warn({ err, projectPath: validated }, 'Memory bootstrap failed (non-blocking)');
        if (err instanceof MemoryProviderCallError) {
          socketManager.emitToUser(userId, 'index:failed', { projectPath: validated, error: 'memory_unavailable' });
        }
      });

    reply.status(202);
    return { started: true, projectPath: validated };
  });

  app.post<{ Body: { projectPath?: string } }>('/api/projects/bootstrap/snooze', async (request, reply) => {
    const userId = resolveHeaderUserId(request);
    if (!userId) {
      reply.status(401);
      return { error: 'Identity required' };
    }

    const projectPath = (request.body as { projectPath?: string } | null)?.projectPath;
    if (!projectPath) {
      reply.status(400);
      return { error: 'projectPath is required' };
    }

    const validated = await resolvePersistentProjectPath(projectPath);
    if (!validated) {
      reply.status(403);
      return { error: 'Project path not allowed' };
    }

    try {
      return { snoozedUntil: await stateManager.snoozeForOwner(validated, userId) };
    } catch (error) {
      if (!(error instanceof MemoryProviderCallError)) throw error;
      return reply.code(503).send({ error: 'memory_unavailable' });
    }
  });
};
