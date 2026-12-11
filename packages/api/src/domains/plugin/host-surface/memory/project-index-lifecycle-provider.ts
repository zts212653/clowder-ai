import {
  INDEX_PROJECT_DOCUMENTS,
  INDEX_THREADS_RECALL,
  type MemoryIndexThreadRecall,
  type MemoryProjectDocuments,
  memoryProjectDocumentsResult,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import { z } from 'zod';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

export function createProjectIndexLifecycleProvider(provider: MemoryPluginHost, owner: string) {
  return (input: MemoryProjectDocuments['input']) =>
    callMemoryOwner(provider, { operation: INDEX_PROJECT_DOCUMENTS, input }, memoryProjectDocumentsResult, owner, {
      ownerAuthProvenance: 'strict',
    });
}

export function createThreadRecallWriter(provider: MemoryPluginHost, owner: string) {
  return (input: MemoryIndexThreadRecall['input']) =>
    callMemoryOwner(provider, { operation: INDEX_THREADS_RECALL, input }, z.boolean(), owner, {
      threadId: input.threadId,
    });
}
