import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureMemberExecutionPreferences } from '../dist/domains/cats/services/agents/providers/member-execution-preferences.js';
import { AgentSessionBridgeService } from '../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { createAgentAdapterSessionProvider } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-session-provider.js';

test('a pinned V2 provider requires the Host to keep the saved native ID if the adapter cannot reopen it', async () => {
  const attempted = [];
  const activation = new AbortController();
  const provider = createAgentAdapterV2SessionProvider(
    async (action, params) => {
      if (action === 'describe') return { title: 'V2 fixture' };
      if (action === 'openSession') {
        attempted.push(params.resume);
        return { ok: false, code: 'resume_unavailable', reason: 'Original native session missing' };
      }
      assert.fail(`Unexpected operation: ${action}`);
    },
    activation.signal,
    false,
    'fixture',
  );
  const registry = new SessionImplementationRegistry();
  const ref = { pluginId: 'local.example-v2', contributionId: 'session' };
  registry.register(ref, () => provider);
  const service = new RegisteredSessionAgentService({ catId: 'fixture', ref, registry }).forInvocation();
  assert.equal(service.requiresExactSavedResume?.({}), true);

  const messages = await Array.fromAsync(
    service.invoke('resume', { invocationId: 'resume-turn', hostSessionId: 'saved-host', sessionId: 'saved-native' }),
  );
  assert.deepEqual(attempted, [{ nativeSessionId: 'saved-native', onUnavailable: 'fail' }]);
  assert.ok(messages.some((event) => event.type === 'error' && event.errorCode === 'resume_unavailable'));
});

test('live V2 options resolve the frozen thread override against each turn model and role default', async () => {
  const opened = [];
  const turns = [];
  const provider = createAgentAdapterSessionProvider(async (action, params) => {
    if (action === 'describe')
      return { title: 'Fixture', applies: { prompt: 'live', tools: 'restart', model: 'live', options: 'live' } };
    if (action === 'openSession') {
      opened.push(params);
      return { ok: true, binding: { state: 'bound', nativeSessionId: 'exact-native' } };
    }
    if (action === 'startTurn') {
      turns.push(params);
      return (async function* () {
        yield { type: 'done', outcome: 'completed' };
      })();
    }
    assert.fail(`Unexpected operation: ${action}`);
  }, new AbortController().signal);
  const bridge = new AgentSessionBridgeService({
    catId: 'fixture',
    provider,
    passHostOptions: true,
    resolveHostSession: () => ({ sessionId: 'exact-host' }),
  });
  const cases = [
    ['gpt-5.2', 'managed_account', 'low', 'low'],
    ['gpt-5.2', 'managed_account', 'ultra', 'xhigh'],
    ['gpt-5.6', 'managed_account', 'ultra', 'ultra'],
    ['gpt-5.6', 'managed_account', undefined, 'xhigh'],
    ['gpt-5.6', 'native_tool', undefined, ''],
  ];
  for (const [index, [model, configurationSource, reasoningEffortOverride]] of cases.entries()) {
    const executionPreferences = captureMemberExecutionPreferences(
      'fixture',
      { clientId: 'openai', configurationSource },
      model,
    );
    const messages = await Array.fromAsync(
      bridge.invoke('hello', {
        invocationId: `turn-${index}`,
        executionPreferences,
        ...(reasoningEffortOverride ? { reasoningEffortOverride } : {}),
      }),
    );
    assert.equal(messages.at(-1)?.metadata.sessionId, 'exact-native');
    assert.equal(messages.at(-1)?.errorCode, undefined);
  }
  assert.equal(opened.length, 1);
  assert.equal(opened[0].effort, 'low');
  assert.deepEqual(
    turns,
    cases.map(([model, , , effort], index) => ({
      sessionId: 'exact-host',
      invocationId: `turn-${index}`,
      prompt: 'hello',
      model,
      effort,
    })),
  );
});

function restartFixture({ beforeOpen, beforeTurnDone, release } = {}) {
  const calls = [];
  const ref = { pluginId: 'local.fixture-adapter', contributionId: 'fixture' };
  const registry = new SessionImplementationRegistry();
  const provider = createAgentAdapterSessionProvider(async (action, params) => {
    calls.push({ action, params });
    if (action === 'describe')
      return { title: 'Fixture', applies: { prompt: 'live', tools: 'restart', model: 'live', options: 'restart' } };
    if (action === 'openSession') {
      await beforeOpen?.();
      return { ok: true, binding: { state: 'bound', nativeSessionId: 'exact-native' } };
    }
    if (action === 'release') return release?.() ?? { ok: true };
    if (action === 'startTurn')
      return (async function* () {
        await beforeTurnDone?.(params.invocationId);
        yield { type: 'done', outcome: 'completed' };
      })();
    assert.fail(`Unexpected operation: ${action}`);
  }, new AbortController().signal);
  registry.register(ref, () => provider);
  const service = new RegisteredSessionAgentService({ catId: 'fixture', ref, registry });
  const executionPreferences = captureMemberExecutionPreferences(
    'fixture',
    { clientId: 'openai', configurationSource: 'managed_account', cli: { effort: 'high' } },
    'gpt-5.2',
  );
  return {
    calls,
    send: (invocationId, reasoningEffortOverride, effort = executionPreferences.effort) =>
      Array.fromAsync(
        service.invoke('hello', {
          hostSessionId: 'exact-host',
          invocationId,
          executionPreferences: { ...executionPreferences, effort },
          reasoningEffortOverride,
        }),
      ),
  };
}

test('restart options open the same native session with the effective thread effort', async () => {
  const { calls, send } = restartFixture();
  assert.equal((await send('first', 'high')).at(-1).metadata.sessionId, 'exact-native');
  const changed = (await send('changed', 'low')).at(-1);
  assert.equal(changed.errorCode, undefined);
  assert.equal(changed.metadata.sessionId, 'exact-native');
  const opened = calls.filter(({ action }) => action === 'openSession').map(({ params }) => params);
  assert.deepEqual(
    opened.map(({ effort }) => effort),
    ['high', 'low'],
  );
  assert.deepEqual(opened[1].resume, { nativeSessionId: 'exact-native', onUnavailable: 'fail' });
});

test('a refused release leaves the original configuration usable', async () => {
  const { calls, send } = restartFixture({ release: () => ({ ok: false, code: 'failed', reason: 'fixture refusal' }) });
  assert.equal((await send('first')).at(-1).errorCode, undefined);
  assert.equal((await send('refused', undefined, 'low')).at(-1).errorCode, 'session_release_failed');
  const restored = (await send('restored')).at(-1);
  assert.equal(restored.errorCode, undefined);
  assert.equal(restored.metadata.sessionId, 'exact-native');
  assert.equal(calls.filter(({ action }) => action === 'openSession').length, 1);
  assert.equal(calls.filter(({ action }) => action === 'startTurn').length, 2);
});

test('a later preference change cannot replace the session while its first turn is opening', async () => {
  const entered = Promise.withResolvers();
  const allowed = Promise.withResolvers();
  const { calls, send } = restartFixture({
    beforeOpen: () => {
      entered.resolve();
      return allowed.promise;
    },
  });
  const first = send('first');
  await entered.promise;
  const second = send('second', undefined, 'low');
  await new Promise((resolve) => setImmediate(resolve));
  allowed.resolve();
  const [firstMessages, secondMessages] = await Promise.all([first, second]);
  assert.equal(firstMessages.at(-1).errorCode, undefined);
  assert.equal(firstMessages.at(-1).metadata.sessionId, 'exact-native');
  assert.equal(secondMessages.at(-1).errorCode, 'session_busy');
  assert.deepEqual(
    calls.filter(({ action }) => action === 'startTurn').map(({ params }) => params.invocationId),
    ['first'],
  );
  assert.equal(
    calls.some(({ action }) => action === 'release'),
    false,
  );
});

test('a busy preference change leaves the reused native binding intact', async () => {
  const finishReusedTurn = Promise.withResolvers();
  const { calls, send } = restartFixture({
    beforeTurnDone: (invocationId) => (invocationId === 'reused' ? finishReusedTurn.promise : undefined),
  });
  assert.equal((await send('warm')).at(-1).metadata.sessionId, 'exact-native');

  const reused = send('reused');
  const overlapping = await send('overlapping', 'low');
  finishReusedTurn.resolve();

  const completed = (await reused).at(-1);
  assert.equal(completed.errorCode, undefined);
  assert.equal(completed.metadata.sessionId, 'exact-native');
  assert.equal(overlapping.at(-1).errorCode, 'session_busy');
  assert.deepEqual(
    calls.filter(({ action }) => action !== 'describe').map(({ action }) => action),
    ['openSession', 'startTurn', 'startTurn'],
  );

  const changed = (await send('after', 'low')).at(-1);
  assert.equal(changed.errorCode, undefined);
  assert.equal(changed.metadata.sessionId, 'exact-native');
  const opened = calls.filter(({ action }) => action === 'openSession').map(({ params }) => params);
  assert.equal(opened[1].effort, 'low');
  assert.deepEqual(opened[1].resume, { nativeSessionId: 'exact-native', onUnavailable: 'fail' });
});
