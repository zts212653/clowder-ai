import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentAdapterDeclaration, agentAdapterDescription } from '@clowder-ai/agent-contract';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { createAgentAdapterV2Access } from '../../dist/domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import { collect, FakeSessionProvider, Inbox, options, turn } from './fake-session-provider.js';

function fixture(lifetime) {
  const registry = new SessionImplementationRegistry();
  const ref = { builtin: 'fixture' };
  const provider = new FakeSessionProvider();
  provider.sessionLifetime = lifetime;
  registry.register(ref, () => provider);
  const service = new RegisteredSessionAgentService({ catId: 'codex', ref, registry });
  return { provider, service };
}

function complete(provider, sessionId, invocationId) {
  provider.events = [turn('done', { sessionId, turn: { invocationId }, outcome: 'completed' })];
}

test('turn-owned provider reopens and releases each handle and carries the exact native ID', async () => {
  const { provider, service } = fixture('turn');
  complete(provider, 'first-turn', 'first-turn');
  const first = service
    .invoke('hello', options({ hostSessionId: 'logical-session', invocationId: 'first-turn' }))
    [Symbol.asyncIterator]();
  const terminal = await first.next();
  assert.equal(provider.calls.open[0].input.sessionId, 'first-turn');
  assert.equal(provider.calls.open[0].input.resume, undefined);
  assert.deepEqual(provider.calls.release, []);
  assert.equal(terminal.value.type, 'done');
  assert.equal(terminal.value.errorCode, undefined);
  await first.return();
  assert.deepEqual(
    provider.calls.release.map(({ id }) => id),
    ['first-turn'],
  );

  complete(provider, 'second-turn', 'second-turn');
  const continued = await collect(
    service.invoke(
      'continue',
      options({ hostSessionId: 'logical-session', invocationId: 'second-turn', sessionId: 'native' }),
    ),
  );
  assert.deepEqual(provider.calls.open[1].input.resume, { nativeSessionId: 'native', onUnavailable: 'fail' });
  assert.deepEqual(
    provider.calls.start.map(({ id }) => id),
    ['first-turn', 'second-turn'],
  );
  assert.deepEqual(
    provider.calls.release.map(({ id }) => id),
    ['first-turn', 'second-turn'],
  );
  assert.equal(continued.at(-1).metadata.sessionId, 'native');
  assert.equal(continued.at(-1).errorCode, undefined);
});

test('turn-owned provider releases a mismatched resume without starting a turn', async () => {
  const { provider, service } = fixture('turn');
  const events = await collect(
    service.invoke('do not open a new session', options({ hostSessionId: 'logical-session', sessionId: 'old-native' })),
  );
  assert.equal(events.at(-1).errorCode, 'resume_unavailable');
  assert.deepEqual(provider.calls.start, []);
  assert.deepEqual(
    provider.calls.release.map(({ id }) => id),
    ['inv'],
  );
});

for (const reason of ['member_removed', 'member_binding_changed']) {
  test(`turn-owned provider aborts and releases exactly once on ${reason}`, async () => {
    const { provider, service } = fixture('turn');
    provider.inbox = new Inbox();
    provider.inbox.push(turn('output', { sessionId: 'inv', turn: { invocationId: 'inv' }, text: 'working' }));
    const active = service.invoke('work', options({ hostSessionId: 'logical-session' }))[Symbol.asyncIterator]();
    assert.equal((await active.next()).value.content, 'working');
    const signal = provider.calls.start[0].signal;
    const releaseStarted = Promise.withResolvers();
    const releaseFinished = Promise.withResolvers();
    const release = provider.release.bind(provider);
    provider.release = async (id, why) => {
      assert.equal(signal.aborted, true);
      const result = await release(id, why);
      releaseStarted.resolve();
      await releaseFinished.promise;
      return result;
    };

    let releaseSettled = false;
    const retired = service.releaseAll(reason).then(() => {
      releaseSettled = true;
    });
    assert.equal(signal.aborted, true);
    await releaseStarted.promise;
    const returned = active.return();
    assert.equal(releaseSettled, false);
    releaseFinished.resolve();
    await Promise.all([retired, returned]);
    assert.deepEqual(provider.calls.release, [{ id: 'inv', reason }]);
    assert.deepEqual(
      provider.calls.cancel.map(({ id }) => id),
      ['inv'],
    );
  });
}

test('providers without the turn lifetime reuse their existing Host session until released', async () => {
  const { provider, service } = fixture();
  for (const invocationId of ['first-turn', 'second-turn']) {
    complete(provider, 'logical-session', invocationId);
    const events = await collect(
      service.invoke('message', options({ hostSessionId: 'logical-session', invocationId })),
    );
    assert.equal(events.at(-1).errorCode, undefined);
  }
  assert.deepEqual(
    provider.calls.open.map(({ input }) => input.sessionId),
    ['logical-session'],
  );
  assert.deepEqual(provider.calls.release, []);
  await service.releaseAll('done');
  assert.deepEqual(provider.calls.release, [{ id: 'logical-session', reason: 'done' }]);
});

test('V2 registration takes turn lifetime only from the Host-approved transport', () => {
  const ref = { pluginId: 'local.adapter-fixture', contributionId: 'adapter' };
  const declaration = {
    protocolVersion: 2,
    id: ref.contributionId,
    operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
  };
  assert.equal(agentAdapterDeclaration.safeParse(declaration).success, true);
  assert.equal(agentAdapterDeclaration.safeParse({ ...declaration, sessionLifetime: 'turn' }).success, false);
  assert.equal(agentAdapterDescription.safeParse({ title: 'Fixture', sessionLifetime: 'turn' }).success, false);

  const lifetime = new AbortController().signal;
  const runtime = {
    agentAdapterV2: () => declaration,
    operationActivationSignal: () => lifetime,
    invoke: () => assert.fail('Registering a transport must not invoke the Worker'),
  };
  const admission = {
    instance: { pluginId: ref.pluginId, pluginInstanceId: 'local-fixture', packageDigest: 'fixture-digest' },
    packageRecord: { pluginId: ref.pluginId, packageDigest: 'fixture-digest' },
  };
  for (const sessionLifetime of [undefined, 'turn']) {
    const registry = new SessionImplementationRegistry();
    const access = createAgentAdapterV2Access({}, runtime, (_admission, _declaration, invokeModule) =>
      sessionLifetime ? Object.assign(invokeModule, { sessionLifetime }) : invokeModule,
    );
    access.registerSession(admission, registry);
    const provider = registry.resolve(ref, { catId: 'codex' });
    assert.ok(provider);
    assert.equal(provider.sessionLifetime, sessionLifetime);
  }
});
