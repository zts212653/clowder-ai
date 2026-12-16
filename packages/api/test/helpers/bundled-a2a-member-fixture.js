import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { createAgentAdapterRemoteTransportResolver } from '../../dist/domains/plugin/declared/agent-adapter/agent-adapter-remote-transport.js';
import { resolveRuntimeMemberSessionRef } from '../../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { createHostOfficialPluginCatalog } from '../../dist/domains/plugin/manager/host-official-catalog.js';
import { prepareHostInitialPlugins } from '../../dist/domains/plugin/manager/initial-plugin-installation.js';
import { OFFICIAL_BUNDLED_DEFAULTS, OFFICIAL_BUNDLED_MANIFESTS } from '../../dist/domains/plugin/official-catalog.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../../dist/domains/plugin/runtime-composition.js';

export async function setupBundledA2AMember(
  t,
  {
    catId = 'bundled-a2a-fixture',
    endpoint = 'https://a2a.example.test/fixture',
    bearer = 'synthetic-host-owned-credential',
    fetchFn,
    observeWorker,
  } = {},
) {
  const ref = { pluginId: 'official.agent-a2a', contributionId: 'a2a' };
  const registry = new SessionImplementationRegistry();
  const parent = resolve(tmpdir());
  const projectRoot = await mkdtemp(join(parent, 'bundled-a2a-manager-'));
  const catalog = createHostOfficialPluginCatalog(async () => {
    throw new Error('fixture intentionally offline');
  });
  const resolveRemote = createAgentAdapterRemoteTransportResolver({
    resolveRoleBinding(id) {
      assert.equal(id, catId);
      return resolveRuntimeMemberSessionRef({ clientId: 'a2a', carrier: 'cli' });
    },
    resolveRoleEndpoint(id) {
      assert.equal(id, catId);
      return { url: endpoint, apiKey: bearer };
    },
    async fetchFn(url, options) {
      assert.ok(fetchFn, 'the fixture must provide an offline HTTP response');
      assert.equal(String(url), endpoint);
      assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${bearer}`);
      return fetchFn(url, options);
    },
  });
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot,
    messageStore: new MessageStore(),
    agentSessionImplementations: registry,
    resolveAgentAdapterV2Transport(admission, entry, invokeModule, digest) {
      return resolveRemote(
        admission,
        entry,
        (action, params, signal, nativeRuntime) => {
          const workerInput = JSON.stringify(params);
          assert.ok(!workerInput.includes(bearer) && !workerInput.includes(endpoint));
          observeWorker?.(action, params, nativeRuntime);
          return invokeModule(action, params, signal, nativeRuntime);
        },
        digest,
      );
    },
  });
  let service;
  t.after(async () => {
    try {
      await service?.releaseAll('test');
      await runtime.shutdown('test');
    } finally {
      assert.equal(dirname(projectRoot), parent);
      await rm(projectRoot, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const managerRuntime = createPluginManagerRuntimeComposition({
    runtime,
    catalogProvider: catalog,
    catalogManifests: OFFICIAL_BUNDLED_MANIFESTS,
  });
  // This fixture explicitly activates the requested Agent; bypass the default-disabled policy.
  const bundledDefaults = OFFICIAL_BUNDLED_DEFAULTS.filter(({ pluginId }) => pluginId === ref.pluginId).map(
    (entry) => ({ ...entry, defaultEnabled: true }),
  );
  assert.equal(bundledDefaults.length, 1);
  const prepared = await prepareHostInitialPlugins({
    hostListening: Promise.resolve(),
    signal: new AbortController().signal,
    runtime,
    managerRuntime,
    catalog,
    bundledDefaults,
    loadSelection: async () => ({ schemaVersion: 1, plugins: [] }),
    onFailure(id, error) {
      if (id !== 'initial-plugins') throw new Error(`offline startup failed for ${id}`, { cause: error });
    },
  });
  await runtime.recoverAfterRestart();
  await prepared.activate();
  const { plugin } = await managerRuntime.manager.get(ref.pluginId);
  assert.equal(plugin.intent, 'enabled');
  assert.equal(plugin.live, 'running');
  assert.ok(registry.has(ref));
  service = new RegisteredSessionAgentService({ catId, ref, registry });
  return { service, projectRoot };
}
