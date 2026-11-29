import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createMemoryServices } from '../src/domains/memory/factory.js';
import { SqliteEvidenceStore } from '../src/domains/memory/SqliteEvidenceStore.js';
import { knowledgeFeedRoutes } from '../src/routes/knowledge-feed.js';
import { libraryRoutes } from '../src/routes/library.js';
import { namedAlphaPathFixture } from './helpers/named-alpha-path-fixture.js';

async function fixture(t: { after(callback: () => Promise<void>): void }, privateDocs: boolean, featureless = false) {
  const f = namedAlphaPathFixture(t);
  const { main, data, env } = f;
  const docs = privateDocs ? join(data, 'docs') : join(main, 'docs');
  mkdirSync(featureless ? docs : join(docs, 'features'), { recursive: true });
  mkdirSync(main, { recursive: true });
  writeFileSync(join(main, 'package.json'), '{}');
  if (featureless) {
    writeFileSync(join(main, 'README.md'), '# Synthetic outside admitted docs');
    writeFileSync(join(docs, 'guide.md'), '# Synthetic admitted guide');
  }
  mkdirSync(data, { recursive: true });
  const services = await createMemoryServices({
    type: 'sqlite',
    sqlitePath: env.EVIDENCE_DB,
    dataDir: data,
    docsRoot: docs,
    markersDir: join(data, 'markers'),
    transcriptDataDir: env.TRANSCRIPT_DATA_DIR,
    privateUserId: 'default-user',
    includeRosterEntitySeeds: false,
    embed: { embedMode: 'off' },
  });
  const { catalog, collectionStores } = services;
  assert.ok(catalog && collectionStores);
  const app = Fastify();
  app.decorateRequest('sessionUserId', '');
  app.addHook('onRequest', async (request) => {
    request.sessionUserId =
      typeof request.headers['x-test-owner'] === 'string' ? request.headers['x-test-owner'] : 'default-user';
  });
  await knowledgeFeedRoutes(app, {
    ownerUserId: 'default-user',
    markerQueue: services.markerQueue,
    db: services.store.getDb(),
    materializationService: services.materializationService,
    catalog: services.catalog,
    collectionStores: services.collectionStores,
  });
  await libraryRoutes(app, {
    catalog,
    stores: collectionStores,
    dataDir: data,
    privateOwnerUserId: 'default-user',
    indexBuilder: services.indexBuilder,
  });
  await app.ready();
  f.disposers.push(async () => {
    await app.close();
    for (const store of new Set([services.store, services.globalStore, ...(services.collectionStores?.values() ?? [])]))
      store?.close?.();
  });
  const marker = await services.markerQueue.submit({
    content: 'Synthetic approved lesson',
    source: 'test:synthetic',
    status: 'captured',
    targetKind: 'lesson',
  });
  return { app, services, marker, main, data, docs, catalog, collectionStores };
}

test('named approval keeps canonical main docs read-only before changing marker state', async (t) => {
  const f = await fixture(t, false);
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/knowledge/approve',
    payload: { markerId: f.marker.id },
  });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(existsSync(join(f.main, 'docs/lessons')), false);
  assert.equal((await f.services.markerQueue.list()).find((row) => row.id === f.marker.id)?.status, 'captured');
});

test('named ordinary approval to a private docs root still materializes and indexes normally', async (t) => {
  const f = await fixture(t, true);
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/knowledge/approve',
    payload: { markerId: f.marker.id },
  });
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  assert.ok(body.materialized.outputPath.startsWith(`${f.docs}/lessons/`));
  assert.match(readFileSync(body.materialized.outputPath, 'utf8'), /Synthetic approved lesson/);
  assert.ok(await f.services.store.getByAnchor(body.materialized.anchor));
});

test('explicitly targeting the canonical parent cannot change its read-only boundary', async (t) => {
  const f = await fixture(t, false);
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/knowledge/approve',
    payload: { markerId: f.marker.id, targetCollectionId: 'project:cat-cafe' },
  });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(existsSync(join(f.main, 'docs/lessons')), false);
});

test('the existing owner authorization still rejects another user before approval', async (t) => {
  const f = await fixture(t, true);
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/knowledge/approve',
    headers: { 'x-test-owner': 'another-user' },
    payload: { markerId: f.marker.id },
  });
  assert.equal(response.statusCode, 403, response.body);
  assert.equal(existsSync(join(f.docs, 'lessons')), false);
});

for (const shape of ['directory', 'file'] as const) {
  test(`named approval refuses a linked final ${shape} before marking the candidate approved`, async (t) => {
    const f = await fixture(t, true);
    const external = join(f.main, 'synthetic-output');
    mkdirSync(external, { recursive: true });
    const file = `lesson-${f.marker.id}.md`;
    if (shape === 'directory') symlinkSync(external, join(f.docs, 'lessons'));
    else {
      mkdirSync(join(f.docs, 'lessons'));
      symlinkSync(join(external, file), join(f.docs, 'lessons', file));
    }
    const response = await f.app.inject({
      method: 'POST',
      url: '/api/knowledge/approve',
      payload: { markerId: f.marker.id },
    });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal((await f.services.markerQueue.list()).find((row) => row.id === f.marker.id)?.status, 'captured');
    assert.equal(existsSync(join(external, file)), false);
  });
}

test('the real materializer also checks an explicit target and the final private output directory', async (t) => {
  const f = await fixture(t, true);
  await f.services.markerQueue.transition(f.marker.id, 'approved');
  await assert.rejects(f.services.materializationService.materialize(f.marker.id, { targetRoot: f.main }), /read-only/);
  symlinkSync(f.main, join(f.docs, 'lessons'));
  await assert.rejects(f.services.materializationService.materialize(f.marker.id), /symbolic link/);
  assert.equal(existsSync(join(f.main, `lesson-${f.marker.id}.md`)), false);
});

test('named document scanning stays on the admitted docs root even without Café subdirectories', async (t) => {
  const f = await fixture(t, false, true);
  await f.services.indexBuilder?.rebuild();
  const rows = f.services.store.getDb().prepare('SELECT title FROM evidence_docs').all() as { title: string }[];
  assert.ok(rows.some((row) => row.title === 'Synthetic admitted guide'));
  assert.ok(rows.every((row) => row.title !== 'Synthetic outside admitted docs'));
});

test('external approval checks the scanner input before approving a writable output', async (t) => {
  const f = await fixture(t, true);
  const root = join(f.data, 'approval-target');
  mkdirSync(root);
  const outside = join(f.main, 'private/synthetic.md');
  mkdirSync(join(f.main, 'private'), { recursive: true });
  writeFileSync(outside, '# Synthetic outside source');
  symlinkSync(outside, join(root, 'linked.md'));
  const parent = f.catalog.get('project:cat-cafe');
  assert.ok(parent);
  const target = {
    ...parent,
    id: 'domain:target',
    kind: 'domain' as const,
    root,
  };
  f.catalog.register(target);
  const store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
  f.collectionStores.set(target.id, store);
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/knowledge/approve',
    payload: { markerId: f.marker.id, targetCollectionId: target.id },
  });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal((await f.services.markerQueue.list()).find((row) => row.id === f.marker.id)?.status, 'captured');
  assert.equal(existsSync(join(root, 'lessons')), false);
});

test('primary rebuild path refusal cannot leave the collection indexing', async (t) => {
  const f = await fixture(t, true);
  const before = f.catalog.get('project:cat-cafe')?.status;
  const outside = join(f.main, 'private/synthetic.md');
  mkdirSync(join(f.main, 'private'), { recursive: true });
  writeFileSync(outside, '# Synthetic outside source');
  symlinkSync(outside, join(f.docs, 'linked.md'));
  const response = await f.app.inject({ method: 'POST', url: '/api/library/project:cat-cafe/rebuild' });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(f.catalog.get('project:cat-cafe')?.status, before);
});

test('a primary rebuild I/O failure settles to blocked instead of leaving indexing', async (t) => {
  const f = await fixture(t, true);
  rmSync(f.docs, { recursive: true });
  const response = await f.app.inject({ method: 'POST', url: '/api/library/project:cat-cafe/rebuild' });
  assert.equal(response.statusCode, 500, response.body);
  assert.equal(f.catalog.get('project:cat-cafe')?.status, 'blocked');
});
