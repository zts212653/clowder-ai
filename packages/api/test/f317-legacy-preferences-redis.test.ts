import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RedisConciergeConfigStore } from '../src/domains/concierge/ConciergeConfigStore.js';
import { readCompanionSettings } from '../src/domains/concierge/companion-settings.js';
import { readPluginConfig } from '../src/domains/plugin/plugin-config-store.js';
import { COMPANION_ID, LEGACY_OWNER, legacyFixture } from './helpers/companion-legacy-fixture.js';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';

const fixture = ownedRedisFixture('f317-legacy-preferences');

test('the original Redis key and serialized owner record feed fields and runtime without migration or expiry', async (t) => {
  const f = await legacyFixture(t);
  const redis = fixture.client('legacy-upgrade:');
  const store = new RedisConciergeConfigStore(redis);
  const key = `concierge:config:${LEGACY_OWNER}`;
  assert.equal(await store.getPersisted(LEGACY_OWNER), undefined);
  const raw = JSON.stringify({ ...f.saved, muted: true, enabled: false });
  await redis.set(key, raw);
  f.preferences.read = () => store.getPersisted(LEGACY_OWNER);
  const detail = await f.manager.get(COMPANION_ID, LEGACY_OWNER);
  const values = Object.fromEntries(detail.plugin.configFields.map((field) => [field.key, field.currentValue]));
  assert.equal(values.dutyCatProfileId, f.saved.dutyCatProfileId);
  assert.equal(values.behaviorEnabled, 'false');
  assert.equal(values.ballSize, '89');
  assert.equal(values.skin, f.saved.skin);
  const settings = await readCompanionSettings(f.configuration, await store.get(LEGACY_OWNER), LEGACY_OWNER);
  assert.equal(settings.dutyCatProfileId, f.saved.dutyCatProfileId);
  assert.equal(settings.behaviorEnabled, false);
  assert.equal(settings.ballSize, 89);
  assert.equal(await redis.get(key), raw);
  assert.equal(await redis.ttl(key), -1);
  assert.deepEqual(readPluginConfig(f.projectRoot, COMPANION_ID), {});
  await redis.set(key, JSON.stringify({ dutyCatProfileId: 'removed-old-member', behaviorEnabled: false }));
  const partial = await f.configuration.fields(COMPANION_ID, LEGACY_OWNER);
  assert.equal(partial?.find((field) => field.key === 'dutyCatProfileId')?.currentValue, 'removed-old-member');
  assert.equal(partial?.find((field) => field.key === 'ballSize')?.currentValue, '72');
  assert.deepEqual(await store.getPersisted(LEGACY_OWNER), {
    dutyCatProfileId: 'removed-old-member',
    behaviorEnabled: false,
  });
});
