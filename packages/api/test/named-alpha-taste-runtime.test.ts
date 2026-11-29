import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { CanonicalTasteMemoryCueSource } from '../src/domains/memory/cue/sources/TasteMemoryCueSource.js';
import { TasteMemoryReader } from '../src/domains/memory/taste/TasteMemoryReader.js';
import { namedAlphaPathFixture } from './helpers/named-alpha-path-fixture.js';

function vignette(privateSource: boolean) {
  return `---\nwhen: 2026-11-22\nquotes: ["Synthetic approved judgment"]\nscene: Synthetic consumer input\ntags: [synthetic]\ndimension: architecture-aesthetics\nprivacy: ${privateSource ? 'sensitive' : 'public'}\n---\n`;
}

test('runtime taste reader keeps canonical public knowledge and excludes main private inputs', async (t) => {
  const f = namedAlphaPathFixture(t);
  const publicPath = 'docs/taste/vignettes/public.md';
  const privatePath = 'private/taste/private.md';
  f.write(join(f.main, publicPath), vignette(false));
  f.write(join(f.main, privatePath), vignette(true));
  const repository = { canonicalRoot: () => f.main, approvalLockKey: () => f.main };
  const reader = new TasteMemoryReader(repository, 'default-user');
  assert.equal((await reader.read({ ownerUserId: 'default-user', sourcePath: publicPath }))?.visibility, 'public');
  assert.equal(await reader.read({ ownerUserId: 'default-user', sourcePath: privatePath }), null);
  assert.equal(await reader.read({ ownerUserId: 'other-user', sourcePath: publicPath }), null);
});

test('runtime review taste cue uses only admitted public decisions', async (t) => {
  const f = namedAlphaPathFixture(t);
  f.write(join(f.main, 'docs/taste/vignettes/public.md'), vignette(false));
  f.write(join(f.main, 'private/taste/private.md'), vignette(true));
  const source = new CanonicalTasteMemoryCueSource(
    { canonicalRoot: () => f.main, approvalLockKey: () => f.main },
    'default-user',
  );
  const map = await source.resolve({
    ownerUserId: 'default-user',
    stage: 'review',
    selectedSkill: 'request-review',
    featureId: 'F125',
  });
  assert.equal(map?.visibility, 'owner_public');
  assert.ok(map);
  const result = await source.read({
    ownerUserId: 'default-user',
    anchor: 'taste-dimensions:architecture-aesthetics',
    expectedRevision: map.revision,
  });
  assert.equal(result.status, 'ok');
  if (result.status === 'ok') assert.equal((result.payload as { totalCount: number }).totalCount, 1);
});

test('a private taste repository wholly inside the instance still supports its owner', async (t) => {
  const f = namedAlphaPathFixture(t);
  const root = join(f.data, 'taste-source');
  const sourcePath = 'private/taste/private.md';
  f.write(join(root, sourcePath), vignette(true));
  const reader = new TasteMemoryReader({ canonicalRoot: () => root, approvalLockKey: () => root }, 'default-user');
  assert.equal((await reader.read({ ownerUserId: 'default-user', sourcePath }))?.visibility, 'private');
});
