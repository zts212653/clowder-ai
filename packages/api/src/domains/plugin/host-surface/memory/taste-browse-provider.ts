import { type TasteSearchInput, tasteBrowseOutputSchemas } from '@clowder-ai/plugin-memory-contract/taste';
import { readTasteMemoryById, visibleTasteMemories } from '../../../../routes/taste-browse-reader.js';
import type { TasteMemoryLifecycleStore } from '../../../memory/taste/TasteMemoryLifecycleStore.js';
import type { TasteRepository } from '../../../taste/services/TasteRepository.js';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

export function createTasteBrowseProvider(
  provider: MemoryPluginHost,
  legacy?: { repository: TasteRepository; lifecycle: TasteMemoryLifecycleStore },
) {
  return {
    search: (input: TasteSearchInput, owner: string, privateOwnerAccess: boolean, signal?: AbortSignal) =>
      callMemoryOwner(provider, { operation: 'taste.search', input }, tasteBrowseOutputSchemas['taste.search'], owner, {
        privateOwnerAccess,
        signal,
      }),
    publicationStatus: (owner: string) =>
      callMemoryOwner(
        provider,
        { operation: 'taste.publication_status', input: {} },
        tasteBrowseOutputSchemas['taste.publication_status'],
        owner,
      ),
    list: (owner: string, privateOwnerAccess: boolean) =>
      legacy && provider.canUseHostMemory()
        ? provider.runHostMemory(async () =>
            tasteBrowseOutputSchemas['taste.list'].parse(
              await visibleTasteMemories(legacy.repository, owner, privateOwnerAccess, legacy.lifecycle),
            ),
          )
        : callMemoryOwner(
            provider,
            { operation: 'taste.list', input: {} },
            tasteBrowseOutputSchemas['taste.list'],
            owner,
            {
              privateOwnerAccess,
            },
          ),
    get: (owner: string, memoryId: string, privateOwnerAccess: boolean) =>
      legacy && provider.canUseHostMemory()
        ? provider.runHostMemory(async () =>
            tasteBrowseOutputSchemas['taste.get'].parse(
              await readTasteMemoryById(legacy.repository, owner, privateOwnerAccess, memoryId, legacy.lifecycle),
            ),
          )
        : callMemoryOwner(
            provider,
            { operation: 'taste.get', input: { memoryId } },
            tasteBrowseOutputSchemas['taste.get'],
            owner,
            { privateOwnerAccess },
          ),
    actionSource: (owner: string, memoryId: string, privateOwnerAccess: boolean) =>
      legacy && provider.canUseHostMemory()
        ? provider.runHostMemory(
            async () =>
              (await readTasteMemoryById(legacy.repository, owner, privateOwnerAccess, memoryId, legacy.lifecycle))
                ?.sourcePath ?? null,
          )
        : callMemoryOwner(
            provider,
            { operation: 'taste.action_source', input: { memoryId } },
            tasteBrowseOutputSchemas['taste.action_source'],
            owner,
            { privateOwnerAccess },
          ),
  };
}
