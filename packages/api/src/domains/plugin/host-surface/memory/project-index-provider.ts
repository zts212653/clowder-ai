import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  memoryProjectIndexResponses,
  type ProjectBootstrapProgress,
  type ProjectBootstrapResult,
  projectBootstrapProgressResultSchema,
  projectBootstrapResultSchema,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import { callMemoryOwner, type MemoryPluginHost, MemoryProviderCallError } from './memory-plugin-host.js';

export type ProjectBootstrapStarter = (
  projectPath: string,
  options: { ownerUserId: string; onProgress?: (progress: ProjectBootstrapProgress) => void },
) => Promise<ProjectBootstrapResult>;

export function createProjectBootstrapProvider(provider: Pick<MemoryPluginHost, 'attempt'>): {
  bootstrap: ProjectBootstrapStarter;
} {
  return {
    async bootstrap(projectPath, { ownerUserId, onProgress }) {
      const runId = randomUUID();
      const scope = { ownerAuthProvenance: 'strict' } as const;
      let settled = false;
      const completion = callMemoryOwner(
        provider,
        { operation: 'index.project.bootstrap', input: { projectPath, runId } },
        projectBootstrapResultSchema,
        ownerUserId,
        scope,
      ).finally(() => {
        settled = true;
      });
      if (!onProgress) return completion;

      let emitted = 0;
      const publish = (progress: ProjectBootstrapProgress[]) => {
        progress.slice(emitted).forEach((event) => {
          onProgress(event);
        });
        emitted = Math.max(emitted, progress.length);
      };
      const forwardProgress = async () => {
        while (!settled) {
          await delay(100);
          if (settled) return;
          const progress = await callMemoryOwner(
            provider,
            { operation: 'index.project.bootstrap.progress', input: { runId } },
            projectBootstrapProgressResultSchema,
            ownerUserId,
            { ...scope, signal: AbortSignal.timeout(5_000) },
          ).catch((error: unknown) => {
            if (!(error instanceof MemoryProviderCallError)) throw error;
            return [];
          });
          if (!settled) publish(progress);
        }
      };
      const [result] = await Promise.all([completion, forwardProgress()]);
      publish(result.progress);
      return result;
    },
  };
}

export function createProjectIndexProvider(provider: Pick<MemoryPluginHost, 'attempt'>) {
  return {
    getState: (projectPath: string, fingerprint: string | undefined, owner: string) =>
      callMemoryOwner(
        provider,
        { operation: 'index.project.read', input: { projectPath, fingerprint } },
        memoryProjectIndexResponses['index.project.read'],
        owner,
      ),
    snoozeForOwner: (projectPath: string, owner: string) =>
      callMemoryOwner(
        provider,
        { operation: 'index.project.snooze', input: { projectPath } },
        memoryProjectIndexResponses['index.project.snooze'],
        owner,
      ),
  };
}

export type ProjectIndexProvider = ReturnType<typeof createProjectIndexProvider>;
