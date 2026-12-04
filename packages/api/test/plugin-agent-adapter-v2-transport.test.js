import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { projectAgentAdapterProcess } from '../dist/domains/plugin/builtin-runtime/carriers/project-agent-adapter-process.js';
import { createAgentAdapterAccess } from '../dist/domains/plugin/declared/agent-adapter-access.js';

test('an enabled executable adapter cannot register itself as a Host session transport', () => {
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

  assert.equal(access.registerSession({ instance }, registry), undefined);
  assert.equal(registry.has(ref), false);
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
