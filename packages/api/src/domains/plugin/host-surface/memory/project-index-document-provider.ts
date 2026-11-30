import {
  INDEX_DOCUMENTS_COMMIT,
  INDEX_DOCUMENTS_MAINTAIN,
  memoryIndexDocumentsCommitResult,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import { z } from 'zod';
import { pathToAuthority } from '../../../memory/f163-types.js';
import type { IndexDocumentWriter } from '../../../memory/IndexBuilder.js';
import { callMemoryOwner, MemoryProviderCallError, type MemoryPluginHost } from './memory-plugin-host.js';

export function createIndexDocumentProvider(provider: MemoryPluginHost, userId: string): IndexDocumentWriter {
  return {
    begin() {
      const signal = provider.indexWriteSignal();
      if (!signal) throw new MemoryProviderCallError('not_started');
      return signal;
    },
    async commit(documents, signal) {
      signal.throwIfAborted();
      const { committed } = await callMemoryOwner(
        provider,
        {
          operation: INDEX_DOCUMENTS_COMMIT,
          input: {
            documents: documents.map(({ item, passages }) => ({
              item: { ...item, authority: item.authority ?? pathToAuthority(item.sourcePath ?? '') },
              passages,
            })),
          },
        },
        memoryIndexDocumentsCommitResult,
        userId,
        { signal },
      );
      return committed;
    },
    async maintain(input, signal) {
      signal.throwIfAborted();
      await callMemoryOwner(provider, { operation: INDEX_DOCUMENTS_MAINTAIN, input }, z.null(), userId, { signal });
    },
  };
}
