import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catRegistry } from '@cat-cafe/shared';
import { validateCompanionReply as validateBeta20Reply } from '@clowder-ai/plugin-contract-beta20';
import { validateCompanionReply as validateBeta21Reply } from '@clowder-ai/plugin-contract-beta21';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { getRoster, loadCatConfig, toAllCatConfigs } from '../src/config/cat-config-loader.js';
import { MessageStore } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../src/domains/cats/services/stores/ports/ThreadStore.js';
import { MemoryConciergeConfigStore } from '../src/domains/concierge/ConciergeConfigStore.js';
import { MemoryConciergeConfirmationStore } from '../src/domains/concierge/ConciergeConfirmationStore.js';
import { MemoryConciergeRelayStore } from '../src/domains/concierge/ConciergeRelayStore.js';
import { ConciergeThreadService } from '../src/domains/concierge/ConciergeThreadService.js';
import { CompanionHostBridge } from '../src/domains/concierge/live/CompanionHostBridge.js';
import { CompanionBridgeError, CompanionOwnerClient } from '../src/domains/concierge/live/companion-owner-client.js';
import {
  readCompanionSceneReply,
  writeCompanionSceneReply,
} from '../src/domains/concierge/live/host/companion-scene-host.js';
import { LiveCompanionSessions } from '../src/domains/concierge/live/LiveCompanionSessions.js';
import { createLiveConfigChange } from '../src/domains/concierge/live/live-config-transition.js';
import { validateHostCompanionReply } from '../src/domains/plugin/desktop-window-runtime/companion-private-wire.js';
import { readPluginConfig } from '../src/domains/plugin/plugin-config-store.js';
import { sessionAuthPlugin, sessionRoute } from '../src/infrastructure/session-auth.js';
import { conciergeRoutes } from '../src/routes/concierge.js';
import { companionConfigurationFixture } from './helpers/companion-configuration-fixture.js';
import { createIsolatedTemplateRoot } from './helpers/isolated-template-root.js';

const require = createRequire(import.meta.url);
const { fixture: windowFixture, input } = require('../../../desktop/plugin-window/window-motion-fixture.cjs');
const { createManagedWindow } = require('../../../desktop/plugin-window/window.cjs');

async function fixture(
  t: TestContext,
  includeFenceRead = true,
  initial?: Record<string, string | boolean | number | null>,
  companionContract?: '0.3.3-candidate.3' | '0.4.0-candidate.0',
) {
  const isolated = createIsolatedTemplateRoot(fileURLToPath(new URL('../../../cat-template.json', import.meta.url)));
  t.after(isolated.cleanup);
  const template = loadCatConfig(isolated.templatePath);
  const cats = Object.values(toAllCatConfigs(template));
  for (const cat of cats) if (!catRegistry.has(cat.id)) catRegistry.register(cat.id, cat);
  getRoster(template);
  const carrier = cats.find((cat) => cat.clientId === 'openai' && cat.provider !== 'openai-chatgpt-pro');
  assert.ok(carrier);
  const owner = 'native-preference-owner';
  const oldOwner = process.env.DEFAULT_OWNER_USER_ID;
  process.env.DEFAULT_OWNER_USER_ID = owner;
  const app = Fastify();
  const store = new MemoryConciergeConfigStore();
  const sessions = new LiveCompanionSessions();
  const companion = companionConfigurationFixture(initial ?? { dutyCatProfileId: carrier.id, behaviorEnabled: true }, {
    ownerUserId: owner,
    store,
  });
  t.after(() => rmSync(companion.projectRoot, { recursive: true, force: true }));
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: owner });
  companion.register(app);
  await app.register(conciergeRoutes, {
    conciergeConfigStore: store,
    companionSettings: companion.read,
    conciergeThreadService: new ConciergeThreadService({
      companionSettings: companion.read,
      threadStore: new ThreadStore(),
    }),
    conciergeRelayStore: new MemoryConciergeRelayStore(),
    conciergeConfirmationStore: new MemoryConciergeConfirmationStore(),
    messageStore: new MessageStore(),
    withLiveConfigChange: createLiveConfigChange({ store, sessions, ownerUserId: owner, revokeMedia: async () => {} }),
    ...(includeFenceRead
      ? { isLiveConfigChangePending: (userId: string) => sessions.isChangingPreferences(userId) }
      : {}),
    configWriteTimeoutMs: 20,
  });
  const callId = randomUUID();
  app.post('/api/concierge/live', async (_request, reply) => reply.code(202).send({ callId }));
  app.get('/api/concierge/live/:id', async () => ({
    state: 'ready',
    catId: carrier.id,
    toolsReady: false,
    nativeActivity: 'none',
    nativeWork: { scopeId: null, revision: 0, active: [], recent: [] },
  }));
  app.delete('/api/concierge/live/:id', async () => ({ stopped: true }));
  const bridge = new CompanionHostBridge({
    app,
    ownerUserId: owner,
    origin: 'http://localhost:5102',
    publicCompanionV2: true,
    ...(companionContract ? { companionContract } : {}),
    assertCurrent: async () => {},
    openConversation: async () => false,
  });
  t.after(async () => {
    await bridge.close();
    await sessions.close();
    await app.close();
    if (oldOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = oldOwner;
  });
  const f = windowFixture();
  const launch = companionContract ? { ...input, publicCompanionV2: true, companionContract } : input;
  const managed = await createManagedWindow(f.electron, launch, {
    validate: () => true,
    request: (command: unknown) => bridge.request(command),
  });
  t.after(() => managed.close());
  return { app, store, companion, owner, carrier, bridge, f, managed };
}

test('actual Host state drives persisted native movement while the alpha.13 renderer keeps beta.21/20 replies', async (t) => {
  const f = await fixture(t);
  const privateState = await f.bridge.request({ kind: 'state' });
  assert.equal(privateState.kind, 'state');
  assert.equal('behaviorEnabled' in privateState && privateState.behaviorEnabled, true);
  assert.equal(validateHostCompanionReply(privateState), true);
  assert.equal(validateHostCompanionReply({ ...privateState, behaviorEnabled: 'true' }), false);
  assert.equal(validateHostCompanionReply({ ...privateState, unexpectedPolicy: true }), false);
  const publicState = await f.f.request({ kind: 'state' });
  assert.ok(f.managed.motionLease(), 'production Bridge output, rather than fixture-invented flags, admits movement');
  assert.equal(validateBeta21Reply(publicState), true);
  assert.equal(validateBeta20Reply(publicState), true);
  assert.equal('behaviorEnabled' in publicState, false, 'Host-only policy must not change the old renderer schema');
  assert.equal(
    (await f.f.request({ kind: 'screen.pick' }, true)).code,
    'permission_required',
    'movement never prepares media',
  );
  await f.f.request({ kind: 'prepare' }, true);
  assert.ok(f.managed.motionLease());
  f.companion.set({ behaviorEnabled: false });
  await f.f.request({ kind: 'state' });
  assert.equal(f.managed.motionLease(), null);
});

test('a configured write transition without its status reader cannot prove native movement admission', async (t) => {
  const f = await fixture(t, false);
  assert.equal((await f.companion.read()).behaviorEnabled, true);
  await f.f.request({ kind: 'state' });
  assert.equal(f.managed.motionLease(), null);
});

test('an explicitly cleared behavior preference uses the plugin manifest default', async (t) => {
  const f = await fixture(t);
  // An explicit clear returns to the manifest default even while the older owner record still says off.
  await f.store.put(f.owner, { ...(await f.store.getSaved(f.owner)), behaviorEnabled: false });
  f.companion.set({ behaviorEnabled: null });
  const login = await f.app.inject({ url: '/api/session' });
  const headers = { cookie: String(login.headers['set-cookie']).split(';')[0]!, origin: 'http://localhost:5102' };
  const ordinary = (await f.app.inject({ url: '/api/concierge/config', headers })).json().config;
  assert.equal(ordinary.behaviorEnabled, false, 'the older owner record is left as it was');
  const native = await f.app.inject({ url: '/api/concierge/config?view=native', headers });
  assert.equal(native.statusCode, 200);
  assert.equal(native.json().behaviorEnabled, true);
  const state = await f.bridge.request({ kind: 'state' });
  assert.equal('behaviorEnabled' in state && state.behaviorEnabled, true);
  await f.f.request({ kind: 'state' });
  assert.ok(f.managed.motionLease());
  assert.equal(
    readPluginConfig(f.companion.projectRoot, 'official.companion').behaviorEnabled,
    undefined,
    'reading a default does not backfill storage',
  );
});

for (const contract of ['0.3.3-candidate.3', '0.4.0-candidate.0'] as const) {
  test(`${contract} carries real legacy fields through owner HTTP, Bridge and native window preferences`, async (t) => {
    const f = await fixture(t, true, {}, contract);
    await f.store.put(f.owner, {
      ...(await f.store.getSaved(f.owner)),
      dutyCatProfileId: f.carrier.id,
      displayName: '原来的猫',
      personaTone: '原来的一句话',
      skin: 'ragdoll-v1',
      ballSize: 89,
      proactivePolicy: 'ambient',
      behaviorEnabled: false,
    });
    const fields = await f.companion.configuration.fields('official.companion', f.owner);
    assert.ok(fields);
    assert.equal(fields.find((field) => field.key === 'ballSize')?.currentValue, '89');
    assert.equal(fields.find((field) => field.key === 'dutyCatProfileId')?.currentValue, f.carrier.id);
    const login = await f.app.inject({ url: '/api/session' });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    assert.ok(cookie);
    const headers = { cookie, origin: 'http://localhost:5102' };
    const native = await f.app.inject({ url: '/api/concierge/config?view=native', headers });
    assert.equal(native.statusCode, 200, native.payload);
    assert.equal(native.json().config.ballSize, 89);
    assert.equal(native.json().config.skin, 'ragdoll-v1');
    assert.equal(native.json().behaviorEnabled, false);
    const settings = await f.f.request({ kind: 'settings.read' });
    assert.equal(settings.status, 'available');
    assert.equal(settings.values.dutyCatProfileId, f.carrier.id);
    assert.equal(settings.values.ballSize, 89);
    assert.equal(settings.values.skin, 'ragdoll-v1');
    assert.equal(settings.values.behaviorEnabled, false);
    assert.equal(validateHostCompanionReply(settings, contract), true);
    assert.equal((await f.f.request({ kind: 'view.layout', panel: 'none', width: 120, height: 130 })).kind, 'layout');
    assert.deepEqual([f.f.win.getBounds().width, f.f.win.getBounds().height], [213, 190]);
    const state = await f.f.request({ kind: 'state' });
    assert.equal(state.duty.catId, f.carrier.id);
    assert.equal(state.behaviorEnabled, false);
    assert.equal(f.managed.motionLease(), null);
    assert.deepEqual(readPluginConfig(f.companion.projectRoot, 'official.companion'), {});
    f.companion.set({ skin: 'yanyan-codex' });
    assert.equal((await f.f.request({ kind: 'settings.read' })).values.skin, 'yanyan-codex');
    assert.deepEqual(readPluginConfig(f.companion.projectRoot, 'official.companion'), { skin: 'yanyan-codex' });
  });
}

test('an unconfirmed write cannot re-arm native movement from its old persisted value', async (t) => {
  const f = await fixture(t);
  await f.f.request({ kind: 'state' });
  assert.ok(f.managed.motionLease());
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(release);
  const patch = f.store.patch.bind(f.store);
  f.store.patch = async (owner, config) => {
    await pending;
    await patch(owner, config);
  };
  const login = await f.app.inject({ url: '/api/session' });
  const headers = { cookie: String(login.headers['set-cookie']).split(';')[0]!, origin: 'http://localhost:5102' };
  const response = await f.app.inject({
    method: 'PUT',
    url: '/api/concierge/config',
    headers,
    payload: { householdReadsAllowed: false },
  });
  assert.equal(response.statusCode, 503);
  assert.equal(response.json().code, 'configuration_write_unconfirmed');
  assert.equal((await f.store.get(f.owner)).householdReadsAllowed, undefined, 'the old record is still present');
  await f.f.request({ kind: 'state' });
  assert.equal(
    f.managed.motionLease(),
    null,
    'the actual Host producer fences pending writes even after the RPC receipt',
  );
  release();
  await new Promise((resolve) => setImmediate(resolve));
  await f.f.request({ kind: 'state' });
  assert.ok(f.managed.motionLease(), 'movement re-arms only after the write settles');
  assert.equal((await f.store.get(f.owner)).householdReadsAllowed, false);
});

test('the native view follows the saved plugin configuration, not the older owner record', async (t) => {
  const f = await fixture(t);
  const login = await f.app.inject({ url: '/api/session' });
  const headers = { cookie: String(login.headers['set-cookie']).split(';')[0]!, origin: 'http://localhost:5102' };
  const native = async () => (await f.app.inject({ url: '/api/concierge/config?view=native', headers })).json();
  assert.equal((await native()).behaviorEnabled, true);
  f.companion.set({ behaviorEnabled: false, displayName: 'Renamed in the plugin' });
  const off = await native();
  assert.equal(off.behaviorEnabled, false, 'a saved off is what the older Host lines read as the movement preference');
  assert.equal(off.config.behaviorEnabled, false);
  assert.equal(off.config.displayName, 'Renamed in the plugin');
  assert.equal((await f.store.getSaved(f.owner)).behaviorEnabled, true, 'the older owner record was not written');
  f.companion.set({ behaviorEnabled: true });
  assert.equal((await native()).behaviorEnabled, true);
});

test('the scene host reads and writes the scene of the duty cat the plugin configuration names', async (t) => {
  const f = await fixture(t);
  const first = (await f.companion.read()).dutyCatProfileId;
  const second = Object.keys(catRegistry.getAllConfigs()).find((id) => id !== first);
  assert.ok(second, 'the roster has another member');
  const touched: string[] = [];
  const client = new CompanionOwnerClient({
    app: f.app,
    ownerUserId: f.owner,
    origin: 'http://localhost:5102',
    assertCurrent: async () => {},
  });
  client.readCompanionScene = async (catId) => {
    touched.push(`read:${catId}`);
    return { status: 'not_found' } as never;
  };
  client.writeCompanionScene = async (catId) => {
    touched.push(`write:${catId}`);
    return { status: 'saved' } as never;
  };
  const write = (catId: string) =>
    writeCompanionSceneReply(client, { kind: 'scene.put', catId, baseRevision: 0, snapshot: {} } as never);
  assert.equal((await readCompanionSceneReply(client)).catId, first);
  f.companion.set({ dutyCatProfileId: second });
  assert.equal((await readCompanionSceneReply(client)).catId, second, 'the changed duty cat is the scene owner');
  await assert.rejects(
    write(first),
    (error: unknown) => error instanceof CompanionBridgeError && error.code === 'selection_changed',
    'a write addressed to the previous duty cat never lands on the new one',
  );
  await write(second);
  assert.deepEqual(touched, [`read:${first}`, `read:${second}`, `write:${second}`]);
});
