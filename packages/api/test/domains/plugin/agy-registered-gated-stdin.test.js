import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { invokeSingleCat } from '../../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { RegisteredSessionAgentService } from '../../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import {
  ContextEpochOwner,
  contextEpochScopeKey,
} from '../../../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { InMemoryContextEpochStore } from '../../../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { SessionChainStore } from '../../../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../../dist/domains/plugin/bundled-package-index.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';

const fixtureKey = Symbol.for('clowder.test.agy-gated-stdin');
const dataModule = (source) => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
const grantUrl = new URL(
  '../../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-agy-native-grant.js',
  import.meta.url,
);
grantUrl.search = 'gated-stdin-fixture';

async function setupFixture(t, mode) {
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
    configurationSource: 'native_tool',
    defaultModel: model,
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
              cliOptions: {
                cwd: workspace, args: ['--agent', agentName],
                stdinInput: JSON.stringify({ message: { content: [{ text: prompt }] } }) + '\\n',
              },
              binding: {
                v: 1, carrier: 'agy_stream_json', l0Hash: 'a'.repeat(64),
                workspaceRoot: workspace, profileHome: workspace, model, agentName, permissionMode: 'request-review',
              },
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
              state.spawnArgs = launch.args;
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
              for (const value of state.steps ?? []) yield { kind: 'record', value };
              yield { kind: 'record', value: {
                event: 'result', result: { conversation_id: state.nativeId, status: 'SUCCESS', response: 'fixture reply' },
              } };
              for (const value of state.afterResult ?? []) yield { kind: 'record', value };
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
  return { catId, grantAgentAdapterAgy, model, nativeId, prompt, root, state };
}

async function useFixture(t, mode) {
  const { catId, grantAgentAdapterAgy, model, prompt, root, state } = await setupFixture(t, mode);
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
    args: ['--substituted-arguments'],
    stdin: 'substituted prompt',
  };
  const stream = await runtime.run(requestInput, activation.signal);
  return { state, stream };
}

test('the registered AGY CLI uses frozen Host input after verified native init', async (t) => {
  const { state, stream } = await useFixture(t, 'correct-init');
  const records = await Array.fromAsync(stream);
  assert.equal(records.at(-1).code, 0);
  assert.deepEqual(
    state.events.filter((event) => !event.startsWith('bound:')),
    ['spawn', 'init', 'generation', 'write'],
  );
  assert.deepEqual(state.spawnArgs, ['--agent', 'cat-cafe-host-agy-gated-stdin']);
  assert.deepEqual(state.writes.map((line) => JSON.parse(line)), [
    { message: { content: [{ text: 'frozen prompt' }] } },
  ]);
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

for (const mode of ['matched', 'different checkpoint', 'other carrier', 'unobserved']) {
  test(`the bundled AGY compaction requires both turn receipts (${mode})`, async (t) => {
    const { catId, grantAgentAdapterAgy, model, nativeId, root, state } = await setupFixture(t, 'compaction');
    const previousRoot = process.env.CAT_CAFE_CONFIG_ROOT;
    process.env.CAT_CAFE_CONFIG_ROOT = root;
    t.after(() => {
      if (previousRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
      else process.env.CAT_CAFE_CONFIG_ROOT = previousRoot;
    });
    const checkpoint = (state, index) => ({
      event: 'step_update',
      step_update: { conversation_id: nativeId, step_index: index, step_type: 'checkpoint', state },
    });
    state.steps =
      mode === 'unobserved'
        ? [checkpoint('ACTIVE', 4)]
        : [checkpoint('ACTIVE', 4), checkpoint('DONE', 4), checkpoint('DONE', 4)];
    state.afterResult = [checkpoint('DONE', 6)];
    const ref = { pluginId: 'official.agent-agy', contributionId: 'agy' };
    const nativeReceipts = [];
    const { registry } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId], {
      grantAgentAdapterNativeRuntime(request) {
        const scope = request.hostSession;
        if (request.action !== 'startTurn' || !scope) return grantAgentAdapterAgy(request);
        const port = grantAgentAdapterAgy({
          ...request,
          hostSession: {
            ...scope,
            recordNativeBinding(binding) {
              scope.recordNativeBinding?.(mode === 'other carrier' ? { ...binding, carrier: 'agy_acp' } : binding);
            },
            recordNativeCompaction(observation, carrier) {
              nativeReceipts.push(observation);
              scope.recordNativeCompaction?.(observation, carrier);
            },
          },
        });
        assert.ok(port?.run, 'the actual Host AGY stream grant must be used');
        return {
          ...port,
          async *run(input, signal) {
            for await (const frame of await port.run(input, signal)) {
              const step = frame.kind === 'record' && frame.value.step_update;
              // Alter only what the Worker sees after the actual Host stream has examined the record.
              if (step?.step_index === 4 && mode === 'different checkpoint' && step.state === 'DONE')
                yield { kind: 'record', value: checkpoint('DONE', 5) };
              else if (step?.step_index === 4 && mode === 'unobserved')
                yield { kind: 'record', value: checkpoint('DONE', 4) };
              else yield frame;
            }
          },
        };
      },
    });
    const registered = new RegisteredSessionAgentService({
      catId,
      ref,
      registry,
      metadata: { provider: 'google', model },
      resolveInstructions: async () => 'fixture agent instructions',
    });
    t.after(() => registered.releaseAll('fixture-close'));

    const scope = { userId: 'fixture-owner', catId, threadId: 'fixture-thread' };
    const scopeKey = contextEpochScopeKey(scope);
    const store = new InMemoryContextEpochStore();
    const contextEpochOwner = new ContextEpochOwner(store);
    assert.ok(
      store.compareAndPut(
        {
          scopeKey,
          contextEpoch: 1,
          contextMode: 'hot',
          boundRuntimeSessionId: nativeId,
          lastTransitionRef: 'fixture-resume',
          version: 1,
          updatedAt: 1,
        },
        0,
      ),
    );
    const messages = await Array.fromAsync(
      invokeSingleCat(
        {
          registry: {
            create: async () => ({ invocationId: 'fixture-compaction-turn', callbackToken: 'fixture-callback' }),
            verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
          },
          sessionManager: {
            get: async () => undefined,
            store: async () => {},
            delete: async () => {},
            resolveWorkingDirectory: () => root,
          },
          contextEpochOwner,
        sessionChainStore: new SessionChainStore(),
          threadStore: null,
        apiUrl: 'http://127.0.0.1:0',
        },
        {
          ...scope,
          service: registered,
          prompt: 'fixture compact',
          ownerAuthProvenance: 'unknown',
          invocationOrigin: 'interactive',
          routeTopology: 'serial',
          isLastCat: true,
          signal: t.signal,
        },
      ),
    );
    assert.equal(
      messages.find(({ type }) => type === 'text')?.content,
      'fixture reply',
      JSON.stringify(messages.map(({ type, error, errorCode }) => ({ type, error, errorCode }))),
    );
    assert.equal(messages.at(-1)?.providerOutcome, 'completed');
    const receipt = {
      eventId: `agy-native:${nativeId}:checkpoint:4`,
      runtimeSessionId: nativeId,
      evidenceRef: `agy_native_checkpoint:${nativeId}:4`,
    };
    assert.deepEqual(nativeReceipts, mode === 'unobserved' ? [] : [receipt, receipt]);
    const epoch = store.get(scopeKey);
    if (mode === 'matched') {
      assert.equal(epoch.contextEpoch, 2);
      assert.equal(epoch.contextMode, 'cold');
      assert.deepEqual(epoch.consumedCompactionEventIds, [receipt.eventId]);
      assert.deepEqual(epoch.pendingCompaction, receipt);
    } else {
      assert.equal(epoch.contextEpoch, 1);
      assert.equal(epoch.contextMode, 'hot');
      assert.equal(epoch.pendingCompaction, undefined);
    }
  });
}
