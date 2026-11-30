import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';

describe('External collection summary fidelity & per-document SecretScanner hygiene (zero-migration)', () => {
  let CollectionIndexBuilder;
  let CollectionSecretRejectionError;
  let FlatScanner;
  let LibraryCatalog;
  let MarkerQueue;
  let MaterializationService;
  let SqliteEvidenceStore;
  let BUILTIN_COLLECTION_IDS;
  let isExternalCollection;
  let saveExternalCollection;
  let registerPrivateAndExternalCollections;
  let libraryRoutes;
  let store;
  let dbPath;
  let tempDirs;

  const makeTempDir = (prefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  beforeEach(async () => {
    tempDirs = [];
    ({ CollectionIndexBuilder, CollectionSecretRejectionError } = await import(
      '../../dist/domains/memory/CollectionIndexBuilder.js'
    ));
    ({ FlatScanner } = await import('../../dist/domains/memory/FlatScanner.js'));
    ({ LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js'));
    ({ MarkerQueue } = await import('../../dist/domains/memory/MarkerQueue.js'));
    ({ MaterializationService } = await import('../../dist/domains/memory/MaterializationService.js'));
    ({ SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js'));
    ({ BUILTIN_COLLECTION_IDS, isExternalCollection, saveExternalCollection } = await import(
      '../../dist/domains/memory/external-collections.js'
    ));
    ({ registerPrivateAndExternalCollections } = await import(
      '../../dist/domains/memory/private-collection-bindings.js'
    ));
    ({ libraryRoutes } = await import('../../dist/routes/library.js'));
    dbPath = join(makeTempDir('ext-hygiene-'), 'test.sqlite');
    store = new SqliteEvidenceStore(dbPath);
    await store.initialize();
  });

  afterEach(() => {
    try {
      store?.close();
    } catch {}
    for (const dir of tempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  const makeManifest = (root, overrides = {}) => ({
    id: 'research:ext-hygiene',
    kind: 'research',
    name: 'ext-hygiene',
    displayName: 'External Hygiene Test',
    root,
    sensitivity: 'internal',
    scannerLevel: 0,
    indexPolicy: { autoRebuild: true },
    reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: false },
    createdAt: '2026-11-30',
    updatedAt: '2026-11-30',
    ...overrides,
  });

  it('Summary fidelity: FlatScanner skips --- separators and pure wikilink nav bars while preserving inline-link prose and collection excludes', () => {
    const dir = makeTempDir('ext-summary-');
    writeFileSync(
      join(dir, 'hr-doc.md'),
      [
        '---',
        'title: HR Doc',
        '---',
        '# HR Doc',
        '',
        '> Quoted note before separator.',
        '',
        '---',
        '',
        '[[_MOC|Back to MOC]] · [[index|Index]]',
        '',
        'Real opening summary paragraph with [[inline-link|reference]] intact.',
        '',
        '## Details',
        '',
        'Second section body text.',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'prose-link.md'),
      ['# Prose Link', '', 'See [[architecture]] for the real design summary.'].join('\n'),
    );
    mkdirSync(join(dir, '.tools'), { recursive: true });
    writeFileSync(join(dir, '.tools', 'noise.md'), '# Tool Noise\n\nNoise content.');

    const scannerWithExclude = new FlatScanner('research:ext-hygiene', ['**/.tools/**']);
    const results = scannerWithExclude.discover(dir);

    assert.equal(results.length, 2, 'collection exclude config should skip .tools noise');
    const hrDoc = results.find((r) => r.item.sourcePath === 'hr-doc.md');
    const proseDoc = results.find((r) => r.item.sourcePath === 'prose-link.md');

    assert.equal(
      hrDoc?.item.summary,
      'Real opening summary paragraph with [[inline-link|reference]] intact.',
      'summary must skip --- and pure [[wikilink]] nav lines',
    );
    assert.equal(
      proseDoc?.item.summary,
      'See [[architecture]] for the real design summary.',
      'prose containing an inline wikilink must not be skipped',
    );

    const scannerWithoutExclude = new FlatScanner('research:ext-hygiene');
    assert.equal(
      scannerWithoutExclude.discover(dir).length,
      3,
      'FlatScanner must keep .tools exclusion configurable per collection',
    );
  });

  it('External identity helper fails closed for built-in collections, unpersisted ids, and missing dataDir', () => {
    const dataDir = makeTempDir('ext-id-data-');
    const root = makeTempDir('ext-id-root-');
    const manifest = makeManifest(root, { id: 'research:persisted-ext', name: 'persisted-ext' });
    saveExternalCollection(dataDir, manifest);

    for (const builtinId of ['project:cat-cafe', 'global:methods', 'domain:personal-memory', 'domain:user-profile']) {
      assert.ok(BUILTIN_COLLECTION_IDS.has(builtinId));
      assert.equal(isExternalCollection({ id: builtinId }, dataDir), false);
    }
    assert.equal(isExternalCollection({ id: 'research:not-persisted' }, dataDir), false);
    assert.equal(isExternalCollection(manifest, undefined), false);
    assert.equal(isExternalCollection(manifest, dataDir), true);
  });

  it('Per-document SecretScanner rejection in external rebuild(): keeps clean siblings usable across builder, startup, and library route while preserving non-external fail-closed policy', async () => {
    const dir = makeTempDir('ext-rebuild-secret-');
    const cleanFile = join(dir, 'clean.md');
    const badFile = join(dir, 'bad.md');
    const newCleanFile = join(dir, 'new-clean.md');

    writeFileSync(cleanFile, '# Clean\n\nKeep sibling summary.\n');
    writeFileSync(
      badFile,
      ['---', 'supersedes: [doc/clean]', '---', '# Bad', '', 'Initially safe summary.'].join('\n'),
    );

    const manifest = makeManifest(dir);
    const scanner = new FlatScanner(manifest.id);
    const builder = new CollectionIndexBuilder(store, manifest, scanner, undefined, {
      perDocumentSecretRejection: true,
    });

    const initial = await builder.rebuild();
    assert.equal(initial.blocked, false);
    assert.equal(initial.indexed, 2);

    const db = store.getDb();
    const cleanAnchor = `${manifest.id}:doc/clean`;
    const badAnchor = `${manifest.id}:doc/bad`;
    const newCleanAnchor = `${manifest.id}:doc/new-clean`;

    // Mutate badFile to leak a secret while adding a clean sibling file.
    writeFileSync(newCleanFile, '# New Clean\n\nAdded sibling summary.\n');
    writeFileSync(badFile, ['# Bad', '', ['token = gh', 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij'].join('')].join('\n'));

    const mixed = await builder.rebuild();
    assert.equal(mixed.blocked, false, 'mixed external collection with clean siblings must stay usable');
    assert.equal(mixed.indexed, 1, 'new clean sibling must still be indexed');
    assert.equal(mixed.skipped, 1, 'unchanged clean sibling must stay intact');
    assert.deepEqual(mixed.rejectedAnchors, [badAnchor]);
    assert.ok(mixed.secretFindings.length >= 1, 'secretFindings must remain observable on rebuild result');

    assert.equal(await store.getByAnchor(badAnchor), null, 'offending doc must be removed');
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM edges WHERE from_anchor = ? AND relation = 'supersedes'").get(badAnchor).n,
      0,
      'offending doc must not retain stale supersedes edges',
    );
    assert.ok(await store.getByAnchor(cleanAnchor), 'existing clean sibling must remain indexed');
    assert.ok(await store.getByAnchor(newCleanAnchor), 'new clean sibling must be indexed');

    // Startup autoRebuild + HTTP POST /api/library/:id/rebuild keep mixed external collection active & observable.
    const dataDir = makeTempDir('ext-rebuild-route-data-');
    saveExternalCollection(dataDir, manifest);
    const catalog = new LibraryCatalog();
    const stores = new Map();
    await registerPrivateAndExternalCollections({
      catalog,
      stores,
      externalManifests: [manifest],
      dataDir,
      now: '2026-11-30T00:00:00Z',
    });

    const app = Fastify();
    try {
      assert.equal(catalog.get(manifest.id)?.status, 'active', 'mixed external startup must stay usable');
      const startupStore = stores.get(manifest.id);
      assert.ok(await startupStore.getByAnchor(cleanAnchor));
      assert.equal(await startupStore.getByAnchor(badAnchor), null);

      await app.register(libraryRoutes, { catalog, stores, dataDir });
      const routeRes = await app.inject({
        method: 'POST',
        url: `/api/library/${manifest.id}/rebuild`,
        payload: { force: true },
      });
      assert.equal(routeRes.statusCode, 200, routeRes.body);
      const body = routeRes.json();
      assert.equal(body.blocked, false);
      assert.deepEqual(body.rejectedAnchors, [badAnchor]);
      assert.ok(body.secretFindings.length >= 1);
      assert.equal(catalog.get(manifest.id)?.status, 'active');
      assert.ok(await startupStore.getByAnchor(cleanAnchor));
      assert.equal(await startupStore.getByAnchor(badAnchor), null);
    } finally {
      await app.close();
      for (const s of stores.values()) s.close();
    }

    // Recoverability: removing the secret restores bad.md cleanly.
    writeFileSync(badFile, '# Bad Fixed\n\nRecovered clean summary.\n');
    const recovered = await builder.rebuild();
    assert.equal(recovered.blocked, false);
    assert.equal(recovered.indexed, 1);
    assert.equal(recovered.skipped, 2);
    assert.deepEqual(recovered.secretFindings, []);
    assert.equal(recovered.rejectedAnchors, undefined);
    assert.ok(await store.getByAnchor(badAnchor));

    // All-secret external collection (0 clean docs left) still blocks and purges.
    const allSecretDir = makeTempDir('ext-all-secret-');
    writeFileSync(
      join(allSecretDir, 'only.md'),
      ['# Secret Only', '', ['token = gh', 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij'].join('')].join('\n'),
    );
    const allSecretStore = new SqliteEvidenceStore(join(makeTempDir('ext-all-secret-db-'), 'db.sqlite'));
    await allSecretStore.initialize();
    try {
      const allSecretManifest = makeManifest(allSecretDir, { id: 'research:all-secret', name: 'all-secret' });
      const allSecretBuilder = new CollectionIndexBuilder(
        allSecretStore,
        allSecretManifest,
        new FlatScanner(allSecretManifest.id),
        undefined,
        { perDocumentSecretRejection: true },
      );
      const blocked = await allSecretBuilder.rebuild();
      assert.equal(blocked.blocked, true);
      assert.deepEqual(blocked.rejectedAnchors, [`${allSecretManifest.id}:doc/only`]);
      assert.equal(allSecretStore.getDb().prepare('SELECT count(*) AS n FROM evidence_docs').get().n, 0);
    } finally {
      allSecretStore.close();
    }

    // Non-external default (perDocumentSecretRejection=false) retains collection-wide fail-closed policy.
    const nonExtDir = makeTempDir('non-ext-secret-');
    writeFileSync(join(nonExtDir, 'clean.md'), '# Clean\n\nSafe.');
    writeFileSync(
      join(nonExtDir, 'secret.md'),
      ['# Secret', '', ['token = gh', 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij'].join('')].join('\n'),
    );
    const nonExtStore = new SqliteEvidenceStore(join(makeTempDir('non-ext-db-'), 'db.sqlite'));
    await nonExtStore.initialize();
    try {
      const nonExtManifest = makeManifest(nonExtDir, { id: 'domain:non-external-policy', kind: 'domain' });
      const nonExtBuilder = new CollectionIndexBuilder(nonExtStore, nonExtManifest, new FlatScanner(nonExtManifest.id));
      const nonExtResult = await nonExtBuilder.rebuild();
      assert.equal(nonExtResult.blocked, true);
      assert.equal(await nonExtStore.getByAnchor(`${nonExtManifest.id}:doc/clean`), null);
    } finally {
      nonExtStore.close();
    }
  });

  it('Per-document SecretScanner rejection in incrementalUpdate(): isolates offending doc, preserves siblings, throws CollectionSecretRejectionError, and recovers', async () => {
    const dir = makeTempDir('ext-inc-secret-');
    const siblingFile = join(dir, 'sibling.md');
    const batchCleanFile = join(dir, 'batch-clean.md');
    const offendingFile = join(dir, 'offending.md');

    writeFileSync(siblingFile, '# Sibling\n\nExisting safe doc.\n');
    writeFileSync(
      offendingFile,
      ['---', 'supersedes: [doc/sibling]', '---', '# Offending', '', 'Initially clean version.'].join('\n'),
    );

    const manifest = makeManifest(dir);
    const builder = new CollectionIndexBuilder(store, manifest, new FlatScanner(manifest.id), undefined, {
      perDocumentSecretRejection: true,
    });
    assert.equal((await builder.rebuild()).indexed, 2);

    const siblingAnchor = `${manifest.id}:doc/sibling`;
    const batchCleanAnchor = `${manifest.id}:doc/batch-clean`;
    const offendingAnchor = `${manifest.id}:doc/offending`;

    writeFileSync(batchCleanFile, '# Batch Clean\n\nClean sibling in same batch.\n');
    writeFileSync(
      offendingFile,
      [
        '---',
        'supersedes: [doc/sibling]',
        '---',
        '# Offending',
        '',
        ['token = gh', 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij'].join(''),
      ].join('\n'),
    );

    let caught;
    try {
      await builder.incrementalUpdate([batchCleanFile, offendingFile]);
    } catch (err) {
      caught = err;
    }

    assert.ok(caught instanceof CollectionSecretRejectionError);
    assert.equal(caught.code, 'COLLECTION_SECRET_REJECTED');
    assert.deepEqual(caught.rejectedAnchors, [offendingAnchor]);
    assert.ok(caught.secretFindings.length >= 1);

    assert.equal(await store.getByAnchor(offendingAnchor), null);
    assert.equal(
      store
        .getDb()
        .prepare("SELECT count(*) AS n FROM edges WHERE from_anchor = ? AND relation = 'supersedes'")
        .get(offendingAnchor).n,
      0,
    );
    assert.ok(await store.getByAnchor(siblingAnchor), 'pre-existing sibling doc must NOT be purged');
    assert.ok(await store.getByAnchor(batchCleanAnchor), 'clean sibling in same batch must still be indexed');

    const fixedContent = '# Offending\n\nRemediated summary.\n';
    writeFileSync(offendingFile, fixedContent);
    await builder.incrementalUpdate([offendingFile]);
    assert.equal(
      (await store.getByAnchor(offendingAnchor))?.sourceHash,
      createHash('sha256').update(fixedContent).digest('hex'),
    );
  });

  it('MaterializationService observability: surfaces reindexError on SecretScanner rejection without purging collection', async () => {
    const rootDir = makeTempDir('ext-mat-');
    const queue = new MarkerQueue(makeTempDir('ext-mat-markers-'));
    writeFileSync(join(rootDir, 'existing.md'), '# Existing\n\nKeep me intact.\n');

    const manifest = makeManifest(rootDir);
    const builder = new CollectionIndexBuilder(store, manifest, new FlatScanner(manifest.id), undefined, {
      perDocumentSecretRejection: true,
    });
    await builder.rebuild();

    const marker = await queue.submit({
      content: ['Leaked lesson ', 'gh', 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij'].join(''),
      source: 'neo:test',
      status: 'captured',
      targetKind: 'lesson',
      targetCollectionId: manifest.id,
    });
    await queue.transition(marker.id, 'approved');

    const svc = new MaterializationService(queue, rootDir);
    const result = await svc.materialize(marker.id, {
      targetRoot: rootDir,
      indexBuilder: builder,
    });

    assert.equal(result.reindexed, false);
    assert.match(result.reindexError ?? '', /SecretScanner/);
    assert.ok(
      await store.getByAnchor(`${manifest.id}:doc/existing`),
      'existing sibling doc must remain intact after rejected materialization',
    );
  });
});
