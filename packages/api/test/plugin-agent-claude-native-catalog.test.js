import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUNDLED_PACKAGE_ARCHIVES } from '../dist/domains/plugin/bundled-package-index.js';
import {
  claudeV2CatalogRef,
  createClaudeSdkTransport,
} from '../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-sdk-transport.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

test('the bundled Claude SDK registers its model catalog and withdraws it when disabled', async (t) => {
  const { manager, registry, runtime, projectRoot, setEnabled } = await setupBundledOfficialAgentRuntime(
    t,
    [claudeV2CatalogRef.pluginId],
    { resolveAgentAdapterV2Transport: createClaudeSdkTransport() },
  );
  const { plugin } = await manager.get(claudeV2CatalogRef.pluginId);
  assert.equal(plugin.packageDigest, BUNDLED_PACKAGE_ARCHIVES[claudeV2CatalogRef.pluginId].packageDigest);
  assert.ok(registry.has(claudeV2CatalogRef));
  const adapters = runtime.agentAdaptersV2;
  assert.match(await adapters.catalogGeneration(claudeV2CatalogRef), /sha512-/);

  const command = process.env.CLOWDER_FIXTURE_PINNED_CLAUDE;
  await t.test(
    'the pinned Windows CLI returns live Claude model metadata through the Worker',
    { skip: process.platform !== 'win32' || !command, timeout: 75_000 },
    async () => {
      const catalog = await adapters.catalog(claudeV2CatalogRef, { cwd: projectRoot, command });
      assert.equal(catalog?.status, 'live');
      assert.ok(catalog.models.some(({ value }) => value.includes('opus')));
      assert.ok(catalog.models.some(({ value }) => value.includes('sonnet')));
    },
  );

  await setEnabled(claudeV2CatalogRef.pluginId, false);
  assert.equal(registry.has(claudeV2CatalogRef), false);
  assert.equal(await adapters.catalogGeneration(claudeV2CatalogRef), undefined);
  assert.equal(
    await adapters.catalog(claudeV2CatalogRef, { cwd: projectRoot, command: 'unavailable-after-disable' }),
    undefined,
  );
});
