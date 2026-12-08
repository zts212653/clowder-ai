import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LibraryCatalog } from '../../../dist/domains/memory/LibraryCatalog.js';
import { SqliteEvidenceStore } from '../../../dist/domains/memory/SqliteEvidenceStore.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryKnowledgeCollectionsPort } from '../../../dist/domains/plugin/host-surface/memory/library/memory-knowledge-collections.js';

const pluginInstanceId = 'knowledge-collection-fixture';
const ownerUserId = 'knowledge-owner';
const collectionId = 'domain:warehouse';
const markerId = 'approved-lesson';
const anchor = `lesson-${markerId}`;

function invoke(work, changes = {}) {
  return withPluginCallContext(
    pluginInstanceId,
    {
      userId: ownerUserId,
      catId: 'user',
      threadId: 'default',
      invocationId: 'knowledge-approval',
      memoryPrivateOwnerAccess: true,
      memoryKnowledgeApproval: { markerId, targetCollectionId: collectionId },
      assertCurrent: async () => {},
      ...changes,
    },
    work,
  );
}

function manifest(id, root, fields = {}) {
  return {
    id,
    root,
    kind: id.split(':')[0],
    name: id,
    displayName: id,
    sensitivity: 'internal',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
    scannerLevel: 1,
    status: 'active',
    indexPolicy: { autoRebuild: false },
    reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: true },
    ...fields,
  };
}

function materialized(marker = markerId, body = '# Local safe content') {
  return [
    '---',
    `anchor: lesson-${marker}`,
    'doc_kind: lesson',
    `materialized_from: ${marker}`,
    `target_collection: ${collectionId}`,
    '---',
    '',
    body,
  ].join('\n');
}

async function fixture(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'knowledge-collection-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = join(temporary, 'warehouse');
  const docsRoot = join(temporary, 'docs');
  const outside = join(temporary, 'outside');
  await Promise.all([mkdir(join(root, 'lessons'), { recursive: true }), mkdir(docsRoot), mkdir(outside)]);
  const catalog = new LibraryCatalog();
  catalog.register(manifest(collectionId, root));
  catalog.register(manifest('project:default', docsRoot));
  catalog.register(manifest('domain:owned', outside, { sensitivity: 'private', ownerUserId }));
  catalog.register(manifest('domain:foreign', outside, { sensitivity: 'restricted', ownerUserId: 'other-owner' }));
  const store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
  t.after(() => store.close());
  const stores = new Map([
    [collectionId, store],
    ['project:default', store],
  ]);
  const port = createMemoryKnowledgeCollectionsPort({
    pluginInstanceId,
    ownerUserId,
    catalog,
    stores,
    docsRoot,
    assertActivation() {},
  });
  return { root, docsRoot, outside, catalog, store, port };
}

test('Knowledge collection metadata separates Owner feed and exact approval access', async (t) => {
  const f = await fixture(t);
  const { port } = f;
  await assert.rejects(port.visibleSourceCollectionIds(), /access_denied/);
  await assert.rejects(
    invoke(() => port.visibleSourceCollectionIds()),
    /knowledge_read_access_denied/,
  );
  await invoke(
    async () => {
      const approved = await port.describeApprovalCollections({ targetCollectionId: collectionId });
      assert.equal(approved.target.id, collectionId);
      assert.equal(approved.target.hasStore, true);
      await assert.rejects(
        port.describeApprovalCollections({ targetCollectionId: collectionId, sourceCollectionId: 'domain:owned' }),
        /collection_access_denied/,
      );
    },
    { memoryPrivateOwnerAccess: false },
  );
  await assert.rejects(
    invoke(() => port.describeApprovalCollections({ targetCollectionId: 'domain:owned' }), {
      memoryPrivateOwnerAccess: false,
      memoryKnowledgeApproval: { markerId, targetCollectionId: 'domain:owned' },
    }),
    /collection_access_denied/,
  );

  await invoke(
    async () => {
      assert.deepEqual(await port.visibleSourceCollectionIds(), [collectionId, 'project:default']);
    },
    { memoryKnowledgeApproval: undefined, memoryKnowledgeRead: true, memoryPrivateOwnerAccess: false },
  );
  await invoke(
    async () => {
      assert.deepEqual(await port.visibleSourceCollectionIds(), [collectionId, 'project:default', 'domain:owned']);
    },
    { memoryKnowledgeApproval: undefined, memoryKnowledgeRead: true },
  );

  await invoke(async () => {
    await assert.rejects(
      port.describeApprovalCollections({ targetCollectionId: 'project:default' }),
      /approval_access_denied/,
    );
    await assert.rejects(
      port.describeApprovalCollections({
        targetCollectionId: collectionId,
        sourceCollectionId: 'domain:foreign',
      }),
      /collection_access_denied/,
    );
    assert.deepEqual(
      await port.describeApprovalCollections({
        targetCollectionId: collectionId,
        sourceCollectionId: 'domain:owned',
      }),
      {
        catalogAvailable: true,
        sourceSensitivity: 'private',
        target: {
          id: collectionId,
          root: realpathSync(f.root),
          sensitivity: 'internal',
          status: 'active',
          hasStore: true,
          defaultTarget: false,
        },
      },
    );
  });
  await invoke(
    async () => {
      const result = await port.describeApprovalCollections({ targetCollectionId: 'project:default' });
      assert.equal(result.target.defaultTarget, true);
      assert.equal(result.target.hasStore, true);
    },
    { memoryKnowledgeApproval: { markerId, targetCollectionId: 'project:default' } },
  );
});

test('Knowledge indexing reuses the registered scanner and never scans an escaped or rebound target', async (t) => {
  const { root, outside, catalog, store, port } = await fixture(t);
  const request = { collectionId, anchor, relativePath: `lessons/${anchor}-2.md` };
  await writeFile(join(root, request.relativePath), materialized(), 'utf8');
  await writeFile(join(outside, `${anchor}.md`), materialized(), 'utf8');
  await symlink(outside, join(root, 'outside-link'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(join(root, 'lessons', `${anchor}.md`), materialized('unrelated'), 'utf8');

  await invoke(async () => {
    assert.deepEqual(await port.indexApprovedDocument(request), { status: 'declined' });
    await port.describeApprovalCollections({ targetCollectionId: collectionId });
    for (const relativePath of [`../outside/${anchor}.md`, `outside-link/${anchor}.md`, `lessons/${anchor}.md`]) {
      assert.deepEqual(await port.indexApprovedDocument({ ...request, relativePath }), { status: 'declined' });
    }
    assert.equal(await store.getByAnchor(`${collectionId}:${anchor}`), null);
    assert.deepEqual(await port.indexApprovedDocument(request), { status: 'indexed' });
    const evidence = await store.getByAnchor(`${collectionId}:${anchor}`);
    assert.equal(evidence.sourcePath.replaceAll('\\', '/'), request.relativePath);
    assert.equal(evidence.authority, 'validated');

    catalog.unbind(collectionId);
    catalog.register(manifest(collectionId, outside));
    assert.deepEqual(await port.indexApprovedDocument({ ...request, relativePath: `${anchor}.md` }), {
      status: 'declined',
    });
    assert.equal(
      (await store.getByAnchor(`${collectionId}:${anchor}`)).sourcePath.replaceAll('\\', '/'),
      request.relativePath,
    );
  });
});

test('Knowledge index keeps legacy per-document SecretScanner rejection and preserves legal siblings', async (t) => {
  const { root, store, port } = await fixture(t);
  const clean = { collectionId, anchor, relativePath: `lessons/${anchor}.md` };
  const dirtyMarker = 'secret-lesson';
  const dirtyAnchor = `lesson-${dirtyMarker}`;
  const dirty = { collectionId, anchor: dirtyAnchor, relativePath: `lessons/${dirtyAnchor}.md` };
  await writeFile(join(root, clean.relativePath), materialized(), 'utf8');
  await writeFile(
    join(root, dirty.relativePath),
    materialized(dirtyMarker, 'Example AWS token: AKIAIOSFODNN7EXAMPLE'),
    'utf8',
  );
  await invoke(async () => {
    await port.describeApprovalCollections({ targetCollectionId: collectionId });
    assert.deepEqual(await port.indexApprovedDocument(clean), { status: 'indexed' });
  });
  await invoke(
    async () => {
      await port.describeApprovalCollections({ targetCollectionId: collectionId });
      await assert.rejects(port.indexApprovedDocument(dirty), {
        code: 'COLLECTION_SECRET_REJECTED',
        message: /incremental update rejected .* by SecretScanner/,
      });
    },
    { memoryKnowledgeApproval: { markerId: dirtyMarker, targetCollectionId: collectionId } },
  );
  assert.equal(await store.getByAnchor(`${collectionId}:${dirtyAnchor}`), null);
  assert.ok(await store.getByAnchor(`${collectionId}:${anchor}`));
});
