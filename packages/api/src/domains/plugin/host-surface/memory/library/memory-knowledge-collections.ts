import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  type KnowledgeCollectionPort,
  knowledgeApprovalCollectionsInputSchema,
  knowledgeApprovedDocumentInputSchema,
} from '@clowder-ai/plugin-memory-contract/library';
import { extractFrontmatter } from '../../../../memory/CatCafeScannerParsing.js';
import { CollectionIndexBuilder } from '../../../../memory/CollectionIndexBuilder.js';
import type { CollectionManifest } from '../../../../memory/collection-types.js';
import { isExternalCollection } from '../../../../memory/external-collections.js';
import type { IEvidenceStore } from '../../../../memory/interfaces.js';
import type { LibraryCatalog } from '../../../../memory/LibraryCatalog.js';
import { SqliteEvidenceStore } from '../../../../memory/SqliteEvidenceStore.js';
import { resolveCollectionScanner } from '../../../../memory/scanner-resolver.js';
import { currentPluginCallContext, type PluginCallContext } from '../../../carrier/plugin-call-context.js';

const PROJECT_ID = 'project:cat-cafe';

function existingPath(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function containedPath(root: string, path: string) {
  if (isAbsolute(path) || /[\\:\0]/u.test(path)) return null;
  if (path.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  const target = resolve(root, path);
  const scoped = relative(root, target);
  if (!scoped || scoped === '..' || scoped.startsWith(`..${sep}`) || isAbsolute(scoped)) return null;
  const physical = existingPath(target);
  return physical && relative(target, physical) === '' && lstatSync(physical, { throwIfNoEntry: false })?.isFile()
    ? physical
    : null;
}

function belongsToMarker(path: string, anchor: string, markerId: string, collectionId: string) {
  if (!path.endsWith('.md')) return false;
  const stem = basename(path, '.md');
  if (
    stem !== anchor &&
    (!stem.startsWith(`${anchor}-`) || !/^(?:[2-9]|[1-9]\d+)$/u.test(stem.slice(anchor.length + 1)))
  )
    return false;
  const header = extractFrontmatter(readFileSync(path, 'utf8'));
  return (
    header?.anchor === anchor &&
    header.materialized_from === markerId &&
    header.target_collection === collectionId &&
    typeof header.doc_kind === 'string' &&
    anchor === `${header.doc_kind}-${markerId}`
  );
}

function isPrivate(manifest: CollectionManifest) {
  return manifest.sensitivity === 'private' || manifest.sensitivity === 'restricted';
}

export function createMemoryKnowledgeCollectionsPort(options: {
  pluginInstanceId: string;
  ownerUserId: string;
  assertActivation(): void;
  catalog?: Pick<LibraryCatalog, 'get' | 'list'>;
  stores: ReadonlyMap<string, IEvidenceStore>;
  docsRoot: string;
  dataDir?: string;
}): KnowledgeCollectionPort {
  const { catalog, stores, ownerUserId } = options;
  const targets = new WeakMap<PluginCallContext, { root: string; store: SqliteEvidenceStore }>();

  function requireOwnerCollection(manifest: CollectionManifest | undefined, privateAccess: boolean) {
    if (manifest && isPrivate(manifest) && (!privateAccess || manifest.ownerUserId !== ownerUserId)) {
      throw new Error('memory_knowledge_collection_access_denied');
    }
  }

  function ownerCall() {
    options.assertActivation();
    const caller = currentPluginCallContext(options.pluginInstanceId);
    if (caller?.catId !== 'user' || caller.userId !== ownerUserId)
      throw new Error('memory_knowledge_owner_access_denied');
    const assertCurrent = async () => {
      await caller.assertCurrent();
      options.assertActivation();
    };
    return { caller, assertCurrent };
  }

  async function authorize(targetCollectionId?: string) {
    const { caller, assertCurrent } = ownerCall();
    const approval = caller.memoryKnowledgeApproval;
    if (!approval || approval.targetCollectionId !== targetCollectionId)
      throw new Error('memory_knowledge_approval_access_denied');
    await assertCurrent();
    return {
      caller,
      markerId: approval.markerId,
      privateAccess: caller.memoryPrivateOwnerAccess === true,
      assertCurrent,
    };
  }

  function registeredTarget(id: string, privateAccess: boolean) {
    const manifest = catalog?.get(id);
    if (manifest?.id !== id) return null;
    requireOwnerCollection(manifest, privateAccess);
    const root = isAbsolute(manifest.root) ? existingPath(manifest.root) : undefined;
    const defaultTarget = Boolean(root && root === existingPath(options.docsRoot));
    const store = stores.get(id);
    const project = id === PROJECT_ID || defaultTarget;
    const indexStore = !project && store instanceof SqliteEvidenceStore ? store : undefined;
    const hasStore = project ? store !== undefined : Boolean(root && indexStore);
    return { manifest, root, defaultTarget, indexStore, hasStore };
  }

  return {
    async visibleSourceCollectionIds() {
      const { caller, assertCurrent } = ownerCall();
      if (caller.memoryKnowledgeRead !== true) throw new Error('memory_knowledge_read_access_denied');
      await assertCurrent();
      return (catalog?.list() ?? []).flatMap((manifest) =>
        !isPrivate(manifest) || (caller.memoryPrivateOwnerAccess === true && manifest.ownerUserId === ownerUserId)
          ? [manifest.id]
          : [],
      );
    },
    async describeApprovalCollections(input) {
      const { sourceCollectionId, targetCollectionId } = knowledgeApprovalCollectionsInputSchema.parse(input);
      const { caller, privateAccess } = await authorize(targetCollectionId);
      const source = sourceCollectionId ? catalog?.get(sourceCollectionId) : undefined;
      requireOwnerCollection(source, privateAccess);
      const sourceSensitivity = source?.sensitivity;
      const target = targetCollectionId ? registeredTarget(targetCollectionId, privateAccess) : null;
      const base = { catalogAvailable: Boolean(catalog), ...(sourceSensitivity ? { sourceSensitivity } : {}) };
      if (!target) return base;
      const { manifest, root, defaultTarget, indexStore, hasStore } = target;
      if (root && indexStore && !targets.has(caller)) {
        targets.set(caller, { root, store: indexStore });
      }
      return {
        ...base,
        target: {
          id: manifest.id,
          sensitivity: manifest.sensitivity,
          status: manifest.status,
          root: root ?? manifest.root,
          hasStore,
          defaultTarget,
        },
      };
    },
    async indexApprovedDocument(input) {
      const { collectionId, relativePath, anchor } = knowledgeApprovedDocumentInputSchema.parse(input);
      const { caller, markerId, privateAccess, assertCurrent } = await authorize(collectionId);
      const admitted = targets.get(caller);
      const target = registeredTarget(collectionId, privateAccess);
      if (
        !admitted ||
        !target?.root ||
        target.root !== admitted.root ||
        target.indexStore !== admitted.store ||
        target.manifest.status === 'archived'
      )
        return { status: 'declined' };

      const file = containedPath(target.root, relativePath);
      if (!file || !belongsToMarker(file, anchor, markerId, collectionId)) return { status: 'declined' };

      const manifest = { ...target.manifest, root: target.root };
      const builder = new CollectionIndexBuilder(
        admitted.store,
        manifest,
        resolveCollectionScanner(manifest),
        undefined,
        { perDocumentSecretRejection: isExternalCollection(manifest, options.dataDir) },
      );
      const { indexedPaths } = await builder.incrementalUpdate([file]);
      await assertCurrent();
      return { status: indexedPaths.includes(file) ? 'indexed' : 'declined' };
    },
  };
}
