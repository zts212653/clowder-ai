import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { ensureProjectCollection } from '../src/domains/memory/bootstrap-collection-bridge.js';
import type { CollectionManifest } from '../src/domains/memory/collection-types.js';
import { buildStructuralSummary } from '../src/domains/memory/ExpeditionBootstrapService.js';
import type { IEvidenceStore } from '../src/domains/memory/interfaces.js';
import { LibraryCatalog } from '../src/domains/memory/LibraryCatalog.js';
import { SqliteEvidenceStore } from '../src/domains/memory/SqliteEvidenceStore.js';
import { libraryRoutes } from '../src/routes/library.js';
import { namedAlphaPathFixture } from './helpers/named-alpha-path-fixture.js';

async function fixture(t: Parameters<typeof namedAlphaPathFixture>[0]) {
  const f = namedAlphaPathFixture(t);
  const app = Fastify();
  app.decorateRequest('sessionUserId', '');
  app.addHook('onRequest', async (request) => {
    request.sessionUserId =
      typeof request.headers['x-test-owner'] === 'string' ? request.headers['x-test-owner'] : 'default-user';
  });
  const catalog = new LibraryCatalog();
  const stores = new Map<string, IEvidenceStore>();
  await libraryRoutes(app, { catalog, stores, dataDir: f.data, privateOwnerUserId: 'default-user' });
  await app.ready();
  f.disposers.push(async () => {
    await app.close();
    for (const s of stores.values()) s.close();
  });
  const manifest = (root: string, status?: CollectionManifest['status']): CollectionManifest => ({
    id: 'domain:fixture',
    kind: 'domain',
    name: 'fixture',
    displayName: 'Synthetic fixture',
    root,
    sensitivity: 'private',
    ownerUserId: 'default-user',
    scannerLevel: 0,
    indexPolicy: { autoRebuild: false },
    reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: true },
    status,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  return { ...f, app, catalog, stores, manifest };
}

test('named runtime registration refuses an unadmitted source before persisting collection state', async (t) => {
  const f = await fixture(t);
  f.write(join(f.outside, 'outside.md'), '# Synthetic outside');
  const response = await f.app.inject({ method: 'POST', url: '/api/library/register', payload: f.manifest(f.outside) });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(f.catalog.get('domain:fixture'), undefined);
  assert.equal(existsSync(join(f.data, 'library/collections.json')), false);
});

test('named runtime private registration, actual rebuild and dry-run remain usable', async (t) => {
  const f = await fixture(t);
  const root = join(f.data, 'synthetic-source');
  f.write(join(root, 'doc.md'), '# Synthetic allowed source');
  const reg = await f.app.inject({ method: 'POST', url: '/api/library/register', payload: f.manifest(root) });
  assert.equal(reg.statusCode, 200, reg.body);
  const rebuild = await f.app.inject({ method: 'POST', url: '/api/library/domain:fixture/rebuild' });
  assert.equal(rebuild.statusCode, 200, rebuild.body);
  assert.equal(rebuild.json().indexed, 1);
  const dry = await f.app.inject({ method: 'POST', url: '/api/library/bind-dry-run', payload: { root } });
  assert.equal(dry.statusCode, 200, dry.body);
  assert.equal(dry.json().markdownFiles, 1);
  const archive = await f.app.inject({ method: 'POST', url: '/api/library/domain:fixture/archive' });
  assert.equal(archive.statusCode, 200, archive.body);
  const restore = await f.app.inject({ method: 'POST', url: '/api/library/domain:fixture/unarchive' });
  assert.equal(restore.statusCode, 200, restore.body);
});

test('canonical main docs remain a legal read-only collection source', async (t) => {
  const f = await fixture(t);
  const root = join(f.main, 'docs');
  f.write(join(root, 'guide.md'), '# Synthetic canonical guide');
  const reg = await f.app.inject({ method: 'POST', url: '/api/library/register', payload: f.manifest(root) });
  assert.equal(reg.statusCode, 200, reg.body);
  const rebuild = await f.app.inject({ method: 'POST', url: '/api/library/domain:fixture/rebuild' });
  assert.equal(rebuild.statusCode, 200, rebuild.body);
  assert.equal(rebuild.json().indexed, 1);
});

test('library owner rejection still precedes filesystem admission and mutation', async (t) => {
  const f = await fixture(t);
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/library/register',
    headers: { 'x-test-owner': 'other-user' },
    payload: f.manifest(f.outside),
  });
  assert.equal(response.statusCode, 403, response.body);
  assert.equal(f.catalog.list().length, 0);
});

test('named collection restore validates before changing archived state', async (t) => {
  const f = await fixture(t);
  const m = f.manifest(f.outside, 'archived');
  f.catalog.register(m);
  f.write(join(f.data, 'library/collections.json'), JSON.stringify([m]));
  const response = await f.app.inject({ method: 'POST', url: '/api/library/domain:fixture/unarchive' });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(f.catalog.get(m.id)?.status, 'archived');
  assert.equal(f.stores.has(m.id), false);
});

test('register checks a delayed database path before saving a valid private source', async (t) => {
  const f = await fixture(t);
  const root = join(f.data, 'source');
  mkdirSync(root);
  const db = join(f.data, 'library/domain-fixture/evidence.sqlite');
  mkdirSync(dirname(db), { recursive: true });
  symlinkSync(join(f.outside, 'uncreated.sqlite'), db);
  const response = await f.app.inject({ method: 'POST', url: '/api/library/register', payload: f.manifest(root) });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(f.catalog.get('domain:fixture'), undefined);
  assert.equal(existsSync(join(f.data, 'library/collections.json')), false);
});

test('restore checks archived database sidecars before moving files or changing state', async (t) => {
  const f = await fixture(t);
  const root = join(f.data, 'source');
  mkdirSync(root);
  const m = f.manifest(root, 'archived');
  f.catalog.register(m);
  f.write(join(f.data, 'library/collections.json'), JSON.stringify([m]));
  const db = join(f.data, 'library/archives/domain-fixture/evidence.sqlite');
  mkdirSync(dirname(db), { recursive: true });
  symlinkSync(join(f.outside, 'uncreated.sqlite'), db + '-journal');
  const response = await f.app.inject({ method: 'POST', url: '/api/library/domain:fixture/unarchive' });
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(f.catalog.get(m.id)?.status, 'archived');
  assert.equal(existsSync(dirname(db)), true);
});

test('actual named rebuild cannot read an unadmitted root', async (t) => {
  const f = await fixture(t);
  f.write(join(f.outside, 'outside.md'), '# Synthetic outside source');
  const m = f.manifest(f.outside);
  f.catalog.register(m);
  const store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
  f.stores.set(m.id, store);
  const rebuild = await f.app.inject({ method: 'POST', url: '/api/library/domain:fixture/rebuild' });
  assert.equal(rebuild.statusCode, 409, rebuild.body);
  assert.equal(store.getDb().prepare('SELECT COUNT(*) AS n FROM evidence_docs').get()?.n, 0);
});

test('named binding preflight rejects an unadmitted source before reading documents', async (t) => {
  const f = await fixture(t);
  f.write(join(f.outside, 'outside.md'), '# Synthetic outside source');
  const dry = await f.app.inject({ method: 'POST', url: '/api/library/bind-dry-run', payload: { root: f.outside } });
  assert.equal(dry.statusCode, 409, dry.body);
});

test('new inner links are checked again by the runtime scanner, after valid registration', async (t) => {
  const f = await fixture(t);
  const root = join(f.data, 'synthetic-source');
  mkdirSync(root);
  const reg = await f.app.inject({ method: 'POST', url: '/api/library/register', payload: f.manifest(root) });
  assert.equal(reg.statusCode, 200, reg.body);
  const outside = join(f.outside, 'outside.md');
  f.write(outside, '# Synthetic outside');
  symlinkSync(outside, join(root, 'linked.md'));
  const rebuild = await f.app.inject({ method: 'POST', url: '/api/library/domain:fixture/rebuild' });
  assert.equal(rebuild.statusCode, 409, rebuild.body);
});

test('dynamic project binding refuses outside input before creating a collection and accepts private synthetic projects', async (t) => {
  const f = await fixture(t);
  f.write(join(f.outside, 'docs/guide.md'), '# Synthetic outside project');
  await assert.rejects(ensureProjectCollection(f.outside, f.catalog, f.stores, f.data, 'default-user'), /Named Alpha/);
  assert.equal(f.catalog.list().length, 0);
  const project = join(f.data, 'projects/example');
  f.write(join(project, 'docs/guide.md'), '# Synthetic private project');
  const result = await ensureProjectCollection(project, f.catalog, f.stores, f.data, 'default-user');
  assert.equal(result.docsIndexed, 1);
});

test('project structural pre-scan cannot read an unadmitted project before collection binding', async (t) => {
  const f = await fixture(t);
  f.write(join(f.outside, 'package.json'), '{"name":"synthetic-private-project"}');
  assert.throws(() => buildStructuralSummary(f.outside), /Named Alpha/);
});

for (const location of ['parent', 'destination'] as const) {
  test(`archive refuses a linked ${location} before closing the store or changing status`, async (t) => {
    const f = await fixture(t);
    const root = join(f.data, 'source');
    mkdirSync(root);
    const m = f.manifest(root, 'active');
    f.catalog.register(m);
    f.write(join(f.data, 'library/collections.json'), JSON.stringify([m]));
    const active = join(f.data, 'library/domain-fixture');
    f.write(join(active, 'evidence.sqlite'), 'Synthetic unopened index artifact');
    const archive = join(f.data, 'library/archives');
    mkdirSync(f.outside, { recursive: true });
    if (location === 'parent') symlinkSync(f.outside, archive);
    else {
      mkdirSync(archive);
      symlinkSync(join(f.outside, 'uncreated'), join(archive, 'domain-fixture'));
    }
    const store = new SqliteEvidenceStore(':memory:');
    await store.initialize();
    f.stores.set(m.id, store);
    const response = await f.app.inject({ method: 'POST', url: '/api/library/domain:fixture/archive' });
    assert.equal(response.statusCode, 409, response.body);
    assert.equal(f.catalog.get(m.id)?.status, 'active');
    assert.equal(f.stores.get(m.id), store);
    assert.ok(store.getDb().prepare('SELECT 1').get());
    assert.equal(existsSync(join(active, 'evidence.sqlite')), true);
    assert.equal(existsSync(join(f.outside, 'domain-fixture/evidence.sqlite')), false);
  });
}

test('private profile scans do not borrow the canonical docs read allowance', async (t) => {
  const f = await fixture(t);
  f.write(join(f.main, 'docs/synthetic.md'), '# Public synthetic document');
  const root = join(f.data, 'profile-source');
  symlinkSync(join(f.main, 'docs'), root);
  const m = { ...f.manifest(root), id: 'domain:user-profile' };
  f.catalog.register(m);
  const store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
  f.stores.set(m.id, store);
  const response = await f.app.inject({ method: 'POST', url: '/api/library/domain:user-profile/rebuild' });
  assert.equal(response.statusCode, 409, response.body);
});

test('structural summary checks the resolved workspace before enumerating it', (t) => {
  const f = namedAlphaPathFixture(t);
  const project = join(f.data, 'projects/example');
  f.write(join(project, 'package.json'), JSON.stringify({ workspaces: [relative(project, f.outside) + '/*'] }));
  f.write(join(f.outside, 'synthetic-module/index.md'), '# Synthetic outside workspace');
  assert.throws(() => buildStructuralSummary(project), /Named Alpha/);
});
