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

  it('P1 regression: rejecting or renaming a structured document with a changed frontmatter anchor removes prior anchor docs, FTS, passages, G0/G1 vectors, and supersedes edges while preserving siblings', async () => {
    const { StructuredScanner } = await import('../../dist/domains/memory/StructuredScanner.js');
    const { ShadowVectorGenerationBuilder } = await import(
      '../../dist/domains/memory/ShadowVectorGenerationBuilder.js'
    );
    const { embeddingRecipeFingerprint, readEmbeddingDeployment } = await import(
      '../../dist/domains/memory/embedding-generation-config.js'
    );

    const dir = makeTempDir('ext-anchor-change-');
    const siblingFile = join(dir, 'sibling.md');
    const targetFile = join(dir, 'target.md');
    const cleanRenameFile = join(dir, 'rename.md');

    writeFileSync(
      siblingFile,
      ['---', 'anchor: SIBLING-DOC', 'doc_kind: decision', '---', '# Sibling', '', 'Clean sibling content.'].join('\n'),
    );
    writeFileSync(
      targetFile,
      [
        '---',
        'anchor: ANCHOR-A',
        'doc_kind: decision',
        'supersedes: [SIBLING-DOC]',
        '---',
        '# Target Alpha',
        '',
        'UniqueAlphaSearchableToken initial safe text.',
      ].join('\n'),
    );
    writeFileSync(
      cleanRenameFile,
      ['---', 'anchor: RENAME-OLD', 'doc_kind: decision', '---', '# Rename Doc', '', 'UniqueOldRenameToken body.'].join(
        '\n',
      ),
    );

    const manifest = makeManifest(dir, { scannerLevel: 1 });
    const scanner = new StructuredScanner(manifest.id);
    const builder = new CollectionIndexBuilder(store, manifest, scanner, undefined, {
      perDocumentSecretRejection: true,
    });
    const built = await builder.rebuild();
    assert.equal(built.indexed, 3);

    const siblingAnchor = `${manifest.id}:SIBLING-DOC`;
    const anchorA = `${manifest.id}:ANCHOR-A`;
    const anchorB = `${manifest.id}:ANCHOR-B`;
    const renameOld = `${manifest.id}:RENAME-OLD`;
    const renameNew = `${manifest.id}:RENAME-NEW`;

    const db = store.getDb();
    // Seed passages + build real sqlite-vec G0 and G1 document and passage vectors
    db.prepare(
      'INSERT INTO evidence_passages (doc_anchor, passage_id, content, position, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(anchorA, 'md-0', 'PassageUniqueAlphaToken', 0, '2026-12-01T00:00:00Z');
    db.prepare(
      'INSERT INTO evidence_passages (doc_anchor, passage_id, content, position, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(siblingAnchor, 'md-0', 'PassageSiblingToken', 0, '2026-12-01T00:00:00Z');

    const recipe = { ...readEmbeddingDeployment().generations.g1.recipe, modelId: 'test-anchor-g1', dim: 6 };
    for (const generationId of ['g0', 'g1']) {
      const dim = generationId === 'g0' ? 4 : 6;
      const model = {
        generationId,
        modelId: generationId === 'g0' ? 'test-anchor-g0' : recipe.modelId,
        modelRev: '1',
        dim,
        ...(generationId === 'g1' ? { representationFingerprint: embeddingRecipeFingerprint(recipe) } : {}),
      };
      const enc = {
        load: async () => {},
        reprobeIfNeeded: async () => {},
        dispose() {},
        isReady: () => true,
        getModelInfo: () => model,
        embed: async (texts) => texts.map(() => Float32Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0))),
      };
      const vecBuild = await new ShadowVectorGenerationBuilder(store, enc, false).build({
        deadlineAt: Date.now() + 15_000,
        maxBatches: 16,
        batchSize: 4,
      });
      assert.equal(vecBuild.status, 'ready');
    }

    // Mutate target.md to change frontmatter anchor ANCHOR-A -> ANCHOR-B while introducing a secret,
    // and cleanly rename RENAME-OLD -> RENAME-NEW in the same incremental batch.
    writeFileSync(
      targetFile,
      [
        '---',
        'anchor: ANCHOR-B',
        'doc_kind: decision',
        'supersedes: [SIBLING-DOC]',
        '---',
        '# Target Beta',
        '',
        ['Leaked ', 'gh', 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij'].join(''),
      ].join('\n'),
    );
    writeFileSync(
      cleanRenameFile,
      ['---', 'anchor: RENAME-NEW', 'doc_kind: decision', '---', '# Rename Doc', '', 'UpdatedRenameToken body.'].join(
        '\n',
      ),
    );

    await assert.rejects(
      () => builder.incrementalUpdate([cleanRenameFile, targetFile]),
      (err) => {
        assert.ok(err instanceof CollectionSecretRejectionError);
        assert.deepEqual(err.rejectedAnchors, [anchorB]);
        return true;
      },
    );

    // Prior ANCHOR-A and rejected ANCHOR-B must both be completely purged across docs, FTS, passages, vectors, and edges.
    assert.equal(await store.getByAnchor(anchorA), null, 'prior ANCHOR-A must be removed on changed-anchor rejection');
    assert.equal(await store.getByAnchor(anchorB), null, 'rejected ANCHOR-B must not be persisted');
    assert.equal(
      db
        .prepare('SELECT count(*) AS n FROM evidence_fts WHERE evidence_fts MATCH ?')
        .get('"UniqueAlphaSearchableToken"').n,
      0,
      'prior ANCHOR-A FTS row must not remain searchable',
    );
    assert.equal(
      db.prepare('SELECT count(*) AS n FROM evidence_passages WHERE doc_anchor IN (?, ?)').get(anchorA, anchorB).n,
      0,
      'prior ANCHOR-A passages must be removed',
    );
    assert.equal(
      db.prepare('SELECT count(*) AS n FROM passage_fts WHERE passage_fts MATCH ?').get('"PassageUniqueAlphaToken"').n,
      0,
      'prior ANCHOR-A passage FTS must be removed',
    );
    assert.equal(
      db
        .prepare("SELECT count(*) AS n FROM edges WHERE from_anchor IN (?, ?) AND relation = 'supersedes'")
        .get(anchorA, anchorB).n,
      0,
      'prior ANCHOR-A supersedes edges must be removed',
    );
    for (const suffix of ['', '_g1']) {
      assert.equal(
        db
          .prepare(`SELECT count(*) AS n FROM evidence_vectors${suffix}_rowids WHERE id IN (?, ?)`)
          .get(anchorA, anchorB).n,
        0,
        `evidence_vectors${suffix} rowid for prior ANCHOR-A must be removed`,
      );
      assert.equal(
        db
          .prepare(
            `SELECT count(*) AS n FROM passage_vectors${suffix}_rowids WHERE id IN (json_array(?, ?), json_array(?, ?))`,
          )
          .get(anchorA, 'md-0', anchorB, 'md-0').n,
        0,
        `passage_vectors${suffix} rowid for prior ANCHOR-A must be removed`,
      );
      assert.equal(
        db.prepare(`SELECT count(*) AS n FROM evidence_vectors${suffix}_rowids WHERE id = ?`).get(siblingAnchor).n,
        1,
        `evidence_vectors${suffix} clean sibling document vector must remain intact`,
      );
      assert.equal(
        db
          .prepare(`SELECT count(*) AS n FROM passage_vectors${suffix}_rowids WHERE id = json_array(?, ?)`)
          .get(siblingAnchor, 'md-0').n,
        1,
        `passage_vectors${suffix} clean sibling passage vector must remain intact`,
      );
    }

    // Sibling and cleanly renamed structured doc must be intact, and RENAME-OLD retired.
    assert.ok(await store.getByAnchor(siblingAnchor), 'clean sibling must survive');
    assert.equal(await store.getByAnchor(renameOld), null, 'old anchor of cleanly renamed doc must be retired');
    assert.ok(await store.getByAnchor(renameNew), 'new anchor of cleanly renamed doc must be indexed');
  });

  it('P2 regression: FlatScanner strips separators and pure wikilink nav for CRLF (with and without frontmatter) and separators adjacent to prose', () => {
    const dir = makeTempDir('ext-crlf-summary-');
    writeFileSync(
      join(dir, 'crlf-no-fm.md'),
      ['# CRLF Without Frontmatter', '', '---', '', '[[Navigation]]', '', 'Real opening summary.'].join('\r\n'),
    );
    writeFileSync(
      join(dir, 'crlf-with-fm.md'),
      [
        '---',
        'title: CRLF With Frontmatter',
        '---',
        '# CRLF With Frontmatter',
        '',
        '***',
        '',
        '[[Home]] · [[Section]]',
        '',
        'Real opening summary.',
      ].join('\r\n'),
    );
    writeFileSync(
      join(dir, 'adjacent-before.md'),
      ['# Adjacent Before', '---', '[[Navigation]]', 'Real opening summary.', '___', 'Second paragraph.'].join('\r\n'),
    );
    writeFileSync(
      join(dir, 'adjacent-lf.md'),
      ['---', '[[NavA]] | [[NavB]]', 'Real opening summary.', '---', 'Trailing section.'].join('\n'),
    );

    const scanner = new FlatScanner('research:ext-hygiene');
    const byPath = new Map(scanner.discover(dir).map((r) => [r.item.sourcePath, r.item]));

    for (const name of ['crlf-no-fm.md', 'crlf-with-fm.md', 'adjacent-before.md', 'adjacent-lf.md']) {
      assert.equal(byPath.get(name)?.summary, 'Real opening summary.', `unexpected summary for ${name}`);
    }
  });

  it('P2 regression: MaterializationService and knowledge-feed approve route report reindexed=false with reindexError when scanner declines destination (nested Git repo or excluded path)', async () => {
    const { knowledgeFeedRoutes } = await import('../../dist/routes/knowledge-feed.js');
    const rootDir = makeTempDir('ext-mat-declined-');
    const dataDir = makeTempDir('ext-mat-declined-data-');
    const queue = new MarkerQueue(makeTempDir('ext-mat-declined-markers-'));

    // Destination 1: lessons/ is a nested Git repository (declined by FlatScanner)
    mkdirSync(join(rootDir, 'lessons', '.git'), { recursive: true });
    // Destination 2: plans/ is excluded by collection manifest
    const manifest = makeManifest(rootDir, { exclude: ['plans/**'] });
    saveExternalCollection(dataDir, manifest);

    const scanner = new FlatScanner(manifest.id, manifest.exclude);
    const builder = new CollectionIndexBuilder(store, manifest, scanner, undefined, {
      perDocumentSecretRejection: true,
    });
    const svc = new MaterializationService(queue, makeTempDir('default-docs-root-'));

    const nestedGitMarker = await queue.submit({
      content: 'Lesson written into nested git directory.',
      source: 'duoduo:test',
      status: 'captured',
      targetKind: 'lesson',
      targetCollectionId: manifest.id,
    });
    await queue.transition(nestedGitMarker.id, 'approved');

    const nestedResult = await svc.materialize(nestedGitMarker.id, {
      targetRoot: rootDir,
      indexBuilder: builder,
    });
    assert.equal(nestedResult.reindexed, false, 'nested git destination must NOT report reindexed: true');
    assert.match(nestedResult.reindexError ?? '', /declined/i);
    assert.equal(store.getDb().prepare('SELECT count(*) AS n FROM evidence_docs').get().n, 0);

    // End-to-end via HTTP POST /api/knowledge/approve targeting excluded plans/** path
    const excludedMarker = await queue.submit({
      content: 'Plan written into excluded directory.',
      source: 'duoduo:test',
      status: 'needs_review',
      targetKind: 'plan',
      targetCollectionId: manifest.id,
    });
    const catalog = new LibraryCatalog();
    catalog.register(manifest);
    const collectionStores = new Map([[manifest.id, store]]);

    const app = Fastify();
    try {
      await app.register(knowledgeFeedRoutes, {
        markerQueue: queue,
        db: store.getDb(),
        materializationService: svc,
        catalog,
        collectionStores,
        dataDir,
      });
      const res = await app.inject({
        method: 'POST',
        url: '/api/knowledge/approve',
        payload: { markerId: excludedMarker.id, targetCollectionId: manifest.id },
      });
      assert.equal(res.statusCode, 200, res.body);
      const payload = res.json();
      assert.equal(payload.materialized?.reindexed, false, 'excluded destination must report reindexed: false');
      assert.match(payload.materialized?.reindexError ?? '', /declined/i);
      assert.equal(store.getDb().prepare('SELECT count(*) AS n FROM evidence_docs').get().n, 0);
    } finally {
      await app.close();
    }
  });

  it('P1 regression: shared anchor reused by clean file Y when prior owner X is rejected or retired purges X derived passages/FTS/vectors/edges while keeping Y usable', async (t) => {
    const { embeddingRecipeFingerprint, readEmbeddingDeployment } = await import(
      '../../dist/domains/memory/embedding-generation-config.js'
    );
    const { ShadowVectorGenerationBuilder } = await import(
      '../../dist/domains/memory/ShadowVectorGenerationBuilder.js'
    );
    const { StructuredScanner } = await import('../../dist/domains/memory/StructuredScanner.js');

    const seedStoreWithDerivedArtifacts = async (modeLabel) => {
      const dir = makeTempDir(`ext-shared-anchor-${modeLabel}-`);
      const dbDir = makeTempDir(`ext-shared-anchor-db-${modeLabel}-`);
      const localStore = new SqliteEvidenceStore(join(dbDir, 'evidence.sqlite'));
      await localStore.initialize();
      t.after(() => localStore.close());

      const xFile = join(dir, 'x-sensitive.md');
      const yFile = join(dir, 'y-clean.md');
      const siblingFile = join(dir, 'sibling.md');

      writeFileSync(
        siblingFile,
        [
          '---',
          'anchor: SIBLING-KEEP',
          'doc_kind: architecture',
          '---',
          '# Clean Sibling',
          '',
          'SiblingBodyToken.',
        ].join('\n'),
      );
      writeFileSync(
        xFile,
        [
          '---',
          'anchor: SHARED-ANCHOR',
          'doc_kind: decision',
          'supersedes: [SIBLING-KEEP]',
          '---',
          '# Prior Owner X',
          '',
          'PriorOwnerDocToken body before secret rejection.',
        ].join('\n'),
      );

      const manifest = makeManifest(dir, { scannerLevel: 1 });
      const scanner = new StructuredScanner(manifest.id);
      const localBuilder = new CollectionIndexBuilder(localStore, manifest, scanner, undefined, {
        perDocumentSecretRejection: true,
      });
      await localBuilder.rebuild();

      const sharedAnchor = `${manifest.id}:SHARED-ANCHOR`;
      const secretBAnchor = `${manifest.id}:SECRET-B`;
      const siblingAnchor = `${manifest.id}:SIBLING-KEEP`;
      const db = localStore.getDb();

      // Seed derived passages (-> passage_fts trigger) for X on SHARED-ANCHOR and for clean sibling
      db.prepare(
        `INSERT INTO evidence_passages (doc_anchor, passage_id, content, position, created_at)
         VALUES (?, 'md-0', 'PriorOwnerSecretPassageToken from X', 0, '2026-12-01T00:00:00Z'),
                (?, 'md-0', 'SiblingCleanPassageToken keep', 0, '2026-12-01T00:00:00Z')`,
      ).run(sharedAnchor, siblingAnchor);

      const recipe = { ...readEmbeddingDeployment().generations.g1.recipe, modelId: 'shared-anchor-g1', dim: 8 };
      for (const generationId of ['g0', 'g1']) {
        const dim = generationId === 'g0' ? 4 : 8;
        const model = {
          generationId,
          modelId: generationId === 'g0' ? 'shared-anchor-g0' : recipe.modelId,
          modelRev: '1',
          dim,
          ...(generationId === 'g1' ? { representationFingerprint: embeddingRecipeFingerprint(recipe) } : {}),
        };
        const enc = {
          load: async () => {},
          reprobeIfNeeded: async () => {},
          dispose() {},
          isReady: () => true,
          getModelInfo: () => model,
          embed: async (texts) => texts.map(() => Float32Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0))),
        };
        const vecBuild = await new ShadowVectorGenerationBuilder(localStore, enc, false).build({
          deadlineAt: Date.now() + 15_000,
          maxBatches: 16,
          batchSize: 4,
        });
        assert.equal(vecBuild.status, 'ready');
      }

      // Mutate X: changes anchor SHARED-ANCHOR -> SECRET-B with a secret (rejected),
      // while clean file Y now claims SHARED-ANCHOR in the same batch.
      writeFileSync(
        xFile,
        [
          '---',
          'anchor: SECRET-B',
          'doc_kind: decision',
          'supersedes: [SIBLING-KEEP]',
          '---',
          '# Rejected X Beta',
          '',
          ['Token ', 'gh', 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij'].join(''),
        ].join('\n'),
      );
      writeFileSync(
        yFile,
        [
          '---',
          'anchor: SHARED-ANCHOR',
          'doc_kind: decision',
          '---',
          '# Clean Replacement Y',
          '',
          'CleanReplacementSummaryToken usable body.',
        ].join('\n'),
      );

      return { dir, localStore, localBuilder, db, xFile, yFile, sharedAnchor, secretBAnchor, siblingAnchor };
    };

    const assertXPurgedAndYUsable = async (ctx) => {
      const { localStore, db, sharedAnchor, secretBAnchor, siblingAnchor } = ctx;
      assert.equal(await localStore.getByAnchor(secretBAnchor), null, 'rejected SECRET-B must not exist');
      const yDoc = await localStore.getByAnchor(sharedAnchor);
      assert.ok(yDoc, 'clean file Y must own SHARED-ANCHOR');
      assert.equal(yDoc.title, 'Clean Replacement Y');
      assert.equal(yDoc.sourcePath, 'y-clean.md');

      const searchHits = await localStore.search('CleanReplacementSummaryToken');
      assert.equal(searchHits.length, 1);
      assert.equal(searchHits[0].anchor, sharedAnchor);

      assert.equal(
        db.prepare('SELECT count(*) AS n FROM evidence_fts WHERE evidence_fts MATCH ?').get('"PriorOwnerDocToken"').n,
        0,
        'X prior document FTS content must be purged',
      );
      assert.equal(
        db
          .prepare('SELECT count(*) AS n FROM evidence_passages WHERE doc_anchor IN (?, ?)')
          .get(sharedAnchor, secretBAnchor).n,
        0,
        'X prior passages on SHARED-ANCHOR must not survive under Y',
      );
      assert.equal(
        db
          .prepare('SELECT count(*) AS n FROM passage_fts WHERE passage_fts MATCH ?')
          .get('"PriorOwnerSecretPassageToken"').n,
        0,
        'X prior passage FTS must not survive under Y',
      );
      assert.equal(
        db
          .prepare("SELECT count(*) AS n FROM edges WHERE from_anchor IN (?, ?) AND relation = 'supersedes'")
          .get(sharedAnchor, secretBAnchor).n,
        0,
        'X prior supersedes edges on SHARED-ANCHOR must be removed when Y has none',
      );
      for (const suffix of ['', '_g1']) {
        assert.equal(
          db
            .prepare(`SELECT count(*) AS n FROM evidence_vectors${suffix}_rowids WHERE id IN (?, ?)`)
            .get(sharedAnchor, secretBAnchor).n,
          0,
          `X stale evidence_vectors${suffix} on SHARED-ANCHOR must be invalidated when not re-embedded`,
        );
        assert.equal(
          db
            .prepare(
              `SELECT count(*) AS n FROM passage_vectors${suffix}_rowids WHERE id IN (json_array(?, ?), json_array(?, ?))`,
            )
            .get(sharedAnchor, 'md-0', secretBAnchor, 'md-0').n,
          0,
          `X stale passage_vectors${suffix} on SHARED-ANCHOR must be removed`,
        );
        assert.equal(
          db.prepare(`SELECT count(*) AS n FROM evidence_vectors${suffix}_rowids WHERE id = ?`).get(siblingAnchor).n,
          1,
          `clean sibling evidence_vectors${suffix} must remain intact`,
        );
        assert.equal(
          db
            .prepare(`SELECT count(*) AS n FROM passage_vectors${suffix}_rowids WHERE id = json_array(?, ?)`)
            .get(siblingAnchor, 'md-0').n,
          1,
          `clean sibling passage_vectors${suffix} must remain intact`,
        );
      }
    };

    await t.test('incrementalUpdate ([yFile, xFile] and [xFile, yFile])', async () => {
      for (const order of ['y-first', 'x-first']) {
        const ctx = await seedStoreWithDerivedArtifacts(`inc-${order}`);
        const batch = order === 'y-first' ? [ctx.yFile, ctx.xFile] : [ctx.xFile, ctx.yFile];
        await assert.rejects(
          () => ctx.localBuilder.incrementalUpdate(batch),
          (err) => {
            assert.ok(err instanceof CollectionSecretRejectionError);
            assert.deepEqual(err.rejectedAnchors, [ctx.secretBAnchor]);
            return true;
          },
        );
        await assertXPurgedAndYUsable(ctx);
      }
    });

    await t.test('full per-document rebuild with shared anchor reuse', async () => {
      const ctx = await seedStoreWithDerivedArtifacts('rebuild');
      const result = await ctx.localBuilder.rebuild();
      assert.equal(result.blocked, false);
      assert.deepEqual(result.rejectedAnchors, [ctx.secretBAnchor]);
      await assertXPurgedAndYUsable(ctx);
    });

    await t.test('clean anchor handoff (X deleted while Y claims SHARED-ANCHOR with same or new content)', async () => {
      const ctx = await seedStoreWithDerivedArtifacts('clean-handoff');
      rmSync(ctx.xFile);
      const result = await ctx.localBuilder.rebuild();
      assert.equal(result.blocked, false);
      await assertXPurgedAndYUsable(ctx);
    });
  });

  it('Supported existing-installation refresh path: POST /api/library/:collectionId/rebuild with { force: true } refreshes unchanged-hash summaries while preserving history', async (t) => {
    const { createHash } = await import('node:crypto');
    const { libraryRoutes } = await import('../../dist/routes/library.js');
    const dir = makeTempDir('ext-refresh-route-');
    const dataDir = makeTempDir('ext-refresh-data-');
    const dbDir = makeTempDir('ext-refresh-db-');
    const localStore = new SqliteEvidenceStore(join(dbDir, 'evidence.sqlite'));
    await localStore.initialize();
    t.after(() => localStore.close());

    const docContent = [
      '# Existing Doc',
      '',
      '---',
      '',
      '[[NavIndex]]',
      '',
      'Cleaned existing installation summary.',
    ].join('\n');
    writeFileSync(join(dir, 'existing.md'), docContent);
    const rawHash = createHash('sha256').update(docContent).digest('hex');

    const manifest = makeManifest(dir, { scannerLevel: 1 });
    saveExternalCollection(dataDir, manifest);
    const anchor = `${manifest.id}:doc/existing`;

    // Seed pre-#2203 state: identical source_hash on disk, polluted legacy summary, user generalizable=1, first_indexed_at, and recall_events
    await localStore.upsert([
      {
        anchor,
        kind: 'research',
        status: 'active',
        title: 'Existing Doc',
        summary: '[[NavIndex]]',
        sourcePath: 'existing.md',
        sourceHash: rawHash,
        authority: manifest.reviewPolicy.authorityCeiling,
        generalizable: true,
        updatedAt: '2026-11-01T00:00:00Z',
      },
    ]);
    const db = localStore.getDb();
    db.prepare('UPDATE evidence_docs SET first_indexed_at = ? WHERE anchor = ?').run(1700000000000, anchor);
    db.prepare(
      `INSERT INTO recall_events (recall_id, cat_id, invocation_id, tool_name, query, mode, scope, candidates_json, result_count, consumed_json, abandoned, timestamp, thread_id, result_status)
       VALUES ('refresh-hist-1', 'cat-gpy5qnmg', 'inv-1', 'cat_cafe_search_evidence', 'Existing Doc', 'lexical', 'docs', ?, 1, ?, 0, '2026-11-20T00:00:00Z', 'thread-1', 'counted')`,
    ).run(JSON.stringify([anchor]), JSON.stringify([anchor]));

    const catalog = new LibraryCatalog();
    catalog.register(manifest);
    const stores = new Map([[manifest.id, localStore]]);

    const app = Fastify();
    try {
      await app.register(libraryRoutes, {
        catalog,
        stores,
        dataDir,
      });

      // 1. Default non-forced rebuild skips unchanged source_hash
      const unforcedRes = await app.inject({
        method: 'POST',
        url: `/api/library/${encodeURIComponent(manifest.id)}/rebuild`,
        remoteAddress: '127.0.0.1',
        payload: {},
      });
      assert.equal(unforcedRes.statusCode, 200, unforcedRes.body);
      assert.deepEqual(unforcedRes.json(), { indexed: 0, skipped: 1, blocked: false, secretFindings: [] });
      assert.equal((await localStore.getByAnchor(anchor))?.summary, '[[NavIndex]]');

      // 2. Supported existing-installation refresh ({ force: true }, used by cat_cafe_library_rebuild force=true)
      const forcedRes = await app.inject({
        method: 'POST',
        url: `/api/library/${encodeURIComponent(manifest.id)}/rebuild`,
        remoteAddress: '127.0.0.1',
        payload: { force: true },
      });
      assert.equal(forcedRes.statusCode, 200, forcedRes.body);
      assert.deepEqual(forcedRes.json(), { indexed: 1, skipped: 0, blocked: false, secretFindings: [] });

      const refreshed = await localStore.getByAnchor(anchor);
      assert.equal(refreshed?.summary, 'Cleaned existing installation summary.');
      assert.equal(refreshed?.generalizable, true, 'generalizable annotation must survive force refresh');
      assert.equal(
        db.prepare('SELECT first_indexed_at AS ts FROM evidence_docs WHERE anchor = ?').get(anchor).ts,
        1700000000000,
        'first_indexed_at must survive force refresh',
      );
      assert.equal(
        db.prepare('SELECT count(*) AS n FROM recall_events WHERE recall_id = ?').get('refresh-hist-1').n,
        1,
        'recall_events history must survive force refresh',
      );
      assert.equal(catalog.get(manifest.id)?.status, 'active');
    } finally {
      await app.close();
    }
  });
});
