import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryDescriptor } from '@clowder-ai/plugin-memory-contract';
import Fastify from 'fastify';
import { evidenceRoutes } from '../.tmp/integration-tests/routes/evidence.mjs';
import { memoryRoutes } from '../.tmp/integration-tests/routes/memory.mjs';
import { createMatterRouteProvider } from '../.tmp/integration-tests/routes/memory-matter-provider.mjs';
import { registerCallbackMatterMemoryRoutes } from '../.tmp/integration-tests/routes/memory-matter-routes.mjs';
import { createMemoryRouteProvider } from '../.tmp/integration-tests/routes/memory-route-provider.mjs';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { currentPluginCallContext, withPluginCallContext } from '../dist/domains/plugin/carrier/plugin-call-context.js';
import {
  MEMORY_HOST_REQUIRED_OPERATIONS,
  MemoryPluginHost,
} from '../dist/domains/plugin/host-surface/memory/memory-plugin-host.js';
import { createMemorySourceHost } from '../dist/domains/plugin/host-surface/memory/memory-source-host.js';
import {
  createProjectBootstrapProvider,
  createProjectIndexProvider,
} from '../dist/domains/plugin/host-surface/memory/project-index-provider.js';

const supportedDescriptor = () => ({ ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS] });
const pluginInstanceId = 'approved-memory-instance';
const admission = {
  instance: { pluginInstanceId },
  packageRecord: {
    pluginId: 'official.memory',
    version: '0.1.0-candidate.43',
    provenance: { kind: 'catalog', catalogId: 'official.memory', packageName: '@clowder-ai/memory-plugin' },
  },
};

test('a role-bearing evidence database can only activate a compatible Matter writer', async () => {
  const provider = new MemoryPluginHost();
  provider.requireMatterDescriptionRoles(true);
  const actions = {
    exposes: async () => true,
    attempt: async () => ({ status: 'returned', value: supportedDescriptor() }),
  };
  await assert.rejects(
    provider.admit(admission, actions),
    /cannot preserve the existing evidence database author roles/,
  );
  assert.equal(provider.isReady(), false);
  const roleAware = {
    ...actions,
    attempt: async () => ({ status: 'returned', value: { ...supportedDescriptor(), matterDescriptionRoles: true } }),
  };
  await assert.rejects(
    provider.admit(
      { ...admission, packageRecord: { ...admission.packageRecord, version: '0.1.0-candidate.42' } },
      roleAware,
    ),
    /cannot preserve the existing evidence database author roles/,
  );
  assert.equal(provider.isReady(), false);
  await provider.admit(admission, roleAware);
  provider.markReady(pluginInstanceId);
  assert.equal(provider.isReady(), true);
});

test('stop aborts admitted Memory calls and waits for the writer to settle', async () => {
  const provider = new MemoryPluginHost();
  const hangingCall = Promise.withResolvers();
  const startedCall = Promise.withResolvers();
  await provider.admit(admission, {
    exposes: async () => true,
    async attempt(_id, method) {
      if (method === 'memory.describe') return { status: 'returned', value: supportedDescriptor() };
      startedCall.resolve(currentPluginCallContext(pluginInstanceId)?.signal);
      return hangingCall.promise;
    },
  });
  provider.markReady(pluginInstanceId);
  const request = {
    operation: 'kv.put',
    input: { threadRef: 'default', key: 'stop-hang-fixture', value: 'x', updatedBy: 'user' },
  };
  const caller = {
    catId: 'user',
    userId: 'owner',
    threadId: 'default',
    invocationId: 'stop-hang',
    assertCurrent: async () => {},
  };
  const inFlight = provider.attempt(request, caller);
  const signal = await startedCall.promise;
  assert.ok(signal);
  assert.equal(signal.aborted, false);
  provider.beginStop(pluginInstanceId);
  assert.equal(signal.aborted, true);
  assert.equal(provider.isReady(), false);

  let stopSettled = false;
  const stopping = provider.finishStop(pluginInstanceId).then(() => {
    stopSettled = true;
  });
  // Let the microtask queue drain; the drain must still be waiting on the unsettled plugin call.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stopSettled, false, 'finishStop waits for the admitted plugin call');
  const duringStop = await provider.attempt(request, caller);
  assert.equal(duringStop.status, 'failed');
  assert.equal(duringStop.effect, 'not_started');
  assert.equal(duringStop.error.message, 'memory_unavailable');

  hangingCall.resolve({ status: 'returned', value: 'settled' });
  assert.deepEqual(await inFlight, { status: 'failed', effect: 'unknown', error: signal.reason });
  await stopping;
  assert.equal(stopSettled, true);
  const afterStop = await provider.attempt(request, caller);
  assert.equal(afterStop.status, 'failed');
  assert.equal(afterStop.effect, 'not_started');
  assert.equal(afterStop.error.message, 'memory_unavailable');
});

test('recall timeline rejects a row outside the threads authorized for that read', async () => {
  const provider = new MemoryPluginHost();
  await provider.admit(admission, {
    exposes: async () => true,
    async attempt(_id, method) {
      if (method === 'memory.describe') return { status: 'returned', value: supportedDescriptor() };
      return {
        status: 'returned',
        value: [
          {
            key: 'recall:r1',
            at: 20,
            thread_id: 'foreign',
            invocation_id: 'i1',
            cue_id: null,
            recall_id: 'r1',
          },
        ],
      };
    },
  });
  provider.markReady(pluginInstanceId);
  await assert.rejects(
    () =>
      provider.readRecallTimeline(
        {
          threadIds: ['authorized'],
          from: 10,
          to: 30,
          source: 'all',
          limit: 3,
        },
        'owner',
      ),
    { message: 'memory_unavailable', effect: 'unknown' },
  );
});

test('project index snooze runs as the owner that authorized it', async () => {
  const provider = new MemoryPluginHost();
  const state = createProjectIndexProvider(provider);
  const writes = [];
  const snoozedUntil = '2026-12-17T00:00:00.000Z';
  await provider.admit(admission, {
    exposes: async () => true,
    async attempt(instanceId, method, request) {
      if (method === 'memory.describe') return { status: 'returned', value: supportedDescriptor() };
      assert.equal(currentPluginCallContext(instanceId)?.userId, 'project-owner');
      writes.push(request);
      return { status: 'returned', value: snoozedUntil };
    },
  });
  provider.markReady(pluginInstanceId);
  const projectPath = '/fixture-project';
  assert.equal(await state.snoozeForOwner(projectPath, 'project-owner'), snoozedUntil);
  assert.deepEqual(writes, [{ operation: 'index.project.snooze', input: { projectPath } }]);
});

test('Expedition forwards scoped progress once and preserves the plugin result', async () => {
  const provider = new MemoryPluginHost();
  const service = createProjectBootstrapProvider(provider);
  const firstProgress = Promise.withResolvers();
  const completion = Promise.withResolvers();
  const phases = ['scanning', 'extracting', 'indexing', 'summarizing'].map((phase, phaseIndex) => ({
    phase,
    phaseIndex,
    totalPhases: 4,
    docsProcessed: phaseIndex === 3 ? 1 : 0,
    docsTotal: phaseIndex >= 2 ? 1 : 0,
    elapsedMs: phaseIndex,
  }));
  const requests = [];
  await provider.admit(admission, {
    exposes: async () => true,
    async attempt(instanceId, method, request) {
      if (method === 'memory.describe') return { status: 'returned', value: supportedDescriptor() };
      const context = currentPluginCallContext(instanceId);
      assert.equal(context?.userId, 'project-owner');
      assert.equal(context?.ownerAuthProvenance, 'strict');
      requests.push(request);
      if (request.operation === 'index.project.bootstrap') return completion.promise;
      assert.equal(request.operation, 'index.project.bootstrap.progress');
      assert.equal(request.input.runId, requests[0].input.runId);
      return { status: 'returned', value: phases.slice(0, 2) };
    },
  });
  provider.markReady(pluginInstanceId);
  const emitted = [];
  const run = service.bootstrap('/fixture-project', {
    ownerUserId: 'project-owner',
    onProgress: (progress) => {
      emitted.push(progress);
      if (emitted.length === 2) firstProgress.resolve();
    },
  });
  await firstProgress.promise;
  assert.deepEqual(emitted, phases.slice(0, 2));
  const result = {
    status: 'ready',
    docsIndexed: 1,
    durationMs: 3,
    progress: phases,
    summary: {
      projectName: 'fixture-project',
      techStack: [],
      dirStructure: [],
      coreModules: [],
      docsList: [],
      tierCoverage: { derived: 1 },
      kindCoverage: { decision: 1 },
    },
  };
  completion.resolve({ status: 'returned', value: result });
  assert.deepEqual(await run, result);
  assert.deepEqual(emitted, phases);
});

test('evidence status uses the current plugin projection and reports a disabled provider', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const provider = new MemoryPluginHost();
  const counts = {
    docs_count: 3,
    threads_count: 1,
    passages_count: 5,
    edges_count: 2,
    vectors_count: 2,
    passage_vectors_count: 4,
    last_rebuild_at: '2026-11-17',
    last_document_updated_at: '2026-11-19',
    embedding_model: 'active-model',
  };
  await app.register(evidenceRoutes, {
    evidenceStore: { getDb: () => assert.fail('status fell back to the Host database') },
    getEmbeddingService: () => ({ isReady: () => true }),
    readIndexStatus: () => provider.readIndexStatus('g1', 'owner'),
  });
  const status = () => app.inject('/api/plugins/official.memory/evidence/status');
  const disabled = await status();
  assert.equal(disabled.statusCode, 503);
  assert.equal(disabled.json().error, 'memory_unavailable');
  await provider.admit(admission, {
    exposes: async () => true,
    async attempt(_id, method, request) {
      if (method === 'memory.describe') return { status: 'returned', value: supportedDescriptor() };
      assert.deepEqual(request, { operation: 'index.status', input: { generationId: 'g1' } });
      return {
        status: 'returned',
        value: { ...counts, passageVectorsReadable: true, generationQuarantined: true },
      };
    },
  });
  provider.markReady(pluginInstanceId);
  const ready = await status();
  assert.equal(ready.statusCode, 200);
  const body = ready.json();
  assert.equal(body.healthy, true);
  assert.equal(body.passage_vectors_count, 4);
  assert.equal(body.passage_vectors_supported, false);
  assert.equal(body.last_rebuild_at, counts.last_rebuild_at);
  assert.equal(body.last_document_updated_at, counts.last_document_updated_at);
  assert.equal('generationQuarantined' in body, false);
  provider.deactivate(pluginInstanceId);
  assert.equal((await status()).statusCode, 503);
});

test('memory route only invokes a ready compatible provider and preserves the action effect boundary', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const provider = new MemoryPluginHost();
  const history = [];
  const actions = {
    exposes: async () => true,
    async attempt(instanceId, method, params) {
      history.push({ method, params });
      if (method === 'memory.describe') return { status: 'returned', value: supportedDescriptor() };
      const context = currentPluginCallContext(instanceId);
      assert.equal(context?.userId, 'owner');
      assert.equal(context?.threadId, 'default');
      return { status: 'failed', effect: 'unknown', error: new Error('provider did not report settlement') };
    },
  };
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session-user'];
  });
  await app.register(memoryRoutes, {
    memoryStore: createMemoryRouteProvider(provider),
    deploymentOwnerUserId: 'owner',
  });
  const write = (userId = 'owner') =>
    app.inject({
      method: 'POST',
      url: '/api/plugins/official.memory/kv',
      headers: { 'x-test-session-user': userId },
      payload: { threadId: 'default', key: 'drink', value: 'oolong', updatedBy: 'user' },
    });

  assert.equal((await write('another-user')).statusCode, 403);
  assert.deepEqual((await write()).json(), { error: 'memory_unavailable', effect: 'not_started' });
  await provider.admit(admission, actions);
  assert.deepEqual((await write()).json(), { error: 'memory_unavailable', effect: 'not_started' });
  provider.markReady(pluginInstanceId);
  const unknown = await write();
  assert.equal(unknown.statusCode, 503);
  assert.deepEqual(unknown.json(), { error: 'memory_unavailable', effect: 'unknown' });
  provider.deactivate(pluginInstanceId);
  assert.deepEqual((await write()).json(), { error: 'memory_unavailable', effect: 'not_started' });
  assert.deepEqual(
    history.map(({ method }) => method),
    ['memory.describe', 'memory.dispatch'],
  );
});

test('memory admission probes replacements on the same installation and rejects unverified archives', async () => {
  const provider = new MemoryPluginHost();
  let offered = supportedDescriptor();
  const actions = {
    exposes: async () => true,
    attempt: async () => ({ status: 'returned', value: offered }),
  };
  await provider.admit(admission, actions);
  provider.markReady(pluginInstanceId);
  provider.deactivate(pluginInstanceId);
  offered = { ...offered, storageFormat: 2 };
  await assert.rejects(provider.admit(admission, actions), /storageFormat 2/);
  const complete = supportedDescriptor();
  offered = { ...complete, operations: complete.operations.filter((operation) => operation !== 'profile.get') };
  await assert.rejects(provider.admit(admission, actions), /missing operations: profile.get/);
  provider.markReady(pluginInstanceId);
  assert.equal(provider.isReady(), false);
  await assert.rejects(
    provider.admit(
      { ...admission, packageRecord: { ...admission.packageRecord, provenance: { kind: 'local-archive' } } },
      actions,
    ),
    /verified official package/,
  );
});

test('Matter uses the verified callback actor and validates plugin replies at the Host boundary', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const provider = new MemoryPluginHost();
  const actor = {
    userId: 'owner',
    catId: 'opus',
    threadId: 'thread',
    invocationId: 'verified-invocation',
    originTriggerMessageId: 'trigger',
    assertCurrent: async () => {},
  };
  app.addHook('preHandler', async (request) => {
    if (request.headers['x-test-verified'] === 'yes') request.callbackAuth = actor;
  });
  const changed = [];
  registerCallbackMatterMemoryRoutes(
    app,
    createMatterRouteProvider(provider, (userId) => changed.push(userId)),
  );
  const headers = { 'x-test-verified': 'yes', 'x-cat-cafe-user': 'spoofed-owner' };
  let writeResult = { outcome: 'applied' };
  const catalog = () => app.inject({ url: '/api/callbacks/memory-matters?limit=2', headers });
  assert.deepEqual((await catalog()).json(), { error: 'matter_memory_unavailable', effect: 'not_started' });

  const history = [];
  await provider.admit(admission, {
    exposes: async () => true,
    async attempt(instanceId, method, request) {
      if (method === 'memory.describe') return { status: 'returned', value: supportedDescriptor() };
      const caller = currentPluginCallContext(instanceId);
      assert.equal(caller.userId, 'owner');
      assert.equal(caller.catId, 'opus');
      assert.equal(caller.originTriggerMessageId, 'trigger');
      await caller.assertCurrent();
      history.push(request.operation);
      const value = {
        'matter.catalog': { items: [], unexpected: 'stripped' },
        'matter.read_for_invocation': { status: 'rejected', code: 'stale_revision' },
        'matter.write': writeResult,
      }[request.operation];
      return { status: 'returned', value };
    },
  });
  provider.markReady(pluginInstanceId);
  assert.deepEqual((await catalog()).json(), { items: [] });
  const stale = await app.inject({ url: '/api/callbacks/memory-matters/matter-1', headers });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error, 'stale_revision');
  const write = () =>
    app.inject({
      method: 'POST',
      url: '/api/callbacks/memory-matters/write',
      headers,
      payload: { operation: 'create', requestId: 'new-request', title: 'New matter', summary: 'Test data' },
    });
  const invalid = await write();
  assert.equal(invalid.statusCode, 503);
  assert.deepEqual(invalid.json(), { error: 'matter_memory_unavailable', effect: 'unknown' });
  assert.deepEqual(changed, []);
  writeResult = { outcome: 'applied', matter: { matterId: 'matter-1', revision: 1, status: 'active' } };
  assert.equal((await write()).statusCode, 201);
  assert.deepEqual(changed, ['owner']);
  assert.deepEqual(history, ['matter.catalog', 'matter.read_for_invocation', 'matter.write', 'matter.write']);
});

test('an action can detect replacement of the same instance while its request is in flight', async () => {
  const provider = new MemoryPluginHost();
  const actions = {
    exposes: async () => true,
    async attempt(instanceId, method) {
      if (method === 'memory.describe') return { status: 'returned', value: supportedDescriptor() };
      const original = currentPluginCallContext(instanceId);
      provider.deactivate(instanceId);
      await provider.admit(admission, actions);
      provider.markReady(instanceId);
      await assert.rejects(original.assertCurrent(), /memory_activation_changed/);
      return { status: 'failed', effect: 'unknown', error: new Error('activation changed') };
    },
  };
  await provider.admit(admission, actions);
  provider.markReady(pluginInstanceId);
  const result = await provider.attempt(
    { operation: 'kv.get', input: { threadRef: 'thread', key: 'record' } },
    { userId: 'owner', catId: 'user', threadId: 'thread', invocationId: 'call', assertCurrent: async () => {} },
  );
  assert.equal(result.effect, 'unknown');
});

test('memory source coordinates and public reply policy are bound to the current Host call', async () => {
  const messageStore = new MessageStore();
  const threadStore = new ThreadStore();
  const thread = threadStore.create('owner', 'Memory source');
  const message = messageStore.append({
    from: { kind: 'user', userId: 'owner' },
    userId: 'owner',
    threadId: thread.id,
    content: 'A source for memory',
    mentions: [],
    timestamp: 100,
    visibility: 'whisper',
    whisperTo: ['opus'],
    metadata: { providerModel: 'private' },
  });
  const port = createMemorySourceHost({ pluginInstanceId, messageStore, threadStore, assertActivation() {} });
  const read = (userId, publicReply = false) =>
    withPluginCallContext(
      pluginInstanceId,
      {
        userId,
        threadId: thread.id,
        catId: 'user',
        invocationId: 'call',
        assertCurrent: async () => {},
        originTriggerMessageId: message.id,
        publicReply,
      },
      async () => ({
        message: await port.readMessage(thread.id, message.id),
        trigger: await port.currentTrigger(),
      }),
    );

  await assert.rejects(port.readMessage(thread.id, message.id), /memory_source_access_denied/);
  assert.deepEqual(await read('other-owner'), { message: null, trigger: { status: 'unavailable' } });
  assert.deepEqual(await read('owner', true), { message: null, trigger: { status: 'unavailable' } });
  const source = await read('owner');
  assert.equal(source.message?.content, 'A source for memory');
  assert.equal(source.message?.metadata, undefined);
  assert.deepEqual(source.trigger, { status: 'scoped', messageId: message.id, threadId: thread.id });
});

test('memory dispatch binds embedding to the dispatched search and its Host cancellation signal', async () => {
  const provider = new MemoryPluginHost();
  const observed = [];
  await provider.admit(admission, {
    exposes: async () => true,
    async attempt(instanceId, method) {
      if (method === 'memory.describe') return { status: 'returned', value: supportedDescriptor() };
      const scope = currentPluginCallContext(instanceId);
      observed.push({ search: scope?.memorySearch, signal: scope?.signal });
      return { status: 'returned', value: null };
    },
  });
  provider.markReady(pluginInstanceId);
  const caller = {
    userId: 'owner',
    catId: 'user',
    threadId: 'thread',
    invocationId: 'search',
    assertCurrent: async () => {},
    memorySearch: { query: 'an unrelated query' },
  };
  const controller = new AbortController();
  await provider.attempt(
    { operation: 'search.query', input: { query: '  evidence query  ', options: {} } },
    caller,
    controller.signal,
  );
  await provider.attempt({ operation: 'kv.get', input: { threadRef: 'thread', key: 'one' } }, caller);
  assert.equal(observed[0].search.query, 'evidence query');
  assert.equal(observed[0].search.signal, observed[0].signal);
  assert.equal(observed[0].signal.aborted, false);
  controller.abort();
  assert.equal(observed[0].signal.aborted, true);
  assert.equal(observed[1].search, undefined);
});

test('workbench search validates the response and binds query cancellation to the approved plugin', async () => {
  const provider = new MemoryPluginHost();
  const input = { query: 'synthetic query', options: { scope: 'docs', mode: 'hybrid', depth: 'summary', limit: 11 } };
  const controller = new AbortController();
  const hit = { anchor: 'D1', kind: 'architecture', sourcePath: 'design.md', sourceHash: 'source' };
  let value = { hits: [{ ...hit, snippet: 'use only canonical document text' }], degraded: true };
  let boundSearchSignal;
  await provider.admit(admission, {
    exposes: async () => true,
    async attempt(instanceId, method, request) {
      if (method === 'memory.describe') return { status: 'returned', value: supportedDescriptor() };
      assert.equal(method, 'memory.dispatch');
      assert.deepEqual(request, { operation: 'search.query', input });
      const caller = currentPluginCallContext(instanceId);
      assert.equal(caller?.userId, 'owner');
      assert.equal(caller?.memorySearch?.query, input.query);
      assert.ok(caller?.signal);
      assert.equal(caller.memorySearch.signal, caller.signal);
      boundSearchSignal = caller.signal;
      return { status: 'returned', value };
    },
  });
  provider.markReady(pluginInstanceId);
  assert.deepEqual(await provider.searchDocuments(input, 'owner', controller.signal), { hits: [hit], degraded: true });
  value = { hits: [{ anchor: 12 }], degraded: false };
  await assert.rejects(provider.searchDocuments(input, 'owner', controller.signal), /memory_unavailable/);
  controller.abort();
  assert.equal(boundSearchSignal?.aborted, true);
  await assert.rejects(async () => provider.searchDocuments(input, 'owner', controller.signal), { name: 'AbortError' });
});
