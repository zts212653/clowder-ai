import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { BUNDLED_PACKAGE_ARCHIVES } from '../dist/domains/plugin/bundled-package-index.js';

const fixtureKey = Symbol.for('clowder.test.agy-gated-stdin');
const dataModule = (source) => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
const grantUrl = new URL(
  '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-agy-native-grant.js',
  import.meta.url,
);
grantUrl.search = 'gated-stdin-fixture';

async function useFixture(t, mode) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agy-host-stdin-boundary-')));
  const previousData = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = root;
  const prior = catRegistry.getAllConfigs();
  const catId = 'agy-gated-stdin';
  const model = 'fixture-AGY';
  const prompt = 'frozen prompt';
  const nativeId = 'native-fixture';
  catRegistry.register(catId, {
    id: catId,
    clientId: 'google',
    carrier: 'cli',
    cli: { command: 'agy' },
    agyProfile: { enabled: true, carrier: 'native', model },
  });
  const state = { mode, events: [], writes: [], nativeId };
  globalThis[fixtureKey] = state;
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL !== grantUrl.href) return nextResolve(specifier, context);
      const access = `const getState = () => globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(fixtureKey))})];`;
      if (specifier.endsWith('/agy-native-launch.js')) {
        return dataModule(`${access}
          export async function prepareAgyNativeLaunch({ workspace, prompt, model, catId }) {
            const state = getState();
            const agentName = 'cat-cafe-host-' + catId;
            state.cli = { workspace, prompt, model, agentName };
            return {
              agentName, effectiveModel: model, permissionMode: 'request-review',
              preparedRequest: { message: { body: prompt } },
              cliOptions: { cwd: workspace, stdinInput: JSON.stringify({ message: { content: [{ text: prompt }] } }) + '\\n' },
              binding: { l0Hash: 'a'.repeat(64) },
              async bindSession(id) { state.events.push('bound:' + id); },
            };
          }
        `);
      }
      if (specifier === './agent-adapter-native-process.js') {
        return dataModule(`${access}
          export function createAgentAdapterNativeProcess(approve) {
            return async function* (input) {
              const state = getState();
              const launch = await approve(input);
              state.events.push('spawn');
              const write = (payload) => { state.events.push('write'); state.writes.push(payload); };
              if (launch.stdinInput !== undefined) write(launch.stdinInput);
              launch.onStdinReady?.(write);
              if (state.mode === 'exit' || state.mode === 'eof') {
                yield { kind: 'exit', code: state.mode === 'exit' ? 1 : 0 };
                return;
              }
              if (state.mode === 'cancel') state.cancel();
              state.events.push('init');
              yield { kind: 'record', value: {
                event: 'init', conversation_id: state.nativeId,
                init: {
                  agent: state.cli.agentName, cwd: state.cli.workspace,
                  permission_mode: 'request-review', model: state.mode === 'wrong-init' ? 'foreign' : state.cli.model,
                },
              } };
              yield { kind: 'record', value: { event: 'result', result: { conversation_id: state.nativeId } } };
              yield { kind: 'exit', code: 0 };
            };
          }
        `);
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(async () => {
    hook.deregister();
    delete globalThis[fixtureKey];
    catRegistry.reset();
    Object.entries(prior).forEach(([id, config]) => {
      catRegistry.register(id, config);
    });
    if (previousData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previousData;
    await rm(root, { recursive: true, force: true });
  });
  const { grantAgentAdapterAgy } = await import(grantUrl.href);
  const pluginId = 'official.agent-agy';
  const activation = new AbortController();
  state.cancel = () => activation.abort(new Error('fixture cancellation'));
  const sessionId = 'gated-host';
  const hostSession = {
    sessionId,
    cwd: root,
    instructions: 'frozen identity',
    model,
    hostOptions: {
      executionAccountProjectRoot: root,
      executionPreferences: { clientId: 'google', carrier: 'cli', model, nativeAuthentication: true },
      async beforeProviderLaunch(request) {
        assert.equal(request.message.body, prompt);
        state.events.push('generation');
        if (mode === 'recorder-refused') throw new Error('fixture recorder refusal');
      },
    },
  };
  const request = {
    pluginId,
    contributionId: 'agy',
    pluginInstanceId: 'gated-fixture',
    catId,
    packageDigest: BUNDLED_PACKAGE_ARCHIVES[pluginId].packageDigest,
    packageProvenance: { kind: 'catalog', catalogId: pluginId, packageName: '@clowder-ai/agent-agy' },
    activationSignal: activation.signal,
    hostSession,
  };
  const scope = grantAgentAdapterAgy({ ...request, action: 'openSession' });
  assert.ok(scope?.prepare);
  const opened = await scope.prepare(
    { hostSessionId: sessionId, instructions: hostSession.instructions },
    activation.signal,
  );
  assert.ok(opened.agentFile);
  const runtime = grantAgentAdapterAgy({ ...request, action: 'startTurn', hostSession: { ...hostSession, prompt } });
  assert.ok(runtime?.run);
  const requestInput = {
    hostSessionId: sessionId,
    args: [
      '--agent',
      `cat-cafe-host-${catId}`,
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--print=',
      '--model',
      model,
    ],
    stdin: `${JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } })}\n`,
  };
  const stream = await runtime.run(requestInput, activation.signal);
  return { state, stream };
}

test('the registered AGY CLI records the generation and writes once only after verified native init', async (t) => {
  const { state, stream } = await useFixture(t, 'correct-init');
  const records = await Array.fromAsync(stream);
  assert.equal(records.at(-1).code, 0);
  assert.deepEqual(
    state.events.filter((event) => !event.startsWith('bound:')),
    ['spawn', 'init', 'generation', 'write'],
  );
  assert.equal(state.writes.length, 1);
});

test('exit before init never records or writes an AGY request', async (t) => {
  const { state, stream } = await useFixture(t, 'exit');
  assert.deepEqual(await Array.fromAsync(stream), [{ kind: 'exit', code: 1 }]);
  assert.deepEqual(state.events, ['spawn']);
  assert.deepEqual(state.writes, []);
});

test('an untrusted init cannot record or send the AGY prompt', async (t) => {
  const { state, stream } = await useFixture(t, 'wrong-init');
  await assert.rejects(Array.fromAsync(stream), /AGY native init disagrees/);
  assert.deepEqual(state.events, ['spawn', 'init']);
  assert.deepEqual(state.writes, []);
});

test('a clean EOF before verified init cannot record or write an AGY request', async (t) => {
  const { state, stream } = await useFixture(t, 'eof');
  assert.deepEqual(await Array.fromAsync(stream), [{ kind: 'exit', code: 0 }]);
  assert.deepEqual(state.events, ['spawn']);
  assert.deepEqual(state.writes, []);
});

test('a cancellation racing with the AGY init cannot record or send the prompt', async (t) => {
  const { state, stream } = await useFixture(t, 'cancel');
  await assert.rejects(Array.fromAsync(stream), /fixture cancellation/);
  assert.deepEqual(state.events, ['spawn', 'init']);
  assert.deepEqual(state.writes, []);
});

test('an AGY generation recorder refusal never writes the verified prompt', async (t) => {
  const { state, stream } = await useFixture(t, 'recorder-refused');
  await assert.rejects(Array.fromAsync(stream), /fixture recorder refusal/);
  assert.deepEqual(
    state.events.filter((event) => !event.startsWith('bound:')),
    ['spawn', 'init', 'generation'],
  );
  assert.deepEqual(state.writes, []);
});
