import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { validateManifest } from '@clowder-ai/plugin-contract';
import Fastify from 'fastify';
import { SessionImplementationRegistry } from '../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../dist/domains/plugin/index.js';
import { packageCapabilityRejection } from '../dist/domains/plugin/package-capability-admission.js';
import { registerAgentClientLibraryRoutes } from '../dist/routes/agent-client-library-routes.js';
import { tarArchive } from '../scripts/bundled-plugin-artifacts.mjs';
import { canonicalGzip } from '../scripts/canonical-gzip.mjs';

const ref = { pluginId: 'local.foundation-fixture', contributionId: 'conversation' };
const savedRef = 'plugin:local.foundation-fixture/conversation';
const declaration = {
  protocolVersion: 2,
  id: ref.contributionId,
  operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release', 'options', 'account'],
};

test('adapter admission requires a complete, versioned executable declaration', () => {
  const runtime = { transport: 'builtin', entrypoint: 'entrypoint.mjs' };
  assert.equal(packageCapabilityRejection({ runtime }, undefined, '.', declaration), undefined);
  assert.match(packageCapabilityRejection({}, undefined, '.', declaration), /executable/);
  assert.match(packageCapabilityRejection({ runtime }, {}, '.', declaration), /two agent contribution protocols/);
  assert.match(
    packageCapabilityRejection({ runtime }, undefined, '.', { ...declaration, protocolVersion: 1 }),
    /Invalid/,
  );
  assert.match(
    packageCapabilityRejection({ runtime }, undefined, '.', {
      ...declaration,
      operations: declaration.operations.filter((op) => op !== 'release'),
    }),
    /Invalid/,
  );
});

test('V1 adapter metadata is verified at admission without accepting a second session protocol', () => {
  const runtime = { transport: 'builtin', entrypoint: 'entrypoint.mjs' };
  const legacy = {
    ...declaration,
    protocolVersion: 1,
    operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release', 'modelCatalog'],
  };
  assert.equal(packageCapabilityRejection({ runtime }, undefined, '.', undefined, legacy), undefined);
  assert.match(packageCapabilityRejection({}, undefined, '.', undefined, legacy), /executable/);
  assert.match(
    packageCapabilityRejection({ runtime }, undefined, '.', declaration, legacy),
    /two agent contribution protocols/,
  );
  assert.match(
    packageCapabilityRejection({ runtime }, undefined, '.', undefined, { ...legacy, protocolVersion: 2 }),
    /Unsupported Agent adapter protocol version/,
  );
  assert.match(
    packageCapabilityRejection({ runtime }, undefined, '.', undefined, { ...legacy, operations: ['describe'] }),
    /Invalid Agent adapter declaration/,
  );
});

test(
  'a Manager-installed adapter supplies dynamic options, account plans and a lifecycle-fenced session',
  { timeout: 90_000 },
  async (t) => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'adapter-foundation-'));
    const transportCalls = [];
    const registry = new SessionImplementationRegistry();
    const runtime = createDormantPluginRuntimeComposition({
      projectRoot,
      agentSessionImplementations: registry,
      resolveAgentAdapterV2Transport: ({ instance }, candidate, invokeModule) => {
        if (instance.pluginId !== ref.pluginId || candidate.id !== ref.contributionId) return;
        return (action, params, signal, hostContext) => {
          transportCalls.push({ action, hostContext });
          return invokeModule(action, params, signal, hostContext);
        };
      },
      messageStore: new MessageStore(),
      contract: { manifestContractRange: '0.4.0-candidate.2', validateManifest },
    });
    const app = Fastify();
    t.after(async () => {
      await app.close();
      await runtime.shutdown('adapter-foundation-test');
    });
    const { manager } = createPluginManagerRuntimeComposition({
      runtime,
      catalogManifests: [],
      catalogProvider: { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: 0 }) },
    });
    const manifest = {
      pluginId: ref.pluginId,
      name: 'Universal fixture',
      version: '1.0.0',
      contractVersion: '0.4.0-candidate.2',
      features: [{ id: 'agent', name: 'Agent adapter', capabilities: [], resources: [] }],
      runtime: { transport: 'builtin', entrypoint: 'entrypoint.mjs' },
    };
    const entrypoint = `
    export default { create: () => ({ start() {
      const active = new Map(), turns = new Map();
      let startup = 'idle', opens = 0;
      return { actions: {
        describe() { return { title: 'Universal fixture',
          applies: { model: 'live', options: 'restart', prompt: 'restart', tools: 'restart' } }; },
        detect() { return { status: 'ready', version: startup === 'idle' ? '1.0.0' : startup }; },
        options(input) {
          return { models: [{ value: input.model ?? 'configured-model', label: input.fresh ? 'Fresh' : 'Model',
            efforts: [{ value: 'high', label: 'High' }] }] };
        },
        account(input) {
          return { protocols: ['fixture-key'], env: { FIXTURE_ACCOUNT_HOME: input.accountHome },
            credentialFiles: [input.accountRef === 'invalid' ? '../outside' : 'auth/token.json'],
            login: { command: 'fixture-cli', args: ['login', input.accountHome] } };
        },
        openSession(input, context) {
          requireFields(input, context, ['sessionId', 'cwd', 'instructions', 'model', 'effort', 'resume']);
          if (opens && input.resume?.nativeSessionId !== 'older-id') throw Error('native resume was lost');
          const id = input.resume?.nativeSessionId ?? 'older-id';
          active.set(input.sessionId, { id, model: input.model, effort: input.effort, openNumber: ++opens });
          return { ok: true, binding: input.resume ? { state: 'bound', nativeSessionId: id } : { state: 'pending_first_input' } };
        },
        async startTurn(input, context) {
          requireFields(input, context, ['sessionId', 'invocationId', 'prompt', 'model', 'effort']);
          const { signal } = context;
          if (input.prompt === 'stop-before-stream') {
            startup = 'starting';
            await new Promise((_, reject) => {
              const abort = () => { startup = 'startup-cancelled'; reject(signal.reason); };
              if (signal.aborted) abort();
              else signal.addEventListener('abort', abort, { once: true });
            });
          }
          return events(input);
        },
        cancel(input) { turns.get(input.invocationId)?.(); return { ok: true }; },
        release(input) { active.delete(input.sessionId); return { ok: true }; },
      }, stop() { for (const end of turns.values()) end(); turns.clear(); active.clear(); } };
      function requireFields(input, context, allowed) {
        if (context.hostContext || context.nativeRuntime || context.nativeLaunch || Object.keys(input).some((key) => !allowed.includes(key))) {
          throw Error('private Host data leaked');
        }
      }
      async function* events(input) {
          const facts = active.get(input.sessionId);
          if (input.prompt === 'first') yield { type: 'native_bound', nativeSessionId: facts.id };
          const { promise, resolve } = Promise.withResolvers();
          if (input.prompt === 'stop') turns.set(input.invocationId, resolve);
          const values = [facts.id, input.model ?? facts.model, facts.effort, input.prompt];
          if (input.prompt.startsWith('preferences')) values.push(facts.openNumber);
          yield { type: 'output', text: values.join(':') };
          if (input.prompt === 'stop') await promise;
          yield { type: 'done', outcome: input.prompt === 'stop' ? 'cancelled' : 'completed' };
      }
    } }) };
  `;
    const archive = join(projectRoot, 'fixture.tgz');
    const files = Object.entries({
      'manifest.json': JSON.stringify(manifest),
      'package.json': JSON.stringify({ name: ref.pluginId, version: manifest.version, type: 'module' }),
      'agent-adapter-v2.json': JSON.stringify(declaration),
      'entrypoint.mjs': entrypoint,
    }).map(([name, content]) => ({ name: `package/${name}`, bytes: Buffer.from(content) }));
    await writeFile(archive, canonicalGzip(tarArchive(files)));
    await manager.install({ source: { kind: 'local-archive', path: archive } });
    assert.equal(registry.has(ref), false);
    const toggle = async (enabled) => {
      const { plugin } = await manager.get(ref.pluginId);
      return manager.setEnabled(ref.pluginId, { enabled, expectedRevision: plugin.lifecycleRevision });
    };
    await toggle(true);
    assert.equal(registry.has(ref), true);
    const owner = process.env.DEFAULT_OWNER_USER_ID ?? 'test-owner';
    app.addHook('preHandler', async (request) => {
      const session = request.headers['x-test-session'];
      if (typeof session === 'string') request.sessionUserId = session;
    });
    registerAgentClientLibraryRoutes(app, {
      inventory: runtime.inventoryStore,
      packages: runtime.packages,
      configuration: runtime.configuration,
      agentAdapters: runtime.agentAdapters,
      registry,
      projectRoot: () => projectRoot,
    });
    const headers = { host: 'localhost:3004', origin: 'http://localhost:5173', 'x-test-session': owner };
    const post = (url, payload, authorizedHeaders = headers) =>
      app.inject({ method: 'POST', url, payload, headers: authorizedHeaders });
    const list = await app.inject({ url: '/api/agent-providers', headers });
    assert.equal(list.json().libraries[0].clients[0].ref, savedRef);
    const detected = await post('/api/agent-providers/detect', { ref: savedRef });
    assert.deepEqual(detected.json().detection, { status: 'ready', version: '1.0.0' });
    const models = await post('/api/agent-providers/models', { ref: savedRef, model: 'saved-model', refresh: true });
    assert.deepEqual(models.json(), {
      status: 'live',
      models: [{ value: 'saved-model', label: 'Fresh', efforts: [{ value: 'high', label: 'High' }] }],
    });
    const plan = await post('/api/agent-providers/account-plan', { ref: savedRef, accountRef: 'qa' });
    assert.equal(plan.statusCode, 200, plan.payload);
    assert.deepEqual(Object.keys(plan.json()).sort(), ['credentialFiles', 'login', 'protocols']);
    const slot = await runtime.agentAdapters.account(ref, { operator: owner, ref: 'qa', dataRoot: projectRoot });
    const other = await runtime.agentAdapters.account(ref, { operator: 'other', ref: 'qa', dataRoot: projectRoot });
    assert.notEqual(slot.accountHome, other.accountHome);
    assert.equal(slot.env.FIXTURE_ACCOUNT_HOME, slot.accountHome);
    assert.equal(
      (await post('/api/agent-providers/account-plan', { ref: savedRef, accountRef: 'invalid' })).statusCode,
      409,
    );
    assert.ok(
      (await post('/api/agent-providers/account-plan', { ref: savedRef, accountRef: 'qa' }, {})).statusCode >= 400,
    );

    const cat = new RegisteredSessionAgentService({ catId: 'fixture', ref, registry });
    const invoke = (prompt, options) =>
      cat.invoke(prompt, {
        hostSessionId: 'host-session',
        invocationId: 'turn-' + prompt,
        workingDirectory: projectRoot,
        executionPreferences: { model: 'saved-model', effort: 'high' },
        ...options,
      });
    assert.deepEqual(transportCalls, [{ action: 'detect', hostContext: undefined }]);
    const account = { accountRef: 'fixture-account', authType: 'api_key', accountRevision: 'fixture-revision' };
    const accountEnv = { FIXTURE_ACCOUNT_SECRET: 'synthetic-account-secret' };
    const descriptor = { authMode: 'api_key', accountRef: 'fixture-account', managed: false };
    const first = await Array.fromAsync(
      invoke('first', {
        executionAccount: account,
        accountEnv,
        codexAccountLaunch: descriptor,
        codexGatewayCredentialVersion: 'fixture-gateway-version',
        executionAccountProjectRoot: projectRoot,
        callbackEnv: { FIXTURE_CALLBACK_SECRET: 'synthetic-callback-secret' },
      }),
    );
    assert.equal(first.find(({ type }) => type === 'text')?.content, 'older-id:saved-model:high:first');
    assert.equal(first.at(-1).metadata.sessionId, 'older-id');
    const expectedContext = {
      cwd: projectRoot,
      invocationId: 'turn-first',
      executionAccount: account,
      accountEnv,
      toolExecutionPolicy: undefined,
      nativeLaunch: {
        catId: 'fixture',
        descriptor,
        durableSessionId: 'host-session',
        projectRoot,
        credentialVersion: 'fixture-gateway-version',
        workingDirectory: projectRoot,
        executionPreferences: { model: 'saved-model', effort: 'high' },
        reasoningEffortOverride: undefined,
        beforeProviderLaunch: undefined,
        unsupportedFeatures: false,
      },
    };
    assert.deepEqual(transportCalls, [
      { action: 'detect', hostContext: undefined },
      { action: 'describe', hostContext: undefined },
      { action: 'openSession', hostContext: { action: 'openSession', ...expectedContext } },
      { action: 'startTurn', hostContext: { action: 'startTurn', ...expectedContext } },
    ]);
    const liveModel = await Array.fromAsync(
      invoke('preferences-model', { executionPreferences: { model: 'new-model', effort: 'high' } }),
    );
    assert.equal(liveModel.find(({ type }) => type === 'text')?.content, 'older-id:new-model:high:preferences-model:1');
    const restartEffort = await Array.fromAsync(
      invoke('preferences-effort', { executionPreferences: { model: 'new-model', effort: 'low' } }),
    );
    assert.equal(
      restartEffort.find(({ type }) => type === 'text')?.content,
      'older-id:new-model:low:preferences-effort:2',
    );
    assert.equal(restartEffort.at(-1).metadata.sessionId, 'older-id');
    const stop = new AbortController();
    const cancelled = [];
    for await (const message of invoke('stop', { signal: stop.signal })) {
      cancelled.push(message);
      if (message.type === 'text') stop.abort();
    }
    assert.equal(cancelled.at(-1).errorCode, 'cancelled');
    async function waitForStartup(expected) {
      let actual;
      for (let attempt = 0; attempt < 40; attempt++) {
        actual = (await runtime.agentAdapters.detect(ref)).version;
        if (actual === expected) return;
        await delay(25);
      }
      assert.equal(actual, expected);
    }
    const stopBeforeStream = new AbortController();
    const pending = Array.fromAsync(invoke('stop-before-stream', { signal: stopBeforeStream.signal }));
    await waitForStartup('starting');
    stopBeforeStream.abort();
    await waitForStartup('startup-cancelled');
    const stopped = await pending;
    assert.equal(stopped.at(-1).errorCode, 'cancelled');
    assert.equal(
      stopped.find(({ type }) => type === 'text'),
      undefined,
    );
    await cat.releaseAll('fixture-boundary');
    for (const action of ['cancel', 'release']) {
      const calls = transportCalls.filter((entry) => entry.action === action);
      assert.ok(calls.length > 0);
      assert.ok(calls.every(({ hostContext }) => hostContext === undefined));
    }
    await toggle(false);
    assert.equal(registry.has(ref), false);
    assert.equal((await Array.fromAsync(invoke('unavailable'))).at(-1).errorCode, 'session_implementation_unavailable');
    await toggle(true);
    assert.equal(
      (await Array.fromAsync(invoke('resume', { sessionId: 'older-id' }))).at(-1).metadata.sessionId,
      'older-id',
    );
  },
);

test(
  'the Manager keeps an approved process across turns and closes it on deactivate',
  { timeout: 90000 },
  async (t) => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'adapter-process-'));
    const registry = new SessionImplementationRegistry();
    const children = [];
    const runtime = createDormantPluginRuntimeComposition({
      projectRoot,
      agentSessionImplementations: registry,
      resolveAgentAdapterV2Transport: ({ instance }, candidate, invokeModule) => {
        if (instance.pluginId !== ref.pluginId || candidate.id !== ref.contributionId) return;
        return (action, params, signal) =>
          invokeModule(action, params, signal, action === 'openSession' ? { openProcess } : undefined);
      },
      messageStore: new MessageStore(),
      contract: { manifestContractRange: '0.4.0-candidate.2', validateManifest },
    });
    t.after(() => runtime.shutdown('adapter-process-test'));
    async function openProcess(input, signal) {
      assert.deepEqual(input, { hostSessionId: 'host-session', args: ['--echo'] });
      signal.throwIfAborted();
      const child = spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
        cwd: projectRoot,
        stdio: 'pipe',
        windowsHide: true,
      });
      const closed = once(child, 'close');
      children.push(closed);
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      });
      await once(child, 'spawn');
      return {
        stdout: child.stdout,
        stderr: child.stderr,
        exit: (async function* () {
          const [code, signal] = await closed;
          yield { code, signal };
        })(),
        write: (chunk) =>
          new Promise((resolve, reject) => {
            child.stdin.write(chunk, (error) => (error ? reject(error) : resolve()));
          }),
        async endInput() {
          child.stdin.end();
        },
        async terminate() {
          child.kill();
          await closed;
        },
      };
    }
    // Open the outcome stream immediately. Its pending pull leaves RPC available for future turns.
    const source = `
    export default { create: () => ({ start() {
      let active;
      const drain = async (stream) => { for await (const _ of stream) {} };
      return { actions: {
        describe(_, context) {
          if (context.nativeRuntime?.openProcess) throw Error('metadata received the process grant');
          return { title: 'Process fixture' };
        },
        detect() { return { status: 'ready' }; },
        async openSession(input, { nativeRuntime, signal }) {
          const handle = await nativeRuntime.openProcess({ hostSessionId: input.sessionId, args: ['--echo'] }, signal);
          void drain(handle.stderr);
          const [stdout, exit] = [handle.stdout, handle.exit].map((stream) => stream[Symbol.asyncIterator]());
          active = { handle, stdout, outcome: exit.next() };
          return { ok: true, binding: { state: 'bound', nativeSessionId: 'old-native-id' } };
        },
        async *startTurn(input, context) {
          if (context.nativeRuntime?.openProcess) throw Error('turn received the opening grant');
          if (input.prompt === 'finish') {
            await active.handle.endInput();
            const { value } = await active.outcome;
            if (value.code !== 0) throw Error('missing exit status');
            await drain(active.stdout);
            try {
              await active.handle.write(new TextEncoder().encode('stale'));
              throw Error('closed process accepted write');
            } catch (error) {
              if (error.name !== 'InvalidStateError') throw error;
            }
            yield { type: 'output', text: 'closed' };
          } else {
            await active.handle.write(new TextEncoder().encode(input.prompt));
            yield { type: 'output', text: new TextDecoder().decode((await active.stdout.next()).value) };
          }
          yield { type: 'done', outcome: 'completed' };
        },
        cancel() { return { ok: true }; },
        async release() { await active.handle.terminate(); return { ok: true }; },
      }, stop() {} };
    } }) };
  `;
    const pack = {
      'manifest.json': JSON.stringify({
        pluginId: ref.pluginId,
        name: 'Process fixture',
        version: '1.0.0',
        contractVersion: '0.4.0-candidate.2',
        features: [{ id: 'agent', name: 'Agent adapter', capabilities: [], resources: [] }],
        runtime: { transport: 'builtin', entrypoint: 'entrypoint.mjs' },
      }),
      'package.json': JSON.stringify({ name: ref.pluginId, version: '1.0.0', type: 'module' }),
      'agent-adapter-v2.json': JSON.stringify({ ...declaration, operations: declaration.operations.slice(0, 6) }),
      'entrypoint.mjs': source,
    };
    const archive = join(projectRoot, 'process.tgz');
    await writeFile(
      archive,
      canonicalGzip(
        tarArchive(
          Object.entries(pack).map(([name, content]) => ({
            name: `package/${name}`,
            bytes: Buffer.from(content),
          })),
        ),
      ),
    );
    const { manager } = createPluginManagerRuntimeComposition({
      runtime,
      catalogManifests: [],
      catalogProvider: { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: 0 }) },
    });
    await manager.install({ source: { kind: 'local-archive', path: archive } });
    const toggle = async (enabled) => {
      const { plugin } = await manager.get(ref.pluginId);
      return manager.setEnabled(ref.pluginId, { enabled, expectedRevision: plugin.lifecycleRevision });
    };
    await toggle(true);
    const invoke = async (service, prompt) =>
      Array.fromAsync(
        service.invoke(prompt, {
          hostSessionId: 'host-session',
          sessionId: 'old-native-id',
          invocationId: 'turn-' + prompt,
          workingDirectory: projectRoot,
        }),
      );
    const cat = new RegisteredSessionAgentService({ catId: 'fixture', ref, registry });
    for (const [prompt, output] of [
      ['hello', 'hello'],
      ['again', 'again'],
      ['finish', 'closed'],
    ]) {
      const receipts = await invoke(cat, prompt);
      assert.equal(receipts.find(({ type }) => type === 'text')?.content, output, JSON.stringify(receipts.at(-1)));
      assert.equal(receipts.at(-1).metadata.sessionId, 'old-native-id');
    }
    assert.equal(children.length, 1);
    assert.deepEqual(await children[0], [0, null]);
    const restored = new RegisteredSessionAgentService({ catId: 'fixture', ref, registry });
    assert.equal((await invoke(restored, 'resume')).find(({ type }) => type === 'text')?.content, 'resume');
    assert.equal(children.length, 2);
    await toggle(false);
    const [code, signal] = await children[1];
    assert.ok(code !== 0 || signal !== null, 'the still-active native child was terminated');
    assert.equal((await invoke(restored, 'unavailable')).at(-1).errorCode, 'session_implementation_unavailable');
  },
);
