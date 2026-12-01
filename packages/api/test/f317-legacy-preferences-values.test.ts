import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { getRoster } from '../src/config/cat-config-loader.js';
import { readCompanionSettings } from '../src/domains/concierge/companion-settings.js';
import { readCompanionSettingsSource } from '../src/domains/concierge/live/host/companion-settings-read.js';
import { readPluginConfig } from '../src/domains/plugin/plugin-config-store.js';
import { COMPANION_ID, LEGACY_OWNER, legacyFixture } from './helpers/companion-legacy-fixture.js';

test('legacy action input requires an explicit matching reader before reading owner preferences', async (t) => {
  const f = await legacyFixture(t);
  await f.store.put(LEGACY_OWNER, f.saved);
  for (const purpose of [undefined, 'companion-settings'] as const) {
    f.reads.length = 0;
    const anonymous = await f.configuration.readActionInput(COMPANION_ID, undefined, purpose);
    assert.deepEqual(f.reads, [], 'an absent reader cannot inherit the bound owner identity');
    assert.equal(anonymous.behaviorEnabled, 'true');
    assert.equal(anonymous.ballSize, '72');
    const owner = await f.configuration.readActionInput(COMPANION_ID, LEGACY_OWNER, purpose);
    assert.equal(owner.behaviorEnabled, 'false');
    assert.equal(owner.ballSize, '89');
    assert.deepEqual(f.reads, [LEGACY_OWNER]);
  }
});

test('each explicit plugin field wins and complete plugin configuration never reads owner preferences', async (t) => {
  const f = await legacyFixture(t);
  await f.store.put(LEGACY_OWNER, f.saved);
  const member = catRegistry.getAllIds().find((id) => id !== f.saved.dutyCatProfileId);
  assert.ok(member);
  const explicit = {
    dutyCatProfileId: member,
    displayName: '新的名字',
    personaTone: '新的语气',
    proactivePolicy: 'quiet-badge',
    behaviorEnabled: 'true',
    skin: 'yanyan-codex',
    ballSize: '81',
  };
  await f.manager.configure(COMPANION_ID, {
    expectedRevision: 1,
    updates: Object.entries(explicit).map(([key, value]) => ({ key, value })),
  });
  f.reads.length = 0;
  assert.deepEqual(await f.configuration.readActionInput(COMPANION_ID, LEGACY_OWNER), explicit);
  const detail = await f.manager.get(COMPANION_ID, LEGACY_OWNER);
  assert.deepEqual(
    Object.fromEntries(detail.plugin.configFields.map((field) => [field.key, field.currentValue])),
    explicit,
  );
  assert.deepEqual(f.reads, []);
  assert.deepEqual(await f.store.getPersisted(LEGACY_OWNER), f.saved);
});

test('partial and invalid old fields do not create saved defaults or bypass manifest value constraints', async (t) => {
  const f = await legacyFixture(t);
  f.preferences.read = async () => ({
    dutyCatProfileId: '\u0000invalid',
    displayName: 'two\nlines',
    personaTone: 'x'.repeat(201),
    proactivePolicy: 'unlisted',
    behaviorEnabled: 'false',
    skin: 'unlisted',
    ballSize: 89.5,
  });
  const invalid = await f.configuration.readActionInput(COMPANION_ID, LEGACY_OWNER);
  assert.deepEqual(invalid, {
    displayName: '猫猫球',
    personaTone: '温暖、简短',
    proactivePolicy: 'quiet-badge',
    behaviorEnabled: 'true',
    skin: 'xianxian-codex',
    ballSize: '72',
  });
  f.preferences.read = async () => ({ behaviorEnabled: false });
  const partial = await f.configuration.readActionInput(COMPANION_ID, LEGACY_OWNER);
  assert.equal(partial.behaviorEnabled, 'false');
  assert.equal(partial.ballSize, '72');
  assert.equal(partial.dutyCatProfileId, undefined);
  f.preferences.read = async () => {
    throw new Error('stored preferences unavailable');
  };
  await assert.rejects(f.configuration.fields(COMPANION_ID, LEGACY_OWNER), /stored preferences unavailable/);
  assert.deepEqual(readPluginConfig(f.projectRoot, COMPANION_ID), {});
});

test('available, paused and removed saved members keep their original form ids without being written back', async (t) => {
  const f = await legacyFixture(t);
  const roster = getRoster(f.template);
  t.after(() => getRoster(f.template));
  await f.store.put(LEGACY_OWNER, f.saved);
  const settings = (userId?: string) =>
    f.store
      .get(userId ?? LEGACY_OWNER)
      .then((saved) => readCompanionSettings(f.configuration, saved, userId ?? LEGACY_OWNER));
  const selected = () =>
    f.configuration
      .fields(COMPANION_ID, LEGACY_OWNER)
      .then((fields) => fields?.find((field) => field.key === 'dutyCatProfileId')?.currentValue);
  assert.equal(await selected(), f.saved.dutyCatProfileId);
  assert.equal(
    (await readCompanionSettingsSource(f.store, settings, LEGACY_OWNER)).selectedCompanionStatus,
    'available',
  );
  getRoster({
    ...f.template,
    roster: { ...roster, [f.saved.dutyCatProfileId]: { ...roster[f.saved.dutyCatProfileId], available: false } },
  });
  assert.equal(await selected(), f.saved.dutyCatProfileId);
  assert.equal(
    (await readCompanionSettingsSource(f.store, settings, LEGACY_OWNER)).selectedCompanionStatus,
    'unavailable',
  );
  await f.store.put(LEGACY_OWNER, { ...f.saved, dutyCatProfileId: 'removed-original-member' });
  assert.equal(await selected(), 'removed-original-member');
  assert.equal((await f.store.getPersisted(LEGACY_OWNER))?.dutyCatProfileId, 'removed-original-member');
  assert.deepEqual(readPluginConfig(f.projectRoot, COMPANION_ID), {});
});
