import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  BUNDLED_FEEDBACK_PLUGIN_ID,
  INTERN_FEEDBACK_PLUGIN,
  isSupersededBundledFeedbackPlugin,
  PUBLIC_FEEDBACK_PLUGIN,
} from '../../../src/domains/plugin/bundled-plugin-definitions.js';
import {
  HostInventoryControlPlane,
  MemoryPluginInventoryStore,
} from '../../../src/domains/plugin/host-inventory/index.js';
import { PluginManagerService } from '../../../src/domains/plugin/manager/plugin-manager-service.js';

const OTHER_PLUGIN = 'official.github-operations';

const manifestFor = (pluginId: string) => ({
  pluginId,
  version: '1.0.0',
  contractVersion: '0.1.0',
  name: pluginId,
  features: [{ id: 'messaging', name: 'Messaging', resources: [], capabilities: ['messaging.send'] }],
  runtime: { transport: 'builtin' },
});

const pdlFor = (pluginId: string) => ({
  id: pluginId,
  inserts: [
    {
      id: `${pluginId}.feedback-entry`,
      anchor: 'inbox',
      at: 'inside',
      node: { title: 'Feedback', icon: 'message', open: { node: `${pluginId}.page` } },
    },
  ],
  views: { [`${pluginId}.page`]: { route: 'feedback-view', blocks: [{ type: 'text', text: pluginId }] } },
});

test('only the feedback variant missing from the baked definitions is superseded', () => {
  assert.equal(isSupersededBundledFeedbackPlugin(INTERN_FEEDBACK_PLUGIN, PUBLIC_FEEDBACK_PLUGIN), true);
  assert.equal(isSupersededBundledFeedbackPlugin(PUBLIC_FEEDBACK_PLUGIN, INTERN_FEEDBACK_PLUGIN), true);
  assert.equal(isSupersededBundledFeedbackPlugin(PUBLIC_FEEDBACK_PLUGIN, PUBLIC_FEEDBACK_PLUGIN), false);
  assert.equal(isSupersededBundledFeedbackPlugin(INTERN_FEEDBACK_PLUGIN, INTERN_FEEDBACK_PLUGIN), false);
  assert.equal(isSupersededBundledFeedbackPlugin(OTHER_PLUGIN, PUBLIC_FEEDBACK_PLUGIN), false);
  assert.equal(isSupersededBundledFeedbackPlugin(PUBLIC_FEEDBACK_PLUGIN, undefined), false);
});

test('list projections show only the baked feedback variant while the old install and state stay', async () => {
  const baked = BUNDLED_FEEDBACK_PLUGIN_ID;
  assert.ok(baked, 'the checked-in receipt must bake one feedback variant');
  const variant = process.env.CLOWDER_FEEDBACK_VARIANT;
  if (variant === 'intern') assert.equal(baked, INTERN_FEEDBACK_PLUGIN);
  if (variant === 'public' || variant === undefined) assert.equal(baked, PUBLIC_FEEDBACK_PLUGIN);
  const superseded = baked === PUBLIC_FEEDBACK_PLUGIN ? INTERN_FEEDBACK_PLUGIN : PUBLIC_FEEDBACK_PLUGIN;
  const inventory = new MemoryPluginInventoryStore();
  const control = new HostInventoryControlPlane(inventory);
  const digests = new Map<string, string>();
  for (const pluginId of [PUBLIC_FEEDBACK_PLUGIN, INTERN_FEEDBACK_PLUGIN, OTHER_PLUGIN]) {
    const digest = `sha512-${createHash('sha512').update(`bundled-feedback-pdl:${pluginId}`).digest('base64')}`;
    digests.set(pluginId, digest);
    await control.installPackage({
      manifest: manifestFor(pluginId),
      packagePluginId: pluginId,
      computedPackageDigest: digest,
      expectedPackageDigest: digest,
    });
  }
  const snapshot = await inventory.snapshot();
  const beforeStates = snapshot.instances.map(({ pluginId, activationState }) => ({ pluginId, activationState }));
  const catalog = {
    status: 'fresh' as const,
    refreshedAt: 1,
    candidates: [...digests].map(([pluginId, packageDigest]) => ({
      catalogId: pluginId,
      pluginId,
      packageName: `@clowder-ai/${pluginId}`,
      version: '1.0.0',
      packageDigest,
      displayName: pluginId,
      ownerAuthRequired: false,
    })),
  };
  const savedFields = [
    {
      key: 'draft',
      label: 'Draft',
      kind: 'string' as const,
      required: false,
      currentValue: 'kept draft',
      sensitive: false,
    },
  ];
  const consoleReads: string[] = [];
  const manager = new PluginManagerService({
    inventory: { snapshot: async () => snapshot },
    catalog: { snapshot: async () => catalog, localSnapshot: async () => catalog },
    stateProjection: {
      read: async (candidate) =>
        candidate.pluginId === superseded ? { configState: 'ready' as const, intentState: 'enabled' as const } : {},
    },
    configuration: { fields: async (pluginId) => (pluginId === superseded ? savedFields : undefined) },
    consoleFiles: async (pluginId) => ({ pdl: pdlFor(pluginId) }),
    consolePdl: async (digest) => {
      consoleReads.push(digest);
      return 'present';
    },
  });

  const feedbackIds = (response: Awaited<ReturnType<PluginManagerService['list']>>) =>
    response.plugins
      .map(({ pluginId }) => pluginId)
      .filter((id) => id === PUBLIC_FEEDBACK_PLUGIN || id === INTERN_FEEDBACK_PLUGIN);
  for (const response of [await manager.list(), await manager.listLocal()]) {
    assert.deepEqual(feedbackIds(response), [baked]);
    assert.equal(
      response.plugins.some(({ pluginId }) => pluginId === superseded),
      false,
    );
    assert.equal(
      response.plugins.some(({ pluginId }) => pluginId === OTHER_PLUGIN),
      true,
      'unrelated plugins must stay listed',
    );
  }
  for (const response of [await manager.search('feedback'), await manager.searchLocal('feedback')]) {
    assert.deepEqual(feedbackIds(response), [baked]);
    assert.equal(
      response.plugins.some(({ pluginId }) => pluginId === superseded),
      false,
    );
  }
  assert.equal(
    (await manager.search(superseded)).plugins.some(({ pluginId }) => pluginId === superseded),
    false,
    'the superseded variant must not surface through search',
  );
  assert.deepEqual(
    (await manager.search(OTHER_PLUGIN)).plugins.map(({ pluginId }) => pluginId),
    [OTHER_PLUGIN],
  );
  assert.equal(consoleReads.includes(digests.get(superseded) ?? ''), false);

  const listedBaked = (await manager.list()).plugins.find(({ pluginId }) => pluginId === baked);
  assert.equal(listedBaked?.artifact, 'installed');
  assert.equal(listedBaked?.consolePdl, 'present');

  const aggregate = await manager.pdl();
  assert.ok(aggregate.fragments[baked]);
  assert.equal(aggregate.fragments[superseded], undefined);
  assert.ok(aggregate.fragments[OTHER_PLUGIN]);
  assert.deepEqual(await manager.pdlIndex(superseded), { fragment: null });
  assert.ok((await manager.pdlIndex(baked)).fragment);
  assert.ok((await manager.pdlIndex(OTHER_PLUGIN)).fragment);

  // The old install remains inspectable with its saved state and disable/uninstall actions.
  for (const detailResponse of [await manager.get(superseded), await manager.getLocal(superseded)]) {
    const detail = detailResponse.plugin;
    assert.equal(detail.pluginId, superseded);
    assert.equal(detail.artifact, 'installed');
    assert.equal(detail.intent, 'enabled');
    assert.equal(detail.config, 'ready');
    assert.deepEqual(detail.configFields, savedFields);
    assert.equal(detail.actions.setEnabled, true);
    assert.equal(detail.actions.uninstall, true);
  }

  const afterStates = (await inventory.snapshot()).instances.map(({ pluginId, activationState }) => ({
    pluginId,
    activationState,
  }));
  assert.deepEqual(afterStates, beforeStates);
});
