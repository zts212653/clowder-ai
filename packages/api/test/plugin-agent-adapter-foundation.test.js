import assert from 'node:assert/strict';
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
import { exerciseAdapterProcessLifetime } from './helpers/agent-adapter-archive.js';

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
    packageCapabilityRejection({ runtime }, undefined, '.', {
      ...declaration,
      protocolVersion: 1,
    }),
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

test(
  'a Manager-installed adapter supplies dynamic options, account plans and a lifecycle-fenced session',
  { timeout: 90_000 },
  async (t) => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'adapter-foundation-'));
    const registry = new SessionImplementationRegistry();
    const transportCalls = [];
    const runtime = createDormantPluginRuntimeComposition({
      projectRoot,
      agentSessionImplementations: registry,
      resolveAgentAdapterV2Transport: ({ instance }, candidate, invokeModule) => {
        if (instance.pluginId !== ref.pluginId || candidate.id !== ref.contributionId) return;
        return (action, params, signal, hostContext) => {
          transportCalls.push({ action, hostContext });
          // Exercise the same argument forwarding as returning invokeModule directly.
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
        if (context.hostContext || context.nativeRuntime || context.nativeLaunch ||
            context.recordNativeGeneratedImage || context.generatedImageUploadDir ||
            Object.keys(input).some((key) => !allowed.includes(key))) {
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
      agentAdaptersV2: runtime.agentAdaptersV2,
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
    const slot = await runtime.agentAdaptersV2.account(ref, { operator: owner, ref: 'qa', dataRoot: projectRoot });
    const other = await runtime.agentAdaptersV2.account(ref, { operator: 'other', ref: 'qa', dataRoot: projectRoot });
    assert.notEqual(slot.accountHome, other.accountHome);
    assert.equal(slot.env.FIXTURE_ACCOUNT_HOME, slot.accountHome);
    assert.equal(
      (await post('/api/agent-providers/account-plan', { ref: savedRef, accountRef: 'invalid' })).statusCode,
      409,
    );
    assert.ok(
      (await post('/api/agent-providers/account-plan', { ref: savedRef, accountRef: 'qa' }, {})).statusCode >= 400,
    );

    assert.deepEqual(transportCalls, [{ action: 'detect', hostContext: undefined }]);
    const cat = new RegisteredSessionAgentService({
      catId: 'fixture',
      ref,
      registry,
      nativePreparation: { supportsToolExecutionPolicy: (policy) => policy.mode === 'read_only' },
    });
    const invoke = (prompt, options) =>
      cat.invoke(prompt, {
        hostSessionId: 'host-session',
        invocationId: 'turn-' + prompt,
        workingDirectory: projectRoot,
        executionPreferences: { model: 'saved-model', effort: 'high' },
        ...options,
      });
    const account = { accountRef: 'fixture-account', authType: 'api_key', accountRevision: 'fixture-revision' };
    const accountEnv = { FIXTURE_ACCOUNT_SECRET: 'synthetic-account-secret' };
    const policy = { mode: 'read_only', replayDeniedToolNames: ['fixture-denied-tool'] };
    const descriptor = { authMode: 'api_key', accountRef: account.accountRef, managed: false };
    const uploadDir = join(projectRoot, 'uploads');
    const first = await Array.fromAsync(
      invoke('first', {
        executionAccount: account,
        accountEnv,
        toolExecutionPolicy: policy,
        codexAccountLaunch: descriptor,
        executionAccountProjectRoot: projectRoot,
        codexGatewayCredentialVersion: 'fixture-gateway-version',
        callbackEnv: { FIXTURE_CALLBACK_SECRET: 'synthetic-callback-secret' },
        uploadDir,
      }),
    );
    assert.equal(first.find(({ type }) => type === 'text')?.content, 'older-id:saved-model:high:first');
    assert.equal(first.at(-1).metadata.sessionId, 'older-id');
    const { nativeLaunch } = transportCalls[2].hostContext;
    assert.deepEqual(nativeLaunch?.descriptor, descriptor);
    assert.equal(nativeLaunch?.projectRoot, projectRoot);
    assert.equal(nativeLaunch?.credentialVersion, 'fixture-gateway-version');
    const recordNativeExitDetail = transportCalls[3]?.hostContext?.recordNativeExitDetail;
    const recordNativeGeneratedImage = transportCalls[3]?.hostContext?.recordNativeGeneratedImage;
    const recordNativeServedModel = transportCalls[3]?.hostContext?.recordNativeServedModel;
    assert.equal(typeof recordNativeExitDetail, 'function');
    assert.equal(typeof recordNativeGeneratedImage, 'function');
    assert.equal(typeof recordNativeServedModel, 'function');
    assert.deepEqual(
      transportCalls.map(({ action }) => action),
      ['detect', 'describe', 'openSession', 'startTurn'],
    );
    const openContext = transportCalls[2]?.hostContext;
    assert.equal(openContext?.action, 'openSession');
    assert.equal(openContext?.cwd, projectRoot);
    assert.equal(openContext?.invocationId, 'turn-first');
    assert.deepEqual(openContext?.executionAccount, account);
    assert.deepEqual(openContext?.accountEnv, accountEnv);
    assert.deepEqual(openContext?.toolExecutionPolicy, policy);
    assert.deepEqual(openContext?.nativeLaunch, nativeLaunch);
    const startContext = transportCalls[3]?.hostContext;
    assert.equal(startContext?.action, 'startTurn');
    assert.equal(startContext?.cwd, projectRoot);
    assert.equal(startContext?.invocationId, 'turn-first');
    assert.deepEqual(startContext?.executionAccount, account);
    assert.deepEqual(startContext?.accountEnv, accountEnv);
    assert.deepEqual(startContext?.toolExecutionPolicy, policy);
    assert.deepEqual(startContext?.nativeLaunch, nativeLaunch);
    assert.equal(startContext?.recordNativeExitDetail, recordNativeExitDetail);
    assert.equal(startContext?.recordNativeGeneratedImage, recordNativeGeneratedImage);
    assert.equal(startContext?.recordNativeServedModel, recordNativeServedModel);
    assert.equal(startContext?.generatedImageUploadDir, uploadDir);
    const nextCwd = join(projectRoot, 'next-cwd');
    const liveModel = await Array.fromAsync(
      invoke('preferences-model', {
        workingDirectory: nextCwd,
        executionPreferences: { model: 'new-model', effort: 'high' },
      }),
    );
    assert.equal(liveModel.find(({ type }) => type === 'text')?.content, 'older-id:new-model:high:preferences-model:1');
    const liveModelContext = transportCalls.at(-1)?.hostContext;
    assert.equal(typeof liveModelContext?.recordNativeExitDetail, 'function');
    assert.equal(typeof liveModelContext?.recordNativeGeneratedImage, 'function');
    assert.equal(typeof liveModelContext?.recordNativeServedModel, 'function');
    assert.equal(liveModelContext?.action, 'startTurn');
    assert.equal(liveModelContext?.cwd, nextCwd);
    assert.equal(liveModelContext?.invocationId, 'turn-preferences-model');
    assert.equal(liveModelContext?.executionAccount, undefined);
    assert.equal(liveModelContext?.accountEnv, undefined);
    assert.equal(liveModelContext?.toolExecutionPolicy, undefined);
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
        actual = (await runtime.agentAdaptersV2.detect(ref)).version;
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
    assert.equal(
      transportCalls.findLast(({ action }) => action === 'openSession')?.hostContext?.requestedNativeSessionId,
      'older-id',
    );
  },
);

test('the Manager keeps an approved process across turns and closes it on deactivate', { timeout: 90000 }, (t) =>
  exerciseAdapterProcessLifetime(t, ref, declaration),
);
