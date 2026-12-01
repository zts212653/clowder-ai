import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';
import Fastify from 'fastify';
import { MessageStore } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import { RedisConciergeConfigStore } from '../src/domains/concierge/ConciergeConfigStore.js';
import { pluginNamesDutyMember, readCompanionSettings } from '../src/domains/concierge/companion-settings.js';
import { LiveCompanionSessions } from '../src/domains/concierge/live/LiveCompanionSessions.js';
import { createLiveConfigChange } from '../src/domains/concierge/live/live-config-transition.js';
import { HostPluginConfigurationService } from '../src/domains/plugin/manager/plugin-manager-configuration.js';
import { writePluginConfig } from '../src/domains/plugin/plugin-config-store.js';
import { registerPluginManagerReadRoutes } from '../src/routes/plugin-manager-read-routes.js';
import { COMPANION_ID, LEGACY_OWNER, legacyFixture } from './helpers/companion-legacy-fixture.js';

test('no saved record leaves the member unset and uses manifest defaults without a backfill', async (t) => {
  const f = await legacyFixture(t);
  assert.equal(await f.store.getPersisted(LEGACY_OWNER), undefined);
  const fields = await f.configuration.fields(COMPANION_ID, LEGACY_OWNER);
  assert.equal(fields?.find((field) => field.key === 'dutyCatProfileId')?.currentValue, null);
  assert.equal(fields?.find((field) => field.key === 'ballSize')?.currentValue, '72');
  assert.equal(await f.store.getPersisted(LEGACY_OWNER), undefined);
});

test('the real Redis reader preserves raw field presence, false and removed ids without synthesizing defaults', async (t) => {
  const f = await legacyFixture(t);
  let raw: string | null = JSON.stringify({ dutyCatProfileId: 'removed-old-cat', behaviorEnabled: false, muted: true });
  const client = { get: async () => raw } as RedisClient;
  const store = new RedisConciergeConfigStore(client);
  const configuration = new HostPluginConfigurationService({
    projectRoot: f.projectRoot,
    inventory: f.inventory,
    threads: { get: async () => null },
    companionPreferences: { ownerUserId: LEGACY_OWNER, read: () => store.getPersisted(LEGACY_OWNER) },
  });
  assert.deepEqual(await store.getPersisted(LEGACY_OWNER), {
    dutyCatProfileId: 'removed-old-cat',
    behaviorEnabled: false,
    muted: true,
  });
  const fields = await configuration.fields(COMPANION_ID, LEGACY_OWNER);
  assert.ok(fields);
  const values = Object.fromEntries(fields.map((field) => [field.key, field.currentValue]));
  assert.equal(values.dutyCatProfileId, 'removed-old-cat');
  assert.equal(values.behaviorEnabled, 'false');
  assert.equal(values.skin, 'xianxian-codex');
  assert.equal(values.muted, undefined);
  const runtime = await readCompanionSettings(configuration, await store.get(LEGACY_OWNER), LEGACY_OWNER);
  assert.equal(
    runtime.dutyCatProfileId,
    (await store.get(LEGACY_OWNER)).dutyCatProfileId,
    'routing keeps its original unavailable-member fallback',
  );
  raw = null;
  assert.equal(await store.getPersisted(LEGACY_OWNER), undefined);
  assert.equal((await configuration.readActionInput(COMPANION_ID, LEGACY_OWNER)).behaviorEnabled, 'true');
});

test('clearing an explicitly configured member does not revive the old owner selection', async (t) => {
  const f = await legacyFixture(t);
  const defaults = await readCompanionSettings({ readActionInput: async () => ({}) });
  const oldId = catRegistry.getAllIds().find((id) => id !== defaults.dutyCatProfileId);
  assert.ok(oldId);
  await f.store.put(LEGACY_OWNER, { ...f.saved, dutyCatProfileId: oldId });
  writePluginConfig(f.projectRoot, COMPANION_ID, [{ name: 'dutyCatProfileId', value: null }]);
  const fields = await f.configuration.fields(COMPANION_ID, LEGACY_OWNER);
  assert.equal(fields?.find((field) => field.key === 'dutyCatProfileId')?.currentValue, null);
  const settings = await readCompanionSettings(f.configuration, await f.store.get(LEGACY_OWNER), LEGACY_OWNER);
  assert.equal(settings.dutyCatProfileId, defaults.dutyCatProfileId);
});

test('real detail routes pass authenticated reader identity for both catalog and local views', async (t) => {
  const f = await legacyFixture(t);
  await f.store.put(LEGACY_OWNER, f.saved);
  const previousOwner = process.env.DEFAULT_OWNER_USER_ID;
  process.env.DEFAULT_OWNER_USER_ID = LEGACY_OWNER;
  t.after(() => {
    if (previousOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = previousOwner;
  });
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-user'] as string;
    const callbackUser = request.headers['x-test-verified-callback-user'];
    if (typeof callbackUser === 'string')
      request.callbackPrincipal = {
        kind: 'invocation',
        invocationId: 'verified-fixture-invocation',
        threadId: 'legacy-thread',
        userId: callbackUser,
        catId: createCatId('sonnet'),
      };
  });
  registerPluginManagerReadRoutes(app, { manager: f.manager, auditLog: { append: async () => {} } });
  for (const prefix of ['', '_local/']) {
    const url = `/api/plugin-manager/plugins/${prefix}${COMPANION_ID}`;
    const owner = await app.inject({ url, headers: { 'x-test-user': LEGACY_OWNER } });
    assert.equal(owner.statusCode, 200, owner.payload);
    assert.equal(
      owner.json().plugin.configFields.find((field: { key: string }) => field.key === 'ballSize').currentValue,
      '89',
    );
    const callback = await app.inject({ url, headers: { 'x-test-verified-callback-user': LEGACY_OWNER } });
    assert.equal(callback.statusCode, 200, callback.payload);
    assert.equal(
      callback.json().plugin.configFields.find((field: { key: string }) => field.key === 'ballSize').currentValue,
      '89',
    );
    f.reads.length = 0;
    const other = await app.inject({
      url: `${url}?userId=${LEGACY_OWNER}`,
      headers: { 'x-test-user': 'another-owner' },
    });
    assert.equal(other.statusCode, 200, other.payload);
    assert.equal(
      other.json().plugin.configFields.find((field: { key: string }) => field.key === 'ballSize').currentValue,
      '72',
    );
    assert.deepEqual(f.reads, []);
    assert.equal(
      (await app.inject({ url, headers: { 'x-test-verified-callback-user': 'another-owner' } })).statusCode,
      401,
    );
    assert.deepEqual(f.reads, []);
    assert.equal((await app.inject({ url })).statusCode, 401);
  }
});

test('undeclared, secret and retired plugin fields never read the old record', async (t) => {
  const f = await legacyFixture(t, COMPANION_ID, [
    { key: 'displayName', label: 'Secret', kind: 'secret', required: false },
  ]);
  await f.store.put(LEGACY_OWNER, f.saved);
  const fields = await f.configuration.fields(COMPANION_ID, LEGACY_OWNER);
  assert.equal(fields?.[0].currentValue, null);
  assert.deepEqual(await f.configuration.readActionInput(COMPANION_ID), {});
  assert.deepEqual(f.reads, []);
  await f.inventory.transaction(async (tx) => {
    const pkg = await tx.packages.get(f.packageDigest);
    assert.ok(pkg?.manifest);
    const { configuration: _configuration, ...legacyManifest } = pkg.manifest;
    await tx.packages.put({ ...pkg, manifest: legacyManifest });
  });
  assert.deepEqual(await f.configuration.readActionInput(COMPANION_ID), {});
  assert.deepEqual(f.reads, []);
  await f.inventory.transaction(async (tx) => {
    const instance = await tx.instances.getCurrent(COMPANION_ID);
    assert.ok(instance);
    await tx.instances.put({ ...instance, lifecycleState: 'retired', retiredAt: 2, updatedAt: 2 });
  });
  assert.equal(await f.configuration.fields(COMPANION_ID, LEGACY_OWNER), undefined);
  assert.deepEqual(await f.configuration.readActionInput(COMPANION_ID), {});
  assert.deepEqual(f.reads, []);
});

test('a legacy-selected member change retains the live stop fence until a plugin member is explicitly saved', async (t) => {
  const f = await legacyFixture(t);
  const oldId = catRegistry.getAllIds()[0];
  assert.ok(oldId);
  await f.store.put(LEGACY_OWNER, { ...f.saved, dutyCatProfileId: oldId });
  assert.equal(
    (await readCompanionSettings(f.configuration, await f.store.get(LEGACY_OWNER), LEGACY_OWNER)).dutyCatProfileId,
    oldId,
  );
  const otherId = catRegistry.getAllIds().find((id) => id !== oldId);
  assert.ok(otherId);
  const sessions = new LiveCompanionSessions();
  t.after(() => sessions.close());
  const options = {
    binding: { userId: LEGACY_OWNER, threadId: 'legacy-home', catId: createCatId(oldId), callId: 'old-call' },
    messageStore: new MessageStore(),
    mcpDistDir: fileURLToPath(new URL('../../mcp-server/dist', import.meta.url)),
    allowedDirectories: [],
    verifyNativeBinding: async () => true,
    publish() {},
  };
  const oldCall = await sessions.prepare(options);
  let revoked = 0;
  const change = createLiveConfigChange({
    store: f.store,
    sessions,
    ownerUserId: LEGACY_OWNER,
    pluginNamesDuty: () => pluginNamesDutyMember(f.configuration),
    revokeMedia: async () => {
      revoked++;
    },
  });
  await change(LEGACY_OWNER, () => f.store.patch(LEGACY_OWNER, { dutyCatProfileId: otherId }), {
    dutyCatProfileId: otherId,
  });
  assert.equal(
    revoked,
    1,
    'the effective member still comes from the old record, so its change must stop the old call',
  );
  assert.equal(oldCall.status().state, 'closed', 'the actual old call is closed before storing the next member');
  await f.manager.configure(COMPANION_ID, {
    expectedRevision: 1,
    updates: [{ key: 'dutyCatProfileId', value: otherId }],
  });
  const nextCall = await sessions.prepare({
    ...options,
    binding: { ...options.binding, catId: createCatId(otherId), callId: 'next-call' },
  });
  await change(LEGACY_OWNER, () => f.store.patch(LEGACY_OWNER, { dutyCatProfileId: oldId }), {
    dutyCatProfileId: oldId,
  });
  assert.equal(revoked, 1, 'a saved-record edit no longer changes a plugin-selected member');
  assert.equal(
    nextCall.status().state,
    'preparing',
    'an unrelated old-record edit leaves the plugin-selected call alone',
  );
  assert.equal((await f.configuration.readActionInput(COMPANION_ID)).dutyCatProfileId, otherId);
});
