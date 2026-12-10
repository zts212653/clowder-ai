import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type AgentAdapterControlObserver,
  agentAdapterDeclaration,
  agentAdapterEntries,
} from '@clowder-ai/agent-contract';
import { SessionImplementationRegistry } from '../../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { projectAgentAdapterPorts } from '../../../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import {
  createAgentAdapterV2Access,
  type ResolveAgentAdapterV2Transport,
} from '../../../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';

const required = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'];

test('a V2 goal receives only its declared and explicitly granted control', async () => {
  const entry = agentAdapterEntries(
    agentAdapterDeclaration.parse({
      protocolVersion: 2,
      adapters: [
        {
          id: 'test-control',
          clientId: 'test-control',
          carriers: ['cli'],
          operations: [...required, 'goal', 'compact', 'review'],
        },
      ],
    }),
  )[0]!;
  const operation = new AbortController();
  const worker = new AbortController();
  const granted = {
    async executeControl(signal: AbortSignal, observe?: AgentAdapterControlObserver) {
      signal.throwIfAborted();
      return observe?.('projected') ?? 'authorized';
    },
    async openProcess() {
      throw new Error('A control never receives process authority');
    },
  };

  assert.equal(projectAgentAdapterPorts(entry, 'goal', operation.signal, undefined), undefined);
  assert.equal(projectAgentAdapterPorts(entry, 'startTurn', operation.signal, granted)?.executeControl, undefined);
  const undeclared = { ...entry, operations: entry.operations.filter((action) => action !== 'goal') };
  assert.equal(projectAgentAdapterPorts(undeclared, 'goal', operation.signal, granted), undefined);
  const ports = projectAgentAdapterPorts(entry, 'goal', operation.signal, granted)!;
  assert.deepEqual(Object.keys(ports), ['executeControl']);
  assert.equal(await ports.executeControl!(worker.signal), 'authorized');
  assert.equal(
    await ports.executeControl!(worker.signal, () => assert.fail('goal carries no notifications')),
    'authorized',
  );
  const compact = projectAgentAdapterPorts(entry, 'compact', operation.signal, granted)!;
  assert.deepEqual(Object.keys(compact), ['executeControl']);
  assert.equal(await compact.executeControl!(worker.signal, (event) => event === 'projected'), true);
  const review = projectAgentAdapterPorts(entry, 'review', operation.signal, granted)!;
  const reviewProgress = {
    status: 'running',
    runtimeSessionId: 'source',
    reviewThreadId: 'review',
    turnId: 'turn',
    items: [],
  } as const;
  assert.deepEqual(await review.executeControl!(worker.signal, () => reviewProgress), reviewProgress);
  operation.abort();
  await assert.rejects(ports.executeControl!(worker.signal), { name: 'AbortError' });
});

test('a scoped Worker control cannot be delivered to a replacement activation or digest', async () => {
  const pluginId = 'fixture.control-agent';
  const contributionId = 'cli';
  const instance = { pluginId, pluginInstanceId: 'agent-instance', packageDigest: 'digest-1' };
  let loadedDigest = instance.packageDigest;
  let activation = new AbortController().signal;
  const declaration = agentAdapterDeclaration.parse({
    protocolVersion: 2,
    adapters: [{ id: contributionId, clientId: 'fixture', carriers: ['cli'], operations: [...required, 'goal'] }],
  });
  let dispatch: Parameters<ResolveAgentAdapterV2Transport>[2] | undefined;
  let calls = 0;
  const access = createAgentAdapterV2Access(
    { readCurrentAuthority: async () => undefined, snapshot: async () => ({ instances: [], packages: [] }) },
    {
      agentAdapterV2: (_instanceId, digest) => (digest === loadedDigest ? declaration : undefined),
      agentAdapterPackageRoot: () => undefined,
      operationActivationSignal: () => activation,
      async invoke(_instanceId, _action, _params, context) {
        calls++;
        return context?.nativeRuntime?.executeControl?.(context.signal!);
      },
    },
    (_admission, _declaration, invokeModule) => {
      dispatch = invokeModule;
      return async () => undefined;
    },
  );
  access.registerSession(
    { instance, packageRecord: {} } as Parameters<typeof access.registerSession>[0],
    new SessionImplementationRegistry(),
  );
  const invoke = () =>
    dispatch!('goal', {}, new AbortController().signal, {
      executeControl: async () => true,
    });
  const original = activation;
  assert.equal(await invoke(), true);
  loadedDigest = 'digest-2';
  assert.throws(invoke, /Agent control activation changed/);
  loadedDigest = instance.packageDigest;
  activation = new AbortController().signal;
  assert.throws(invoke, /Agent control activation changed/);
  activation = original;
  assert.equal(calls, 1);
});
