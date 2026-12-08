import { realpathSync } from 'node:fs';
import type { LibraryReadSourcePort } from '@clowder-ai/plugin-memory-contract/library';
import type { LibraryCatalog } from '../../../../memory/LibraryCatalog.js';
import { currentPluginCallContext } from '../../../carrier/plugin-call-context.js';

function canonicalPath(path: string | undefined) {
  if (!path || path === ':memory:') return undefined;
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** Mount only already configured, request-visible collections at their configured paths. */
export function createMemoryLibraryReadSource(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  ownerUserId: string;
  catalog: Pick<LibraryCatalog, 'list' | 'get'>;
  readDatabasePath(collectionId: string): string | undefined;
  docsRoot?: string;
}): LibraryReadSourcePort {
  const docsRoot = canonicalPath(options.docsRoot);

  return {
    async mounts(input) {
      options.assertActivation();
      const caller = currentPluginCallContext(options.pluginInstanceId);
      if (
        caller?.catId !== 'user' ||
        caller.memoryLibraryRead?.operation !== input.operation ||
        caller.memoryLibraryRead.collectionId !== input.collectionId
      )
        throw new Error('memory_library_read_access_denied');
      await caller.assertCurrent();
      options.assertActivation();
      const privateAccess = caller.userId === options.ownerUserId && caller.memoryPrivateOwnerAccess === true;
      const one = input.collectionId ? options.catalog.get(input.collectionId) : undefined;
      const manifests = input.collectionId ? (one ? [one] : []) : options.catalog.list();
      return manifests
        .filter(
          (manifest) =>
            manifest.sensitivity === 'public' ||
            manifest.sensitivity === 'internal' ||
            (privateAccess && manifest.ownerUserId === caller.userId),
        )
        .map((manifest) => ({
          manifest: { ...manifest },
          sqlitePath: canonicalPath(options.readDatabasePath(manifest.id)),
          defaultTarget: docsRoot !== undefined && docsRoot === canonicalPath(manifest.root),
        }));
    },
  };
}
