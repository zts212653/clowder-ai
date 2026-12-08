import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type {
  MemoryPageDocumentSourcePort,
  PageDocumentCandidate,
  PageDocumentSource,
} from '@clowder-ai/plugin-memory-contract/library';
import { matchGlob } from '../../../../memory/CatCafeScanner.js';
import type { CollectionManifest, EvidenceItem, IEvidenceStore } from '../../../../memory/interfaces.js';
import { legacyStoreMeta } from '../../../../memory/knowledge-document-source.js';
import type { LibraryCatalog } from '../../../../memory/LibraryCatalog.js';
import { readWorkspaceFilePreview } from '../../../../workspace/workspace-file-read.js';
import { resolveWorkspaceFilesystemPath } from '../../../../workspace/workspace-security.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';

const isMemoryIndexPath = (path: string) =>
  /(?:^|\/)(?:private\/taste|taste\/vignettes)(?:\/|$)/.test(path.replaceAll('\\', '/'));

const documentCandidate = ({ anchor, kind, sourcePath, sourceHash }: EvidenceItem): PageDocumentCandidate => ({
  anchor,
  kind,
  sourcePath,
  sourceHash,
});

type PageDocumentGrant = NonNullable<PluginCallContext['memoryPageDocuments']>;

export function createMemoryPageDocumentSource(options: {
  pluginInstanceId: string;
  assertActivation(): void;
  ownerUserId: string;
  catalog: Pick<LibraryCatalog, 'list'>;
  stores: ReadonlyMap<string, IEvidenceStore>;
}): MemoryPageDocumentSourcePort {
  const { catalog, stores } = options;

  async function assertCurrent(caller: PluginCallContext, grant: PageDocumentGrant) {
    options.assertActivation();
    await caller.assertCurrent();
    options.assertActivation();
    if (grant.kind === 'search') {
      grant.signal?.throwIfAborted();
      if (grant.deadlineAt !== undefined && Date.now() >= grant.deadlineAt)
        throw new DOMException('Search deadline exceeded', 'TimeoutError');
    }
  }

  async function acquire() {
    const caller = currentPluginCallContext(options.pluginInstanceId);
    const grant = caller?.memoryPageDocuments;
    if (!caller || caller.catId !== 'user' || caller.userId !== options.ownerUserId || !grant)
      throw new Error('memory_page_document_access_denied');
    await assertCurrent(caller, grant);
    return { caller, grant, privateUserId: caller.memoryPrivateOwnerAccess === true ? caller.userId : null };
  }

  function visible(manifest: CollectionManifest, privateUserId: string | null) {
    return (
      manifest.status !== 'archived' &&
      manifest.status !== 'blocked' &&
      (manifest.sensitivity === 'public' ||
        manifest.sensitivity === 'internal' ||
        (privateUserId !== null && manifest.ownerUserId === privateUserId))
    );
  }

  async function revision(manifest: CollectionManifest, manifests: CollectionManifest[]) {
    const canonicalRoot = await realpath(manifest.root).catch(() => null);
    return createHash('sha256')
      .update(
        JSON.stringify([
          manifest.id,
          manifest.root,
          canonicalRoot,
          manifest.sensitivity,
          manifest.ownerUserId,
          manifest.status,
          manifest.exclude,
          manifests.map(({ id, root }) => [id, root]),
        ]),
      )
      .digest('hex');
  }

  function readCollection(collectionId: string, privateUserId: string | null) {
    const manifests = catalog.list();
    const manifest = manifests.find((entry) => entry.id === collectionId && visible(entry, privateUserId));
    const store = manifest && stores.get(manifest.id);
    return manifest && store ? { manifest, manifests, store } : null;
  }

  async function isCurrent(
    collectionId: string,
    privateUserId: string | null,
    store: IEvidenceStore,
    scopeRevision: string,
  ) {
    const current = readCollection(collectionId, privateUserId);
    return current?.store === store && (await revision(current.manifest, current.manifests)) === scopeRevision;
  }

  return {
    async listPageDocumentCollections() {
      const { caller, grant, privateUserId } = await acquire();
      if (grant.kind !== 'search') throw new Error('memory_page_document_access_denied');
      const manifests = catalog.list();
      const collections = await Promise.all(
        manifests
          .filter((manifest) => visible(manifest, privateUserId))
          .map(async (manifest) => {
            const store = stores.get(manifest.id);
            return {
              id: manifest.id,
              sensitivity: manifest.sensitivity,
              scopeRevision: await revision(manifest, manifests),
              available: !!store,
              projectSearch: manifest.id === 'project:cat-cafe' ? ('plugin' as const) : ('native' as const),
              initialDocumentIndexPending: store?.initialDocumentIndexPending,
            };
          }),
      );
      await assertCurrent(caller, grant);
      return collections;
    },

    async searchPageDocumentCollection({ collectionId, query, depth, limit, offset }) {
      const { caller, grant, privateUserId } = await acquire();
      if (
        grant.kind !== 'search' ||
        grant.query !== query ||
        grant.depth !== depth ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > grant.limit + 1 ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset >= 1000
      )
        throw new Error('memory_page_document_access_denied');
      const collection = readCollection(collectionId, privateUserId);
      if (!collection) throw new Error('memory_page_document_unavailable');
      const { manifest, manifests, store } = collection;

      const scopeRevision = await revision(manifest, manifests);
      const window = offset + limit;
      const search = {
        scope: 'docs',
        mode: 'hybrid',
        depth,
        limit: window,
        signal: grant.signal,
        deadlineAt: grant.deadlineAt,
      } as const;
      const result = store.searchWithMeta
        ? await store.searchWithMeta(query, search)
        : { items: await store.search(query, search), meta: legacyStoreMeta(search) };
      if (!(await isCurrent(collectionId, privateUserId, store, scopeRevision)))
        throw new Error('memory_page_document_unavailable');
      await assertCurrent(caller, grant);

      return {
        candidates: result.items.slice(offset, window).map(documentCandidate),
        ...(result.items.length >= window ? { nextCursor: String(window) } : {}),
        degraded: result.meta.degraded ?? false,
      };
    },

    async readPageDocument({ collectionId, anchor, preview }): Promise<PageDocumentSource | null> {
      const { caller, grant, privateUserId } = await acquire();
      if (
        grant.kind === 'detail'
          ? grant.collectionId !== collectionId || grant.anchor !== anchor || preview !== 'detail'
          : preview !== (grant.depth === 'raw' ? 'snippet' : 'none')
      )
        throw new Error('memory_page_document_access_denied');
      const collection = readCollection(collectionId, privateUserId);
      if (!collection) return null;
      const { manifest, manifests, store } = collection;

      const scopeRevision = await revision(manifest, manifests);
      const item = await store.getByAnchor(anchor);
      if (!item || item.anchor !== anchor) return null;
      const { source, path } = await resolvePageDocumentPath(manifest, item, manifests);
      const filePreview =
        path && preview !== 'none'
          ? await readWorkspaceFilePreview(path, { maxBytes: preview === 'detail' ? 131_072 : 32_768 })
          : undefined;

      if (!(await isCurrent(collectionId, privateUserId, store, scopeRevision))) return null;
      await assertCurrent(caller, grant);

      const { title, summary, updatedAt, authority } = item;
      return {
        scopeRevision,
        document: {
          ...documentCandidate(item),
          ...(source === 'blocked' || source === 'taste' ? { title: '' } : { title, summary, updatedAt, authority }),
        },
        source,
        ...(filePreview ? { preview: filePreview } : {}),
      };
    },
  };
}

async function resolvePageDocumentPath(
  manifest: CollectionManifest,
  item: EvidenceItem,
  manifests: CollectionManifest[],
): Promise<{ source: PageDocumentSource['source']; path?: string }> {
  if (item.sourcePath && (await isMemoryIndexSourcePath(manifest, item.sourcePath))) return { source: 'taste' };
  try {
    const path = await memoryDocumentPath(manifest, item, manifests);
    return path ? { source: 'readable', path } : { source: 'unavailable' };
  } catch (error) {
    return { source: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'blocked' };
  }
}

const contained = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
};
/** A source path can be an alias/symlink into a Taste namespace; resolve the real path before judging it. */
export async function isMemoryIndexSourcePath(manifest: CollectionManifest, sourcePath: string) {
  if (isMemoryIndexPath(sourcePath)) return true;
  try {
    const root = await realpath(manifest.root);
    const path = await realpath(await resolveWorkspaceFilesystemPath(root, sourcePath));
    return isMemoryIndexPath(relative(root, path));
  } catch {
    return false;
  }
}
/** Reuse the workspace traversal/symlink/secret guard; nested libraries keep their own authority. */
export async function memoryDocumentPath(
  manifest: CollectionManifest,
  item: EvidenceItem,
  manifests: CollectionManifest[],
) {
  if (
    !item.sourcePath ||
    (await isMemoryIndexSourcePath(manifest, item.sourcePath)) ||
    /^(thread|session)$/.test(item.kind)
  )
    return null;
  const sourcePath = item.sourcePath;
  // Catalog ownership applies to stale index metadata too, even after a source disappears.
  assertDeclaredSourceBoundary(manifest, sourcePath, manifests);
  const root = await realpath(manifest.root);
  const path = await realpath(await resolveWorkspaceFilesystemPath(root, item.sourcePath));
  if (isMemoryIndexPath(relative(root, path))) throw new Error('Source belongs to the Taste reader');
  if (manifest.exclude?.some((pattern) => matchGlob(pattern, sourcePath) || matchGlob(pattern, relative(root, path))))
    throw new Error('Excluded source');
  for (const child of manifests) {
    if (child.id === manifest.id) continue;
    let childRoot: string;
    try {
      childRoot = await realpath(child.root);
    } catch {
      continue;
    }
    if (childRoot !== root && contained(root, childRoot) && contained(childRoot, path))
      throw new Error('Source belongs to another collection');
  }
  if (!(await stat(path)).isFile() || !/\.(?:md|mdx|txt|rst|adoc)$/i.test(path)) return null;
  return path;
}

function assertDeclaredSourceBoundary(
  manifest: CollectionManifest,
  sourcePath: string,
  manifests: CollectionManifest[],
) {
  const root = resolve(manifest.root);
  const path = resolve(root, sourcePath);
  if (!contained(root, path)) throw new Error('Source outside collection');
  if (manifest.exclude?.some((pattern) => matchGlob(pattern, sourcePath) || matchGlob(pattern, relative(root, path))))
    throw new Error('Excluded source');
  for (const child of manifests) {
    const childRoot = resolve(child.root);
    if (child.id !== manifest.id && childRoot !== root && contained(root, childRoot) && contained(childRoot, path))
      throw new Error('Source belongs to another collection');
  }
}
