import { INDEX_PROJECT_DOCUMENTS, memoryProjectDocumentsResult } from '@clowder-ai/plugin-memory-contract/maintenance';
import type { ProjectIndexPort } from '../../../memory/HostedProjectIndex.js';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

export function createProjectIndexLifecycleProvider(provider: MemoryPluginHost, owner: string): ProjectIndexPort {
  return (input) =>
    callMemoryOwner(provider, { operation: INDEX_PROJECT_DOCUMENTS, input }, memoryProjectDocumentsResult, owner);
}
