import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PluginRuntimeCarrierRouter } from '../../../dist/domains/plugin/carrier/runtime-carrier.js';

/**
 * Clean-empty, first session: an enabled plugin's declared direct tools must be
 * discoverable by their exact names and callable through the Host bridge.
 */
const SAMPLE_MANIFEST = {
  pluginId: 'official.sample',
  version: '0.1.0-alpha.1',
  contractVersion: '0.4.0-candidate.0',
  name: 'Sample Tools',
  runtime: { transport: 'builtin', entrypoint: 'dist/index.js', dataDirectory: 'sample' },
  features: [
    {
      id: 'sample-tools',
      name: 'Sample Tools',
      resources: [],
      contributions: [
        { type: 'tool', id: 'sample-start' },
        { type: 'tool', id: 'sample-status' },
        { type: 'tool', id: 'sample-get-value' },
      ],
    },
  ],
  contributions: [
    {
      type: 'tool',
      id: 'sample-start',
      name: 'sample_start',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['key'],
        properties: { key: { type: 'string' } },
      },
      action: { method: 'sample.start' },
    },
    {
      type: 'tool',
      id: 'sample-status',
      name: 'sample_status',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'role', 'label'],
        properties: {
          id: { type: 'string' },
          role: { type: 'string' },
          label: { type: 'string' },
        },
      },
      action: { method: 'sample.status' },
    },
    {
      type: 'tool',
      id: 'sample-get-value',
      name: 'sample_get_value',
      inputSchema: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' } } },
      action: { method: 'sample.getValue' },
    },
  ],
};

test('an enabled declared plugin exposes its direct tools to the main session bridge', async () => {
  const instance = {
    pluginInstanceId: 'pi_sample_clean_empty',
    pluginId: SAMPLE_MANIFEST.pluginId,
    packageDigest: 'sha512-sample-fixture',
    lifecycleRevision: 1,
    activationState: 'enabled',
    lifecycleState: 'installed',
    configReadiness: 'ready',
    runtimeState: 'healthy',
  };
  const packageRecord = {
    pluginId: instance.pluginId,
    packageDigest: instance.packageDigest,
    packageState: 'installed',
    manifest: SAMPLE_MANIFEST,
  };
  const calls = [];
  const actions = {
    'sample.start': async (input) => {
      calls.push(['start', input]);
      return { id: 'sample-0123456789abcdef0123456789abcdef' };
    },
    'sample.status': async (input) => {
      calls.push(['status', input]);
      return { state: 'ready' };
    },
    'sample.getValue': async (input) => {
      calls.push(['getValue', input]);
      return { value: 'sample-value' };
    },
  };
  const router = new PluginRuntimeCarrierRouter({
    snapshot: async () => ({ instances: [instance], packages: [packageRecord] }),
    readAuthority: async (id) =>
      id === instance.pluginInstanceId ? { instance, current: instance, packageRecord } : undefined,
    readCurrentAuthority: async (pluginId) =>
      pluginId === instance.pluginId ? { instance, current: instance, packageRecord } : undefined,
  });
  router.register({
    claims: () => true,
    start: async (_id, admit) => {
      await admit?.();
    },
    stop: async () => {},
    stopAll: async () => {},
    invoke: async (_id, method, params) => actions[method](params),
  });

  try {
    await router.start(instance.pluginInstanceId);
    const tools = await router.listPluginTools(SAMPLE_MANIFEST.pluginId);
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['sample_start', 'sample_status', 'sample_get_value'],
    );
    assert.deepEqual(tools[0]?.inputSchema.required, ['key']);

    const started = await router.callPluginTool(SAMPLE_MANIFEST.pluginId, 'sample-start', 'sample_start', {
      key: 'sample-key',
    });
    assert.equal(started.id, 'sample-0123456789abcdef0123456789abcdef');
    const value = await router.callPluginTool(SAMPLE_MANIFEST.pluginId, 'sample-get-value', 'sample_get_value', {});
    assert.equal(value.value, 'sample-value');
    assert.deepEqual(
      calls.map(([method]) => method),
      ['start', 'getValue'],
    );
  } finally {
    await router.stopAll('test_cleanup');
  }
});
