import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createAutoDreamServices } from '../src/domains/auto-dream/AutoDreamServices.js';
import { resolveCollectionStorePath } from '../src/domains/memory/external-collections.js';
import type { IEvidenceStore } from '../src/domains/memory/interfaces.js';
import { LibraryCatalog } from '../src/domains/memory/LibraryCatalog.js';
import { refreshCanonicalProfileIndex } from '../src/domains/memory/private-collection-bindings.js';
import { SqliteEvidenceStore } from '../src/domains/memory/SqliteEvidenceStore.js';
import { namedAlphaPathFixture } from './helpers/named-alpha-path-fixture.js';

test('actual diary composition rejects a linked derived database before opening an outside file', async (t) => {
  const f = namedAlphaPathFixture(t);
  const path = resolveCollectionStorePath(f.data, 'world:diary');
  mkdirSync(dirname(path), { recursive: true });
  const outside = join(f.outside, 'diary.sqlite');
  symlinkSync(outside, path);
  let services: Awaited<ReturnType<typeof createAutoDreamServices>> | undefined;
  try {
    await assert.rejects(async () => {
      services = await createAutoDreamServices({
        dataDir: f.data,
        privateUserId: 'default-user',
        catalog: new LibraryCatalog(),
        collectionStores: new Map(),
      });
    }, /Named Alpha/);
  } finally {
    services?.close();
  }
  assert.equal(existsSync(outside), false);
});

test('profile first approval cannot hot-register a linked database even when the profile was absent at admission', async (t) => {
  const f = namedAlphaPathFixture(t);
  f.write(join(f.data, 'profiles/default-user/profile.md'), '# Synthetic profile');
  const path = resolveCollectionStorePath(f.data, 'domain:user-profile');
  mkdirSync(dirname(path), { recursive: true });
  const outside = join(f.outside, 'profile.sqlite');
  symlinkSync(outside, path);
  const stores = new Map<string, IEvidenceStore>();
  f.disposers.push(() => {
    for (const s of stores.values()) s.close();
  });
  const result = await refreshCanonicalProfileIndex(stores, new LibraryCatalog(), {
    dataDir: f.data,
    userId: 'default-user',
  });
  assert.equal(result.status, 'error');
  assert.equal(existsSync(outside), false);
});

for (const suffix of ['', '-wal', '-shm', '-journal']) {
  test(`all collection resolvers check the actual database${suffix || ' base'} before any creation`, (t) => {
    const f = namedAlphaPathFixture(t);
    const path = resolveCollectionStorePath(f.data, 'domain:late');
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(join(f.outside, 'uncreated.sqlite'), path + suffix);
    assert.throws(() => resolveCollectionStorePath(f.data, 'domain:late'), /Named Alpha/);
  });
}

test('the actual evidence-store open also rejects explicitly supplied outside paths', async (t) => {
  const f = namedAlphaPathFixture(t);
  const path = join(f.outside, 'explicit.sqlite');
  const store = new SqliteEvidenceStore(path);
  f.disposers.push(() => store.close());
  await assert.rejects(store.initialize(), /Named Alpha/);
  assert.equal(existsSync(path), false);
});

test('named private diary databases and first profile approval remain available', async (t) => {
  const f = namedAlphaPathFixture(t);
  const catalog = new LibraryCatalog();
  const stores = new Map<string, IEvidenceStore>();
  const diary = await createAutoDreamServices({
    dataDir: f.data,
    privateUserId: 'default-user',
    catalog,
    collectionStores: stores,
  });
  f.disposers.push(() => {
    diary.close();
    for (const s of stores.values()) s.close();
  });
  assert.equal(existsSync(resolveCollectionStorePath(f.data, 'world:diary')), true);
  f.write(join(f.data, 'profiles/default-user/profile.md'), '# Synthetic profile');
  const profile = await refreshCanonicalProfileIndex(stores, catalog, { dataDir: f.data, userId: 'default-user' });
  assert.equal(profile.status, 'registered');
  assert.ok(stores.has('domain:user-profile'));
  assert.equal(existsSync(resolveCollectionStorePath(f.data, 'domain:user-profile')), true);
});
