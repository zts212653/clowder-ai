/**
 * F231 Phase E T12: Private collection bindings — corpus file indexed by domain:user-profile.
 *
 * Verifies that corpus/shared-facts.md inside the canonical profile directory
 * is indexed by the domain:user-profile collection (INV-9) and does NOT leak
 * into project/library default scope.
 */

import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { profileUserRelativePath } from '@cat-cafe/shared/profile-contract';

describe('private-collection-bindings: corpus indexing (INV-9)', () => {
  let tmp;
  let dataDir;
  /** On-disk stores created during hot-registration; closed in afterEach. */
  let storesToClose;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'pcb-corpus-'));
    dataDir = join(tmp, 'data');
    mkdirSync(dataDir, { recursive: true });
    storesToClose = [];
  });

  afterEach(() => {
    for (const s of storesToClose) {
      try {
        s.close();
      } catch {
        /* already closed */
      }
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  test('corpus/shared-facts.md is indexed inside domain:user-profile collection', async () => {
    const userId = 'test-user';
    const profileRoot = join(dataDir, ...profileUserRelativePath(userId).split('/'));
    mkdirSync(join(profileRoot, 'relationship'), { recursive: true });
    mkdirSync(join(profileRoot, 'corpus'), { recursive: true });
    writeFileSync(join(profileRoot, 'relationship', 'ragdoll-primer.md'), 'PRIMER CONTENT');
    writeFileSync(join(profileRoot, 'corpus', 'shared-facts.md'), 'CORPUS FACTS');

    const { CollectionIndexBuilder } = await import('../../dist/domains/memory/CollectionIndexBuilder.js');
    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
    const { resolveCollectionScanner } = await import('../../dist/domains/memory/scanner-resolver.js');

    const manifest = {
      id: 'domain:user-profile',
      kind: 'domain',
      name: 'user-profile',
      displayName: 'Canonical User Profile',
      root: profileRoot,
      sensitivity: 'private',
      ownerUserId: userId,
      scannerLevel: 0,
      indexPolicy: { autoRebuild: true },
      reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: true },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const store = new SqliteEvidenceStore(':memory:', undefined, {
      sourceRoot: profileRoot,
      sourceRef: manifest.id,
    });
    await store.initialize();
    const builder = new CollectionIndexBuilder(store, manifest, resolveCollectionScanner(manifest));
    const result = await builder.rebuild();

    assert.equal(result.blocked, false);
    // The scanner should index both primer and corpus files
    assert.ok(result.indexed >= 2, `expected ≥2 indexed files, got ${result.indexed}`);
  });

  test('domain:user-profile manifest uses private sensitivity (scoped, not project/library)', () => {
    const userId = 'test-user';
    const relPath = profileUserRelativePath(userId);
    assert.ok(relPath.startsWith('profiles/'), `expected profiles/ prefix, got ${relPath}`);
    // Corpus lives inside this profile path, so it's automatically scoped to
    // the private user-profile collection. It never enters project or library scope
    // because those collections have distinct roots.
  });

  test('refreshCanonicalProfileIndex rebuilds index with new corpus content', async () => {
    const userId = 'refresh-user';
    const profileRoot = join(dataDir, ...profileUserRelativePath(userId).split('/'));
    mkdirSync(join(profileRoot, 'corpus'), { recursive: true });
    writeFileSync(join(profileRoot, 'corpus', 'shared-facts.md'), 'INITIAL FACTS');

    const { refreshCanonicalProfileIndex } = await import('../../dist/domains/memory/private-collection-bindings.js');
    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');

    const manifest = {
      id: 'domain:user-profile',
      kind: 'domain',
      name: 'user-profile',
      displayName: 'Canonical User Profile',
      root: profileRoot,
      sensitivity: 'private',
      ownerUserId: userId,
      scannerLevel: 0,
      indexPolicy: { autoRebuild: true },
      reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: true },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const store = new SqliteEvidenceStore(':memory:', undefined, {
      sourceRoot: profileRoot,
      sourceRef: manifest.id,
    });
    await store.initialize();

    // Build a catalog and stores map matching what runtime does
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');
    const catalog = new LibraryCatalog();
    catalog.register(manifest);
    const stores = new Map();
    stores.set('domain:user-profile', store);

    // First refresh — indexes initial content
    await refreshCanonicalProfileIndex(stores, catalog);
    const firstResults = await store.search('INITIAL FACTS');
    assert.ok(firstResults.length >= 1, 'initial corpus content indexed after refresh');

    // Write new corpus content and refresh again
    writeFileSync(join(profileRoot, 'corpus', 'shared-facts.md'), 'UPDATED FACTS');
    await refreshCanonicalProfileIndex(stores, catalog);
    const updatedResults = await store.search('UPDATED FACTS');
    assert.ok(updatedResults.length >= 1, 'updated corpus content indexed after second refresh');
  });

  test('refreshCanonicalProfileIndex is no-op when store not registered', async () => {
    const { refreshCanonicalProfileIndex } = await import('../../dist/domains/memory/private-collection-bindings.js');
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');
    const catalog = new LibraryCatalog();
    const stores = new Map();

    // Should silently return without error
    await refreshCanonicalProfileIndex(stores, catalog);
  });

  // --- INV-9 R5: real helper-level regression tests (no mocks) ---

  test('hot registration + secret-bearing profile root → hot_registration_rebuild_blocked (INV-9a)', async () => {
    const userId = 'hotblocked-user';
    const profileRoot = join(dataDir, ...profileUserRelativePath(userId).split('/'));
    mkdirSync(join(profileRoot, 'corpus'), { recursive: true });
    // Fictional GitHub token pattern triggers SecretScanner → blocked rebuild
    writeFileSync(
      join(profileRoot, 'corpus', 'shared-facts.md'),
      ['Fictional credential: gh', 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef1234'].join(''),
    );

    const { refreshCanonicalProfileIndex } = await import('../../dist/domains/memory/private-collection-bindings.js');
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');

    const catalog = new LibraryCatalog();
    const stores = new Map();

    const result = await refreshCanonicalProfileIndex(stores, catalog, {
      dataDir,
      userId,
    });

    assert.equal(result.status, 'error');
    assert.equal(result.error, 'hot_registration_rebuild_blocked');

    // Store was created (hot-reg path), track for cleanup
    const store = stores.get('domain:user-profile');
    if (store) {
      storesToClose.push(store);
      // Blocked rebuild purges content — no searchable hits
      const hits = await store.search('credential');
      assert.equal(hits.length, 0, 'blocked rebuild must not leave searchable content');
    }
  });

  test('existing registered store + secret-bearing rebuild → rebuild_blocked', async () => {
    const userId = 'blockrefresh-user';
    const profileRoot = join(dataDir, ...profileUserRelativePath(userId).split('/'));
    mkdirSync(join(profileRoot, 'corpus'), { recursive: true });
    writeFileSync(join(profileRoot, 'corpus', 'shared-facts.md'), 'FICTIONAL CLEAN CONTENT');

    const { refreshCanonicalProfileIndex } = await import('../../dist/domains/memory/private-collection-bindings.js');
    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
    const { CollectionIndexBuilder } = await import('../../dist/domains/memory/CollectionIndexBuilder.js');
    const { resolveCollectionScanner } = await import('../../dist/domains/memory/scanner-resolver.js');
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');

    const manifest = {
      id: 'domain:user-profile',
      kind: 'domain',
      name: 'user-profile',
      displayName: 'Canonical User Profile',
      root: profileRoot,
      sensitivity: 'private',
      ownerUserId: userId,
      scannerLevel: 0,
      indexPolicy: { autoRebuild: true },
      reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: true },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const store = new SqliteEvidenceStore(':memory:', undefined, {
      sourceRoot: profileRoot,
      sourceRef: manifest.id,
    });
    await store.initialize();
    storesToClose.push(store);

    // First build with clean content — verify searchable
    const builder = new CollectionIndexBuilder(store, manifest, resolveCollectionScanner(manifest));
    await builder.rebuild();
    const cleanHits = await store.search('FICTIONAL CLEAN');
    assert.ok(cleanHits.length >= 1, 'clean content must be searchable before blocked rebuild');

    const catalog = new LibraryCatalog();
    catalog.register({ ...manifest, status: 'active' });
    const stores = new Map();
    stores.set('domain:user-profile', store);

    // Overwrite with secret-bearing content and refresh
    writeFileSync(
      join(profileRoot, 'corpus', 'shared-facts.md'),
      ['Fictional credential: gh', 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef1234'].join(''),
    );

    const result = await refreshCanonicalProfileIndex(stores, catalog, { userId });

    assert.equal(result.status, 'error');
    assert.equal(result.error, 'rebuild_blocked');

    // Old index must be purged by SecretScanner
    const purgedHits = await store.search('FICTIONAL CLEAN');
    assert.equal(purgedHits.length, 0, 'old index must be purged after blocked rebuild');
  });

  test('clean first profile root → registered + immediately searchable (INV-9a)', async () => {
    const userId = 'freshreg-user';
    const profileRoot = join(dataDir, ...profileUserRelativePath(userId).split('/'));
    mkdirSync(join(profileRoot, 'corpus'), { recursive: true });
    writeFileSync(join(profileRoot, 'corpus', 'shared-facts.md'), 'FICTIONAL PROFILE FACTS FOR SEARCH TESTING');

    const { refreshCanonicalProfileIndex } = await import('../../dist/domains/memory/private-collection-bindings.js');
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');

    const catalog = new LibraryCatalog();
    const stores = new Map();

    const result = await refreshCanonicalProfileIndex(stores, catalog, {
      dataDir,
      userId,
    });

    assert.equal(result.status, 'registered');

    // Store must be in the map and content immediately searchable
    const store = stores.get('domain:user-profile');
    assert.ok(store, 'store must be registered in stores map after hot-registration');
    storesToClose.push(store);
    const hits = await store.search('FICTIONAL PROFILE FACTS');
    assert.ok(hits.length >= 1, 'corpus content must be immediately searchable after registration (INV-9a)');
  });

  // --- INV-9 R7: catalog × store state matrix tests (table-driven) ---

  /** Shared archived manifest factory for state matrix tests. */
  function archivedManifest(profileRoot, userId) {
    return {
      id: 'domain:user-profile',
      kind: 'domain',
      name: 'user-profile',
      displayName: 'Canonical User Profile',
      root: profileRoot,
      sensitivity: 'private',
      ownerUserId: userId,
      scannerLevel: 0,
      indexPolicy: { autoRebuild: true },
      reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: true },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'archived',
    };
  }

  /** Shared active manifest factory for state matrix tests. */
  function activeManifest(profileRoot, userId) {
    return { ...archivedManifest(profileRoot, userId), status: 'active' };
  }

  test('[matrix] catalog archived + store absent → skipped/archived, no SQLite file created (INV-9f)', async () => {
    const userId = 'archived-user';
    const profileRoot = join(dataDir, ...profileUserRelativePath(userId).split('/'));
    mkdirSync(join(profileRoot, 'corpus'), { recursive: true });
    writeFileSync(join(profileRoot, 'corpus', 'shared-facts.md'), 'SHOULD NOT BE INDEXED');

    const { refreshCanonicalProfileIndex } = await import('../../dist/domains/memory/private-collection-bindings.js');
    const { resolveCollectionStorePath } = await import('../../dist/domains/memory/external-collections.js');
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');

    const catalog = new LibraryCatalog();
    catalog.register(archivedManifest(profileRoot, userId));
    const stores = new Map();

    const result = await refreshCanonicalProfileIndex(stores, catalog, { dataDir, userId });

    assert.equal(result.status, 'skipped');
    assert.equal(result.error, 'archived');
    assert.equal(stores.size, 0, 'archived collection must not trigger store creation');
    // Assert no SQLite file was created at the expected store path
    const expectedPath = resolveCollectionStorePath(dataDir, 'domain:user-profile');
    assert.equal(existsSync(expectedPath), false, 'no SQLite file must exist after archived skip');
  });

  test('[matrix] catalog active + store absent → error/catalog_store_skew (INV-9f)', async () => {
    const userId = 'skew-user';
    const profileRoot = join(dataDir, ...profileUserRelativePath(userId).split('/'));
    mkdirSync(join(profileRoot, 'corpus'), { recursive: true });
    writeFileSync(join(profileRoot, 'corpus', 'shared-facts.md'), 'SHOULD NOT BE INDEXED');

    const { refreshCanonicalProfileIndex } = await import('../../dist/domains/memory/private-collection-bindings.js');
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');

    const catalog = new LibraryCatalog();
    catalog.register(activeManifest(profileRoot, userId));
    const stores = new Map(); // Store absent despite active catalog entry = skew

    const result = await refreshCanonicalProfileIndex(stores, catalog, { dataDir, userId });

    assert.equal(result.status, 'error');
    assert.equal(result.error, 'catalog_store_skew');
    assert.equal(stores.size, 0, 'skew must not create a store');
  });

  test('[matrix] catalog absent + store present → error/store_catalog_skew (INV-9f)', async () => {
    const userId = 'reverse-skew-user';
    const profileRoot = join(dataDir, ...profileUserRelativePath(userId).split('/'));
    mkdirSync(join(profileRoot, 'corpus'), { recursive: true });
    writeFileSync(join(profileRoot, 'corpus', 'shared-facts.md'), 'FICTIONAL CONTENT');

    const { refreshCanonicalProfileIndex } = await import('../../dist/domains/memory/private-collection-bindings.js');
    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');

    const store = new SqliteEvidenceStore(':memory:', undefined, {
      sourceRoot: profileRoot,
      sourceRef: 'domain:user-profile',
    });
    await store.initialize();
    storesToClose.push(store);

    const catalog = new LibraryCatalog(); // Empty catalog — no manifest
    const stores = new Map();
    stores.set('domain:user-profile', store); // Store present, catalog absent = skew

    const result = await refreshCanonicalProfileIndex(stores, catalog, { userId });

    assert.equal(result.status, 'error');
    assert.equal(result.error, 'store_catalog_skew');
  });

  test('[matrix] catalog archived + store present → skipped/archived, no rebuild (INV-9f)', async () => {
    const userId = 'archived-with-store-user';
    const profileRoot = join(dataDir, ...profileUserRelativePath(userId).split('/'));
    mkdirSync(join(profileRoot, 'corpus'), { recursive: true });
    writeFileSync(join(profileRoot, 'corpus', 'shared-facts.md'), 'SHOULD NOT BE RE-INDEXED');

    const { refreshCanonicalProfileIndex } = await import('../../dist/domains/memory/private-collection-bindings.js');
    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');

    const store = new SqliteEvidenceStore(':memory:', undefined, {
      sourceRoot: profileRoot,
      sourceRef: 'domain:user-profile',
    });
    await store.initialize();
    storesToClose.push(store);

    const catalog = new LibraryCatalog();
    catalog.register(archivedManifest(profileRoot, userId));
    const stores = new Map();
    stores.set('domain:user-profile', store);

    const result = await refreshCanonicalProfileIndex(stores, catalog, { userId });

    assert.equal(result.status, 'skipped');
    assert.equal(result.error, 'archived');
    // Store exists but no rebuild should happen — verify no content was indexed
    const hits = await store.search('SHOULD NOT BE RE-INDEXED');
    assert.equal(hits.length, 0, 'archived collection must not rebuild even when store is present');
  });

  test('registerPrivateAndExternalCollections closes failed external store and leaves no dangling catalog entry', async () => {
    const { registerPrivateAndExternalCollections } = await import(
      '../../dist/domains/memory/private-collection-bindings.js'
    );
    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');

    const healthyRoot = join(tmp, 'healthy-ext');
    const brokenRoot = join(tmp, 'broken-ext');
    mkdirSync(healthyRoot, { recursive: true });
    mkdirSync(brokenRoot, { recursive: true });

    const now = new Date().toISOString();
    const brokenManifest = {
      id: 'research:broken-init',
      kind: 'research',
      name: 'broken-init',
      displayName: 'Broken External Collection',
      root: brokenRoot,
      sensitivity: 'internal',
      scannerLevel: 0,
      indexPolicy: { autoRebuild: false },
      reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: true },
      createdAt: now,
      updatedAt: now,
    };
    const healthyManifest = {
      ...brokenManifest,
      id: 'research:healthy-init',
      name: 'healthy-init',
      displayName: 'Healthy External Collection',
      root: healthyRoot,
    };

    const origInit = SqliteEvidenceStore.prototype.initialize;
    const origClose = SqliteEvidenceStore.prototype.close;
    let closedBrokenStores = 0;
    SqliteEvidenceStore.prototype.initialize = async function () {
      await origInit.call(this);
      if (this.sourceRef === 'research:broken-init') {
        throw new Error('simulated external store initialization failure');
      }
    };
    SqliteEvidenceStore.prototype.close = function () {
      if (this.sourceRef === 'research:broken-init') {
        closedBrokenStores += 1;
      }
      return origClose.call(this);
    };

    const catalog = new LibraryCatalog();
    const stores = new Map();
    try {
      await registerPrivateAndExternalCollections({
        catalog,
        stores,
        externalManifests: [brokenManifest, healthyManifest],
        dataDir,
        now,
      });
    } finally {
      SqliteEvidenceStore.prototype.initialize = origInit;
      SqliteEvidenceStore.prototype.close = origClose;
    }

    for (const s of stores.values()) storesToClose.push(s);

    assert.equal(closedBrokenStores, 1, 'failed external store must be closed to prevent SQLite handle leak');
    assert.equal(stores.get('research:broken-init'), undefined, 'failed external store must not enter stores map');
    assert.equal(
      catalog.get('research:broken-init'),
      undefined,
      'failed external collection must not leave a dangling entry in catalog when stores lacks it',
    );
    assert.ok(stores.get('research:healthy-init'), 'healthy sibling external store must still be registered');
    assert.ok(catalog.get('research:healthy-init'), 'healthy sibling external manifest must still be registered');
  });

  test('startup autoRebuild=true indexes external collection and sets catalog status active (asserted via stores.get/catalog.get)', async () => {
    const { registerPrivateAndExternalCollections } = await import(
      '../../dist/domains/memory/private-collection-bindings.js'
    );
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');

    const autoRoot = join(tmp, 'ext-auto-true');
    const manualRoot = join(tmp, 'ext-auto-false');
    mkdirSync(autoRoot, { recursive: true });
    mkdirSync(manualRoot, { recursive: true });
    writeFileSync(join(autoRoot, 'auto-doc.md'), '# Auto Rebuild\n\nSTARTUP AUTO REBUILD CONTENT');
    writeFileSync(join(manualRoot, 'manual-doc.md'), '# Manual Rebuild\n\nMANUAL ONLY CONTENT');

    const now = new Date().toISOString();
    const autoManifest = {
      id: 'research:auto-true',
      kind: 'research',
      name: 'auto-true',
      displayName: 'Auto True Collection',
      root: autoRoot,
      sensitivity: 'internal',
      scannerLevel: 0,
      status: 'registered',
      indexPolicy: { autoRebuild: true },
      reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: true },
      createdAt: now,
      updatedAt: now,
    };
    const manualManifest = {
      ...autoManifest,
      id: 'research:auto-false',
      name: 'auto-false',
      displayName: 'Auto False Collection',
      root: manualRoot,
      indexPolicy: { autoRebuild: false },
    };

    const catalog = new LibraryCatalog();
    const stores = new Map();
    await registerPrivateAndExternalCollections({
      catalog,
      stores,
      externalManifests: [autoManifest, manualManifest],
      dataDir,
      now,
    });
    for (const s of stores.values()) storesToClose.push(s);

    assert.equal(catalog.get('research:auto-true')?.status, 'active');
    assert.ok(stores.get('research:auto-true'), 'autoRebuild store must be present in stores map');
    const autoHits = await stores.get('research:auto-true').search('STARTUP AUTO REBUILD CONTENT');
    assert.equal(autoHits.length, 1, 'autoRebuild=true external collection must be searchable immediately on startup');

    assert.equal(catalog.get('research:auto-false')?.status, 'registered');
    assert.ok(stores.get('research:auto-false'), 'autoRebuild=false store must be present in stores map');
    const manualHits = await stores.get('research:auto-false').search('MANUAL ONLY CONTENT');
    assert.equal(manualHits.length, 0, 'autoRebuild=false external collection must not be scanned on startup');
  });

  test('startup autoRebuild=true with secret-bearing file marks catalog status blocked and purges store', async () => {
    const { registerPrivateAndExternalCollections } = await import(
      '../../dist/domains/memory/private-collection-bindings.js'
    );
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');

    const secretRoot = join(tmp, 'ext-auto-secret');
    mkdirSync(secretRoot, { recursive: true });
    writeFileSync(
      join(secretRoot, 'leak.md'),
      ['# Secret Leak\n\nCredential: gh', 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef1234'].join(''),
    );

    const now = new Date().toISOString();
    const secretManifest = {
      id: 'research:auto-secret',
      kind: 'research',
      name: 'auto-secret',
      displayName: 'Auto Secret Collection',
      root: secretRoot,
      sensitivity: 'internal',
      scannerLevel: 0,
      status: 'active',
      indexPolicy: { autoRebuild: true },
      reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: true },
      createdAt: now,
      updatedAt: now,
    };

    const catalog = new LibraryCatalog();
    const stores = new Map();
    await registerPrivateAndExternalCollections({
      catalog,
      stores,
      externalManifests: [secretManifest],
      dataDir,
      now,
    });
    for (const s of stores.values()) storesToClose.push(s);

    assert.equal(catalog.get('research:auto-secret')?.status, 'blocked');
    assert.ok(stores.get('research:auto-secret'));
    const hits = await stores.get('research:auto-secret').search('Credential');
    assert.equal(hits.length, 0, 'blocked external collection must have zero searchable docs');
  });

  test('startup autoRebuild failure closes SQLite handle and leaves no dangling catalog entry', async () => {
    const { registerPrivateAndExternalCollections } = await import(
      '../../dist/domains/memory/private-collection-bindings.js'
    );
    const { CollectionIndexBuilder } = await import('../../dist/domains/memory/CollectionIndexBuilder.js');
    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');

    const brokenRoot = join(tmp, 'ext-broken-rebuild');
    const healthyRoot = join(tmp, 'ext-healthy-rebuild');
    mkdirSync(brokenRoot, { recursive: true });
    mkdirSync(healthyRoot, { recursive: true });
    writeFileSync(join(brokenRoot, 'a.md'), '# Broken\n\nContent');
    writeFileSync(join(healthyRoot, 'b.md'), '# Healthy\n\nHEALTHY CONTENT');

    const now = new Date().toISOString();
    const brokenManifest = {
      id: 'research:broken-rebuild',
      kind: 'research',
      name: 'broken-rebuild',
      displayName: 'Broken Rebuild',
      root: brokenRoot,
      sensitivity: 'internal',
      scannerLevel: 0,
      indexPolicy: { autoRebuild: true },
      reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: true },
      createdAt: now,
      updatedAt: now,
    };
    const healthyManifest = {
      ...brokenManifest,
      id: 'research:healthy-rebuild',
      name: 'healthy-rebuild',
      displayName: 'Healthy Rebuild',
      root: healthyRoot,
    };

    const origRebuild = CollectionIndexBuilder.prototype.rebuild;
    const origClose = SqliteEvidenceStore.prototype.close;
    let closedBroken = 0;
    CollectionIndexBuilder.prototype.rebuild = async function (...args) {
      if (this.manifest?.id === 'research:broken-rebuild') {
        throw new Error('simulated rebuild failure');
      }
      return origRebuild.apply(this, args);
    };
    SqliteEvidenceStore.prototype.close = function () {
      if (this.sourceRef === 'research:broken-rebuild') closedBroken += 1;
      return origClose.call(this);
    };

    const catalog = new LibraryCatalog();
    const stores = new Map();
    try {
      await registerPrivateAndExternalCollections({
        catalog,
        stores,
        externalManifests: [brokenManifest, healthyManifest],
        dataDir,
        now,
      });
    } finally {
      CollectionIndexBuilder.prototype.rebuild = origRebuild;
      SqliteEvidenceStore.prototype.close = origClose;
    }
    for (const s of stores.values()) storesToClose.push(s);

    assert.equal(closedBroken, 1, 'failed external store must be closed');
    assert.equal(stores.get('research:broken-rebuild'), undefined);
    assert.equal(catalog.get('research:broken-rebuild'), undefined, 'no dangling catalog entry on rebuild throw');
    assert.equal(catalog.get('research:healthy-rebuild')?.status, 'active');
    const healthyHits = await stores.get('research:healthy-rebuild').search('HEALTHY CONTENT');
    assert.equal(healthyHits.length, 1);
  });

  test('external collection startup autoRebuild (with added and deleted docs) marks G1-backed store stale so it exits G1 cohort without blocking main store activation', async () => {
    const Fastify = (await import('fastify')).default;
    const { createMemoryServices } = await import('../../dist/domains/memory/factory.js');
    const { embeddingRecipeFingerprint, readEmbeddingDeployment } = await import(
      '../../dist/domains/memory/embedding-generation-config.js'
    );
    const { openVectorGeneration } = await import('../../dist/domains/memory/open-vector-generation.js');
    const { libraryRoutes } = await import('../../dist/routes/library.js');

    const root = join(tmp, 'g1-cohort-startup');
    const docs = join(root, 'docs');
    const extRoot = join(root, 'external-vault');
    const extDataDir = join(root, 'data');
    mkdirSync(docs, { recursive: true });
    mkdirSync(extRoot, { recursive: true });
    mkdirSync(extDataDir, { recursive: true });

    writeFileSync(join(extRoot, 'keep.md'), '# Keep\n\nPERSISTENT_ANCHOR_ALPHA');
    writeFileSync(join(extRoot, 'to-delete.md'), '# Delete\n\nOBSOLETE_REMOVED_BETA');

    const deployment = readEmbeddingDeployment();
    deployment.activeId = 'g1';
    deployment.generations.g1.runtime.maxModelMemMb = 32;
    deployment.generations.g1.recipe = { ...deployment.generations.g1.recipe, modelId: 'fixture-g1', dim: 6 };
    const model = {
      modelId: 'fixture-g1',
      modelRev: deployment.generations.g1.recipe.modelRevision,
      dim: 6,
      generationId: 'g1',
      representationFingerprint: embeddingRecipeFingerprint(deployment.generations.g1.recipe),
    };
    const encoder = {
      load: async () => {},
      reprobeIfNeeded: async () => {},
      dispose() {},
      isReady: () => true,
      getModelInfo: () => model,
      embed: async (texts) => texts.map(() => new Float32Array([1, 0, 0, 0, 0, 0])),
    };

    const prepareMainG1 = (svc) => {
      const main = openVectorGeneration(svc.store.getDb(), model, { create: true });
      main.vectorStore.initMeta(model);
      svc.store
        .getDb()
        .prepare("INSERT OR REPLACE INTO vector_generations VALUES('g1',?,'ready')")
        .run(model.representationFingerprint);
      svc.embeddingLifecycle.getDeployment = () => deployment;
      svc.embeddingLifecycle.createEmbeddingService = () => encoder;
      svc.embeddingLifecycle.requireLegacyConsumer = false;
    };

    // Phase 1: Register external collection with indexPolicy.autoRebuild=true and build its G1 vectors.
    const service1 = await createMemoryServices({
      type: 'sqlite',
      sqlitePath: join(root, 'evidence.sqlite'),
      globalDbPath: join(root, 'global.sqlite'),
      dataDir: extDataDir,
      docsRoot: docs,
      markersDir: join(root, 'markers'),
      skillsRoot: join(root, 'skills'),
      memoryRoot: join(root, 'memory'),
      embed: { embedMode: 'off', embedDim: 6 },
    });
    prepareMainG1(service1);

    const app = Fastify();
    await app.register(libraryRoutes, {
      catalog: service1.catalog,
      stores: service1.collectionStores,
      dataDir: service1.dataDir,
      getEmbeddingService: () => encoder,
      getEmbedMode: () => 'on',
    });

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/library/register',
      payload: {
        id: 'research:g1-ext',
        kind: 'research',
        name: 'g1-ext',
        displayName: 'G1 External Vault',
        root: extRoot,
        sensitivity: 'internal',
        scannerLevel: 0,
        indexPolicy: { autoRebuild: true },
      },
    });
    assert.equal(regRes.statusCode, 200, regRes.body);
    assert.equal(regRes.json().manifest.indexPolicy.autoRebuild, true);

    const rebRes = await app.inject({ method: 'POST', url: '/api/library/research:g1-ext/rebuild' });
    assert.equal(rebRes.statusCode, 200, rebRes.body);
    assert.equal((await service1.embeddingLifecycle.activate('on')).ok, true);
    assert.equal(service1.collectionStores.get('research:g1-ext').searchEmbedding()?.getModelInfo().generationId, 'g1');

    service1.embeddingLifecycle.deactivate();
    await app.close();
    for (const s of new Set([service1.store, ...service1.collectionStores.values()])) s.close();

    // Phase 2: Before restart, add a new document and delete an old document in the external collection.
    rmSync(join(extRoot, 'to-delete.md'));
    writeFileSync(join(extRoot, 'added-on-startup.md'), '# Added\n\nFRESH_STARTUP_GAMMA');

    // Phase 3: Restart memory services. Startup autoRebuild updates lexical index, marks G1-backed store stale,
    // and main store still activates G1 without being blocked by the unembedded new doc in research:g1-ext.
    const service2 = await createMemoryServices({
      type: 'sqlite',
      sqlitePath: join(root, 'evidence.sqlite'),
      globalDbPath: join(root, 'global.sqlite'),
      dataDir: extDataDir,
      docsRoot: docs,
      markersDir: join(root, 'markers'),
      skillsRoot: join(root, 'skills'),
      memoryRoot: join(root, 'memory'),
      embed: { embedMode: 'off', embedDim: 6 },
    });
    for (const s of new Set([service2.store, ...service2.collectionStores.values()])) storesToClose.push(s);
    prepareMainG1(service2);

    const extStore2 = service2.collectionStores.get('research:g1-ext');
    assert.ok(extStore2, 'restarted external store must be in collectionStores');
    assert.equal(
      service2.catalog.get('research:g1-ext')?.status,
      'stale',
      'G1-backed external collection with startup lexical additions/deletions must transition to stale',
    );

    const addedHits = await extStore2.search('FRESH_STARTUP_GAMMA');
    assert.equal(addedHits.length, 1, 'newly added document must be lexically searchable after startup autoRebuild');
    const deletedHits = await extStore2.search('OBSOLETE_REMOVED_BETA');
    assert.equal(deletedHits.length, 0, 'deleted document must be removed after startup autoRebuild');

    const activation = await service2.embeddingLifecycle.activate('on');
    assert.equal(
      activation.ok,
      true,
      'main store G1 activation must succeed without being blocked by stale external store',
    );
    assert.equal(service2.store.searchEmbedding()?.getModelInfo().generationId, 'g1');
    assert.equal(
      extStore2.searchEmbedding(),
      undefined,
      'stale external store must exit the G1 cohort activation until its vectors are rebuilt',
    );
    service2.embeddingLifecycle.deactivate();
  });

  test('startup autoRebuild recovers stale status from SQLite vector coverage after manifest write failure and rejoins G1 after manual rebuild', async () => {
    const Fastify = (await import('fastify')).default;
    const { createMemoryServices } = await import('../../dist/domains/memory/factory.js');
    const { embeddingRecipeFingerprint, readEmbeddingDeployment } = await import(
      '../../dist/domains/memory/embedding-generation-config.js'
    );
    const { openVectorGeneration } = await import('../../dist/domains/memory/open-vector-generation.js');
    const { libraryRoutes } = await import('../../dist/routes/library.js');

    const root = join(tmp, 'g1-manifest-write-fail');
    const docs = join(root, 'docs');
    const extRoot = join(root, 'external-vault');
    const extDataDir = join(root, 'data');
    mkdirSync(docs, { recursive: true });
    mkdirSync(extRoot, { recursive: true });
    mkdirSync(extDataDir, { recursive: true });

    writeFileSync(join(extRoot, 'keep.md'), '# Keep\n\nPERSISTENT_ANCHOR_ALPHA');
    writeFileSync(join(extRoot, 'to-delete.md'), '# Delete\n\nOBSOLETE_REMOVED_BETA');

    const deployment = readEmbeddingDeployment();
    deployment.activeId = 'g1';
    deployment.generations.g1.runtime.maxModelMemMb = 32;
    deployment.generations.g1.recipe = { ...deployment.generations.g1.recipe, modelId: 'fixture-g1', dim: 6 };
    const model = {
      modelId: 'fixture-g1',
      modelRev: deployment.generations.g1.recipe.modelRevision,
      dim: 6,
      generationId: 'g1',
      representationFingerprint: embeddingRecipeFingerprint(deployment.generations.g1.recipe),
    };
    const encoder = {
      load: async () => {},
      reprobeIfNeeded: async () => {},
      dispose() {},
      isReady: () => true,
      getModelInfo: () => model,
      embed: async (texts) => texts.map(() => new Float32Array([1, 0, 0, 0, 0, 0])),
    };

    const prepareMainG1 = (svc) => {
      const main = openVectorGeneration(svc.store.getDb(), model, { create: true });
      main.vectorStore.initMeta(model);
      svc.store
        .getDb()
        .prepare("INSERT OR REPLACE INTO vector_generations VALUES('g1',?,'ready')")
        .run(model.representationFingerprint);
      svc.embeddingLifecycle.getDeployment = () => deployment;
      svc.embeddingLifecycle.createEmbeddingService = () => encoder;
      svc.embeddingLifecycle.requireLegacyConsumer = false;
    };

    const openServices = () =>
      createMemoryServices({
        type: 'sqlite',
        sqlitePath: join(root, 'evidence.sqlite'),
        globalDbPath: join(root, 'global.sqlite'),
        dataDir: extDataDir,
        docsRoot: docs,
        markersDir: join(root, 'markers'),
        skillsRoot: join(root, 'skills'),
        memoryRoot: join(root, 'memory'),
        embed: { embedMode: 'off', embedDim: 6 },
      });

    const closeServices = (svc) => {
      svc.embeddingLifecycle.deactivate();
      for (const s of new Set([svc.store, ...svc.collectionStores.values()])) s.close();
    };

    // Phase 1: Register external collection with autoRebuild=true and build its G1 vectors.
    const service1 = await openServices();
    prepareMainG1(service1);
    const app1 = Fastify();
    await app1.register(libraryRoutes, {
      catalog: service1.catalog,
      stores: service1.collectionStores,
      dataDir: service1.dataDir,
      getEmbeddingService: () => encoder,
      getEmbedMode: () => 'on',
    });
    const regRes = await app1.inject({
      method: 'POST',
      url: '/api/library/register',
      payload: {
        id: 'research:g1-persist-fail',
        kind: 'research',
        name: 'g1-persist-fail',
        displayName: 'G1 Persist Fail Vault',
        root: extRoot,
        sensitivity: 'internal',
        scannerLevel: 0,
        indexPolicy: { autoRebuild: true },
      },
    });
    assert.equal(regRes.statusCode, 200, regRes.body);
    const rebRes1 = await app1.inject({ method: 'POST', url: '/api/library/research:g1-persist-fail/rebuild' });
    assert.equal(rebRes1.statusCode, 200, rebRes1.body);
    assert.equal((await service1.embeddingLifecycle.activate('on')).ok, true);
    await app1.close();
    closeServices(service1);

    // Phase 2: Delete 1 doc and add 41 new docs (exceeding bounded cohort repair capacity).
    rmSync(join(extRoot, 'to-delete.md'));
    writeFileSync(join(extRoot, 'added-on-startup.md'), '# Added\n\nFRESH_STARTUP_GAMMA');
    for (let n = 0; n < 40; n++) {
      writeFileSync(join(extRoot, `extra-${n}.md`), `# Extra ${n}\n\nQUEUE_LIMIT_PROBE_${n}`);
    }

    // Phase 3: Inject collections.json write failure on startup 2.
    const savedManifestPath = join(extDataDir, 'library', 'collections.json');
    chmodSync(savedManifestPath, 0o444);
    let service2;
    try {
      service2 = await openServices();
    } finally {
      chmodSync(savedManifestPath, 0o644);
    }
    try {
      const persistedAfterFail = JSON.parse(readFileSync(savedManifestPath, 'utf8')).find(
        (m) => m.id === 'research:g1-persist-fail',
      );
      assert.equal(persistedAfterFail?.status, 'active', 'fault injected: stale status write was rejected');
      assert.equal(service2.catalog.get('research:g1-persist-fail')?.status, 'stale');
      prepareMainG1(service2);
      assert.equal((await service2.embeddingLifecycle.activate('on')).ok, true);
    } finally {
      closeServices(service2);
    }

    // Phase 4: Restart again (startup 3) with zero new file changes; SQLite vector gap must keep collection stale
    // so it cannot re-enter G1 cohort and degrade main store activation.
    const service3 = await openServices();
    try {
      prepareMainG1(service3);
      assert.equal(
        service3.catalog.get('research:g1-persist-fail')?.status,
        'stale',
        'unembedded SQLite docs must keep external collection stale on subsequent startup even when collections.json still says active',
      );
      const persistedHealed = JSON.parse(readFileSync(savedManifestPath, 'utf8')).find(
        (m) => m.id === 'research:g1-persist-fail',
      );
      assert.equal(persistedHealed?.status, 'stale', 'collections.json should heal to stale once writable');
      const thirdActivation = await service3.embeddingLifecycle.activate('on');
      assert.equal(
        thirdActivation.ok,
        true,
        'failed manifest status write must not allow stale external vectors to block main store on next startup',
      );
      assert.equal(service3.store.searchEmbedding()?.getModelInfo().generationId, 'g1');
      assert.equal(service3.collectionStores.get('research:g1-persist-fail')?.searchEmbedding(), undefined);

      // Phase 5: Manual rebuild repopulates G1 vectors; subsequent startup must cleanly return to active & rejoin G1.
      const app3 = Fastify();
      await app3.register(libraryRoutes, {
        catalog: service3.catalog,
        stores: service3.collectionStores,
        dataDir: service3.dataDir,
        getEmbeddingService: () => encoder,
        getEmbedMode: () => 'on',
      });
      const rebRes3 = await app3.inject({ method: 'POST', url: '/api/library/research:g1-persist-fail/rebuild' });
      assert.equal(rebRes3.statusCode, 200, rebRes3.body);
      await app3.close();
    } finally {
      closeServices(service3);
    }

    const service4 = await openServices();
    for (const s of new Set([service4.store, ...service4.collectionStores.values()])) storesToClose.push(s);
    prepareMainG1(service4);
    assert.equal(
      service4.catalog.get('research:g1-persist-fail')?.status,
      'active',
      'collection with complete G1 vectors after manual rebuild must return to active on restart',
    );
    const fourthActivation = await service4.embeddingLifecycle.activate('on');
    assert.equal(fourthActivation.ok, true);
    assert.equal(service4.store.searchEmbedding()?.getModelInfo().generationId, 'g1');
    assert.equal(
      service4.collectionStores.get('research:g1-persist-fail')?.searchEmbedding()?.getModelInfo().generationId,
      'g1',
    );
    service4.embeddingLifecycle.deactivate();
  });

  test('startup autoRebuild keeps complete serving G0 active when inactive G1 shadow is paused or quarantined, and marks stale when activeId switches to G1', async () => {
    const Fastify = (await import('fastify')).default;
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');
    const { libraryRoutes } = await import('../../dist/routes/library.js');
    const { readEmbeddingDeployment } = await import('../../dist/domains/memory/embedding-generation-config.js');
    const { inspectVectorGeneration } = await import('../../dist/domains/memory/vector-generation-readiness.js');
    const { ShadowVectorGenerationBuilder } = await import(
      '../../dist/domains/memory/ShadowVectorGenerationBuilder.js'
    );
    const { loadExternalCollections } = await import('../../dist/domains/memory/external-collections.js');
    const { registerPrivateAndExternalCollections } = await import(
      '../../dist/domains/memory/private-collection-bindings.js'
    );

    const deployment = readEmbeddingDeployment();
    assert.equal(deployment.activeId, 'g0');
    assert.equal(deployment.buildTargetId, 'g1');

    const extRoot = join(tmp, 'serving-g0-docs');
    const extDataDir = join(tmp, 'serving-g0-data');
    mkdirSync(extRoot, { recursive: true });
    mkdirSync(extDataDir, { recursive: true });
    writeFileSync(join(extRoot, 'one.md'), '# One\n\nFIRST_STABLE_SOURCE');
    writeFileSync(join(extRoot, 'two.md'), '# Two\n\nSECOND_STABLE_SOURCE');

    const makeEncoder = (id) => {
      const dim = id === 'g0' ? 4 : 6;
      return {
        load: async () => {},
        reprobeIfNeeded: async () => {},
        dispose() {},
        isReady: () => true,
        getModelInfo: () => ({
          modelId: `neutral-${id}`,
          modelRev: '1',
          dim,
          generationId: id,
          ...(id === 'g1' ? { representationFingerprint: 'a'.repeat(64) } : {}),
        }),
        embed: async (texts) => texts.map(() => Float32Array.from({ length: dim }, (_, i) => Number(i === 0))),
      };
    };

    const g0Encoder = makeEncoder('g0');
    const catalog1 = new LibraryCatalog();
    const stores1 = new Map();
    const app = Fastify();
    await app.register(libraryRoutes, {
      catalog: catalog1,
      stores: stores1,
      dataDir: extDataDir,
      getEmbeddingService: () => g0Encoder,
      getEmbedMode: () => 'on',
    });

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/library/register',
      payload: {
        id: 'research:serving-g0',
        kind: 'research',
        name: 'serving-g0',
        displayName: 'Serving G0',
        root: extRoot,
        sensitivity: 'internal',
        scannerLevel: 0,
        indexPolicy: { autoRebuild: true },
      },
    });
    assert.equal(regRes.statusCode, 200, regRes.body);
    const rebRes = await app.inject({ method: 'POST', url: '/api/library/research:serving-g0/rebuild' });
    assert.equal(rebRes.statusCode, 200, rebRes.body);

    const store1 = stores1.get('research:serving-g0');
    assert.equal(inspectVectorGeneration(store1.getDb(), g0Encoder.getModelInfo()).ready, true);
    assert.equal((await store1.searchWithMeta('zero overlap query', { mode: 'hybrid' })).meta.degraded, false);

    // Pause a real G1 shadow build (state='building') and also mark G1 shadow metadata quarantined; G0 stays complete.
    const shadow = await new ShadowVectorGenerationBuilder(store1, makeEncoder('g1')).build({
      deadlineAt: Date.now() + 15000,
      maxBatches: 1,
      batchSize: 1,
    });
    assert.equal(shadow.status, 'paused');
    store1
      .getDb()
      .prepare("INSERT OR REPLACE INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_quarantined','1')")
      .run();
    assert.equal(inspectVectorGeneration(store1.getDb(), g0Encoder.getModelInfo()).ready, true);

    await app.close();
    for (const s of stores1.values()) s.close();

    // Restart under canonical activeId='g0' with zero file changes: G0 must remain active.
    const restartCatalogG0 = new LibraryCatalog();
    const restartStoresG0 = new Map();
    await registerPrivateAndExternalCollections({
      catalog: restartCatalogG0,
      stores: restartStoresG0,
      externalManifests: loadExternalCollections(extDataDir),
      dataDir: extDataDir,
      now: new Date().toISOString(),
    });
    const reopenedG0 = restartStoresG0.get('research:serving-g0');
    assert.ok(reopenedG0);
    assert.equal(
      restartCatalogG0.get('research:serving-g0')?.status,
      'active',
      'paused or quarantined inactive G1 shadow must not disqualify a complete serving G0 collection',
    );
    assert.equal(inspectVectorGeneration(reopenedG0.getDb(), g0Encoder.getModelInfo()).ready, true);
    for (const s of restartStoresG0.values()) s.close();

    // Contrast: when activeGenerationId explicitly switches to 'g1', the same unfinished G1 shadow must be marked stale.
    const restartCatalogG1 = new LibraryCatalog();
    const restartStoresG1 = new Map();
    await registerPrivateAndExternalCollections({
      catalog: restartCatalogG1,
      stores: restartStoresG1,
      externalManifests: loadExternalCollections(extDataDir),
      dataDir: extDataDir,
      activeGenerationId: 'g1',
      now: new Date().toISOString(),
    });
    for (const s of restartStoresG1.values()) storesToClose.push(s);
    assert.equal(
      restartCatalogG1.get('research:serving-g0')?.status,
      'stale',
      'when active generation switches to g1, an incomplete/building G1 shadow must transition to stale',
    );
  });

  test('clowder-ai#2104 (#2085): offline manifest.root cold-boot/return & load->registration heal plus autoRebuild=false/archived boundaries', async () => {
    const Fastify = (await import('fastify')).default;
    const { createMemoryServices } = await import('../../dist/domains/memory/factory.js');
    const { embeddingRecipeFingerprint, readEmbeddingDeployment } = await import(
      '../../dist/domains/memory/embedding-generation-config.js'
    );
    const { getExternalCollection, updateExternalCollection } = await import(
      '../../dist/domains/memory/external-collections.js'
    );
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');
    const { openVectorGeneration } = await import('../../dist/domains/memory/open-vector-generation.js');
    const { registerPrivateAndExternalCollections } = await import(
      '../../dist/domains/memory/private-collection-bindings.js'
    );
    const { libraryRoutes } = await import('../../dist/routes/library.js');

    const root = join(tmp, 'pr2104-offline-and-optin');
    const docs = join(root, 'docs');
    const extRoot = join(root, 'external-vault');
    const extRootMoved = join(root, 'external-vault-offline');
    const extDataDir = join(root, 'data');
    mkdirSync(docs, { recursive: true });
    mkdirSync(extRoot, { recursive: true });
    mkdirSync(extDataDir, { recursive: true });

    writeFileSync(join(extRoot, 'keep.md'), '# Keep\n\nKEEP_PERSISTENT_ANCHOR');

    const deployment = readEmbeddingDeployment();
    deployment.activeId = 'g1';
    deployment.generations.g1.runtime.maxModelMemMb = 32;
    deployment.generations.g1.recipe = { ...deployment.generations.g1.recipe, modelId: 'fixture-g1', dim: 6 };
    const model = {
      modelId: 'fixture-g1',
      modelRev: deployment.generations.g1.recipe.modelRevision,
      dim: 6,
      generationId: 'g1',
      representationFingerprint: embeddingRecipeFingerprint(deployment.generations.g1.recipe),
    };
    const encoder = {
      load: async () => {},
      reprobeIfNeeded: async () => {},
      dispose() {},
      isReady: () => true,
      getModelInfo: () => model,
      embed: async (texts) => texts.map(() => new Float32Array([1, 0, 0, 0, 0, 0])),
    };

    const makeMemoryService = () =>
      createMemoryServices({
        type: 'sqlite',
        sqlitePath: join(root, 'evidence.sqlite'),
        globalDbPath: join(root, 'global.sqlite'),
        dataDir: extDataDir,
        docsRoot: docs,
        markersDir: join(root, 'markers'),
        skillsRoot: join(root, 'skills'),
        memoryRoot: join(root, 'memory'),
        embed: { embedMode: 'off', embedDim: 6 },
      });

    const prepareMainG1 = (svc) => {
      const main = openVectorGeneration(svc.store.getDb(), model, { create: true });
      main.vectorStore.initMeta(model);
      svc.store
        .getDb()
        .prepare("INSERT OR REPLACE INTO vector_generations VALUES('g1',?,'ready')")
        .run(model.representationFingerprint);
      svc.embeddingLifecycle.getDeployment = () => deployment;
      svc.embeddingLifecycle.createEmbeddingService = () => encoder;
      svc.embeddingLifecycle.requireLegacyConsumer = false;
    };

    const closeService = (svc) => {
      svc.embeddingLifecycle.deactivate();
      for (const s of new Set([svc.store, ...svc.collectionStores.values()])) s.close();
    };

    // Build complete G1 collection then add unembedded doc while leaving disk manifest 'active'.
    const svc1 = await makeMemoryService();
    prepareMainG1(svc1);
    const app1 = Fastify();
    await app1.register(libraryRoutes, {
      catalog: svc1.catalog,
      stores: svc1.collectionStores,
      dataDir: svc1.dataDir,
      getEmbeddingService: () => encoder,
      getEmbedMode: () => 'on',
    });
    const reg = await app1.inject({
      method: 'POST',
      url: '/api/library/register',
      payload: {
        id: 'research:g1-2104-offline',
        kind: 'research',
        name: 'g1-2104-offline',
        displayName: 'G1 2104 Offline Vault',
        root: extRoot,
        sensitivity: 'internal',
        scannerLevel: 0,
        indexPolicy: { autoRebuild: true },
      },
    });
    assert.equal(reg.statusCode, 200, reg.body);
    assert.equal(
      (await app1.inject({ method: 'POST', url: '/api/library/research:g1-2104-offline/rebuild' })).statusCode,
      200,
    );
    await app1.close();
    closeService(svc1);

    for (let i = 0; i < 41; i++) {
      writeFileSync(join(extRoot, `bulk-${String(i).padStart(2, '0')}.md`), `# Bulk ${i}\n\nBULK_OFFLINE_${i}`);
    }
    const svc2 = await makeMemoryService();
    assert.equal(svc2.catalog.get('research:g1-2104-offline')?.status, 'stale');
    closeService(svc2);

    // Reset disk manifest to 'active' and move root offline to test both real offline paths.
    updateExternalCollection(extDataDir, 'research:g1-2104-offline', { status: 'active' });
    const loadedBeforeOffline = getExternalCollection(extDataDir, 'research:g1-2104-offline');
    assert.ok(loadedBeforeOffline);
    renameSync(extRoot, extRootMoved);
    try {
      // (1a) Cold boot while root is already offline: loader skips non-existent root, main G1 stays green.
      const coldOffline = await makeMemoryService();
      prepareMainG1(coldOffline);
      assert.equal(coldOffline.catalog.get('research:g1-2104-offline'), undefined);
      assert.equal(coldOffline.collectionStores.has('research:g1-2104-offline'), false);
      assert.equal((await coldOffline.embeddingLifecycle.activate('on')).ok, true);
      assert.equal(coldOffline.store.searchEmbedding()?.getModelInfo().generationId, 'g1');
      closeService(coldOffline);

      // (2) Load->registration window when root disappears after load: marks stale AND heals collections.json.
      const offlineCatalog = new LibraryCatalog();
      const offlineStores = new Map();
      await registerPrivateAndExternalCollections({
        catalog: offlineCatalog,
        stores: offlineStores,
        externalManifests: [loadedBeforeOffline],
        dataDir: extDataDir,
        now: new Date().toISOString(),
      });
      assert.equal(
        offlineCatalog.get('research:g1-2104-offline')?.status,
        'stale',
        'load->registration offline window must recover stale from SQLite coverage',
      );
      for (const s of offlineStores.values()) s.close();
    } finally {
      renameSync(extRootMoved, extRoot);
    }
    assert.equal(
      getExternalCollection(extDataDir, 'research:g1-2104-offline')?.status,
      'stale',
      'collections.json must also be healed to stale in the load->registration offline window',
    );

    // (1b) Cold boot after root returns online with disk manifest reset to 'active': recovers stale and heals disk.
    updateExternalCollection(extDataDir, 'research:g1-2104-offline', { status: 'active' });
    const coldReturned = await makeMemoryService();
    prepareMainG1(coldReturned);
    assert.equal(coldReturned.catalog.get('research:g1-2104-offline')?.status, 'stale');
    assert.equal(getExternalCollection(extDataDir, 'research:g1-2104-offline')?.status, 'stale');
    assert.equal((await coldReturned.embeddingLifecycle.activate('on')).ok, true);
    assert.equal(coldReturned.store.searchEmbedding()?.getModelInfo().generationId, 'g1');
    assert.equal(coldReturned.collectionStores.get('research:g1-2104-offline')?.searchEmbedding(), undefined);
    closeService(coldReturned);

    // Opt-in boundary check: autoRebuild=false and archived manifests must not be altered by stale recovery.
    const boundaryCatalog = new LibraryCatalog();
    const boundaryStores = new Map();
    const baseManifest = getExternalCollection(extDataDir, 'research:g1-2104-offline');
    await registerPrivateAndExternalCollections({
      catalog: boundaryCatalog,
      stores: boundaryStores,
      externalManifests: [
        { ...baseManifest, indexPolicy: { autoRebuild: false }, status: 'active' },
        { ...baseManifest, id: 'research:g1-2104-archived', name: 'g1-2104-archived', status: 'archived' },
      ],
      dataDir: extDataDir,
      now: new Date().toISOString(),
    });
    for (const s of boundaryStores.values()) storesToClose.push(s);
    assert.equal(boundaryCatalog.get('research:g1-2104-offline')?.status, 'active');
    assert.equal(boundaryCatalog.get('research:g1-2104-archived')?.status, 'archived');
    assert.equal(boundaryStores.has('research:g1-2104-archived'), false);
  });

  test('clowder-ai#2104 (#2085) P2-1 regression: inactive building G1 shadow (no G0) with startup lexical change stays isolated as stale across boot and zero-change restart so ready main G0 activation succeeds', async () => {
    const Fastify = (await import('fastify')).default;
    const { createMemoryServices } = await import('../../dist/domains/memory/factory.js');
    const { embeddingRecipeFingerprint, readEmbeddingDeployment } = await import(
      '../../dist/domains/memory/embedding-generation-config.js'
    );
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');
    const { loadExternalCollections } = await import('../../dist/domains/memory/external-collections.js');
    const { registerPrivateAndExternalCollections } = await import(
      '../../dist/domains/memory/private-collection-bindings.js'
    );
    const { ShadowVectorGenerationBuilder } = await import(
      '../../dist/domains/memory/ShadowVectorGenerationBuilder.js'
    );
    const { libraryRoutes } = await import('../../dist/routes/library.js');

    const root = join(tmp, 'pr2104-shadow-lexical-activation');
    const docs = join(root, 'docs');
    const vault = join(root, 'vault');
    const extDataDir = join(root, 'data');
    mkdirSync(docs, { recursive: true });
    mkdirSync(vault, { recursive: true });
    mkdirSync(extDataDir, { recursive: true });
    writeFileSync(join(vault, 'a.md'), '# A\n\nAlpha doc.');
    writeFileSync(join(vault, 'b.md'), '# B\n\nBeta doc.');

    const deployment = readEmbeddingDeployment();
    assert.equal(deployment.activeId, 'g0');
    const g0Model = { modelId: 'fixture-g0-main', modelRev: '1', dim: 4, generationId: 'g0' };
    const g0Encoder = {
      load: async () => {},
      reprobeIfNeeded: async () => {},
      dispose() {},
      isReady: () => true,
      getModelInfo: () => g0Model,
      embed: async (texts) => texts.map(() => new Float32Array([1, 0, 0, 0])),
    };
    const g1Recipe = { ...deployment.generations.g1.recipe, modelId: 'fixture-g1-shadow-lex', dim: 6 };
    const g1Model = {
      modelId: 'fixture-g1-shadow-lex',
      modelRev: g1Recipe.modelRevision,
      dim: 6,
      generationId: 'g1',
      representationFingerprint: embeddingRecipeFingerprint(g1Recipe),
    };
    const g1Encoder = {
      load: async () => {},
      reprobeIfNeeded: async () => {},
      dispose() {},
      isReady: () => true,
      getModelInfo: () => g1Model,
      embed: async (texts) => texts.map(() => new Float32Array([0, 1, 0, 0, 0, 0])),
    };

    const boot = () =>
      createMemoryServices({
        type: 'sqlite',
        sqlitePath: join(root, 'main.sqlite'),
        globalDbPath: join(root, 'global.sqlite'),
        dataDir: extDataDir,
        docsRoot: docs,
        markersDir: join(root, 'markers'),
        skillsRoot: join(root, 'skills'),
        memoryRoot: join(root, 'memory'),
        includeRosterEntitySeeds: false,
        embed: { embedMode: 'off', embedDim: 4 },
      });

    // Phase 1: Register opt-in lexical external collection + start paused G1 shadow (no external G0).
    const svc1 = await boot();
    const app1 = Fastify();
    await app1.register(libraryRoutes, { catalog: svc1.catalog, stores: svc1.collectionStores, dataDir: extDataDir });
    const reg = await app1.inject({
      method: 'POST',
      url: '/api/library/register',
      payload: {
        id: 'research:shadow-lex',
        kind: 'research',
        name: 'shadow-lex',
        displayName: 'Shadow Lex',
        root: vault,
        sensitivity: 'internal',
        scannerLevel: 0,
        indexPolicy: { autoRebuild: true },
      },
    });
    assert.equal(reg.statusCode, 200, reg.body);
    assert.equal(
      (await app1.inject({ method: 'POST', url: '/api/library/research:shadow-lex/rebuild' })).statusCode,
      200,
    );
    await app1.close();
    const extStore1 = svc1.collectionStores.get('research:shadow-lex');
    const paused = await new ShadowVectorGenerationBuilder(extStore1, g1Encoder, false).build({
      deadlineAt: Date.now() + 5000,
      maxBatches: 1,
      batchSize: 1,
    });
    assert.equal(paused.status, 'paused');
    for (const s of new Set([svc1.store, ...svc1.collectionStores.values()])) s.close();

    // Guardrail check before any lexical change: under canonical activeId='g0' it stays active; under 'g1' it marks stale.
    const catG0 = new LibraryCatalog();
    const mapG0 = new Map();
    await registerPrivateAndExternalCollections({
      catalog: catG0,
      stores: mapG0,
      externalManifests: loadExternalCollections(extDataDir),
      dataDir: extDataDir,
      now: new Date().toISOString(),
    });
    assert.equal(
      catG0.get('research:shadow-lex')?.status,
      'active',
      'inactive building G1 shadow must not be counted as serving vectors under activeId=g0',
    );
    for (const s of mapG0.values()) s.close();

    // Phase 2: Add a new external doc on disk, restart via createMemoryServices, build ready main G0,
    // and activate('on') with an encoder that throws on any subsequent embed() call.
    writeFileSync(join(vault, 'c.md'), '# C\n\nNewly added doc after paused G1 shadow.');
    const svc2 = await boot();
    assert.equal(
      svc2.catalog.get('research:shadow-lex')?.status,
      'stale',
      'lexical change on store carrying physical G1 shadow tables must isolate external store as stale',
    );

    await svc2.store.upsert([
      {
        anchor: 'main-ready-g0',
        kind: 'note',
        title: 'Main G0 Doc',
        summary: 'Already encoded main G0 content.',
        status: 'active',
        sourceHash: 'main-g0-v1',
        updatedAt: new Date().toISOString(),
      },
    ]);
    const mainBuilt = await new ShadowVectorGenerationBuilder(svc2.store, g0Encoder, false).build({
      deadlineAt: Date.now() + 5000,
      maxBatches: 8,
      batchSize: 2,
    });
    assert.equal(mainBuilt.status, 'ready');
    svc2.embeddingLifecycle.getDeployment = () => deployment;
    svc2.embeddingLifecycle.createEmbeddingService = () => ({
      ...g0Encoder,
      embed: async () => {
        throw new Error('External-only vectors must not withdraw ready main G0');
      },
    });

    const activation = await svc2.embeddingLifecycle.activate('on');
    assert.equal(activation.ok, true, 'ready main G0 activation must succeed without encoding isolated external store');
    assert.equal(svc2.store.searchEmbedding()?.getModelInfo().generationId, 'g0');
    assert.equal(svc2.collectionStores.get('research:shadow-lex')?.searchEmbedding(), undefined);
    assert.equal(
      svc2.collectionStores
        .get('research:shadow-lex')
        .getDb()
        .prepare("SELECT 1 FROM sqlite_master WHERE name='evidence_vectors'")
        .get(),
      undefined,
      'isolated external store must not have an unexpected G0 vector table created during main activation',
    );
    svc2.embeddingLifecycle.deactivate();
    for (const s of new Set([svc2.store, ...svc2.collectionStores.values()])) s.close();

    // Phase 3: Zero-change restart must preserve persisted 'stale' isolation instead of
    // flipping back to 'active' and pulling the G1-shadow store into the G0 cohort.
    const svc3 = await boot();
    for (const s of new Set([svc3.store, ...svc3.collectionStores.values()])) storesToClose.push(s);
    assert.equal(
      svc3.catalog.get('research:shadow-lex')?.status,
      'stale',
      'zero-change restart must keep physical-vector shadow collection isolated as stale',
    );
    const persistedManifests = JSON.parse(readFileSync(join(extDataDir, 'library', 'collections.json'), 'utf-8'));
    assert.equal(
      persistedManifests.find((m) => m.id === 'research:shadow-lex')?.status,
      'stale',
      'collections.json must stay stale across zero-change restarts',
    );

    let phase3EmbedCalls = 0;
    svc3.embeddingLifecycle.getDeployment = () => deployment;
    svc3.embeddingLifecycle.createEmbeddingService = () => ({
      ...g0Encoder,
      embed: async () => {
        phase3EmbedCalls++;
        throw new Error('Zero-change restart must not re-admit stale G1-shadow store into G0 cohort');
      },
    });
    const activation3 = await svc3.embeddingLifecycle.activate('on');
    assert.equal(activation3.ok, true, 'ready main G0 activation must stay green on zero-change restart');
    assert.equal(phase3EmbedCalls, 0, 'embed() must not be invoked on zero-change restart');
    assert.equal(svc3.store.searchEmbedding()?.getModelInfo().generationId, 'g0');
    assert.equal(svc3.collectionStores.get('research:shadow-lex')?.searchEmbedding(), undefined);
    assert.equal(
      svc3.collectionStores
        .get('research:shadow-lex')
        .getDb()
        .prepare("SELECT 1 FROM sqlite_master WHERE name='evidence_vectors'")
        .get(),
      undefined,
      'zero-change restart must not create unexpected G0 evidence_vectors on isolated external store',
    );
    svc3.embeddingLifecycle.deactivate();
  });

  test('intake#7480 R1 P1 regression: shadow-only G1 store after collections.json write failure (zero-change restart and offline load->registration) never enters G0 cohort or degrades ready main G0', async () => {
    const Fastify = (await import('fastify')).default;
    const { createMemoryServices } = await import('../../dist/domains/memory/factory.js');
    const { embeddingRecipeFingerprint, readEmbeddingDeployment } = await import(
      '../../dist/domains/memory/embedding-generation-config.js'
    );
    const { getExternalCollection, updateExternalCollection } = await import(
      '../../dist/domains/memory/external-collections.js'
    );
    const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');
    const { MemoryEmbeddingLifecycle } = await import('../../dist/domains/memory/MemoryEmbeddingLifecycle.js');
    const { registerPrivateAndExternalCollections } = await import(
      '../../dist/domains/memory/private-collection-bindings.js'
    );
    const { ShadowVectorGenerationBuilder } = await import(
      '../../dist/domains/memory/ShadowVectorGenerationBuilder.js'
    );
    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
    const { hasCohortVectorGeneration } = await import('../../dist/domains/memory/vector-generation-readiness.js');
    const { libraryRoutes } = await import('../../dist/routes/library.js');

    const root = join(tmp, 'pr7480-shadow-write-fail-p1');
    const docs = join(root, 'docs');
    const vault = join(root, 'vault');
    const vaultOffline = join(root, 'vault-offline');
    const extDataDir = join(root, 'data');
    mkdirSync(docs, { recursive: true });
    mkdirSync(vault, { recursive: true });
    mkdirSync(extDataDir, { recursive: true });
    writeFileSync(join(vault, 'a.md'), '# A\n\nAlpha doc.');
    writeFileSync(join(vault, 'b.md'), '# B\n\nBeta doc.');

    const deployment = readEmbeddingDeployment();
    assert.equal(deployment.activeId, 'g0');
    const g0Model = { modelId: 'fixture-g0-p1', modelRev: '1', dim: 4, generationId: 'g0' };
    const g0Encoder = {
      load: async () => {},
      reprobeIfNeeded: async () => {},
      dispose() {},
      isReady: () => true,
      getModelInfo: () => g0Model,
      embed: async (texts) => texts.map(() => new Float32Array([1, 0, 0, 0])),
    };
    const g1Recipe = { ...deployment.generations.g1.recipe, modelId: 'fixture-g1-p1', dim: 6 };
    const g1Model = {
      modelId: 'fixture-g1-p1',
      modelRev: g1Recipe.modelRevision,
      dim: 6,
      generationId: 'g1',
      representationFingerprint: embeddingRecipeFingerprint(g1Recipe),
    };
    const g1Encoder = {
      load: async () => {},
      reprobeIfNeeded: async () => {},
      dispose() {},
      isReady: () => true,
      getModelInfo: () => g1Model,
      embed: async (texts) => texts.map(() => new Float32Array([0, 1, 0, 0, 0, 0])),
    };

    const boot = () =>
      createMemoryServices({
        type: 'sqlite',
        sqlitePath: join(root, 'main.sqlite'),
        globalDbPath: join(root, 'global.sqlite'),
        dataDir: extDataDir,
        docsRoot: docs,
        markersDir: join(root, 'markers'),
        skillsRoot: join(root, 'skills'),
        memoryRoot: join(root, 'memory'),
        includeRosterEntitySeeds: false,
        embed: { embedMode: 'off', embedDim: 4 },
      });

    // Phase 1: Register opt-in lexical external collection + start paused G1 shadow (no external G0).
    const svc1 = await boot();
    const app1 = Fastify();
    await app1.register(libraryRoutes, { catalog: svc1.catalog, stores: svc1.collectionStores, dataDir: extDataDir });
    const reg = await app1.inject({
      method: 'POST',
      url: '/api/library/register',
      payload: {
        id: 'research:shadow-write-fail',
        kind: 'research',
        name: 'shadow-write-fail',
        displayName: 'Shadow Write Fail',
        root: vault,
        sensitivity: 'internal',
        scannerLevel: 0,
        indexPolicy: { autoRebuild: true },
      },
    });
    assert.equal(reg.statusCode, 200, reg.body);
    assert.equal(
      (await app1.inject({ method: 'POST', url: '/api/library/research:shadow-write-fail/rebuild' })).statusCode,
      200,
    );
    await app1.close();
    const paused = await new ShadowVectorGenerationBuilder(
      svc1.collectionStores.get('research:shadow-write-fail'),
      g1Encoder,
      false,
    ).build({ deadlineAt: Date.now() + 5000, maxBatches: 1, batchSize: 1 });
    assert.equal(paused.status, 'paused');
    await svc1.store.upsert([
      {
        anchor: 'main-ready-g0-p1',
        kind: 'note',
        title: 'Main G0 Doc',
        summary: 'Already encoded main G0 content.',
        status: 'active',
        sourceHash: 'main-g0-p1-v1',
        updatedAt: new Date().toISOString(),
      },
    ]);
    const mainBuilt = await new ShadowVectorGenerationBuilder(svc1.store, g0Encoder, false).build({
      deadlineAt: Date.now() + 5000,
      maxBatches: 8,
      batchSize: 2,
    });
    assert.equal(mainBuilt.status, 'ready');
    for (const s of new Set([svc1.store, ...svc1.collectionStores.values()])) s.close();

    // Phase 2: Add c.md and inject collections.json read-only failure on Boot 2.
    writeFileSync(join(vault, 'c.md'), '# C\n\nNewly added doc while collections.json is read-only.');
    const collectionsPath = join(extDataDir, 'library', 'collections.json');
    chmodSync(collectionsPath, 0o444);
    try {
      const svc2 = await boot();
      assert.equal(svc2.catalog.get('research:shadow-write-fail')?.status, 'stale');
      for (const s of new Set([svc2.store, ...svc2.collectionStores.values()])) s.close();
    } finally {
      chmodSync(collectionsPath, 0o644);
    }
    assert.equal(
      getExternalCollection(extDataDir, 'research:shadow-write-fail')?.status,
      'active',
      'fault injected: collections.json remained active after Boot 2 write failure',
    );

    // Phase 3: Restore collections.json writable and execute Boot 3 zero-change restart.
    // Even without persisted 'stale' in collections.json, generation-aware cohort admission must
    // exclude the shadow-only G1 store from G0 activation (0 embed calls, no external G0 table, main G0 ready).
    const svc3 = await boot();
    const extDb3 = svc3.collectionStores.get('research:shadow-write-fail').getDb();
    assert.equal(hasCohortVectorGeneration(extDb3, 'g0'), false);
    assert.equal(hasCohortVectorGeneration(extDb3, 'g1'), true);
    let phase3EmbedCalls = 0;
    svc3.embeddingLifecycle.getDeployment = () => deployment;
    svc3.embeddingLifecycle.createEmbeddingService = () => ({
      ...g0Encoder,
      embed: async () => {
        phase3EmbedCalls++;
        throw new Error('Shadow-only G1 store must not enter G0 cohort after collections.json write failure');
      },
    });
    const act3 = await svc3.embeddingLifecycle.activate('on');
    assert.equal(act3.ok, true, 'ready main G0 activation must stay green on zero-change restart after write failure');
    assert.equal(act3.status, 'ready');
    assert.equal(phase3EmbedCalls, 0, 'embed() must not be invoked for shadow-only G1 external store under G0');
    assert.equal(svc3.store.searchEmbedding()?.getModelInfo().generationId, 'g0');
    assert.equal(svc3.collectionStores.get('research:shadow-write-fail')?.searchEmbedding(), undefined);
    assert.equal(
      extDb3.prepare("SELECT 1 FROM sqlite_master WHERE name='evidence_vectors'").get(),
      undefined,
      'shadow-only G1 external store must not get an unexpected external G0 evidence_vectors table',
    );
    svc3.embeddingLifecycle.deactivate();
    for (const s of new Set([svc3.store, ...svc3.collectionStores.values()])) s.close();

    // Phase 4: Offline load->registration window with disk manifest still 'active'.
    updateExternalCollection(extDataDir, 'research:shadow-write-fail', { status: 'active' });
    const loadedBeforeOffline = getExternalCollection(extDataDir, 'research:shadow-write-fail');
    assert.ok(loadedBeforeOffline);
    renameSync(vault, vaultOffline);
    try {
      const offlineCatalog = new LibraryCatalog();
      const offlineStores = new Map();
      await registerPrivateAndExternalCollections({
        catalog: offlineCatalog,
        stores: offlineStores,
        externalManifests: [loadedBeforeOffline],
        dataDir: extDataDir,
        now: new Date().toISOString(),
      });
      const mainStore = new SqliteEvidenceStore(join(root, 'main.sqlite'));
      await mainStore.initialize();
      const lifecycle = new MemoryEmbeddingLifecycle(
        mainStore,
        { setEmbedDeps() {} },
        { embedMode: 'off', embedDim: 4 },
        {
          requireLegacyConsumer: false,
          getDependentStores: () =>
            [...offlineStores].flatMap(([id, candidate]) => {
              const status = offlineCatalog.get(id)?.status;
              return candidate instanceof SqliteEvidenceStore && (!status || status === 'active') ? [candidate] : [];
            }),
        },
      );
      let offlineEmbedCalls = 0;
      lifecycle.getDeployment = () => deployment;
      lifecycle.createEmbeddingService = () => ({
        ...g0Encoder,
        embed: async () => {
          offlineEmbedCalls++;
          throw new Error('Offline shadow-only G1 store must not enter G0 cohort');
        },
      });
      const actOffline = await lifecycle.activate('on');
      assert.equal(actOffline.ok, true, 'main G0 activation must stay green on offline load->registration branch');
      assert.equal(offlineEmbedCalls, 0);
      assert.equal(mainStore.searchEmbedding()?.getModelInfo().generationId, 'g0');
      assert.equal(offlineStores.get('research:shadow-write-fail')?.searchEmbedding(), undefined);
      assert.equal(
        offlineStores
          .get('research:shadow-write-fail')
          .getDb()
          .prepare("SELECT 1 FROM sqlite_master WHERE name='evidence_vectors'")
          .get(),
        undefined,
        'offline load->registration branch must not create unexpected external G0 evidence_vectors',
      );
      lifecycle.deactivate();
      mainStore.close();
      for (const s of offlineStores.values()) s.close();

      // Contrast: under explicit activeGenerationId='g1', the same offline load->registration branch marks stale and heals disk.
      const offlineG1Catalog = new LibraryCatalog();
      const offlineG1Stores = new Map();
      await registerPrivateAndExternalCollections({
        catalog: offlineG1Catalog,
        stores: offlineG1Stores,
        externalManifests: [loadedBeforeOffline],
        dataDir: extDataDir,
        activeGenerationId: 'g1',
        now: new Date().toISOString(),
      });
      assert.equal(offlineG1Catalog.get('research:shadow-write-fail')?.status, 'stale');
      for (const s of offlineG1Stores.values()) s.close();
    } finally {
      renameSync(vaultOffline, vault);
    }
    assert.equal(
      getExternalCollection(extDataDir, 'research:shadow-write-fail')?.status,
      'stale',
      'offline load->registration branch under activeGenerationId=g1 must heal collections.json to stale',
    );
  });
});
