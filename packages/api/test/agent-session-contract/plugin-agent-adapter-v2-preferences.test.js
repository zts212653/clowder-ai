import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureMemberExecutionPreferences } from '../../dist/domains/cats/services/agents/invocation/native-session/member-execution-preferences.js';
import { AgentSessionBridgeService } from '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { createAgentAdapterSessionProvider } from '../../dist/domains/plugin/declared/agent-adapter-session-provider.js';

test('a pinned V2 provider requires the Host to keep the saved native ID if the adapter cannot reopen it', async () => {
  const attempted = [];
  const activation = new AbortController();
  const provider = createAgentAdapterSessionProvider(
    {
      invoke: async (action, params) => {
        if (action === 'describe') return { title: 'V2 fixture' };
        if (action === 'openSession') {
          attempted.push(params.resume);
          return { ok: false, code: 'resume_unavailable', reason: 'Original native session missing' };
        }
        assert.fail(`Unexpected operation: ${action}`);
      },
      catId: 'fixture',
    },
    activation.signal,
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

test('a declared stale identity returns to Host history without letting the Worker replace the session', async () => {
  const attempted = [];
  const signal = new AbortController().signal;
  const provider = createAgentAdapterSessionProvider(
    {
      catId: 'fixture',
      async invoke(action, params) {
        if (action === 'describe') return { title: 'V2 fixture' };
        assert.equal(action, 'openSession');
        attempted.push(params.resume.onUnavailable);
        return { ok: false, code: 'resume_unavailable', reason: 'Saved identity changed', identityStatus: 'stale' };
      },
    },
    signal,
    { restoreHistoryOnIdentityChange: true },
  );
  assert.equal(provider.requiresExactSavedResume({}), false);
  assert.equal(provider.requiresExactSavedResume({ registeredAcpLaunch: {} }), true);

  const resume = (onUnavailable) =>
    provider.openSession(
      {
        sessionId: 'saved-host',
        cwd: process.cwd(),
        instructions: 'Current role',
        resume: { nativeSessionId: 'saved-native', onUnavailable },
      },
      signal,
    );
  assert.equal((await resume('start_new')).code, 'resume_requires_history');
  assert.equal((await resume('fail')).code, 'resume_unavailable');
  assert.deepEqual(attempted, ['fail', 'fail']);
});

test('live V2 options resolve the frozen thread override against each turn model and role default', async () => {
  const opened = [];
  const turns = [];
  const provider = createAgentAdapterSessionProvider(
    {
      invoke: async (action, params) => {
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
      },
      catId: 'fixture',
    },
    new AbortController().signal,
  );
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

function restartFixture({
  beforeOpen,
  beforeTurnDone,
  release,
  revalidateInstructions = false,
  modelMode = 'live',
} = {}) {
  const calls = [];
  const ref = { pluginId: 'local.fixture-adapter', contributionId: 'fixture' };
  const registry = new SessionImplementationRegistry();
  const provider = createAgentAdapterSessionProvider(
    {
      invoke: async (action, params) => {
        calls.push({ action, params });
        if (action === 'describe')
          return {
            title: 'Fixture',
            applies: { prompt: 'live', tools: 'restart', model: modelMode, options: 'restart' },
          };
        if (action === 'openSession')
          return (await beforeOpen?.()) ?? { ok: true, binding: { state: 'bound', nativeSessionId: 'exact-native' } };
        if (action === 'release') return release?.() ?? { ok: true };
        if (action === 'startTurn')
          return (async function* () {
            const terminal = await beforeTurnDone?.(params.invocationId);
            yield terminal ?? { type: 'done', outcome: 'completed' };
          })();
        assert.fail(`Unexpected operation: ${action}`);
      },
      catId: 'fixture',
    },
    new AbortController().signal,
  );
  registry.register(ref, () => Object.assign(provider, { revalidateInstructions }));
  const service = new RegisteredSessionAgentService({ catId: 'fixture', ref, registry });
  const executionPreferences = captureMemberExecutionPreferences(
    'fixture',
    { clientId: 'openai', configurationSource: 'managed_account', cli: { effort: 'high' } },
    'gpt-5.2',
  );
  return {
    calls,
    stop: () => service.releaseAll('fixture-stop'),
    send: (invocationId, reasoningEffortOverride, effort = executionPreferences.effort, selection = {}) =>
      Array.fromAsync(
        service.invoke('hello', {
          hostSessionId: 'exact-host',
          invocationId,
          executionPreferences: {
            ...executionPreferences,
            effort,
            model: selection.model ?? executionPreferences.model,
          },
          ...(selection.nativeId ? { sessionId: selection.nativeId } : {}),
          ...(selection.signal ? { signal: selection.signal } : {}),
          ...(selection.instructions ? { systemPrompt: selection.instructions } : {}),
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
  const { calls, send } = restartFixture({
    release: () => ({ ok: false, code: 'unsupported', reason: 'fixture refusal' }),
  });
  assert.equal((await send('first')).at(-1).errorCode, undefined);
  assert.equal((await send('refused', undefined, 'low')).at(-1).errorCode, 'session_release_failed');
  const restored = (await send('restored')).at(-1);
  assert.equal(restored.errorCode, undefined);
  assert.equal(restored.metadata.sessionId, 'exact-native');
  assert.equal(calls.filter(({ action }) => action === 'openSession').length, 1);
  assert.equal(calls.filter(({ action }) => action === 'startTurn').length, 2);
});

test('a preference change rejected before native binding keeps the pending Worker reusable and stoppable', async () => {
  const { calls, send, stop } = restartFixture({
    beforeOpen: () => ({ ok: true, binding: { state: 'pending_first_input' } }),
    beforeTurnDone: () => ({ type: 'done', outcome: 'cancelled' }),
  });
  await send('first-pending');
  const refused = (await send('change-while-pending', undefined, 'low')).at(-1);
  assert.equal(refused.errorCode, 'resume_unavailable');
  assert.equal(
    calls.some(({ action }) => action === 'release'),
    false,
  );

  await send('keep-first-preferences');
  assert.equal(calls.filter(({ action }) => action === 'openSession').length, 1);
  assert.deepEqual(
    calls.filter(({ action }) => action === 'startTurn').map(({ params }) => params.invocationId),
    ['first-pending', 'keep-first-preferences'],
  );
  await stop();
  assert.deepEqual(
    calls.filter(({ action }) => action === 'release').map(({ params }) => params.reason),
    ['fixture-stop'],
  );
});

for (const [reason, change] of [
  ['instructions_changed', { instructions: 'new instructions' }],
  ['native_binding_changed', { nativeId: 'another-native' }],
]) {
  test('an unsupported release on ' + reason + ' keeps the old binding usable and stoppable', async () => {
    let canRelease = false;
    const { calls, send, stop } = restartFixture({
      revalidateInstructions: true,
      release: () => (canRelease ? { ok: true } : { ok: false, code: 'unsupported', reason: 'fixture refusal' }),
    });
    const old = { nativeId: 'exact-native', instructions: 'original instructions' };
    assert.equal((await send('first', undefined, undefined, old)).at(-1).metadata.sessionId, 'exact-native');
    const refused = await send('changed', undefined, undefined, { ...old, ...change });
    assert.equal(refused.at(-1).errorCode, 'session_release_failed');

    const restored = (await send('use-original', undefined, undefined, old)).at(-1);
    assert.equal(restored.metadata.sessionId, 'exact-native');
    assert.equal(restored.errorCode, undefined);
    assert.equal(calls.filter(({ action }) => action === 'openSession').length, 1);
    canRelease = true;
    await stop();
    assert.deepEqual(
      calls.filter(({ action }) => action === 'release').map(({ params }) => params.reason),
      [reason, 'fixture-stop'],
    );
  });
}

test('failed teardown without a retained binding opens the exact native ID before the next turn', async () => {
  let available = false;
  const { calls, send } = restartFixture({
    beforeOpen: () => {
      available = true;
    },
    beforeTurnDone: () => {
      if (!available) throw new Error('fixture session was removed during release');
    },
    release: () => {
      available = false;
      return { ok: false, code: 'failed', reason: 'fixture teardown could not be confirmed' };
    },
  });
  const saved = { nativeId: 'exact-native' };
  assert.equal((await send('first', undefined, undefined, saved)).at(-1).errorCode, undefined);
  const refused = await send('failed-release', 'low', 'low', saved);
  assert.equal(refused.at(-1).errorCode, 'session_release_failed');
  assert.ok(refused.some(({ error }) => error === 'fixture teardown could not be confirmed'));
  assert.equal(calls.filter(({ action }) => action === 'openSession').length, 1);

  const next = (await send('next', undefined, undefined, saved)).at(-1);
  assert.equal(next.errorCode, undefined);
  assert.equal(next.metadata.sessionId, 'exact-native');
  const opened = calls.filter(({ action }) => action === 'openSession').map(({ params }) => params);
  assert.equal(opened.length, 2);
  assert.deepEqual(opened[1].resume, { nativeSessionId: 'exact-native', onUnavailable: 'fail' });
  assert.deepEqual(
    calls.filter(({ action }) => action === 'startTurn').map(({ params }) => params.invocationId),
    ['first', 'next'],
  );
});

test('an unknown release outcome reopens the exact saved native session on retry', async () => {
  const { calls, send } = restartFixture({
    release: () => {
      throw new Error('fixture transport stopped responding');
    },
  });
  const saved = { nativeId: 'exact-native' };
  assert.equal((await send('first', undefined, undefined, saved)).at(-1).errorCode, undefined);
  assert.equal((await send('changed', undefined, 'low', saved)).at(-1).errorCode, 'session_contract_failed');

  const restored = (await send('restored', undefined, undefined, saved)).at(-1);
  assert.equal(restored.errorCode, undefined);
  assert.equal(restored.metadata.sessionId, 'exact-native');
  const opened = calls.filter(({ action }) => action === 'openSession').map(({ params }) => params);
  assert.equal(opened.length, 2);
  assert.deepEqual(opened[1].resume, { nativeSessionId: 'exact-native', onUnavailable: 'fail' });
});

test('an already cancelled preference change does not release the current session', async () => {
  const { calls, send } = restartFixture();
  const saved = { nativeId: 'exact-native' };
  assert.equal((await send('first', undefined, undefined, saved)).at(-1).errorCode, undefined);

  const stopped = { ...saved, signal: AbortSignal.abort() };
  assert.equal((await send('cancelled', 'low', 'low', stopped)).at(-1).errorCode, 'cancelled');
  assert.equal((await send('next', undefined, undefined, saved)).at(-1).metadata.sessionId, 'exact-native');
  assert.deepEqual(
    calls.filter(({ action }) => action !== 'describe').map(({ action }) => action),
    ['openSession', 'startTurn', 'startTurn'],
  );
});

test('an unavailable session after refused release reopens only for a new turn', async () => {
  let available = false;
  const { calls, send } = restartFixture({
    beforeOpen: () => {
      available = true;
    },
    beforeTurnDone: () =>
      available ? undefined : { type: 'done', outcome: 'failed', errorCode: 'session_unavailable' },
    release: () => ({ ok: false, code: 'unsupported', reason: 'fixture keeps session' }),
  });
  const saved = { nativeId: 'exact-native' };
  assert.equal((await send('first', undefined, undefined, saved)).at(-1).errorCode, undefined);
  assert.equal((await send('changed', 'low', 'low', saved)).at(-1).errorCode, 'session_release_failed');
  available = false;
  assert.equal((await send('unavailable', undefined, undefined, saved)).at(-1).errorCode, 'session_unavailable');
  assert.equal(calls.filter(({ action }) => action === 'openSession').length, 1);

  const next = (await send('next', undefined, undefined, saved)).at(-1);
  assert.equal(next.errorCode, undefined);
  assert.equal(next.metadata.sessionId, 'exact-native');
  const opened = calls.filter(({ action }) => action === 'openSession').map(({ params }) => params);
  assert.equal(opened.length, 2);
  assert.deepEqual(opened[1].resume, { nativeSessionId: 'exact-native', onUnavailable: 'fail' });
  assert.deepEqual(
    calls.filter(({ action }) => action === 'startTurn').map(({ params }) => params.invocationId),
    ['first', 'unavailable', 'next'],
  );
  assert.equal(calls.filter(({ action }) => action === 'release').length, 1);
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

test('same-preference callers share the initial open result', async () => {
  for (const rejected of [false, true]) {
    const entered = Promise.withResolvers();
    const allowed = Promise.withResolvers();
    const { calls, send } = restartFixture({
      beforeOpen: async () => {
        entered.resolve();
        await allowed.promise;
        if (rejected) return { ok: false, code: 'resume_unavailable', reason: 'fixture unavailable' };
      },
    });
    const first = send('first');
    await entered.promise;
    const second = send('second');
    await new Promise((resolve) => setImmediate(resolve));
    allowed.resolve();

    const [firstTurn, secondTurn] = await Promise.all([first, second]);
    assert.deepEqual(
      [firstTurn.at(-1).errorCode, secondTurn.at(-1).errorCode],
      rejected ? ['resume_unavailable', 'resume_unavailable'] : [undefined, 'session_busy'],
    );
    assert.equal(calls.filter(({ action }) => action === 'openSession').length, 1);
    assert.equal(calls.filter(({ action }) => action === 'startTurn').length, rejected ? 0 : 1);
    assert.equal(
      calls.some(({ action }) => action === 'release'),
      false,
    );
  }
});

test('a concurrent model change cannot release a reused exact native session', async () => {
  const finishReusedTurn = Promise.withResolvers();
  const { calls, send } = restartFixture({
    modelMode: 'restart',
    beforeTurnDone: (id) => (id === 'reused' ? finishReusedTurn.promise : undefined),
  });
  const saved = { nativeId: 'exact-native' };
  const changed = { ...saved, model: 'gpt-5.6' };
  assert.equal((await send('warm', undefined, undefined, saved)).at(-1).metadata.sessionId, 'exact-native');

  const reused = send('reused', undefined, undefined, saved);
  const overlapping = await send('overlapping', undefined, undefined, changed);
  finishReusedTurn.resolve();

  assert.equal((await reused).at(-1).metadata.sessionId, 'exact-native');
  assert.equal(overlapping.at(-1).errorCode, 'session_busy');
  assert.equal(
    calls.some(({ action }) => action === 'release'),
    false,
  );
  assert.equal(calls.filter(({ action }) => action === 'openSession').length, 1);

  const next = (await send('after', undefined, undefined, changed)).at(-1);
  assert.equal(next.errorCode, undefined);
  assert.equal(next.metadata.sessionId, 'exact-native');
  const opened = calls.filter(({ action }) => action === 'openSession').map(({ params }) => params);
  assert.equal(opened[1].model, 'gpt-5.6');
  assert.deepEqual(opened[1].resume, { nativeSessionId: 'exact-native', onUnavailable: 'fail' });
});
