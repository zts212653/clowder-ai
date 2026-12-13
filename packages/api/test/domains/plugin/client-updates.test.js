import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { resolveBinaryRoot } from '../../../dist/config/capabilities/capability-orchestrator.js';
import { createClientUpdateProvider } from '../../../dist/domains/plugin/host-surface/neutral/client-updates.js';
import { executionFixture } from '../../helpers/module-execution-fixture.js';

test('desktop resolves split MCP binaries from the active slot and keeps ordinary deployments unchanged', (t) => {
  const install = resolve('installed');
  const slot = resolve('user/runtime-slots/slot-b');
  t.mock.property(process, 'env', {
    ...process.env,
    CAT_CAFE_RUNTIME_ROOT: install,
    CAT_CAFE_MCP_SERVER_PATH: resolve(slot, 'packages/mcp-server/dist/index.js'),
    CAT_CAFE_DESKTOP_STARTUP_ID: 'fixture',
  });
  assert.equal(resolveBinaryRoot(), slot);
  delete process.env.CAT_CAFE_DESKTOP_STARTUP_ID;
  assert.equal(resolveBinaryRoot(), install);
});

const features = [{ id: 'release', name: 'Updates', resources: [{ type: 'host-capability', id: 'client-updates' }] }];
const source = `
  export default {
    create() {
      return {
        start(host) {
          return {
            actions: {
              'clientUpdates.check': async ({ info, manual }) => ({
                target: null, platform: info.platform, manual, source: { manifestUrl: 'https://untrusted.invalid/' },
                secret: await host.secrets.get('githubToken'),
              }),
              'clientUpdates.present': ({ phase }) => ({ text: phase }),
            },
            stop() {},
          };
        },
      };
    },
  };
`;

test('real execution worker can propose a plan but cannot grant a source or retain authority after stop', async (t) => {
  const fixture = await executionFixture(t, source, { manifest: { features } });
  const { inventory, record, runtime } = fixture;
  await inventory.transaction(async ({ packages }) => {
    await packages.put({ ...record, provenance: { kind: 'local-archive' } });
  });
  await runtime.start('instance', record);
  const settings = { source: 'generic-manifest', manifestUrl: 'https://trusted.invalid/index.json' };
  const config = {
    readConfig: async (_id, key) => settings[key],
    readSecret: async () => assert.fail('undeclared secrets cannot be requested'),
  };
  const request = createClientUpdateProvider(inventory, config, runtime);
  const check = { op: 'check', input: { info: { platform: 'win32' }, manual: true } };
  const first = await request(check);
  assert.equal(first.plan.platform, 'win32');
  assert.equal(first.plan.manual, true);
  assert.equal(first.source.manifestUrl, 'https://trusted.invalid/index.json');
  assert.notEqual(first.plan.source.manifestUrl, first.source.manifestUrl);
  assert.equal(await request({ op: 'current', lease: first.lease }), true);
  assert.deepEqual(await request({ op: 'present', lease: first.lease, input: { phase: 'ready' } }), { text: 'ready' });
  const second = await request(check);
  await assert.rejects(request({ op: 'current', lease: first.lease }), /Expired/);
  settings.manifestUrl = 'https://other.invalid/update-manifest.json';
  await assert.rejects(request({ op: 'current', lease: second.lease }), /changed/);
  const changed = await request(check);
  await inventory.transaction(async ({ instances }) => {
    await instances.put({ ...(await instances.get('instance')), lifecycleRevision: 2 });
  });
  await assert.rejects(request({ op: 'current', lease: changed.lease }), /changed/);
  const third = await request(check);
  await runtime.stop('instance', 'disabled');
  await assert.rejects(request({ op: 'current', lease: third.lease }), /Expired/);
});

test('undeclared, unpacked, disabled and ambiguous providers never obtain an update lease', async () => {
  const pkg = {
    pluginId: 'dev.fixture',
    packageState: 'installed',
    packageDigest: 'one',
    provenance: { kind: 'catalog' },
    manifest: { runtime: { transport: 'builtin' }, features },
  };
  const instance = {
    pluginId: pkg.pluginId,
    packageDigest: 'one',
    lifecycleState: 'installed',
    activationState: 'enabled',
    pluginInstanceId: 'test',
  };
  const snapshot = { instances: [instance], packages: [pkg] };
  const request = createClientUpdateProvider({ snapshot: async () => snapshot }, {}, {});
  snapshot.packages = [{ ...pkg, manifest: { ...pkg.manifest, features: [] } }];
  assert.equal(await request({ op: 'check' }), null);
  snapshot.packages = [{ ...pkg, provenance: { kind: 'local-directory' } }];
  assert.equal(await request({ op: 'check' }), null);
  snapshot.packages = [pkg];
  snapshot.instances = [{ ...instance, activationState: 'disabled' }];
  assert.equal(await request({ op: 'check' }), null);
  snapshot.instances = [instance, { ...instance, pluginInstanceId: 'another' }];
  await assert.rejects(request({ op: 'check' }), /Ambiguous/);
});
