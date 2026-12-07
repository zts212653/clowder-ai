import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  deriveProjectCollectionId,
  ensureProjectCollection,
} from '../../dist/domains/memory/bootstrap-collection-bridge.js';
import { getExternalCollection } from '../../dist/domains/memory/external-collections.js';
import { LibraryCatalog } from '../../dist/domains/memory/LibraryCatalog.js';
import { dualCoverage, refreshBothGenerations, testEmbedding } from '../helpers/collection-dual-generation.js';

test('project bootstrap isolates stale vectors until the active generation is republished', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'project-bootstrap-status-'));
  const project = join(root, 'project');
  const data = join(root, 'data');
  mkdirSync(project);
  const file = join(project, 'reference.md');
  writeFileSync(file, '# Reference\n\nOriginal index summary.\n');

  const catalog = new LibraryCatalog();
  const stores = new Map();
  t.after(() => {
    for (const store of stores.values()) store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const id = deriveProjectCollectionId(project);
  const bootstrap = (embedding) =>
    ensureProjectCollection(
      project,
      catalog,
      stores,
      data,
      'owner',
      () => embedding,
      () => 'on',
    );
  const assertStatus = (status) => {
    assert.equal(catalog.get(id).status, status);
    assert.equal(getExternalCollection(data, id).status, status);
  };

  assert.equal((await bootstrap()).docsIndexed, 1);
  assertStatus('active');
  const store = stores.get(id);
  const db = store.getDb();
  await refreshBothGenerations(store);
  assert.ok(dualCoverage(db).g0.ready && dualCoverage(db).g1.ready);
  await bootstrap();
  assertStatus('active');

  writeFileSync(file, '# Reference\n\nUpdated index summary.\n');
  await bootstrap();
  const missingCoverage = dualCoverage(db);
  assert.equal(missingCoverage.g0.missingDocuments, 1);
  assert.equal(missingCoverage.g1.missingDocuments, 1);
  assertStatus('stale');

  await bootstrap();
  assertStatus('stale');

  await bootstrap(testEmbedding('g0'));
  assert.ok(dualCoverage(db).g0.ready);
  assert.equal(dualCoverage(db).g1.ready, false);
  assertStatus('active');
});
