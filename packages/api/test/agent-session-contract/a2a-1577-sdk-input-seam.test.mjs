import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { resolveRuntimeMemberSessionRef } from '../../dist/domains/plugin/declared/agent-adapter-official-clients.js';
import { bindWindowsProviderHostScope } from '../../dist/utils/windows-provider-host.js';
import { setupBundledOfficialAgentRuntime } from '../helpers/bundled-official-agent-runtime.js';

const ref = { pluginId: 'official.agent-claude-code', contributionId: 'claude-code' };
const legacyClaudeSdkRef = 'plugin:official.agent-claude-code/claude-sdk';
const invocationId = 'append-sdk-invocation';
const catId = 'append-sdk-fixture';
const fixture = String.raw`
const { createInterface } = require('node:readline');
const nativeId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';
const mode = process.argv[1];
const send = (event) => process.stdout.write(JSON.stringify({ ...event, session_id: nativeId }) + '\n');
let first;
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id,
      response: { commands: [], models: [], account: {}, output_style: 'default' } } });
  } else if (frame.type === 'user' && !first) {
    first = frame.uuid;
    send({ type: 'system', subtype: 'init', model: 'fixture', tools: [] });
    send({ type: 'system', subtype: 'session_state_changed', state: 'running' });
    send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'tool finished' }] } });
    send({ type: 'assistant', ...(mode === 'success' ? { user_message_uuid: first } : {}), message: { role: 'assistant', id: 'ready', content: [{ type: 'text', text: 'ready for Append' }] } });
  } else if (frame.type === 'user') {
    if (mode === 'stop-after-read') {
      send({ type: 'assistant', user_message_uuid: frame.uuid,
        message: { role: 'assistant', id: 'append-read', content: [] } });
      return;
    }
    if (mode === 'provider-failure') {
      const detail = 'raw provider diagnostic SYNTHETIC_SECRET';
      process.stderr.write('SYNTHETIC_STDERR_SECRET\n');
      send({ type: 'assistant', error: 'invalid_request', is_api_error_message: true, user_message_uuids: [frame.uuid],
        message: { model: '<synthetic>', content: [{ type: 'text', text: detail }] } });
      send({ type: 'result', subtype: 'success', is_error: true, terminal_reason: 'api_error',
        result: detail, user_message_uuids: [first, frame.uuid], queued_turn_count: 0 });
      send({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
      return;
    }
    for (const uuid of [first, frame.uuid]) send({ type: 'result', subtype: 'success', result: 'ok',
      is_error: false, terminal_reason: 'completed', user_message_uuids: [uuid], queued_turn_count: 0 });
    send({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
  }
});`;

test('the legacy Claude SDK official alias resolves to the canonical SDK-capable contribution', () => {
  assert.deepEqual(
    resolveRuntimeMemberSessionRef({ clientId: 'anthropic', carrier: 'sdk', agentProvider: legacyClaudeSdkRef }),
    ref,
  );
});

for (const [mode, name] of [
  [
    'success',
    'official Claude SDK keeps Append acceptance separate from native input-read without freshness injection',
  ],
  ['stop', 'official Claude SDK Stop closes the active query with an accepted but unread Append'],
  ['stop-after-read', 'official Claude SDK Stop settles while read presentation is still pending'],
  [
    'provider-failure',
    'official Claude SDK reports a duplicated upstream failure once without replay or raw diagnostics',
  ],
]) {
  test(name, { timeout: 90000 }, async (t) => {
    const stopAfterAppend = mode === 'stop';
    const stopAfterRead = mode === 'stop-after-read';
    const stopping = stopAfterAppend || stopAfterRead;
    const appendRead = Promise.withResolvers();
    const presentation = Promise.withResolvers();
    const stop = new AbortController();
    const allowAppendWrite = Promise.withResolvers();
    const inputText = [];
    const lifecycle = [];
    const freshnessCalls = [];
    let processClosed;
    let child;
    let dispatcher;
    let appendReads = 0;
    let prepareCalls = 0;
    let preparedHostSessionId;
    const describeParams = [];
    const previousRoles = catRegistry.getAllConfigs();
    catRegistry.register(catId, {
      id: catId,
      clientId: 'anthropic',
      carrier: 'sdk',
      configurationSource: 'managed_account',
      agentProvider: legacyClaudeSdkRef,
    });
    t.after(async () => {
      presentation.resolve();
      allowAppendWrite.resolve();
      child?.kill();
      await processClosed;
      catRegistry.reset();
      for (const [id, config] of Object.entries(previousRoles)) catRegistry.register(id, config);
    });

    const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId], {
      resolveAgentAdapterV2Transport: (_admission, declaration, invokeModule) =>
        declaration.id === ref.contributionId
          ? Object.assign(
              async (action, params, signal) => {
                if (action === 'release' && declaration.id === ref.contributionId) lifecycle.push('worker-release');
                if (action === 'describe') {
                  describeParams.push(params);
                  return invokeModule(action, params, signal);
                }
                if (action === 'openSession') {
                  return invokeModule(action, params, signal, {
                    async prepare({ hostSessionId }) {
                      prepareCalls += 1;
                      preparedHostSessionId = hostSessionId;
                      assert.equal(hostSessionId, invocationId);
                      const member = catRegistry.tryGet(catId)?.config;
                      assert.ok(member, 'registered fixture member must exist');
                      assert.equal(member.clientId, 'anthropic');
                      assert.equal(member.carrier, 'sdk');
                      assert.deepEqual(resolveRuntimeMemberSessionRef(member), ref);
                      return { carrier: member.carrier };
                    },
                  });
                }
                if (action !== 'startTurn') return invokeModule(action, params, signal);
                return invokeModule(action, params, signal, {
                  async openProcess({ hostSessionId }) {
                    assert.equal(hostSessionId, invocationId);
                    assert.equal(child, undefined, 'Append stays in the existing SDK process');
                    child = spawn(process.execPath, ['-e', fixture, mode], {
                      env: {},
                      stdio: 'pipe',
                      windowsHide: true,
                    });
                    processClosed = new Promise((resolve, reject) => {
                      child.once('error', reject);
                      child.once('close', (code, signal) => resolve({ code, signal }));
                    });
                    const writeLine = async (line) => {
                      const event = JSON.parse(line);
                      if (event.type === 'user') {
                        inputText.push(event.message.content[0].text);
                        if (inputText.length > 1) await allowAppendWrite.promise;
                        if (stop.signal.aborted) return;
                      }
                      await new Promise((resolve, reject) =>
                        child.stdin.write(`${line}\n`, (error) => (error ? reject(error) : resolve())),
                      );
                    };
                    let pending = '';
                    return {
                      stdout: child.stdout,
                      stderr: child.stderr,
                      async write(chunk) {
                        const lines = (pending + Buffer.from(chunk).toString('utf8')).split('\n');
                        pending = lines.pop();
                        for (const line of lines) await writeLine(line);
                      },
                      async endInput() {
                        child.stdin.end();
                      },
                      exit: Readable.from(
                        (async function* () {
                          const exit = await processClosed;
                          lifecycle.push('native-exit');
                          yield exit;
                        })(),
                      ),
                      async terminate() {
                        child.kill();
                        allowAppendWrite.resolve();
                      },
                    };
                  },
                });
              },
              {
                sessionLifetime: 'turn',
                windowsProviderHosts: true,
                negotiatesInitialReadReceipt: true,
                usesSessionInstructions: true,
              },
            )
          : undefined,
    });
    assert.equal(registry.has(ref), true);
    const service = new RegisteredSessionAgentService({
      catId,
      ref,
      registry,
      resolveInstructions: async () => 'fixture identity',
    });
    const invokeOptions = {
      invocationId,
      signal: stop.signal,
      hostSessionId: 'append-sdk-host-session',
      workingDirectory: projectRoot,
      executionAccountProjectRoot: projectRoot,
      executionAccount: {
        accountRef: 'fixture',
        displayName: 'Fixture',
        authType: 'api_key',
        accountRevision: 'fixture',
      },
      executionPreferences: { clientId: 'anthropic', model: 'claude-opus-4-6' },
      activeRunDispatch: {
        invocationId,
        register(registration) {
          dispatcher = registration;
          return () => lifecycle.push('dispatch-release');
        },
      },
      activeInvocationFreshness: {
        async prepare() {
          freshnessCalls.push('prepare');
          return null;
        },
        async commitDelivered() {
          freshnessCalls.push('delivered');
        },
        async markMissed() {
          freshnessCalls.push('missed');
        },
        async markTurnCompleted() {
          freshnessCalls.push('completed');
        },
      },
    };
    const stream = bindWindowsProviderHostScope(
      () => service.invoke('primary', invokeOptions)[Symbol.asyncIterator](),
      {
        execution: {
          catId,
          invocationId,
          executionId: 'fixture-execution',
          userId: 'fixture-user',
          threadId: 'fixture-thread',
        },
        async take() {
          assert.fail('only the synthetic process may receive the SDK launch');
        },
        async close() {
          return true;
        },
        clearEvidence() {},
      },
    );

    const messages = [];
    for (;;) {
      const next = await stream.next();
      assert.equal(next.done, false, JSON.stringify(messages));
      messages.push(next.value);
      assert.notEqual(next.value.type, 'error', JSON.stringify(next.value));
      if (next.value.type === 'text' && next.value.content === 'ready for Append') break;
      assert.notEqual(next.value.type, 'done', JSON.stringify(next.value));
    }
    assert.deepEqual(dispatcher?.capabilities, { append: true, steer: true, inputReadReceipt: true });
    assert.deepEqual(describeParams, [{ carrier: 'sdk' }]);
    assert.equal(prepareCalls, 1);
    assert.equal(preparedHostSessionId, invocationId);
    assert.ok(
      dispatcher.initialInputRead instanceof Promise,
      'the verified carrier supports exact primary input receipts',
    );
    let initialReadAt;
    void dispatcher.initialInputRead.then((readAt) => {
      initialReadAt = readAt;
    });
    await Promise.resolve();
    if (mode === 'success')
      assert.ok(Number.isFinite(initialReadAt), 'the exact native assistant confirms primary input before completion');
    else assert.equal(initialReadAt, undefined, 'SDK init and output without the matching UUID do not prove read');
    const input = {
      text: 'ordinary Append',
      onInputRead: async () => {
        appendReads += 1;
        appendRead.resolve();
        if (stopAfterRead) await presentation.promise;
      },
    };
    const options = { expectedInvocationId: invocationId, force: false };
    const receipt = await dispatcher.dispatch(input, options);
    assert.equal(receipt.accepted, true);
    assert.equal('consumption' in receipt, false);
    assert.equal(appendReads, 0, 'acceptance precedes native input-read');
    if (stopAfterAppend) stop.abort('user_stop');
    else allowAppendWrite.resolve();

    const remaining = Array.fromAsync({ [Symbol.asyncIterator]: () => stream });
    if (stopAfterRead) {
      await appendRead.promise;
      stop.abort('user_stop');
    }
    messages.push(...(await remaining));
    assert.equal(appendReads, mode === 'success' || stopAfterRead ? 1 : 0);
    if (mode !== 'success')
      assert.equal(initialReadAt, undefined, 'abort or API error with a matching UUID does not prove read');
    assert.equal(inputText[0], 'primary');
    if (!stopAfterAppend) assert.deepEqual(inputText, ['primary', 'ordinary Append']);
    assert.deepEqual(freshnessCalls, []);
    const exit = await processClosed;
    if (stopping) assert.ok(exit.code !== null || exit.signal !== null);
    else assert.deepEqual(exit, { code: 0, signal: null });
    assert.deepEqual(
      lifecycle,
      stopping
        ? ['dispatch-release', 'native-exit', 'worker-release']
        : ['native-exit', 'dispatch-release', 'worker-release'],
    );
    assert.equal((await dispatcher.dispatch(input, options)).reason, 'active_run_closed');
    assert.equal(messages.filter(({ type }) => type === 'done').length, 1);
    const errors = messages.filter(({ type }) => type === 'error');
    if (mode === 'provider-failure') {
      assert.equal(messages.at(-1)?.providerOutcome, 'failed');
      assert.doesNotMatch(JSON.stringify(messages), /SYNTHETIC_(?:STDERR_)?SECRET/);
      assert.equal(errors.length, 1);
      assert.equal(errors[0].errorCode, 'claude_sdk_api_error');
      assert.equal(errors[0].errorDisposition, 'terminal');
      assert.equal(errors[0].error, 'Claude API request failed.');
      assert.equal(messages.at(-1)?.errorCode, errors[0].errorCode);
    } else {
      assert.equal(errors.length, 0);
      assert.equal(messages.at(-1)?.providerOutcome, stopping ? 'cancelled' : 'completed');
    }
  });
}
