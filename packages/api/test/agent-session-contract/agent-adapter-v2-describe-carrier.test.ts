import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { agentAdapterDeclaration } from '@clowder-ai/agent-contract';
import { SessionImplementationRegistry } from '../../src/domains/cats/services/agents/session-contract/implementation-registry.js';
import { createAgentAdapterV2Access } from '../../src/domains/plugin/declared/agent-adapter/agent-adapter-access.js';

const requiredOperations = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'];

function scaffold(
  t: TestContext,
  options: {
    carriers?: readonly string[];
    role?:
      | {
          clientId?: string;
          carrier?: string;
          configurationSource?: string;
          agentProvider?: string | null;
        }
      | undefined;
    includeSdkPlan?: boolean;
  } = {},
) {
  const carriers = options.carriers ?? ['sdk', 'cli'];
  const id = 'carrier-fixture';
  const instance = {
    pluginId: 'local.carrier-fixture',
    pluginInstanceId: 'fixture-instance',
    packageDigest: 'fixture-digest',
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
    lifecycleRevision: 1,
  };
  const admission = {
    instance,
    packageRecord: {
      pluginId: instance.pluginId,
      packageDigest: instance.packageDigest,
      packageState: 'installed',
      version: '1.0.0',
      provenance: {
        kind: 'catalog',
        catalogId: 'fixture.catalog',
        packageName: '@fixture/carrier',
        dependencyClosure: 'shipped',
      },
    },
  } as never;
  const declaration = agentAdapterDeclaration.parse({
    protocolVersion: 2,
    adapters: [
      {
        id,
        clientId: 'fixture-client',
        carriers,
        profileScope: 'member',
        operations: [...requiredOperations, 'input', 'inspectInput'],
        capabilities: { initialReadReceipt: true },
        launchPlan: [
          ...(options.includeSdkPlan === false || !carriers.includes('sdk')
            ? []
            : [
                {
                  id: 'sdk-open',
                  action: 'openSession',
                  carrier: 'sdk',
                  configurationSource: 'managed_account',
                  executable: { source: 'packageNode', command: 'sdk-helper.mjs' },
                  args: [],
                  cwd: 'workspace',
                  transport: 'stdio',
                },
                {
                  id: 'sdk-turn',
                  action: 'startTurn',
                  carrier: 'sdk',
                  configurationSource: 'managed_account',
                  executable: { source: 'packageNode', command: 'sdk-helper.mjs' },
                  args: [],
                  cwd: 'workspace',
                  transport: 'stdio',
                },
              ]),
          {
            id: 'cli-open',
            action: 'openSession',
            carrier: 'cli',
            executable: { source: 'packageNode', command: 'cli-helper.mjs' },
            args: [],
            cwd: 'workspace',
            transport: 'stdio',
          },
          {
            id: 'cli-turn',
            action: 'startTurn',
            carrier: 'cli',
            executable: { source: 'packageNode', command: 'cli-helper.mjs' },
            args: [],
            cwd: 'workspace',
            transport: 'stdio',
          },
        ],
      },
    ],
  });
  const lifetime = new AbortController();
  const calls: { action: string; params: Record<string, unknown> }[] = [];
  const transportCalls: { action: string; params: Record<string, unknown> }[] = [];
  const runtime: Parameters<typeof createAgentAdapterV2Access>[1] = {
    agentAdapterV2: () => declaration,
    agentAdapterPackageRoot: () => undefined,
    operationActivationSignal: () => lifetime.signal,
    async invoke(_instanceId, action, params) {
      calls.push({ action, params });
      if (action.endsWith('.describe')) {
        const sdk = params.carrier === 'sdk' && params.initialReadReceipt === true;
        return {
          title: sdk ? 'SDK fixture' : 'CLI fixture',
          ...(sdk ? { input: { steer: true, readReceipt: true, inspect: true, initialReadReceipt: true } } : {}),
        };
      }
      if (action.endsWith('.openSession'))
        return { ok: true, binding: { state: 'bound', nativeSessionId: 'fixture-native' } };
      assert.fail(`Unexpected operation ${action}`);
    },
  };
  const access = createAgentAdapterV2Access(
    { readCurrentAuthority: async () => admission },
    runtime,
    (_admission, declared, invokeModule) =>
      declared.id === id
        ? async (action, params, signal) => {
            transportCalls.push({ action, params });
            return invokeModule(action, params, signal);
          }
        : undefined,
  );
  const registry = new SessionImplementationRegistry();
  access.registerSession(admission, registry);
  const prior = catRegistry.getAllConfigs();
  t.after(() => {
    lifetime.abort();
    catRegistry.reset();
    for (const [catId, config] of Object.entries(prior)) catRegistry.register(catId, config);
  });
  const catId = 'carrier-member';
  if (options.role !== undefined)
    catRegistry.register(catId, {
      id: catId,
      clientId: options.role.clientId ?? 'fixture-client',
      carrier: options.role.carrier ?? 'sdk',
      configurationSource: options.role.configurationSource ?? 'managed_account',
      agentProvider:
        options.role.agentProvider === undefined
          ? 'plugin:local.carrier-fixture/carrier-fixture'
          : options.role.agentProvider,
    } as never);
  return {
    access,
    registry,
    ref: { pluginId: instance.pluginId, contributionId: id },
    catId,
    lifetime: lifetime.signal,
    calls,
    transportCalls,
  };
}

test('trusted sdk member carrier reaches describe with declared initial read receipt and enables input', async (t) => {
  const f = scaffold(t, { role: { carrier: 'sdk', configurationSource: 'managed_account' } });
  const provider = f.registry.resolve(f.ref, { catId: f.catId })!;
  const opened = await provider.openSession(
    { sessionId: 'host', cwd: process.cwd(), instructions: 'fixture' },
    f.lifetime,
  );
  assert.equal(opened.ok, true);
  assert.deepEqual(f.transportCalls.find(({ action }) => action === 'describe')?.params, { carrier: 'sdk' });
  assert.deepEqual(f.calls.find(({ action }) => action.endsWith('.describe'))?.params, {
    carrier: 'sdk',
    initialReadReceipt: true,
  });
  assert.deepEqual(provider.capabilities('host'), {
    input: 'supported',
    steer: 'supported',
    inputReadReceipt: 'supported',
    inspectInput: 'supported',
    cancelTurn: 'supported',
    compact: 'unsupported',
    observesCompaction: false,
    continuityEvidence: 'none',
  });
});

test('cli member carrier reaches describe without SDK steer or read receipt', async (t) => {
  const f = scaffold(t, { role: { carrier: 'cli', configurationSource: 'managed_account' } });
  const provider = f.registry.resolve(f.ref, { catId: f.catId })!;
  await provider.openSession({ sessionId: 'host', cwd: process.cwd(), instructions: 'fixture' }, f.lifetime);
  assert.deepEqual(f.calls.find(({ action }) => action.endsWith('.describe'))?.params, {
    carrier: 'cli',
    initialReadReceipt: true,
  });
  const capabilities = provider.capabilities('host');
  assert.equal('steer' in capabilities, false);
  assert.equal(capabilities.inputReadReceipt, 'unsupported');
  assert.equal(capabilities.inspectInput, 'unsupported');
});

test('default describe without a resolved member keeps its original no-carrier semantics', async (t) => {
  const f = scaffold(t, { role: undefined });
  const provider = f.registry.resolve(f.ref, { catId: f.catId })!;
  const opened = await provider.openSession(
    { sessionId: 'host', cwd: process.cwd(), instructions: 'fixture' },
    f.lifetime,
  );
  assert.equal(opened.ok, true);
  assert.deepEqual(f.transportCalls.find(({ action }) => action === 'describe')?.params, {});
  const describe = f.calls.find(({ action }) => action.endsWith('.describe'));
  assert.equal(Object.hasOwn(describe?.params ?? {}, 'carrier'), false);
  const capabilities = provider.capabilities('host');
  assert.equal('steer' in capabilities, false);
  assert.equal(capabilities.inputReadReceipt, 'unsupported');
  assert.equal(capabilities.inspectInput, 'unsupported');
});

test('binding disappearance or identity mutation after provider creation is rejected instead of degrading', async (t) => {
  for (const scenario of ['removed', 'mutated'] as const) {
    await t.test(scenario, async (sub) => {
      const f = scaffold(sub, { role: { carrier: 'sdk', configurationSource: 'managed_account' } });
      const role = catRegistry.tryGet(f.catId)?.config;
      assert.ok(role);
      const provider = f.registry.resolve(f.ref, { catId: f.catId })!;
      if (scenario === 'removed') catRegistry.reset();
      else {
        const mutable = role as unknown as { clientId: string };
        mutable.clientId = 'other-client';
      }
      await assert.rejects(
        provider.openSession({ sessionId: 'host', cwd: process.cwd(), instructions: 'fixture' }, f.lifetime),
        /carrier/,
      );
      assert.equal(
        f.calls.some(({ action }) => action.endsWith('.describe')),
        false,
      );
    });
  }
});

test('client mismatch, untrusted role binding, undeclared carrier and missing plan are rejected before describe', async (t) => {
  for (const scenario of [
    { name: 'client conflict', options: { role: { clientId: 'other-client', carrier: 'cli' } } },
    {
      name: 'untrusted role binding',
      options: { role: { carrier: 'sdk', agentProvider: 'plugin:other.carrier/other' } },
    },
    { name: 'unbound role binding', options: { role: { carrier: 'sdk', agentProvider: null } } },
    {
      name: 'undeclared carrier',
      options: { carriers: ['cli'], role: { carrier: 'sdk', configurationSource: 'managed_account' } },
    },
    {
      name: 'missing sdk plan',
      options: { includeSdkPlan: false, role: { carrier: 'sdk', configurationSource: 'managed_account' } },
    },
  ] as const) {
    await t.test(scenario.name, async (sub) => {
      const f = scaffold(sub, scenario.options as never);
      const provider = f.registry.resolve(f.ref, { catId: f.catId })!;
      await assert.rejects(
        provider.openSession({ sessionId: 'host', cwd: process.cwd(), instructions: 'fixture' }, f.lifetime),
        /carrier/,
      );
      assert.equal(
        f.calls.some(({ action }) => action.endsWith('.describe')),
        false,
      );
    });
  }
});
