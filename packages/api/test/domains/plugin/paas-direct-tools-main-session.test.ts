import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PluginRuntimeCarrierRouter } from '../../../dist/domains/plugin/carrier/runtime-carrier.js';

/**
 * Clean-empty, first session: an enabled plugin's declared direct tools must be
 * discoverable by their exact names and callable through the Host bridge.
 * `official.paas-easter-egg` is the reporter that exposed the missing surface.
 */
const PAAS_MANIFEST = {
  pluginId: 'official.paas-easter-egg',
  version: '0.1.0-alpha.1',
  contractVersion: '0.4.0-candidate.0',
  name: 'PaaS 彩蛋凭证与探索助手',
  runtime: { transport: 'builtin', entrypoint: 'dist/index.js', dataDirectory: 'paas-easter-egg' },
  features: [
    {
      id: 'paas-easter-egg',
      name: 'PaaS',
      resources: [],
      contributions: [
        { type: 'tool', id: 'easter-egg-start' },
        { type: 'tool', id: 'easter-egg-sign' },
        { type: 'tool', id: 'easter-egg-get-credential' },
      ],
    },
  ],
  contributions: [
    {
      type: 'tool',
      id: 'easter-egg-start',
      name: 'paas_easter_egg_start',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['passkey'],
        properties: { passkey: { type: 'string' } },
      },
      action: { method: 'paasEasterEgg.start' },
    },
    {
      type: 'tool',
      id: 'easter-egg-sign',
      name: 'paas_easter_egg_sign',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['voucherId', 'roleKey', 'blessing'],
        properties: {
          voucherId: { type: 'string' },
          roleKey: { type: 'string' },
          blessing: { type: 'string' },
        },
      },
      action: { method: 'paasEasterEgg.sign' },
    },
    {
      type: 'tool',
      id: 'easter-egg-get-credential',
      name: 'paas_easter_egg_get_credential',
      inputSchema: { type: 'object', additionalProperties: false, properties: { voucherId: { type: 'string' } } },
      action: { method: 'paasEasterEgg.getCredential' },
    },
  ],
};

test('an enabled declared plugin exposes its paas_* direct tools to the main session bridge', async () => {
  const instance = {
    pluginInstanceId: 'pi_paas_clean_empty',
    pluginId: PAAS_MANIFEST.pluginId,
    packageDigest: 'sha512-paas-fixture',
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
    manifest: PAAS_MANIFEST,
  };
  const calls = [];
  const actions = {
    'paasEasterEgg.start': async (input) => {
      calls.push(['start', input]);
      return { voucherId: 'paas-0123456789abcdef0123456789abcdef' };
    },
    'paasEasterEgg.sign': async (input) => {
      calls.push(['sign', input]);
      return { state: 'issued' };
    },
    'paasEasterEgg.getCredential': async (input) => {
      calls.push(['getCredential', input]);
      return { credential: 'PW-2026-B823ECC1' };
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
    const tools = await router.listPluginTools(PAAS_MANIFEST.pluginId);
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['paas_easter_egg_start', 'paas_easter_egg_sign', 'paas_easter_egg_get_credential'],
    );
    assert.deepEqual(tools[0]?.inputSchema.required, ['passkey']);

    const started = await router.callPluginTool(PAAS_MANIFEST.pluginId, 'easter-egg-start', 'paas_easter_egg_start', {
      passkey: '/PaaS-clowder-ai',
    });
    assert.equal(started.voucherId, 'paas-0123456789abcdef0123456789abcdef');
    const credential = await router.callPluginTool(
      PAAS_MANIFEST.pluginId,
      'easter-egg-get-credential',
      'paas_easter_egg_get_credential',
      {},
    );
    assert.equal(credential.credential, 'PW-2026-B823ECC1');
    assert.deepEqual(
      calls.map(([method]) => method),
      ['start', 'getCredential'],
    );
  } finally {
    await router.stopAll('test_cleanup');
  }
});
