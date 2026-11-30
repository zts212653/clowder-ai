import {
  INDEX_PROJECT_DOCUMENTS,
  INDEX_THREADS_WRITE,
  memoryProjectDocumentsResult,
  memoryThreadIndexWriteResult,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import type { ProjectIndexPort } from '../../../memory/HostedProjectIndex.js';
import type { ThreadIndexWriter } from '../../../memory/MemoryIndexMaintenance.js';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

export function createProjectIndexLifecycleProvider(provider: MemoryPluginHost, owner: string): ProjectIndexPort {
  return (input) =>
    callMemoryOwner(provider, { operation: INDEX_PROJECT_DOCUMENTS, input }, memoryProjectDocumentsResult, owner);
}

export function createThreadIndexWriter(provider: MemoryPluginHost, owner: string): ThreadIndexWriter {
  return (input, signal) =>
    callMemoryOwner(provider, { operation: INDEX_THREADS_WRITE, input }, memoryThreadIndexWriteResult, owner, {
      signal,
    });
}
