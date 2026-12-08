import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentAdapterDeclaration } from '@clowder-ai/agent-contract';
import { SessionImplementationRegistry } from '../../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import { createAgentAdapterV2Access } from '../../src/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { packageCapabilityRejection } from '../../src/domains/plugin/package-capability-admission.js';

const instance = {
  pluginId: 'local.multi-carrier',
  pluginInstanceId: 'fixture-instance',
  packageDigest: 'fixture-archive',
  lifecycleState: 'installed',
  activationState: 'enabled',
  runtimeState: 'healthy',
  configReadiness: 'ready',
  lifecycleRevision: 1,
  installedAt: 0,
  updatedAt: 0,
} as const;
const admission: Parameters<ReturnType<typeof createAgentAdapterV2Access>['registerSession']>[0] = {
  instance,
  packageRecord: {
    pluginId: instance.pluginId,
    packageDigest: instance.packageDigest,
    version: '1.0.0',
    contractVersion: '0.4.0-candidate.2',
    manifest: {
      pluginId: instance.pluginId,
      name: 'Multi-carrier fixture',
      version: '1.0.0',
      contractVersion: '0.4.0-candidate.2',
      features: [],
      runtime: { transport: 'builtin', entrypoint: 'entrypoint.mjs' },
    },
    signalSchemas: {},
    provenance: { kind: 'local-archive' },
    packageState: 'installed',
    verifiedAt: 0,
    updatedAt: 0,
  },
};
const operations = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'];
const cli = { id: 'chat-cli', clientId: 'example', carriers: ['cli'], operations };
const sdk = {
  id: 'chat-sdk',
  clientId: 'example',
  carriers: ['sdk'],
  operations: [...operations, 'catalog'],
};
const wire = { protocolVersion: 2, adapters: [cli, sdk] };
const cliRef = { pluginId: instance.pluginId, contributionId: cli.id };
const sdkRef = { pluginId: instance.pluginId, contributionId: sdk.id };

test('executable packages admit one stable declaration with independently identified carriers', () => {
  const manifest = { runtime: { transport: 'builtin' as const, entrypoint: 'entrypoint.mjs' } };
  assert.equal(packageCapabilityRejection(manifest, undefined, '.', wire), undefined);
  for (const adapters of [
    [],
    [cli, { ...sdk, id: cli.id }],
    [cli, { ...sdk, carriers: [] }],
    [cli, { ...sdk, carriers: ['sdk', 'sdk'] }],
    [cli, { ...sdk, carriers: ['sdk', 'invalid'] }],
    [cli, { ...sdk, carriers: ['cli'] }],
    [cli, { ...sdk, operations: operations.slice(1) }],
  ]) {
    assert.equal(agentAdapterDeclaration.safeParse({ ...wire, adapters }).success, false);
  }
});

test('selection, optional operations and lifecycle are isolated between contributions in the same package', async () => {
  const lifetime = new AbortController();
  const calls: string[] = [];
  const runtime: Parameters<typeof createAgentAdapterV2Access>[1] = {
    agentAdapterV2: () => agentAdapterDeclaration.parse(wire),
    agentAdapterPackageRoot: () => undefined,
    operationActivationSignal: () => lifetime.signal,
    async invoke(_id, action) {
      calls.push(action);
      if (action === 'chat-cli.describe') return { title: 'CLI fixture' };
      if (action === 'chat-sdk.detect') return { status: 'ready', version: 'sdk' };
      if (action === 'chat-sdk.catalog')
        return { status: 'live', models: [{ value: 'sdk-model', label: 'SDK fixture' }] };
      assert.fail(`Unexpected Worker operation ${action}`);
    },
  };
  const inventory = {
    readCurrentAuthority: async () => admission,
    snapshot: async () => ({ schemaVersion: 1 as const, instances: [instance], packages: [admission.packageRecord] }),
  };
  const access = createAgentAdapterV2Access(inventory, runtime);
  const registry = new SessionImplementationRegistry();
  const unregister = access.registerSession(admission, registry);
  assert.equal(registry.has(cliRef), true);
  assert.equal(registry.has(sdkRef), true);
  assert.deepEqual(await access.describe(cliRef), { title: 'CLI fixture' });
  assert.deepEqual(await access.detect(sdkRef), { status: 'ready', version: 'sdk' });
  const target = { cwd: '.', command: 'fixture' };
  assert.equal(await access.catalog(cliRef, target), undefined);
  assert.deepEqual(await access.catalog(sdkRef, target), {
    status: 'live',
    models: [{ value: 'sdk-model', label: 'SDK fixture' }],
  });
  assert.deepEqual(calls, ['chat-cli.describe', 'chat-sdk.detect', 'chat-sdk.catalog']);
  unregister?.();
  assert.equal(registry.has(cliRef), false);
  assert.equal(registry.has(sdkRef), false);
  assert.equal(await access.catalog(sdkRef, target), undefined);
});

test('a reserved archive without a registered verified contribution cannot report probe output', async () => {
  const spoof = { ...instance, pluginId: 'official.agent-codex' };
  const lifetime = new AbortController();
  let observations = 0;
  const runtime: Parameters<typeof createAgentAdapterV2Access>[1] = {
    agentAdapterV2: () => agentAdapterDeclaration.parse(wire),
    agentAdapterPackageRoot: () => undefined,
    operationActivationSignal: () => lifetime.signal,
    async invoke(_id, action) {
      observations += 1;
      return action.endsWith('.detect') ? { status: 'ready' } : { title: 'unverified remote' };
    },
  };
  const inventory = { readCurrentAuthority: async () => ({ instance: spoof }) } as Parameters<
    typeof createAgentAdapterV2Access
  >[0];
  const access = createAgentAdapterV2Access(inventory, runtime);
  const reserved = { ...cliRef, pluginId: spoof.pluginId };
  await assert.rejects(access.describe(reserved), /not registered/);
  await assert.rejects(access.detect(reserved), /not registered/);
  assert.equal(observations, 0);
});

test('a synchronous Transport rejection releases its abort listener', async () => {
  const lifetime = new AbortController();
  const runtime: Parameters<typeof createAgentAdapterV2Access>[1] = {
    agentAdapterV2: () => agentAdapterDeclaration.parse(wire),
    agentAdapterPackageRoot: () => undefined,
    operationActivationSignal: () => lifetime.signal,
    async invoke() {
      assert.fail('a rejected grant must not reach the Worker');
    },
  };
  const inventory = {
    readCurrentAuthority: async () => admission,
    snapshot: async () => ({ schemaVersion: 1 as const, instances: [instance], packages: [admission.packageRecord] }),
  };
  const access = createAgentAdapterV2Access(inventory, runtime, () => () => {
    throw new Error('synchronous native grant rejection');
  });
  const registry = new SessionImplementationRegistry();
  const release = access.registerSession(admission, registry);
  await assert.rejects(access.detect(cliRef), /synchronous native grant rejection/);
  lifetime.abort();
  release?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
});
