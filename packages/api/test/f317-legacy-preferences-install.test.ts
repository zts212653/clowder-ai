import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { MessageStore } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../src/domains/cats/services/stores/ports/ThreadStore.js';
import { MemoryConciergeConfirmationStore } from '../src/domains/concierge/ConciergeConfirmationStore.js';
import { MemoryConciergeRelayStore } from '../src/domains/concierge/ConciergeRelayStore.js';
import { ConciergeThreadService } from '../src/domains/concierge/ConciergeThreadService.js';
import { readCompanionSettings } from '../src/domains/concierge/companion-settings.js';
import { CompanionHostBridge } from '../src/domains/concierge/live/CompanionHostBridge.js';
import { COMPANION_ARCHIVE_CONTRACTS } from '../src/domains/plugin/desktop-window-runtime/published-companion-v2.js';
import type { DesktopWindowLaunch } from '../src/domains/plugin/desktop-window-runtime/types.js';
import { OfficialPluginPackageInstaller } from '../src/domains/plugin/official-package-installer.js';
import { readPluginConfig } from '../src/domains/plugin/plugin-config-store.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../src/domains/plugin/runtime-composition.js';
import { sessionAuthPlugin, sessionRoute } from '../src/infrastructure/session-auth.js';
import { conciergeRoutes } from '../src/routes/concierge.js';
import { desktopWindowManifest, windowHtml } from './f317-window.fixture.js';
import { COMPANION_ID, LEGACY_FIELDS, LEGACY_OWNER, legacyFixture } from './helpers/companion-legacy-fixture.js';
import { staticEditorFixture } from './plugin-static-editor.fixture.js';

test('installation upgrade carries original owner values through Manager and the admitted Broker/Bridge', async (t) => {
  const f = await legacyFixture(t);
  await f.store.put(LEGACY_OWNER, f.saved);
  const original = await f.store.getPersisted(LEGACY_OWNER);
  const old = await staticEditorFixture(
    {
      ...desktopWindowManifest(windowHtml, '1.3.0'),
      pluginId: COMPANION_ID,
      version: '0.1.0-alpha.38',
    },
    windowHtml,
  );
  const next = await staticEditorFixture(
    {
      ...desktopWindowManifest(windowHtml, '1.3.0'),
      pluginId: COMPANION_ID,
      version: '0.1.0-alpha.41',
      configuration: [...LEGACY_FIELDS],
    },
    windowHtml,
  );
  t.after(old.cleanup);
  t.after(next.cleanup);
  const actual = process.env.F317_VERIFIED_LEGACY_PREFERENCES_ARCHIVE;
  const bytes = actual ? await readFile(actual) : next.bytes;
  const digest = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  if (actual)
    assert.equal(digest, COMPANION_ARCHIVE_CONTRACTS.find((row) => row.version === next.entry.version)?.packageDigest);
  const entry = { ...next.entry, packageDigest: digest };
  const priorOwner = process.env.DEFAULT_OWNER_USER_ID;
  process.env.DEFAULT_OWNER_USER_ID = LEGACY_OWNER;
  const app = Fastify();
  const messages = new MessageStore();
  let launch: DesktopWindowLaunch | undefined;
  let opens = 0;
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot: f.projectRoot,
    messageStore: messages,
    threadOwnerUserId: LEGACY_OWNER,
    ...(actual
      ? {}
      : {
          companionArchives: [
            { version: entry.version, packageDigest: digest, contract: '0.4.0-candidate.0' as const },
          ],
        }),
    mcpConfigIO: { readConfig: async () => null, writeAndRegenCli: async () => {}, withLock: async (fn) => fn() },
    createCompanionBridge: (context) =>
      new CompanionHostBridge({
        ...context,
        app,
        ownerUserId: LEGACY_OWNER,
        origin: 'http://localhost:5102',
        openConversation: async () => false,
      }),
    desktopExecutor: {
      open: async (value) => {
        opens++;
        launch = value;
        return { poll: async () => 'visible', show: async () => {}, close: async () => {} };
      },
    },
  });
  t.after(async () => {
    await runtime.shutdown('legacy-upgrade-test');
    await app.close();
    if (priorOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
    else process.env.DEFAULT_OWNER_USER_ID = priorOwner;
  });
  const composition = createPluginManagerRuntimeComposition({
    runtime,
    threads: { get: async () => null },
    companionPreferences: f.preferences,
    catalogProvider: { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: 1 }) },
    catalogManifests: [],
  });
  const settings = async (owner = LEGACY_OWNER) =>
    readCompanionSettings(composition.configuration, await f.store.get(owner), owner);
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: LEGACY_OWNER });
  await app.register(conciergeRoutes, {
    conciergeConfigStore: f.store,
    companionSettings: settings,
    conciergeThreadService: new ConciergeThreadService({ companionSettings: settings, threadStore: new ThreadStore() }),
    conciergeRelayStore: new MemoryConciergeRelayStore(),
    conciergeConfirmationStore: new MemoryConciergeConfirmationStore(),
    messageStore: messages,
  });
  const installed = await new OfficialPluginPackageInstaller({
    inventory: runtime.inventory,
    packagesRoot: runtime.paths.packagesRoot,
    catalog: [old.entry],
    fetchArchive: async () => old.bytes,
  }).install(old.entry.catalogId, old.entry);
  assert.deepEqual((await composition.manager.getLocal(COMPANION_ID, LEGACY_OWNER)).plugin.configFields, []);
  const before = await runtime.inventoryStore.read.instances.get(installed.pluginInstanceId);
  assert.ok(before);
  await new OfficialPluginPackageInstaller({
    inventory: runtime.inventory,
    packagesRoot: runtime.paths.packagesRoot,
    catalog: [entry],
    fetchArchive: async () => bytes,
  }).update(entry.catalogId, installed.pluginInstanceId, before.lifecycleRevision, entry);
  const detail = (await composition.manager.getLocal(COMPANION_ID, LEGACY_OWNER)).plugin;
  assert.equal(detail.pluginInstanceId, installed.pluginInstanceId);
  assert.equal(detail.installedVersion, '0.1.0-alpha.41');
  assert.equal(detail.intent, 'disabled');
  const fields = Object.fromEntries(detail.configFields.map((field) => [field.key, field.currentValue]));
  for (const [key, value] of Object.entries(f.saved)) {
    if (Object.hasOwn(fields, key)) assert.equal(fields[key], String(value), key);
  }
  assert.equal(fields.behaviorEnabled, 'false');
  assert.equal(fields.ballSize, '89');
  assert.deepEqual(readPluginConfig(f.projectRoot, COMPANION_ID), {});
  await composition.manager.configure(COMPANION_ID, {
    expectedRevision: detail.lifecycleRevision,
    updates: [{ key: 'skin', value: 'yanyan-codex' }],
  });
  assert.equal(opens, 0, 'installation, fields and a disabled configuration write never open a desktop');
  assert.deepEqual(readPluginConfig(f.projectRoot, COMPANION_ID), { skin: 'yanyan-codex' });
  await assert.rejects(
    composition.manager.configure(COMPANION_ID, {
      expectedRevision: detail.lifecycleRevision,
      updates: [{ key: 'ballSize', value: '100' }],
    }),
    { code: 'STALE_REVISION' },
  );
  const current = await runtime.inventoryStore.read.instances.get(installed.pluginInstanceId);
  assert.ok(current);
  const prepared = await runtime.lifecycle.prepare(installed.pluginInstanceId, current.lifecycleRevision);
  await runtime.lifecycle.enable(installed.pluginInstanceId, prepared.lifecycleRevision);
  assert.ok(launch?.request);
  const reply = await launch.request({ kind: 'settings.read' });
  assert.equal(reply.kind, 'settings');
  if (reply.kind !== 'settings' || reply.status !== 'available') assert.fail(JSON.stringify(reply));
  assert.equal(reply.values.dutyCatProfileId, f.saved.dutyCatProfileId);
  assert.equal(reply.values.ballSize, 89);
  assert.equal(reply.values.behaviorEnabled, false);
  assert.equal(reply.values.skin, 'yanyan-codex');
  assert.equal(opens, 1);
  assert.deepEqual(await f.store.getPersisted(LEGACY_OWNER), original);
  assert.deepEqual(readPluginConfig(f.projectRoot, COMPANION_ID), { skin: 'yanyan-codex' });
  console.log(JSON.stringify({ actualArchive: Boolean(actual), digest, instancePreserved: true, opens }));
});
