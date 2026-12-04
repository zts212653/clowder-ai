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

test(
  'a Manager-installed adapter supplies dynamic options, account plans and a lifecycle-fenced session',
  { timeout: 90_000 },
  async (t) => {
    const projectRoot = await mkdtemp(join(tmpdir(), 'adapter-foundation-'));
    const registry = new SessionImplementationRegistry();
    const runtime = createDormantPluginRuntimeComposition({
      projectRoot,
      agentSessionImplementations: registry,
      resolveAgentAdapterV2Transport: ({ instance }, candidate, invokeModule) =>
        instance.pluginId === ref.pluginId && candidate.id === ref.contributionId ? invokeModule : undefined,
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
        openSession(input) {
          if ('callbackEnv' in input || 'executionAccount' in input) throw Error('private Host data leaked');
          if (opens && input.resume?.nativeSessionId !== 'older-id') throw Error('native resume was lost');
          const id = input.resume?.nativeSessionId ?? 'older-id';
          active.set(input.sessionId, { id, model: input.model, effort: input.effort, openNumber: ++opens });
          return { ok: true, binding: input.resume ? { state: 'bound', nativeSessionId: id } : { state: 'pending_first_input' } };
        },
        async startTurn(input, { signal }) {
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
    const first = await Array.fromAsync(invoke('first'));
    assert.equal(first.find(({ type }) => type === 'text')?.content, 'older-id:saved-model:high:first');
    assert.equal(first.at(-1).metadata.sessionId, 'older-id');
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
