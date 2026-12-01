import { memoryProjectIndexResponses } from '@clowder-ai/plugin-memory-contract/maintenance';
import type { ProjectIndexStatePort } from '../../../memory/IndexStateManager.js';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

export function createProjectIndexProvider(
  provider: MemoryPluginHost,
  legacy?: ProjectIndexStatePort,
): ProjectIndexStatePort {
  const plugin: ProjectIndexStatePort = {
    getState: (projectPath, fingerprint, owner) =>
      callMemoryOwner(
        provider,
        { operation: 'index.project.read', input: { projectPath, fingerprint } },
        memoryProjectIndexResponses['index.project.read'],
        owner,
      ),
    claim: (projectPath, fingerprint, owner) =>
      callMemoryOwner(
        provider,
        { operation: 'index.project.claim', input: { projectPath, fingerprint } },
        memoryProjectIndexResponses['index.project.claim'],
        owner,
      ),
    async markReady(projectPath, docsIndexed, summaryJson, owner) {
      await callMemoryOwner(
        provider,
        { operation: 'index.project.settle', input: { projectPath, status: 'ready', docsIndexed, summaryJson } },
        memoryProjectIndexResponses['index.project.settle'],
        owner,
      );
    },
    async markFailed(projectPath, error, owner) {
      await callMemoryOwner(
        provider,
        { operation: 'index.project.settle', input: { projectPath, status: 'failed', error } },
        memoryProjectIndexResponses['index.project.settle'],
        owner,
      );
    },
    snoozeForOwner: (projectPath, owner) =>
      callMemoryOwner(
        provider,
        { operation: 'index.project.snooze', input: { projectPath } },
        memoryProjectIndexResponses['index.project.snooze'],
        owner,
      ),
  };
  if (!legacy) return plugin;
  const run = <T>(local: () => T | Promise<T>, remote: () => T | Promise<T>) =>
    provider.canUseHostMemory() ? provider.runHostMemory(local) : remote();
  return {
    getState: (...args) =>
      run(
        () => legacy.getState(...args),
        () => plugin.getState(...args),
      ),
    claim: (...args) =>
      run(
        () => legacy.claim(...args),
        () => plugin.claim(...args),
      ),
    markReady: (...args) =>
      run(
        () => legacy.markReady(...args),
        () => plugin.markReady(...args),
      ),
    markFailed: (...args) =>
      run(
        () => legacy.markFailed(...args),
        () => plugin.markFailed(...args),
      ),
    snoozeForOwner: (...args) =>
      run(
        () => legacy.snoozeForOwner(...args),
        () => plugin.snoozeForOwner(...args),
      ),
  };
}
