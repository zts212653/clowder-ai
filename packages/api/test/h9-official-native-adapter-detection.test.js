import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { resolveAgyNativeV1Grant } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-agy-native-grant.js';
import { createOfficialNativeAdapterDetection } from '../dist/domains/plugin/declared/agent-adapter/official-native-adapter-detection.js';
import { registerAgentAccessDetectionRoutes } from '../dist/routes/agent-access-detection-routes.js';
import { registerAgentClientLibraryRoutes } from '../dist/routes/agent-client-library-routes.js';
import { setupAgentAdapterV1Archive } from './helpers/agent-adapter-v1-archive.js';

test('Host permits V1 version inspection only for a current trusted official package', async () => {
  const ref = { pluginId: 'official.agent-kimi', contributionId: 'kimi' };
  const instance = {
    pluginInstanceId: 'instance',
    lifecycleRevision: 2,
    packageDigest: 'matching-digest',
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
  };
  const packageRecord = {
    pluginId: ref.pluginId,
    packageDigest: instance.packageDigest,
    provenance: { kind: 'local-archive', packageName: '@clowder-ai/agent-kimi' },
  };
  const activation = new AbortController();
  let shouldReplace = false;
  let inspected = 0;
  const observe = createOfficialNativeAdapterDetection(
    { readCurrentAuthority: async () => ({ instance, packageRecord }) },
    {
      agentAdapterV1: () => ({ id: ref.contributionId }),
      operationActivationSignal: () => activation.signal,
      async invoke(instanceId, operation, input, { nativeRuntime, signal }) {
        assert.equal(instanceId, instance.pluginInstanceId);
        assert.equal(operation, 'detect');
        assert.deepEqual(input, { refresh: true });
        assert.deepEqual(Object.keys(nativeRuntime), ['inspect']);
        const state = await nativeRuntime.inspect(signal);
        if (shouldReplace) instance.lifecycleRevision++;
        return { candidates: [{ id: 'kimi', label: 'Kimi', state }] };
      },
    },
    async (command, signal) => {
      assert.equal(command, 'kimi');
      assert.equal(signal.aborted, false);
      inspected++;
      return { status: 'ready', version: '1.2.3' };
    },
  );
  const signal = new AbortController().signal;
  assert.equal(await observe(ref, signal, true), undefined);
  assert.equal(inspected, 0);
  packageRecord.provenance = { ...packageRecord.provenance, kind: 'catalog', catalogId: ref.pluginId };
  assert.equal((await observe(ref, signal, true)).binding.lifecycleRevision, 2);
  shouldReplace = true;
  assert.equal(await observe(ref, signal, true), undefined);
  assert.equal(inspected, 2);
  instance.activationState = 'disabled';
  assert.equal(await observe(ref, signal, true), undefined);
  assert.equal(inspected, 2);
});

const packRoot = process.env.AGENT_ADAPTER_P258_PACK_ROOT;

test(
  'installed P258 V1 Workers observe only the frozen local version command, with no account inheritance',
  { skip: !packRoot, timeout: 90_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'h9-native-detection-'));
    const bin = join(root, 'bin');
    await mkdir(bin);
    const previousPath = process.env.PATH;
    process.env.PATH = bin + delimiter + (previousPath ?? '');
    process.env.H9_DETECT_TEST_SECRET = 'fixture-credential';
    t.after(() => {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      delete process.env.H9_DETECT_TEST_SECRET;
    });

    const registry = new SessionImplementationRegistry();
    const { runtime, manager } = await setupAgentAdapterV1Archive(t, registry, resolveAgyNativeV1Grant);
    const app = Fastify();
    t.after(() => app.close());
    app.addHook('preHandler', async (request) => {
      request.sessionUserId = request.headers['x-test-session'];
    });
    const noOtherNativeRuntimes = async () => ({ runtimes: [], authenticationStatus: 'local_checked' });
    registerAgentAccessDetectionRoutes(app, runtime.officialDshAdapter, noOtherNativeRuntimes, {
      inventory: runtime.inventoryStore,
      access: runtime.agentAdapters,
      observeOfficial: runtime.detectOfficialNativeAdapter,
      readOfficialAgyMemberAdapter: runtime.readOfficialAgyMemberAdapter,
    });
    registerAgentClientLibraryRoutes(app, {
      inventory: runtime.inventoryStore,
      configuration: runtime.configuration,
      packages: runtime.packages,
      registry,
      readOfficialAgyMemberAdapter: runtime.readOfficialAgyMemberAdapter,
    });
    const header = { host: 'localhost', 'x-test-session': process.env.DEFAULT_OWNER_USER_ID ?? 'fixture-owner' };
    const readAgyChoices = async (carriers) => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/agent-providers',
        headers: header,
        remoteAddress: '127.0.0.1',
      });
      assert.equal(response.statusCode, 200, response.payload);
      const listed = response
        .json()
        .libraries.flatMap(({ clients }) => clients)
        .find(({ ref }) => ref === 'plugin:official.agent-agy/agy');
      const aggregate = await app.inject({
        method: 'POST',
        url: '/api/agent-access/v1/detect',
        headers: header,
        payload: {},
      });
      assert.equal(aggregate.statusCode, 200);
      const candidate = aggregate.json().candidates.find(({ id }) => id === 'plugin:official.agent-agy/agy');
      assert.deepEqual(listed?.agyCarriers, carriers);
      assert.deepEqual(candidate?.agyCarriers, carriers);
    };
    const clients = [
      ['agy', 'agy', '0.1.0-alpha.3'],
      ['codex', 'codex', '0.1.0-alpha.2'],
      ['claude-code', 'claude', '0.1.0-alpha.2'],
      ['kimi', 'kimi', '0.1.0-alpha.4'],
    ];

    const savedAgyArchive = process.env.CLOWDER_AGY_APPROVED_ACP_ARCHIVE;
    if (savedAgyArchive && process.platform === 'win32') clients.push(['agy', 'agy', '0.1.0-alpha.4', savedAgyArchive]);

    for (const [id, executable, version, extraArchive] of clients) {
      const argv = JSON.stringify(process.execPath);
      const script = join(bin, `${id}.cjs`);
      await writeFile(
        script,
        [
          'const {cwd, env, argv}=process;',
          "if (argv[2] !== '--version' || env.H9_DETECT_TEST_SECRET || !cwd().includes('agent-version-probe-')) process.exit(22);",
          "process.stdout.write('Fixture 1.2.3');",
        ].join('\n'),
      );
      await writeFile(
        join(bin, executable + (process.platform === 'win32' ? '.cmd' : '')),
        process.platform === 'win32'
          ? `@echo off\r\n${argv} "%~dp0${id}.cjs" %*\r\n`
          : `#!/bin/sh\nexec ${argv} "${script}" "$@"\n`,
        { mode: 0o755 },
      );
      const archive = extraArchive ?? join(packRoot, `clowder-ai-agent-${id}-${version}.tgz`);
      const digest =
        'sha512-' +
        createHash('sha512')
          .update(await readFile(archive))
          .digest('base64');
      await manager.install({ source: { kind: 'local-archive', path: archive } });
      const pluginId = `official.agent-${id}`;
      const toggle = async (enabled) => {
        const { plugin } = await manager.get(pluginId);
        await manager.setEnabled(pluginId, { enabled, expectedRevision: plugin.lifecycleRevision });
      };
      const post = () =>
        app.inject({
          method: 'POST',
          url: '/api/agent-access/v1/detect',
          payload: { adapterRef: `plugin:${pluginId}/${id}`, refresh: true },
          headers: header,
        });
      assert.equal((await post()).statusCode, 503);
      await toggle(true);
      const selected = await post();
      assert.equal(selected.statusCode, 200, selected.payload);
      assert.equal(selected.json().adapterOrigin.packageDigest, digest);
      assert.deepEqual(selected.json().candidates[0].state, { status: 'ready', version: '1.2.3' });
      if (id === 'agy') await readAgyChoices(extraArchive ? ['native', 'acp'] : ['native']);
      await toggle(false);
      assert.equal((await post()).statusCode, 503);
      if (id === 'agy') {
        await readAgyChoices(undefined);
        const { plugin } = await manager.get(pluginId);
        await manager.uninstall(pluginId, { expectedRevision: plugin.lifecycleRevision });
      }
    }
  },
);
