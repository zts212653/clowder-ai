import { type TasteSearchInput, tasteBrowseOutputSchemas } from '@clowder-ai/plugin-memory-contract/taste';
import { callMemoryOwner, type MemoryPluginHost } from './memory-plugin-host.js';

export function createTasteBrowseProvider(provider: Pick<MemoryPluginHost, 'attempt'>) {
  return {
    search: (
      owner: string,
      privateOwnerAccess: boolean,
      input: TasteSearchInput,
      scope: { signal?: AbortSignal; assertCurrent?: () => void | Promise<void> },
    ) =>
      callMemoryOwner(provider, { operation: 'taste.search', input }, tasteBrowseOutputSchemas['taste.search'], owner, {
        ...scope,
        privateOwnerAccess,
        ownerAuthProvenance: privateOwnerAccess ? 'strict' : 'compatibility_fallback',
      }),
  };
}
