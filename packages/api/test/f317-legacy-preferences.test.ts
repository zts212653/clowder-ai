import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { ThreadStore } from '../src/domains/cats/services/stores/ports/ThreadStore.js';
import { ConciergeThreadService } from '../src/domains/concierge/ConciergeThreadService.js';
import { readCompanionSettings } from '../src/domains/concierge/companion-settings.js';
import { readPluginConfig, writePluginConfig } from '../src/domains/plugin/plugin-config-store.js';
import { COMPANION_ID, LEGACY_OWNER, legacyFixture } from './helpers/companion-legacy-fixture.js';

test('real stored owner preferences reach installed Manager fields and runtime before manifest defaults', async (t) => {
  const f = await legacyFixture(t);
  await f.store.put(LEGACY_OWNER, f.saved);
  const detail = await f.manager.get(COMPANION_ID, LEGACY_OWNER);
  const fields = Object.fromEntries(detail.plugin.configFields.map((field) => [field.key, field.currentValue]));
  assert.equal(fields.dutyCatProfileId, f.saved.dutyCatProfileId);
  assert.equal(fields.displayName, f.saved.displayName);
  assert.equal(fields.personaTone, f.saved.personaTone);
  assert.equal(fields.proactivePolicy, 'ambient');
  assert.equal(fields.behaviorEnabled, 'false');
  assert.equal(fields.skin, 'ragdoll-v1');
  assert.equal(fields.ballSize, '89');
  const settings = await readCompanionSettings(f.configuration, await f.store.get(LEGACY_OWNER), LEGACY_OWNER);
  assert.equal(settings.skin, 'ragdoll-v1');
  assert.equal(settings.ballSize, 89);
  assert.equal(settings.behaviorEnabled, false);
  assert.deepEqual(readPluginConfig(f.projectRoot, COMPANION_ID), {}, 'reads never migrate or backfill');
});

test('an explicitly saved plugin value wins while a skin-only save leaves the old member and false intact', async (t) => {
  const f = await legacyFixture(t);
  await f.store.put(LEGACY_OWNER, f.saved);
  await f.manager.configure(COMPANION_ID, { expectedRevision: 1, updates: [{ key: 'skin', value: 'yanyan-codex' }] });
  const values = await f.configuration.readActionInput(COMPANION_ID, LEGACY_OWNER);
  assert.equal(values.skin, 'yanyan-codex');
  assert.equal(values.dutyCatProfileId, f.saved.dutyCatProfileId);
  assert.equal(values.behaviorEnabled, 'false');
  assert.deepEqual(readPluginConfig(f.projectRoot, COMPANION_ID), { skin: 'yanyan-codex' });
  assert.deepEqual(await f.store.getSaved(LEGACY_OWNER), { appAssistEnabled: false, ...f.saved });
});

test('a second reader and an unrelated plugin never consume the bound owner record', async (t) => {
  const f = await legacyFixture(t);
  await f.store.put(LEGACY_OWNER, f.saved);
  const other = await f.manager.getLocal(COMPANION_ID, 'another-owner');
  assert.equal(other.plugin.configFields.find((field) => field.key === 'ballSize')?.currentValue, '72');
  assert.equal((await f.configuration.readActionInput(COMPANION_ID, 'another-owner')).ballSize, '72');
  assert.deepEqual(f.reads, []);
  const generic = await legacyFixture(t, 'example.generic');
  await generic.store.put(LEGACY_OWNER, generic.saved);
  assert.equal((await generic.configuration.readActionInput('example.generic')).ballSize, '72');
  assert.deepEqual(generic.reads, []);
});

test('explicitly cleared plugin fields do not resurrect the old owner preference', async (t) => {
  const f = await legacyFixture(t);
  await f.store.put(LEGACY_OWNER, f.saved);
  writePluginConfig(f.projectRoot, COMPANION_ID, [
    { name: 'skin', value: null },
    { name: 'behaviorEnabled', value: null },
  ]);
  const values = await f.configuration.readActionInput(COMPANION_ID, LEGACY_OWNER);
  assert.equal(values.skin, 'xianxian-codex');
  assert.equal(values.behaviorEnabled, 'true');
  assert.equal(values.ballSize, '89');
});

test('a skin-only save keeps the same conversation selection; an explicit fenced member save routes that conversation to the new member', async (t) => {
  const f = await legacyFixture(t);
  await f.store.put(LEGACY_OWNER, f.saved);
  const threads = new ThreadStore();
  const service = new ConciergeThreadService({
    threadStore: threads,
    companionSettings: async (userId) =>
      readCompanionSettings(f.configuration, await f.store.get(userId ?? LEGACY_OWNER), userId),
  });
  const id = await service.getOrCreate(LEGACY_OWNER);
  assert.deepEqual((await threads.get(id))?.preferredCats, [f.saved.dutyCatProfileId]);
  await f.manager.configure(COMPANION_ID, { expectedRevision: 1, updates: [{ key: 'skin', value: 'yanyan-codex' }] });
  assert.equal(await service.getOrCreate(LEGACY_OWNER), id);
  assert.deepEqual((await threads.get(id))?.preferredCats, [f.saved.dutyCatProfileId]);
  assert.deepEqual(readPluginConfig(f.projectRoot, COMPANION_ID), { skin: 'yanyan-codex' });
  const next = catRegistry.getAllIds().find((member) => member !== f.saved.dutyCatProfileId);
  assert.ok(next);
  await assert.rejects(
    f.manager.configure(COMPANION_ID, {
      expectedRevision: 1,
      updates: [{ key: 'dutyCatProfileId', value: next }],
    }),
    (error) => error.code === 'STALE_REVISION',
  );
  assert.deepEqual((await threads.get(id))?.preferredCats, [f.saved.dutyCatProfileId]);
  const detail = await f.manager.get(COMPANION_ID, LEGACY_OWNER);
  await f.manager.configure(COMPANION_ID, {
    expectedRevision: detail.plugin.lifecycleRevision,
    updates: [{ key: 'dutyCatProfileId', value: next }],
  });
  assert.equal(await service.getOrCreate(LEGACY_OWNER), id);
  assert.deepEqual((await threads.get(id))?.preferredCats, [next]);
  assert.equal((await f.store.getPersisted(LEGACY_OWNER))?.dutyCatProfileId, f.saved.dutyCatProfileId);
});
