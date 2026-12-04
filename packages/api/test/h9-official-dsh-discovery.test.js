import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { validateManifest } from '@clowder-ai/plugin-contract';
import Fastify from 'fastify';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ModulePluginRuntime } from '../dist/domains/plugin/builtin-runtime/carriers/module-plugin-runtime.js';
import {
  createOfficialDshAdapter,
  dshDesktopAdapterRef,
} from '../dist/domains/plugin/declared/official-dsh-adapter.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../dist/domains/plugin/index.js';
import { registerAgentAccessDetectionRoutes } from '../dist/routes/agent-access-detection-routes.js';
import { registerDshSetupRoutes } from '../dist/routes/dsh-setup-route.js';
import { tarArchive } from '../scripts/bundled-plugin-artifacts.mjs';
import { canonicalGzip } from '../scripts/canonical-gzip.mjs';
import { catalogEntry } from './plugin-official-package-installer.fixture.js';

const pluginId = 'official.agent-dsh';
const packageName = '@clowder-ai/agent-dsh';
const revision = 'a'.repeat(64);

test('a catalogue-installed V1 DSH Worker owns discovery and grants setup only while its activation is current', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'h9-dsh-bridge-'));
  const command = join(root, 'fake-desktop', 'dsh.cmd');
  const application = {
    pluginId,
    version: '0.1.0-alpha.6',
    contractVersion: '0.4.0-candidate.2',
    name: 'DSH adapter fixture',
    features: [{ id: 'adapter', name: 'Agent adapter', resources: [], capabilities: [] }],
    runtime: { transport: 'builtin', entrypoint: 'entrypoint.mjs' },
  };
  const entrypoint = `
    export default { create() { return { start() { return {
      actions: {
        describe() { return { protocolVersion: 1, title: 'Fixture Desktop' }; },
        openSession() { throw Error('unexpected fixture execution'); },
        startTurn() { throw Error('unexpected fixture execution'); },
        cancel() { throw Error('unexpected fixture execution'); },
        release() { throw Error('unexpected fixture execution'); },
        async detect({ refresh }, { signal, nativeRuntime }) {
          if (nativeRuntime.openProcess || !nativeRuntime.inspect || typeof refresh !== 'boolean')
            throw Error('unexpected detection authority');
          return { candidates: [{ id: 'dsh', label: 'Fixture Desktop', state: await nativeRuntime.inspect(signal) }] };
        },
        modelCatalog(input, context) {
          if (context.nativeRuntime || input.providers.some(item => item.id === 'missing'))
            throw Error('unexpected Desktop catalogue authority');
          return { status: 'configured', models: [{ value: input.savedModel, label: input.model }] };
        }
      },
      stop() {}
    }; } }; } };
  `;
  const bytes = canonicalGzip(
    tarArchive(
      Object.entries({
        'package.json': JSON.stringify({ name: packageName, version: application.version, type: 'module' }),
        'manifest.json': JSON.stringify(application),
        'agent-adapter.json': JSON.stringify({
          protocolVersion: 1,
          id: 'dsh',
          operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release', 'modelCatalog'],
        }),
        'entrypoint.mjs': entrypoint,
      }).map(([name, content]) => ({ name: 'package/' + name, bytes: Buffer.from(content) })),
    ),
  );
  const digest = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const entry = catalogEntry(digest, {
    pluginId,
    packageName,
    catalogId: pluginId,
    version: application.version,
    archiveUrl: 'https://registry.npmjs.org/@clowder-ai/agent-dsh/-/agent-dsh-0.1.0-alpha.6.tgz',
  });
  let worker;
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot: root,
    messageStore: new MessageStore(),
    contract: { manifestContractRange: '0.4.0-candidate.2', validateManifest },
    builtinRuntimes: new Map([
      [
        pluginId,
        {
          start: (...args) => worker.start(...args),
          stop: (...args) => worker.stop(...args),
        },
      ],
    ]),
  });
  worker = new ModulePluginRuntime({
    packages: runtime.packages,
    configuration: runtime.configuration,
    dataDirectoryParent: join(root, 'worker-data'),
    log() {},
  });
  const { manager } = createPluginManagerRuntimeComposition({
    runtime,
    catalogManifests: [application],
    catalogProvider: { snapshot: async () => ({ entries: [entry], status: 'fresh', checkedAt: 0 }) },
    fetchOfficialArchive: async () => bytes,
  });
  const adapter = createOfficialDshAdapter({
    inventory: runtime.inventoryStore,
    runtime: worker,
    locateDesktop: async () => ({
      command,
      startupArgs: ['--profile', 'acp'],
      state: { status: 'ready', version: '0.2.3-alpha.2' },
    }),
  });
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await runtime.shutdown();
  });
  const owner = process.env.DEFAULT_OWNER_USER_ID ?? 'dsh-fixture-owner';
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session'];
  });
  const source = { command, cwd: root, nativeHome: join(root, 'native'), nativeCwd: join(root, 'native', 'desktop') };
  const toggle = async (enabled) => {
    const { plugin } = await manager.get(pluginId);
    await manager.setEnabled(pluginId, { enabled, expectedRevision: plugin.lifecycleRevision });
  };
  const headers = { host: 'localhost', 'x-test-session': owner };
  const post = (url, payload, requestHeaders = headers) =>
    app.inject({ method: 'POST', url, payload, headers: requestHeaders, remoteAddress: '127.0.0.1' });
  const detect = '/api/agent-access/v1/detect';
  const inspect = '/api/cats/dsh-setup/inspect';
  const prepare = '/api/cats/dsh-setup/prepare';
  const testConnection = '/api/cats/dsh-setup/test';
  const configuredModels = [{ id: 'ds-chat', label: 'DSH Chat' }];
  let reads = 0,
    writes = 0;
  registerAgentAccessDetectionRoutes(app, adapter, async () => ({
    runtimes: [
      { id: 'dsh', label: 'DSH Desktop', clientId: 'acp', installed: true, models: [], dshDesktop: true },
      { id: 'dsh-cli', label: 'DSH CLI', clientId: 'acp', installed: true, models: [] },
    ],
    authenticationStatus: 'local_checked',
  }));
  registerDshSetupRoutes(app, {
    adapter: () => adapter,
    resolveDesktopLaunch: async () => source,
    async readDesktop(candidate) {
      assert.deepEqual(candidate, source);
      reads++;
      return {
        view: {
          desktop: true,
          providers: [
            { id: 'available', credential: 'configured', models: configuredModels },
            { id: 'missing', credential: 'missing', models: configuredModels },
          ],
          revision,
          provider: 'available',
          model: 'ds-chat',
        },
      };
    },
    async prepareDesktop(candidate, expected, provider, model) {
      assert.deepEqual(candidate, source);
      assert.equal(expected, revision);
      writes++;
      return { id: randomUUID(), provider, model, launch: { command, args: ['--profile', 'acp'], cwd: root } };
    },
    audit: async () => {},
  });
  assert.equal((await post(detect, {}, { host: 'localhost' })).statusCode, 401);
  const native = await post(detect, {});
  assert.equal(native.statusCode, 200, native.payload);
  assert.deepEqual(
    native.json().candidates.map(({ id }) => id),
    ['dsh', 'dsh-cli'],
  );
  assert.equal((await post(inspect, { runtimeId: 'dsh' })).statusCode, 200);

  await manager.install({
    source: { kind: 'catalog', catalogId: entry.catalogId },
    expectedVersion: entry.version,
    expectedDigest: digest,
  });
  await toggle(true);
  const signal = new AbortController().signal;
  const otherLauncher = await adapter.observe(signal, false, join(root, 'another-desktop', 'dsh.cmd'));
  assert.deepEqual(otherLauncher, { ownsDesktop: false });
  const normalizedLauncher = await adapter.observe(signal, false, dirname(command) + '/./dsh.cmd');
  assert.equal(normalizedLauncher.candidate?.id, dshDesktopAdapterRef);
  const binding = await post(detect, { adapterRef: dshDesktopAdapterRef, refresh: true });
  assert.equal(binding.statusCode, 200, binding.payload);
  assert.equal(binding.json().adapterOrigin.packageDigest, digest);
  const detected = await post(detect, {});
  assert.equal(detected.statusCode, 200, detected.payload);
  assert.deepEqual(
    detected.json().candidates.map(({ id }) => id),
    ['dsh-cli', dshDesktopAdapterRef],
  );
  assert.equal(detected.json().candidates[1].acp.agentProvider, dshDesktopAdapterRef);
  assert.equal(
    (await post(inspect, { runtimeId: dshDesktopAdapterRef }, { ...headers, 'x-forwarded-for': '192.0.2.20' }))
      .statusCode,
    403,
  );

  const observed = await post(inspect, { runtimeId: dshDesktopAdapterRef, savedModel: '["available","ds-chat"]' });
  assert.equal(observed.statusCode, 200, observed.payload);
  assert.deepEqual(observed.json().modelCatalog.models, [{ value: '["available","ds-chat"]', label: 'ds-chat' }]);
  const preparation = { revision, provider: 'available', model: 'ds-chat' };
  assert.equal((await post(prepare, { runtimeId: 'dsh', ...preparation })).json().error, 'dsh_setup_adapter_required');
  const prepared = await post(prepare, { runtimeId: dshDesktopAdapterRef, ...preparation });
  assert.equal(prepared.statusCode, 200, prepared.payload);
  assert.equal(reads, 2);
  assert.equal(writes, 1);

  await toggle(false);
  assert.equal((await post(inspect, { runtimeId: dshDesktopAdapterRef })).json().error, 'dsh_setup_custom_startup');
  assert.equal((await post(testConnection, { id: prepared.json().id })).json().error, 'dsh_setup_expired');
  const disabled = await post(detect, {});
  assert.deepEqual(
    disabled.json().candidates.map(({ id }) => id),
    ['dsh-cli'],
  );
  assert.deepEqual(disabled.json().partialFailures, [{ id: dshDesktopAdapterRef }]);

  await runtime.inventoryStore.transaction(async (tx) => {
    const entry = await tx.packages.get(digest);
    await tx.packages.put({ ...entry, provenance: { kind: 'local-archive', packageName } });
  });
  assert.equal(await adapter.ownsDesktop(), false, 'an unreviewed local archive may not retire native Desktop');
  assert.deepEqual(
    (await post(detect, {})).json().candidates.map(({ id }) => id),
    ['dsh', 'dsh-cli'],
  );
});
