import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryDescriptor } from '@clowder-ai/plugin-memory-contract';
import Fastify from 'fastify';
import { createMemoryIndexSources } from '../dist/domains/cats/services/session/memory/memory-index-sources.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { currentPluginCallContext, withPluginCallContext } from '../dist/domains/plugin/carrier/plugin-call-context.js';
import { createEventMemoryProvider } from '../dist/domains/plugin/host-surface/memory/event-memory-provider.js';
import {
  MEMORY_HOST_REQUIRED_OPERATIONS,
  MemoryPluginHost,
} from '../dist/domains/plugin/host-surface/memory/memory-plugin-host.js';
import { createMemorySourceHost } from '../dist/domains/plugin/host-surface/memory/memory-source-host.js';
import {
  createProjectBootstrapProvider,
  createProjectIndexProvider,
} from '../dist/domains/plugin/host-surface/memory/project-index-provider.js';
import { eventsRoutes } from '../dist/routes/events.js';
import { evidenceRoutes } from '../dist/routes/evidence.js';
import { memoryRoutes } from '../dist/routes/memory.js';
import { createMatterRouteProvider, readMatterOpeningPrompt } from '../dist/routes/memory-matter-provider.js';
import { registerCallbackMatterMemoryRoutes } from '../dist/routes/memory-matter-routes.js';
import { createMemoryRouteProvider } from '../dist/routes/memory-route-provider.js';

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

test('first Memory activation drains the embedded writer and stop restores Host ownership', async () => {
  const provider = new MemoryPluginHost();
  assert.equal(provider.canUseHostMemory(), true);
  const inFlight = Promise.withResolvers();
  const embedded = provider.runHostMemory(() => inFlight.promise);
  let drained = false;
  const switching = provider.beginMemoryStart(admission).then(() => {
    drained = true;
  });
  await assert.rejects(
    provider.runHostMemory(() => assert.fail('new embedded writer was admitted')),
    {
      effect: 'not_started',
    },
  );
  assert.equal(provider.usesLegacyRecallProtection(), false);
  assert.equal(drained, false);
  inFlight.resolve('written');
  assert.equal(await embedded, 'written');
  await switching;

  provider.finishMemoryStart(pluginInstanceId);
  assert.equal(provider.canUseHostMemory(), true, 'failed start returns to the original owner');
  await provider.beginMemoryStart(admission);
  await provider.admit(admission, {
    exposes: async () => true,
    async attempt() {
      return { status: 'returned', value: supportedDescriptor() };
    },
  });
  provider.markReady(pluginInstanceId);
  provider.finishMemoryStart(pluginInstanceId);
  assert.equal(provider.canUseHostMemory(), false);
  provider.beginStop(pluginInstanceId);
  assert.equal(provider.usesLegacyRecallProtection(), false);
  // finishStop is async: it drains pending plugin calls before clearing the stop-pending fence.
  // Not awaiting it leaves recallStopPending set, which suppresses the Host takeover — the old test
  // relied on exactly that and could never observe the new contract.
  await provider.finishStop(pluginInstanceId);
  assert.equal(provider.usesLegacyRecallProtection(), true);
  assert.equal(provider.canUseHostMemory(), true, 'Host takes memory ownership back after a successful stop');
  await provider.runHostMemory(() => 'host-resumed');
  assert.equal(
    await provider.runHostMemory(() => 'host-write'),
    'host-write',
    'the embedded writer accepts work again once the plugin is fully stopped',
  );
});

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
  assert.equal(provider.canUseHostMemory(), true);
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
  assert.equal(provider.canUseHostMemory(), true);
  await provider.admit(admission, roleAware);
  provider.markReady(pluginInstanceId);
  assert.equal(provider.isReady(), true);
  assert.equal(provider.canUseHostMemory(), false);
});

test('a plugin call that never settles during stop keeps host writes refused — takeover never half-activates', async () => {
  // Stop-failure refusal invariant: finishStop drains #pendingCalls. A plugin call that never
  // settles leaves the stop-pending fence standing forever. The failure mode being locked out is
  // silent host takeover while the plugin's writes are still in flight — writes could interleave
  // and corrupt the ownership contract. Assert: host writes stay refused and finishStop never
  // resolves as long as the in-flight plugin call is unsettled; once it settles, takeover completes.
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
  assert.equal(provider.canUseHostMemory(), false, 'host memory is already fenced at beginStop');

  let stopSettled = false;
  const stopping = provider.finishStop(pluginInstanceId).then(() => {
    stopSettled = true;
  });
  // Let the microtask queue drain; the drain must still be waiting on the unsettled plugin call.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stopSettled, false, 'finishStop cannot settle while a plugin call is in flight');
  assert.equal(provider.canUseHostMemory(), false, 'host never takes over mid-stop');
  await assert.rejects(
    provider.runHostMemory(() => assert.fail('host write must be refused during a hung stop')),
    { effect: 'not_started' },
  );

  // When the plugin call finally settles, the drain completes and the host resumes.
  hangingCall.resolve({ status: 'returned', value: 'settled' });
  assert.deepEqual(await inFlight, { status: 'failed', effect: 'unknown', error: signal.reason });
  await stopping;
  assert.equal(stopSettled, true);
  assert.equal(provider.canUseHostMemory(), true, 'host resumes only after the last plugin write settles');
  assert.equal(await provider.runHostMemory(() => 'host-resumed'), 'host-resumed');
});

test('memory rollback drains admitted dispatch before stopping and refuses new calls', async () => {
  const provider = new MemoryPluginHost();
  const response = Promise.withResolvers();
  let calls = 0;
  await provider.admit(admission, {
    exposes: async () => true,
    async attempt(_id, method) {
      if (method === 'memory.describe') return { status: 'returned', value: supportedDescriptor() };
      if (++calls === 1) return response.promise;
      return { status: 'returned', value: 'after-rollback' };
    },
  });
  provider.markReady(pluginInstanceId);
  const request = {
    operation: 'kv.put',
    input: { threadRef: 'default', key: 'rollback-fixture', value: 'synthetic', updatedBy: 'user' },
  };
  const caller = {
    catId: 'user',
    userId: 'owner',
    threadId: 'default',
    invocationId: 'rollback-test',
    assertCurrent: async () => {},
  };
  const admitted = provider.attempt(request, caller);
  let restored = false;
  const rollback = provider.drainForRollback(async () => {
    restored = true;
    return 'restored';
  });
  const refused = await provider.attempt(request, caller);
  assert.equal(refused.status, 'failed');
  assert.equal(refused.effect, 'not_started');
  assert.equal(restored, false);
  assert.equal(calls, 1);
  await assert.rejects(
    provider.drainForRollback(async () => 'second'),
    { code: 'MEMORY_ROLLBACK_BUSY' },
  );
  response.resolve({ status: 'returned', value: 'settled' });
  assert.deepEqual(await admitted, { status: 'returned', value: 'settled' });
  assert.equal(await rollback, 'restored');
  assert.deepEqual(await provider.attempt(request, caller), { status: 'returned', value: 'after-rollback' });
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
  const status = () => app.inject('/api/evidence/status');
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
  await app.register(memoryRoutes, {
    memoryStore: createMemoryRouteProvider(provider),
    deploymentOwnerUserId: 'owner',
  });
  const write = (userId = 'owner') =>
    app.inject({
      method: 'POST',
      url: '/api/memory',
      headers: { 'x-cat-cafe-user': userId },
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
  assert.match(await readMatterOpeningPrompt(provider, actor), /当前目录不可用/);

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
        'matter.opening': 'Directory from the memory plugin',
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
  assert.equal(await readMatterOpeningPrompt(provider, actor), 'Directory from the memory plugin');
  assert.deepEqual(history, [
    'matter.catalog',
    'matter.read_for_invocation',
    'matter.write',
    'matter.write',
    'matter.opening',
  ]);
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

test('Event routes await the admitted provider under authenticated owner scope', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-test-session'] === 'verified') request.sessionUserId = 'event-owner';
  });
  const provider = new MemoryPluginHost();
  await app.register(eventsRoutes, { eventMemoryStore: createEventMemoryProvider(provider) });
  const url = '/api/memory/events?limit=1&ownerUserId=spoofed';
  const headers = { 'x-test-session': 'verified' };
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.deepEqual((await app.inject({ url, headers })).json(), { error: 'memory_unavailable', effect: 'not_started' });

  await provider.admit(admission, {
    exposes: async () => true,
    async attempt(instanceId, method, request) {
      if (method === 'memory.describe') return { status: 'returned', value: supportedDescriptor() };
      assert.equal(currentPluginCallContext(instanceId)?.userId, 'event-owner');
      assert.equal(request.operation, 'event.list');
      assert.equal(request.input.limit, 2);
      assert.ok(!('ownerUserId' in request.input));
      return { status: 'returned', value: [] };
    },
  });
  provider.markReady(pluginInstanceId);
  const result = await app.inject({ url, headers });
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json(), { events: [], meta: { count: 0, limit: 1, offset: 0, hasMore: false } });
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

test('background indexing receives the configured owner’s canonical thread evidence', async () => {
  const messageStore = new MessageStore();
  const threadStore = new ThreadStore();
  const thread = threadStore.create('custom-owner', 'Owned project');
  const game = threadStore.create('custom-owner', 'Game', 'games/example');
  const other = threadStore.create('default-user', 'Other owner');
  const seen = messageStore.append({
    from: { kind: 'user', userId: 'custom-owner' },
    userId: 'custom-owner',
    threadId: thread.id,
    content: 'Published source',
    mentions: [],
    timestamp: 100,
  });
  const source = createMemoryIndexSources({ messageStore, threadStore, ownerUserId: 'custom-owner' });
  assert.deepEqual(
    (await source.listThreads()).map(({ id }) => id),
    [thread.id],
  );
  assert.deepEqual(await source.listExcludedThreadIds(), [game.id]);
  assert.deepEqual(
    (await source.listMessages(thread.id)).map(({ id }) => id),
    [seen.id],
  );
  assert.deepEqual(await source.listMessages(other.id), []);
  assert.deepEqual(await source.listMessages(game.id), []);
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
