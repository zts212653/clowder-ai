import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import './helpers/setup-cat-registry.js';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { projectAgentAdapterProcess } from '../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-process.js';
import { createAgentAdapterAccess } from '../dist/domains/plugin/declared/agent-adapter-access.js';

test('an enabled portable Worker registers without a native grant, while reserved native identities stay closed', () => {
  const ref = { pluginId: 'local.example-adapter', contributionId: 'example' };
  const lifetime = new AbortController();
  const instance = { pluginId: ref.pluginId, pluginInstanceId: 'instance', packageDigest: 'digest' };
  const registry = new SessionImplementationRegistry();
  const access = createAgentAdapterAccess(
    {},
    {
      agentAdapter: () => ({ id: ref.contributionId, protocolVersion: 2 }),
      operationActivationSignal: () => lifetime.signal,
    },
  );

  for (const pluginId of [
    'local.agent-codex-app-server-candidate',
    'local.agent-claude-code-sdk-candidate',
    'local.agent-opencode-run-json-candidate',
    'official.agent-kimi',
    'official.agent-codex',
    'official.agent-dsh',
    'official.agent-agy',
    'official.agent-claude-code',
  ]) {
    assert.equal(access.registerSession({ instance: { ...instance, pluginId } }, registry), undefined);
    assert.equal(registry.has({ ...ref, pluginId }), false);
  }
  const unregister = access.registerSession({ instance }, registry);
  assert.equal(registry.has(ref), true);
  unregister();
  assert.equal(registry.has(ref), false);
});

test('only an explicitly bound member sends portable session inputs without Host grants', async () => {
  const ref = { pluginId: 'local.portable-worker', contributionId: 'chat' };
  const role = 'portable-member';
  const instance = {
    pluginId: ref.pluginId,
    pluginInstanceId: 'worker-instance',
    packageDigest: 'worker-digest',
    lifecycleState: 'installed',
    activationState: 'enabled',
    runtimeState: 'healthy',
    lifecycleRevision: 1,
  };
  const lifetime = new AbortController();
  const calls = [];
  const access = createAgentAdapterAccess(
    { readCurrentAuthority: async () => ({ instance }) },
    {
      agentAdapter: () => ({
        id: ref.contributionId,
        protocolVersion: 2,
        operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
      }),
      operationActivationSignal: () => lifetime.signal,
      async invoke(_instance, action, params, context) {
        assert.deepEqual(Object.keys(context), ['signal']);
        if (action === 'describe') return { title: 'Portable Worker' };
        calls.push({ action, params });
        if (action === 'openSession') return { ok: true, binding: { state: 'bound', nativeSessionId: 'portable-id' } };
        if (action === 'startTurn')
          return (async function* () {
            yield { type: 'done', outcome: 'completed' };
          })();
        return { ok: true };
      },
    },
  );
  const registry = new SessionImplementationRegistry();
  access.registerSession({ instance }, registry);
  const open = { sessionId: 'worker-session', cwd: '/fixture', instructions: 'member' };
  const unbound = registry.resolve(ref, { catId: 'unbound-member' });
  await assert.rejects(unbound.openSession(open, lifetime.signal), /未绑定/);
  catRegistry.register(role, { id: role, carrier: 'cli', agentProvider: 'plugin:local.portable-worker/chat' });
  const provider = registry.resolve(ref, { catId: role });
  for (const hostOptions of [
    { accountEnv: { FIXTURE: 'private' } },
    { executionAccount: { id: 'account' } },
    { toolExecutionPolicy: { mode: 'read_only' } },
    { codexAccountLaunch: {} },
  ])
    await assert.rejects(provider.openSession({ ...open, hostOptions }, lifetime.signal), /未获准/);
  assert.deepEqual(calls, []);
  assert.equal((await provider.openSession(open, lifetime.signal)).ok, true);
  const result = await provider.startTurn(
    open.sessionId,
    {
      invocation: { invocationId: 'turn' },
      prompt: { kind: 'frozen', text: 'hello' },
    },
    lifetime.signal,
  );
  assert.equal((await Array.fromAsync(result.events)).at(-1).outcome, 'completed');
  assert.deepEqual(
    calls.map(({ action }) => action),
    ['openSession', 'startTurn'],
  );
  assert.deepEqual(calls[1].params, { sessionId: 'worker-session', invocationId: 'turn', prompt: 'hello' });
});

test('a failed exit receipt still retires the native process', async () => {
  const activation = new AbortController();
  let terminations = 0;
  const open = projectAgentAdapterProcess(
    async () => ({
      stdout: [],
      stderr: [],
      exit: [],
      async write() {},
      async endInput() {},
      async terminate() {
        terminations++;
      },
    }),
    new AbortController().signal,
    activation.signal,
  );
  const { value: process } = await open({ hostSessionId: 'session', args: [] }, new AbortController().signal);
  await assert.rejects(Array.fromAsync(process.exit), /without an exit status/);
  await process.terminate();
  assert.equal(terminations, 1);
  await assert.rejects(process.write(new Uint8Array()), { name: 'InvalidStateError' });
});

test('an opening action cancelled before launch returns no live process', async () => {
  const operation = new AbortController();
  const activation = new AbortController();
  let pidStopped = false;
  const open = projectAgentAdapterProcess(
    async () => {
      operation.abort();
      const exited = Promise.withResolvers();
      return {
        stdout: [],
        stderr: [],
        exit: [exited.promise],
        async terminate() {
          pidStopped = true;
          exited.resolve({ code: 1, signal: null });
        },
      };
    },
    operation.signal,
    activation.signal,
  );
  await assert.rejects(open({ hostSessionId: 'session', args: [] }, new AbortController().signal), {
    name: 'AbortError',
  });
  assert.equal(pidStopped, true);
});

test('activation can retry cleanup if a cancelled launch failed to retire its child', async () => {
  const operation = new AbortController();
  const activation = new AbortController();
  const exited = Promise.withResolvers();
  let terminations = 0;
  const open = projectAgentAdapterProcess(
    async () => {
      operation.abort();
      return {
        stdout: [],
        stderr: [],
        exit: [exited.promise],
        async terminate() {
          if (++terminations === 1) throw new Error('child retirement failed');
          exited.resolve({ code: 1, signal: null });
        },
      };
    },
    operation.signal,
    activation.signal,
  );
  await assert.rejects(open({ hostSessionId: 'session', args: [] }, new AbortController().signal), /retirement failed/);
  activation.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(terminations, 2);
});
