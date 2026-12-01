import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageStore } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../src/domains/plugin/runtime-composition.js';
import { COMPANION_ID, LEGACY_OWNER, legacyFixture } from './helpers/companion-legacy-fixture.js';

test('the actual manager composition wires owner legacy reads into its configuration service', async (t) => {
  const f = await legacyFixture(t);
  await f.store.put(LEGACY_OWNER, f.saved);
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot: f.projectRoot,
    messageStore: new MessageStore(),
    mcpConfigIO: { readConfig: async () => null, writeAndRegenCli: async () => {}, withLock: async (fn) => fn() },
  });
  try {
    const state = await f.inventory.snapshot();
    await runtime.inventoryStore.transaction(async (tx) => {
      for (const pkg of state.packages) await tx.packages.put(pkg);
      for (const instance of state.instances) await tx.instances.put(instance);
    });
    const composition = createPluginManagerRuntimeComposition({
      runtime,
      threads: { get: async () => null },
      catalogProvider: { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: 1 }) },
      catalogManifests: [],
      companionPreferences: f.preferences,
    });
    const values = await composition.configuration.readActionInput(COMPANION_ID, LEGACY_OWNER);
    assert.equal(values.ballSize, '89');
    assert.equal(values.behaviorEnabled, 'false');
    assert.equal(values.dutyCatProfileId, f.saved.dutyCatProfileId);
  } finally {
    await runtime.shutdown('legacy-preferences-fixture');
  }
});
