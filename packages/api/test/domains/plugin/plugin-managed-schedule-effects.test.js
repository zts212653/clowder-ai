import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { scheduleTask } from '../../../dist/domains/plugin/declared/declared-schedule-task.js';
import {
  ensureOwnerSystemThread,
  ownerSystemThreadId,
} from '../../../dist/domains/plugin/host-surface/conversation/owner-system-thread.js';
import { createPluginManagedThreads } from '../../../dist/domains/plugin/host-surface/conversation/plugin-managed-threads.js';
import { createPluginDocumentEncoder } from '../../../dist/domains/plugin/host-surface/neutral/plugin-document-encoder.js';
import { createConfiguredEmbeddingClient } from '../../../dist/domains/services/embedding-client-selection.js';
import { createDeliverFn } from '../../../dist/infrastructure/scheduler/delivery.js';

const owner = 'managed-ops-owner';
const pluginId = 'fixture.managed-operations';
const instance = 'fixture-managed-operations-instance';
const channel = { channel: 'operations' };
const schedules = new Map([['admitted', 'effects.commit']]);

test('declared managed notices reuse canonical scheduler history and exact owner-owned channel', async () => {
  const threads = new ThreadStore();
  const messages = new MessageStore();
  const broadcast = [];
  const deliver = createDeliverFn({
    messageStore: messages,
    socketManager: { broadcastToRoom: (...entry) => broadcast.push(entry) },
  });
  const active = new AbortController();
  const threadId = ownerSystemThreadId(owner, 'memory_ops');
  assert.equal(threadId, 'thread_memory_ops_9d32de7e96a68cb459106cc3');
  assert.notEqual(ownerSystemThreadId('other-owner', 'memory_ops'), threadId);
  assert.notEqual(ownerSystemThreadId(owner, 'collective_channel'), threadId);
  const managed = createPluginManagedThreads({
    pluginInstanceId: instance,
    ownerUserId: owner,
    assertCurrent: async () => active.signal.throwIfAborted(),
    profile: {
      channels: new Map([
        [
          'operations',
          {
            threadId,
            ensure: async () => {
              await ensureOwnerSystemThread(threads, owner, 'memory_ops', 'Operations');
            },
          },
        ],
      ]),
      schedules,
      authorizeOwnerEnsure: (key, caller) => caller.catId === 'user' && caller.managedThreadChannel === key,
    },
  });
  assert.equal(await managed.get(channel), threadId);
  await assert.rejects(managed.ensure(channel), /requires an admitted owner or declared schedule/);
  const requester = {
    catId: 'user',
    userId: owner,
    threadId: 'default',
    invocationId: 'settings',
    async assertCurrent() {},
    assertWriteCurrent() {},
  };
  await assert.rejects(
    withPluginCallContext(instance, requester, () => managed.ensure(channel)),
    /requires an admitted owner/,
  );
  assert.equal(
    await withPluginCallContext(instance, { ...requester, managedThreadChannel: channel.channel }, () =>
      managed.ensure(channel),
    ),
    threadId,
  );
  assert.equal((await threads.get(threadId))?.systemKind, 'memory_ops');
  assert.deepEqual(
    threads.list(owner).map(({ id }) => id),
    [threadId],
  );
  threads.updateTitle(threadId, 'Custom title');
  assert.equal(await ensureOwnerSystemThread(threads, owner, 'memory_ops', 'Operations'), threadId);
  assert.equal((await threads.get(threadId))?.title, 'Custom title');
  threads.updateTitle(threadId, ' ');
  threads.softDelete(threadId);
  assert.equal(await ensureOwnerSystemThread(threads, owner, 'memory_ops', 'Operations'), threadId);
  assert.equal((await threads.get(threadId))?.title, 'Operations');
  assert.equal((await threads.get(threadId))?.deletedAt, null);
  assert.deepEqual(
    threads.list(owner).map(({ id }) => id),
    [threadId],
  );
  const notice = { ...channel, content: 'Existing visible diagnostics', idempotencyKey: 'fixed-attempt' };
  await assert.rejects(managed.publishScheduledNotice(notice), /admitted schedule delivery/);
  const makeTask = (id) =>
    scheduleTask(
      { instance: { pluginInstanceId: instance }, packageRecord: { pluginId } },
      {
        id,
        action: { method: 'effects.commit' },
        schedule: { kind: 'interval', everyMs: 60_000 },
        policy: { overlap: 'skip', timeoutMs: 1000 },
      },
      async () => {
        await assert.rejects(managed.publishScheduledNotice({ ...notice, threadId: 'foreign' }));
        const one = await managed.publishScheduledNotice(notice);
        assert.equal(await managed.publishScheduledNotice(notice), one);
      },
      active.signal,
    );
  const ctx = { occurrenceId: 'bound-occurrence', signal: new AbortController().signal, deliver };
  await assert.rejects(makeTask('ungranted').run.execute({}, 'ungranted', ctx), /admitted schedule delivery/);
  await makeTask('admitted').run.execute({}, 'admitted', ctx);
  const [message] = await messages.getByThread(threadId, 5, owner);
  assert.equal((await messages.getByThread(threadId, 5, owner)).length, 1);
  assert.deepEqual(message.from, { kind: 'system', service: 'scheduler' });
  assert.equal(message.userId, 'scheduler');
  assert.equal(message.content, notice.content);
  assert.equal(broadcast[0][0], 'thread:' + threadId);
});

test('document encoding binds the existing provider and target to an active declared occurrence', async () => {
  const active = new AbortController();
  const run = new AbortController();
  const input = { text: 'Exact canonical document' };
  const calls = [];
  let model = {
    modelId: 'fixture-documents',
    modelRev: '1',
    dim: 2,
    generationId: 'g0',
    queryInstruction: 'query only',
  };
  let replaceServiceOnEncode = false;
  const service = {
    isReady: () => true,
    getModelInfo: () => model,
    async embed(texts, signal) {
      signal.throwIfAborted();
      calls.push(texts);
      if (replaceServiceOnEncode) currentService = { ...service };
      return [Float32Array.from([1, 0])];
    },
  };
  let currentService = service;
  const encoder = createPluginDocumentEncoder({
    pluginInstanceId: instance,
    assertCurrent: async () => active.signal.throwIfAborted(),
    profile: { schedules, getService: () => currentService },
  });
  await assert.rejects(encoder.encode(input), /requires an admitted schedule/);
  let prior;
  const task = scheduleTask(
    { instance: { pluginInstanceId: instance }, packageRecord: { pluginId } },
    {
      id: 'admitted',
      action: { method: 'effects.commit' },
      schedule: { kind: 'interval', everyMs: 60_000 },
      policy: { overlap: 'skip', timeoutMs: 1000 },
    },
    async (_instance, _method, phase) => {
      if (phase === 'new') {
        assert.equal(await encoder.isCurrent({ bindingId: prior }), false);
        return;
      }
      const encoded = await encoder.encode(input);
      assert.deepEqual(calls[0], [input.text]);
      assert.equal(encoded.model.queryInstruction, undefined);
      assert.deepEqual(encoded.vector, [1, 0]);
      prior = encoded.bindingId;
      assert.equal(await encoder.isCurrent({ bindingId: prior }), true);
      model = { ...model, modelRev: '2' };
      assert.equal(await encoder.isCurrent({ bindingId: prior }), false);
      replaceServiceOnEncode = true;
      assert.equal(await encoder.encode(input), null);
      run.abort();
      await assert.rejects(encoder.encode(input), { name: 'AbortError' });
    },
    active.signal,
  );
  await task.run.execute('first', 'admitted', { occurrenceId: 'model-first', signal: run.signal });
  await task.run.execute('new', 'admitted', { occurrenceId: 'model-second', signal: active.signal });
});

test('configured document encoder cancels replaced transports without an index store', async () => {
  const attempts = [];
  const client = createConfiguredEmbeddingClient((config) => {
    const attempt = { signal: undefined, disposed: false, release: undefined, service: null };
    attempt.service = {
      isReady: () => !attempt.disposed,
      getModelInfo: () => ({
        modelId: config.embedModel,
        modelRev: 'test',
        dim: config.embedDim,
        generationId: config.generationId,
      }),
      load: (signal) =>
        new Promise((resolve) => {
          attempt.signal = signal;
          attempt.release = resolve;
        }),
      dispose: () => {
        attempt.disposed = true;
      },
    };
    attempts.push(attempt);
    return attempt.service;
  });
  const initial = client.activate('on');
  const replacement = client.activate('shadow');
  assert.equal(attempts[0].signal.aborted, true);
  assert.equal(attempts[0].disposed, true);
  attempts[0].release();
  attempts[1].release();
  await Promise.all([initial, replacement]);
  assert.equal(client.getService(), attempts[1].service);
  client.deactivate();
  assert.equal(attempts[1].signal.aborted, true);
  assert.equal(client.getService(), undefined);
});
