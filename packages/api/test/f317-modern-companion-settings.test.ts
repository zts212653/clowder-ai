import assert from 'node:assert/strict';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { MessageStore } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../src/domains/cats/services/stores/ports/ThreadStore.js';
import { MemoryConciergeConfigStore } from '../src/domains/concierge/ConciergeConfigStore.js';
import { MemoryConciergeConfirmationStore } from '../src/domains/concierge/ConciergeConfirmationStore.js';
import { MemoryConciergeRelayStore } from '../src/domains/concierge/ConciergeRelayStore.js';
import { ConciergeThreadService } from '../src/domains/concierge/ConciergeThreadService.js';
import { CompanionHostBridge } from '../src/domains/concierge/live/CompanionHostBridge.js';
import { LiveCompanionSessions } from '../src/domains/concierge/live/LiveCompanionSessions.js';
import { createLiveConfigChange } from '../src/domains/concierge/live/live-config-transition.js';
import { readPluginConfig } from '../src/domains/plugin/plugin-config-store.js';
import { sessionAuthPlugin, sessionRoute } from '../src/infrastructure/session-auth.js';
import { conciergeRoutes } from '../src/routes/concierge.js';
import {
  companionConfigurationFixture,
  registerUndeclaredCompanionPlugin,
} from './helpers/companion-configuration-fixture.js';

/** `declared: false` is the published package today: its plugin detail lists no settings, so the saved record holds them. */
async function fixture(declared = true) {
  const owner = 'modern-settings-owner';
  const previousOwner = process.env.DEFAULT_OWNER_USER_ID;
  process.env.DEFAULT_OWNER_USER_ID = owner;
  const app = Fastify();
  const store = new MemoryConciergeConfigStore();
  const sessions = new LiveCompanionSessions();
  const companion = companionConfigurationFixture({ dutyCatProfileId: 'retired-selected-profile' });
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: owner });
  if (declared) companion.register(app);
  else registerUndeclaredCompanionPlugin(app);
  const settings = declared ? { companionSettings: companion.read } : {};
  await app.register(conciergeRoutes, {
    conciergeConfigStore: store,
    ...settings,
    conciergeThreadService: new ConciergeThreadService({ ...settings, threadStore: new ThreadStore() }),
    conciergeRelayStore: new MemoryConciergeRelayStore(),
    conciergeConfirmationStore: new MemoryConciergeConfirmationStore(),
    messageStore: new MessageStore(),
    withLiveConfigChange: createLiveConfigChange({ store, sessions, ownerUserId: owner, revokeMedia: async () => {} }),
    isLiveConfigChangePending: (userId: string) => sessions.isChangingPreferences(userId),
    configWriteTimeoutMs: 20,
  });
  let mediaPreparations = 0;
  app.post('/api/concierge/live', async () => {
    mediaPreparations++;
    throw new Error('Settings must not prepare media');
  });
  const options = {
    app,
    ownerUserId: owner,
    origin: 'http://localhost:5102',
    assertCurrent: async () => {},
    publicCompanionV2: true,
    openConversation: async () => true,
  };
  return {
    modern: new CompanionHostBridge({ ...options, companionContract: '0.1.0-beta.23' }),
    unified: new CompanionHostBridge({ ...options, companionContract: '0.1.0-beta.24' }),
    legacy: new CompanionHostBridge(options),
    store,
    companion,
    saved: () => readPluginConfig(companion.projectRoot, 'official.companion'),
    mediaPreparations: () => mediaPreparations,
    changing: () => sessions.isChangingPreferences(owner),
    cleanup: async () => {
      await sessions.close();
      await app.close();
      if (previousOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
      else process.env.DEFAULT_OWNER_USER_ID = previousOwner;
    },
  };
}

test('modern settings read takes the manifest defaults without rewriting the saved selection or configuration', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const read = await f.modern.request({ kind: 'settings.read' });
  assert.equal(read.kind, 'settings');
  if (read.kind !== 'settings' || read.status !== 'available') assert.fail('modern settings must be available');
  assert.equal(
    read.values.dutyCatProfileId,
    (await f.companion.read()).dutyCatProfileId,
    'a retired member reads as the roster default',
  );
  assert.notEqual(read.values.dutyCatProfileId, 'retired-selected-profile');
  assert.equal(read.selectedCompanionStatus, 'available', 'the fallback is a member the live selection accepts');
  const state = await f.modern.request({ kind: 'state' });
  assert.equal(state.kind, 'state', 'the window gets duty and carrier, so it has an identity');
  assert.equal(read.values.behaviorEnabled, true);
  assert.equal(read.values.ballSize, 72);
  assert.deepEqual(f.saved(), { dutyCatProfileId: 'retired-selected-profile' });
  assert.equal(f.mediaPreparations(), 0);
  assert.deepEqual(await f.legacy.request({ kind: 'settings.read' }), { kind: 'error', code: 'invalid_request' });
});

test('published modern contracts downlevel a saved compact size without losing its owner preference', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  f.companion.set({ dutyCatProfileId: 'opus', ballSize: 43 });
  for (const bridge of [f.modern, f.unified]) {
    const read = await bridge.request({ kind: 'settings.read' });
    if (read.kind !== 'settings' || read.status !== 'available') assert.fail('published settings must stay readable');
    assert.equal(read.values.ballSize, 48);
    const state = await bridge.request({ kind: 'state' });
    assert.equal(state.kind, 'state', 'the downlevel value must not break Host state/config reads');
  }
  assert.equal(f.saved().ballSize, '43');
});

test(
  'a write timeout preserves the actual unconfirmed receipt and fence until its late settlement',
  { timeout: 1500 },
  async (t) => {
    const f = await fixture();
    t.after(f.cleanup);
    let finish!: () => void;
    let persisted!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const done = new Promise<void>((resolve) => {
      persisted = resolve;
    });
    const put = f.store.put.bind(f.store);
    f.store.put = async (userId, config) => {
      await gate;
      await put(userId, config);
      persisted();
    };
    try {
      assert.deepEqual(
        await f.modern.request({ kind: 'settings.update', field: 'householdReadsAllowed', value: false }),
        {
          kind: 'settings-update',
          field: 'householdReadsAllowed',
          outcome: 'unconfirmed',
          callStatus: 'unchanged',
          reconcile: 'settings.read',
        },
      );
      assert.equal(f.changing(), true);
      assert.deepEqual(
        await f.modern.request({ kind: 'settings.update', field: 'householdReadsAllowed', value: true }),
        {
          kind: 'error',
          code: 'busy',
        },
      );
      finish();
      await done;
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(f.changing(), false);
      const read = await f.modern.request({ kind: 'settings.read' });
      if (read.kind !== 'settings' || read.status !== 'available') assert.fail('settled configuration is readable');
      assert.equal(read.values.householdReadsAllowed, false);
      assert.equal(f.mediaPreparations(), 0);
    } finally {
      finish();
    }
  },
);

test('persona tone saves into the plugin configuration for the next call; the plugin save rejects an undeclared option', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  assert.deepEqual(await f.modern.request({ kind: 'settings.update', field: 'personaTone', value: '说话简短' }), {
    kind: 'settings-update',
    field: 'personaTone',
    outcome: 'saved',
    callStatus: 'unchanged',
    applies: 'next_call',
  });
  assert.equal((await f.companion.read()).personaTone, '说话简短');
  assert.deepEqual(await f.modern.request({ kind: 'settings.update', field: 'skin', value: 'black-cat' }), {
    kind: 'error',
    code: 'invalid_request',
  });
  assert.equal(f.mediaPreparations(), 0);
});

test('companion settings save through the plugin configuration, whose save validates members', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const ownerRecord = await f.store.getSaved('modern-settings-owner');
  assert.deepEqual(await f.modern.request({ kind: 'settings.update', field: 'behaviorEnabled', value: false }), {
    kind: 'settings-update',
    field: 'behaviorEnabled',
    outcome: 'saved',
    callStatus: 'unchanged',
    applies: 'now',
  });
  assert.equal(f.saved().behaviorEnabled, 'false');
  assert.deepEqual(
    await f.store.getSaved('modern-settings-owner'),
    ownerRecord,
    'a plugin save leaves the owner record',
  );
  assert.deepEqual(
    await f.modern.request({ kind: 'settings.update', field: 'dutyCatProfileId', value: 'missing-profile' }),
    {
      kind: 'settings-update',
      field: 'dutyCatProfileId',
      outcome: 'rejected',
      callStatus: 'unchanged',
      reason: 'invalid_value',
    },
  );
  assert.equal(f.saved().dutyCatProfileId, 'retired-selected-profile');
  assert.equal(f.mediaPreparations(), 0);
});

test('a setting the installed package does not declare saves as the owner preference it still is', async (t) => {
  const f = await fixture(false);
  t.after(f.cleanup);
  assert.deepEqual(await f.modern.request({ kind: 'settings.update', field: 'behaviorEnabled', value: false }), {
    kind: 'settings-update',
    field: 'behaviorEnabled',
    outcome: 'saved',
    callStatus: 'unchanged',
    applies: 'now',
  });
  assert.equal((await f.store.getSaved('modern-settings-owner')).behaviorEnabled, false);
  assert.deepEqual(f.saved(), { dutyCatProfileId: 'retired-selected-profile' }, 'no plugin configuration was written');
  const read = await f.modern.request({ kind: 'settings.read' });
  if (read.kind !== 'settings' || read.status !== 'available') assert.fail('modern settings must be available');
  assert.equal(read.values.behaviorEnabled, false, 'the Host reads back what the window saved');
  // The admitted contract settles the persona for the next call, whichever store holds it.
  assert.deepEqual(await f.modern.request({ kind: 'settings.update', field: 'personaTone', value: 'calm' }), {
    kind: 'settings-update',
    field: 'personaTone',
    outcome: 'saved',
    callStatus: 'unchanged',
    applies: 'next_call',
  });
  assert.equal((await f.store.getSaved('modern-settings-owner')).personaTone, 'calm');
  assert.deepEqual(
    await f.modern.request({ kind: 'settings.update', field: 'dutyCatProfileId', value: 'missing-profile' }),
    {
      kind: 'settings-update',
      field: 'dutyCatProfileId',
      outcome: 'rejected',
      callStatus: 'unchanged',
      reason: 'invalid_value',
    },
    'the saved preferences still refuse an unavailable member before writing',
  );
  assert.equal(f.mediaPreparations(), 0);
});
