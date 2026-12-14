import assert from 'node:assert/strict';
import test from 'node:test';
import { HostTurnLifecycleHooks } from '../../../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { DeclaredRuntimeContributions } from '../../../dist/domains/plugin/declared/declared-runtime-contributions.js';
import { LifecycleHookRegistry } from '../../../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';

test('catalog invocation diagnostics wait for the settled source and expose only exact bounded tool observations', async () => {
  const registry = new LifecycleHookRegistry();
  const runtime = new DeclaredRuntimeContributions({ lifecycleHooks: registry });
  const logger = [];
  const hook = new HostTurnLifecycleHooks(registry, () => false, { warn: (error) => logger.push(error) });
  const owner = { ownerUserId: 'other-owner', threadId: 'shared-thread' };
  const invocation = { invocationId: 'settled', catId: 'codex' };
  const contribution = { type: 'lifecycle-hook', id: 'observer', hook: 'invocation.observed', method: 'observe' };
  const admission = {
    instance: { pluginInstanceId: 'test' },
    packageRecord: {
      pluginId: 'observer.plugin',
      packageDigest: 'fixture',
      provenance: { kind: 'catalog' },
      manifest: { contributions: [contribution], invocationObservationRead: true },
    },
  };
  const calls = [];
  const actions = {
    exposes: async () => true,
    invokeLifecycleHook: async (id, method, data, signal, phase) => {
      assert.equal(signal.aborted, false);
      calls.push({ id, method, data, phase });
    },
  };
  const hosted = async () => {};
  await assert.rejects(
    runtime.activate(
      {
        ...admission,
        packageRecord: { ...admission.packageRecord, provenance: { kind: 'local' } },
      },
      hosted,
      actions,
    ),
    /admitted diagnostic declaration/,
  );
  await assert.rejects(
    runtime.activate(
      {
        ...admission,
        packageRecord: { ...admission.packageRecord, manifest: { contributions: [contribution] } },
      },
      hosted,
      actions,
    ),
    /admitted diagnostic declaration/,
  );
  await runtime.activate(admission, hosted, actions);

  const data = Promise.withResolvers();
  const readRecentByThread = async (threadId, limit) => {
    assert.equal(threadId, owner.threadId);
    assert.equal(limit, 200);
    return data.promise;
  };
  const base = {
    threadId: owner.threadId,
    ...invocation,
    sessionId: 'session',
    timestamp: 31,
    turnIndex: 1,
    status: 'success',
  };
  const finishing = hook.emitInvocationObservations(owner, [invocation], { readRecentByThread });
  await Promise.resolve();
  assert.deepEqual(calls, []);
  data.resolve([
    { ...base, invocationId: 'foreign', toolName: 'search_evidence', summary: { query: 'another invocation' } },
    { ...base, catId: 'opus', toolName: 'search_evidence', summary: { query: 'another member' } },
    { ...base, threadId: 'foreign-thread', toolName: 'search_evidence', summary: { query: 'another thread' } },
    {
      ...base,
      toolName: 'search_evidence',
      summary: {
        _toolUseId: 'source-use',
        _resultMerged: true,
        resultCount: 1,
        resultStatus: 'counted',
        query: 'matched',
        _f200Candidates: [{ anchor: 'F2216', rank: 0, sourcePath: 'docs/F2216.md', rawResult: 'fixture-private-text' }],
        rawResult: 'fixture-private-text',
      },
    },
    {
      ...base,
      timestamp: 32,
      toolName: 'command_execution',
      summary: { command: '/bin/zsh -lc "sed -n 1,5p docs/F2216.md"', secret: 'fixture-private-text' },
    },
    {
      ...base,
      timestamp: 33,
      toolName: 'Bash',
      summary: { command: 'rg fixture-private-text', input: 'fixture-private-text' },
    },
  ]);
  await finishing;
  assert.equal(calls.length, 1);
  const [delivery] = calls;
  assert.equal(delivery.phase, 'invocation.observed');
  assert.equal(delivery.data.ownerUserId, owner.ownerUserId);
  assert.equal(delivery.data.invocationId, invocation.invocationId);
  assert.deepEqual(
    delivery.data.events.map(({ toolName }) => toolName),
    ['search_evidence', 'command_execution', 'Bash'],
  );
  assert.equal(delivery.data.events[0].toolUseId, 'source-use');
  assert.equal(delivery.data.events[0].result.status, 'counted');
  assert.equal(delivery.data.events[0].result.merged, true);
  assert.deepEqual(delivery.data.events[1].readPaths, ['docs/F2216.md']);
  assert.equal(delivery.data.events[2].searchCommand, true);
  assert.equal(JSON.stringify(delivery).includes('fixture-private-text'), false);
  assert.deepEqual(logger, []);
  await runtime.deactivateAll();
  await hook.emitInvocationObservations(owner, [invocation], {
    readRecentByThread: async () => assert.fail('stopped plugin cannot request another read'),
  });
});
