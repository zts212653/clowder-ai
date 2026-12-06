import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcpProtocolError } from '../dist/domains/cats/services/agents/providers/acp/AcpClient.js';
import { describeDshResumeFailure } from '../dist/domains/cats/services/agents/providers/acp/dsh/dsh-resume-failure.js';
import { createAgentAdapterV1SessionProvider } from '../dist/domains/plugin/declared/agent-adapter/agent-adapter-v1-session-provider.js';
import { createAgentAdapterAcpRuntime } from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-acp-runtime.js';

test(
  'an acknowledged ACP session close allows a new process to resume while the old process exits',
  { timeout: 1000 },
  async (t) => {
    const closing = Promise.withResolvers();
    const activation = new AbortController();
    t.after(() => {
      closing.resolve();
      activation.abort();
    });

    const calls = [];
    const runtime = createAgentAdapterAcpRuntime(async () => {
      const first = calls.length === 0;
      calls.push(first ? 'launch first' : 'launch replacement');
      return {
        cwd: 'workspace',
        client: {
          agentCapabilities: { sessionCapabilities: { close: true } },
          isSafeForSingleFlightReuse: !first,
          async newSession() {
            return { sessionId: 'same-native-id' };
          },
          async resumeSession(sessionId) {
            calls.push('resume ' + sessionId);
            return { sessionId };
          },
          async closeSession(sessionId) {
            calls.push('close session ' + sessionId);
          },
          close() {
            calls.push(first ? 'begin closing first process' : 'close replacement');
            return first ? closing.promise : Promise.resolve();
          },
          async *promptStream(sessionId, prompt) {
            assert.equal(first, false);
            assert.equal(sessionId, 'same-native-id');
            assert.equal(prompt, 'next prompt');
            return 'end_turn';
          },
          hasPromptFinalResponse: () => true,
        },
      };
    }, activation.signal);
    const signal = new AbortController().signal;
    const hostSessionId = 'saved-member-session';
    const startup = { moduleUrl: 'file:///fixture.mjs', config: { body: 'identity', marker: 'marker' } };
    assert.deepEqual(await runtime.open({ hostSessionId, startup }, signal), {
      ok: true,
      nativeSessionId: 'same-native-id',
    });
    const stream = await runtime.prompt({ hostSessionId, prompt: 'next prompt' }, signal);
    assert.deepEqual(await Array.fromAsync(stream), [
      { kind: 'terminal', stopReason: 'end_turn', finalResponse: true },
    ]);
    assert.deepEqual(calls, [
      'launch first',
      'close session same-native-id',
      'begin closing first process',
      'launch replacement',
      'resume same-native-id',
    ]);
  },
);

test('an ACP adapter can report a resume failure that keeps the old binding instead of opening a new one', async () => {
  const signal = new AbortController().signal;
  const calls = [];
  const reason = 'dsh_resume_file_access: 无法打开原会话文件（EBUSY），已保留原历史。';
  const runtime = createAgentAdapterAcpRuntime(
    async () => ({
      cwd: 'workspace',
      client: {
        async resumeSession(id) {
          calls.push(`resume ${id}`);
          throw new AcpProtocolError(-32603, 'Internal error', { details: 'EBUSY: synthetic-private-path' });
        },
        async newSession() {
          calls.push('new');
          return { sessionId: 'different-id' };
        },
        async close() {
          calls.push('close');
        },
      },
    }),
    signal,
    (error) => (error.code === -32603 ? describeDshResumeFailure(error.data) : undefined),
  );
  const provider = createAgentAdapterV1SessionProvider(async (_, input) => {
    const result = await runtime.open(
      { hostSessionId: input.sessionId, resumeNativeSessionId: input.resume?.nativeSessionId },
      signal,
    );
    return result.ok
      ? { ok: true, binding: { state: 'bound', nativeSessionId: result.nativeSessionId } }
      : { ...result, reason: result.reason ?? 'Native resume unavailable' };
  }, signal);
  assert.deepEqual(
    await provider.openSession(
      {
        sessionId: 'host',
        cwd: 'workspace',
        instructions: 'identity',
        resume: { nativeSessionId: 'old-id', onUnavailable: 'start_new' },
      },
      signal,
    ),
    { ok: false, code: 'failed', reason },
  );
  assert.deepEqual(calls, ['resume old-id', 'close']);
});

for (const onUnavailable of ['fail', 'start_new']) {
  test(`ACP exact resume refusal and shutdown timeout with ${onUnavailable} policy`, async () => {
    const signal = new AbortController().signal;
    const calls = [];
    const shutdownError = new Error('ACP process did not exit after forced shutdown');
    const runtime = createAgentAdapterAcpRuntime(
      async () => ({
        cwd: 'workspace',
        client: {
          async resumeSession(id) {
            calls.push(`resume ${id}`);
            throw new AcpProtocolError(-32602, 'No such native session');
          },
          async newSession() {
            calls.push('new session');
            return { sessionId: 'different-id' };
          },
          async close() {
            calls.push('close');
            throw shutdownError;
          },
        },
      }),
      signal,
    );
    const provider = createAgentAdapterV1SessionProvider(async (_, input, signal, scope) => {
      const result = await runtime.open(
        {
          hostSessionId: input.sessionId,
          resumeNativeSessionId: input.resume?.nativeSessionId,
        },
        signal,
        scope.resumePolicy === 'fail',
      );
      return result.ok
        ? { ok: true, binding: { state: 'bound', nativeSessionId: result.nativeSessionId } }
        : { ...result, reason: result.reason ?? 'Native resume unavailable' };
    }, signal);

    const outcome = provider.openSession(
      {
        sessionId: 'host',
        cwd: 'workspace',
        instructions: 'identity',
        resume: { nativeSessionId: 'old-id', onUnavailable },
      },
      signal,
    );
    if (onUnavailable === 'fail') {
      assert.deepEqual(await outcome, { ok: false, code: 'resume_unavailable', reason: 'Native resume unavailable' });
    } else {
      await assert.rejects(outcome, (error) => error === shutdownError);
    }
    assert.deepEqual(calls, ['resume old-id', 'close']);
  });
}

test('a changed ACP tool selection reloads the same native ID and can retry an unavailable reload', async (t) => {
  const activation = new AbortController();
  t.after(() => activation.abort());
  const alpha = [{ name: 'alpha', command: 'mock-alpha', args: [], env: [] }];
  const beta = [{ name: 'beta', command: 'mock-beta', args: [], env: [] }];
  const hostSessionId = 'approved-host-session';
  const nativeSessionId = 'original-native-conversation';
  const calls = [];
  const retiring = Promise.withResolvers();
  const retired = Promise.withResolvers();
  t.after(() => retired.resolve());
  let selected = alpha;
  let nextReloadFails = false;
  const runtime = createAgentAdapterAcpRuntime(async ({ resumeNativeSessionId }) => {
    const mcpServers = selected;
    const surface = mcpServers.map((server) => server.name).join(',') || 'empty';
    return {
      cwd: 'workspace',
      mcpServers,
      async openSession() {
        calls.push([resumeNativeSessionId ? 'load' : 'new', resumeNativeSessionId, surface]);
        if (nextReloadFails) {
          nextReloadFails = false;
          throw new AcpProtocolError(-32602, 'History temporarily unavailable');
        }
        return { sessionId: nativeSessionId };
      },
      client: {
        isSafeForSingleFlightReuse: true,
        async close() {
          calls.push(['close', surface]);
          if (surface === 'alpha') {
            retiring.resolve();
            await retired.promise;
          }
        },
        async *promptStream(id) {
          assert.equal(id, nativeSessionId);
          calls.push(['prompt', surface]);
          yield { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: surface } };
          return 'end_turn';
        },
        hasPromptFinalResponse: () => true,
      },
    };
  }, activation.signal);
  const prompt = async (selection) => {
    selected = selection;
    return Array.fromAsync(
      await runtime.prompt({ hostSessionId, prompt: 'fixture message' }, activation.signal, {
        nativeSessionId,
        mcpServers: selection,
      }),
    );
  };

  await runtime.open({ hostSessionId }, activation.signal);
  await prompt(structuredClone(alpha));
  nextReloadFails = true;
  const failedRefresh = assert.rejects(prompt(beta), /Native ACP session is unavailable/);
  await retiring.promise;
  assert.deepEqual(calls.at(-1), ['close', 'alpha']);
  retired.resolve();
  await failedRefresh;
  await prompt(structuredClone(beta));
  await prompt([]);
  assert.deepEqual(calls, [
    ['new', undefined, 'alpha'],
    ['prompt', 'alpha'],
    ['close', 'alpha'],
    ['load', nativeSessionId, 'beta'],
    ['close', 'beta'],
    ['load', nativeSessionId, 'beta'],
    ['prompt', 'beta'],
    ['close', 'beta'],
    ['load', nativeSessionId, 'empty'],
    ['prompt', 'empty'],
  ]);
});
