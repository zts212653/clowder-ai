import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryThreadOverviewCueSource } from '../../../dist/domains/plugin/host-surface/memory/cue/memory-thread-overview-provider.js';
import {
  createMemoryThreadOverviewPort,
  readCurrentThreadOverviewOpening,
} from '../../../dist/domains/plugin/host-surface/memory/cue/memory-thread-overview-source.js';

const owner = 'overview-owner';
const catId = 'overview-consumer';
const pluginInstanceId = 'thread-overview-fixture';

function fixture(overrides = {}) {
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const openingThread = threadStore.create(owner, 'Opening');
  const history = threadStore.create(owner, 'Historical subject');
  const foreign = threadStore.create('other-owner', 'Private foreign title');
  const controller = new AbortController();
  let enabled = true;
  let sequence = 0;
  function append(threadId, content, options = {}) {
    return messageStore.append({
      threadId,
      userId: owner,
      from: { kind: 'user', userId: owner },
      content,
      timestamp: ++sequence,
      mentions: [],
      ...options,
    });
  }
  const port = createMemoryThreadOverviewPort({
    pluginInstanceId,
    assertActivation() {},
    projectRoot: process.cwd(),
    ownerUserId: owner,
    threadStore,
    messageStore,
    agentRegistry: {},
    executions: {},
    readPreference: () => ({ enabled, curatorCatId: 'codex6-luna' }),
    ...overrides,
  });
  function withScope(grant, work, overrides = {}) {
    return withPluginCallContext(
      pluginInstanceId,
      {
        userId: owner,
        threadId: openingThread.id,
        catId,
        invocationId: 'exact-owner-turn',
        memoryThreadOverview: { ...grant, signal: controller.signal },
        assertCurrent: async () => {},
        ...overrides,
      },
      work,
    );
  }
  return {
    openingThread,
    history,
    foreign,
    messageStore,
    threadStore,
    controller,
    port,
    append,
    withScope,
    disable() {
      enabled = false;
    },
  };
}

test('F321 Native opens only on the first published Owner message, counting an earlier queued predecessor', async () => {
  const f = fixture();
  const opening = f.append(f.openingThread.id, 'Exact Owner opening. \n');
  const later = f.append(f.openingThread.id, 'Later prompt');
  await f.withScope({ kind: 'opening', sourceMessageId: opening.id }, async () => {
    const source = await f.port.readOpening();
    assert.equal(source.id, opening.id);
    assert.deepEqual(source.parts, [{ heading: '[Body author user]', text: opening.content }]);
    const directory = await f.port.listReadableThreads();
    assert.ok(directory.some((thread) => thread.threadId === f.history.id));
    assert.ok(!directory.some((thread) => thread.threadId === f.foreign.id || thread.threadId === f.openingThread.id));
  });
  await f.withScope({ kind: 'opening', sourceMessageId: later.id }, async () => {
    assert.equal(await f.port.readOpening(), null);
    assert.deepEqual(await f.port.listReadableThreads(), []);
  });
  await assert.rejects(f.port.readOpening(), /access_denied/);
  await assert.rejects(
    f.withScope({ kind: 'opening', sourceMessageId: opening.id }, () => f.port.readOpening(), {
      userId: 'other-owner',
    }),
    /access_denied/,
  );
  const queue = f.threadStore.create(owner, 'Queued opening');
  f.append(queue.id, 'Earlier queued Owner', { deliveryStatus: 'queued' });
  const alreadyVisible = f.append(queue.id, 'Later but already published');
  assert.equal(
    await readCurrentThreadOverviewOpening({
      messageStore: f.messageStore,
      threadStore: f.threadStore,
      threadId: queue.id,
      ownerUserId: owner,
      sourceMessageId: alreadyVisible.id,
    }),
    null,
  );
  f.messageStore.softDelete(opening.id, owner);
  await f.withScope({ kind: 'opening', sourceMessageId: opening.id }, async () => {
    assert.equal(await f.port.readOpening(), null);
  });
});

test('F321 Native historical lookup fences Owner and target and excludes withdrawn and whisper bodies', async () => {
  const f = fixture();
  const visible = f.append(f.history.id, 'Public registered timeline fact');
  const withdrawn = f.append(f.history.id, 'Deleted body must stay out');
  const whisper = f.append(f.history.id, 'Whisper must stay out', { visibility: 'whisper', whisperTo: [catId] });
  f.messageStore.softDelete(withdrawn.id, owner);
  f.disable();

  await f.withScope({ kind: 'read', threadId: f.history.id }, async () => {
    assert.deepEqual(await f.port.readThread({ threadId: f.history.id }), {
      threadId: f.history.id,
      title: f.history.title,
    });
    const result = await f.port.readRecentMessages({ threadId: f.history.id });
    assert.deepEqual(result.rows, [
      {
        messageId: visible.id,
        speaker: 'user',
        text: visible.content,
        consumerReadable: true,
      },
    ]);
    assert.equal(await f.port.hasReadableSources({ threadId: f.history.id, messageIds: [visible.id] }), true);
    assert.equal(await f.port.hasReadableSources({ threadId: f.history.id, messageIds: [whisper.id] }), false);
    assert.equal(await f.port.hasReadableSources({ threadId: f.history.id, messageIds: [withdrawn.id] }), false);
    await assert.rejects(f.port.readThread({ threadId: f.foreign.id }), /access_denied/);
    await assert.rejects(f.port.invokeNative({ prompt: 'arbitrary', instructions: 'arbitrary' }), /access_denied/);
  });
});

test('F321 Native runs the configured curator with exact recall purpose and relays abort across rounds', async () => {
  const calls = [];
  let finish;
  let started;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  const blocked = new Promise((resolve) => {
    finish = resolve;
  });
  const provider = { catId: 'codex6-luna', model: 'fixture-model' };
  const f = fixture({
    resolveProvider(_root, selected, _registry, execution) {
      assert.equal(selected, provider.catId);
      assert.equal(execution.ownerUserId, owner);
      assert.equal(execution.sourceThreadId, f.openingThread.id);
      assert.equal(execution.purpose, 'recall');
      return provider;
    },
    async invokeProvider({ prompt, instructions, signal, userId, provider: invoked }) {
      assert.equal(userId, owner);
      assert.equal(invoked, provider);
      assert.equal(signal, f.controller.signal);
      calls.push({ prompt, instructions });
      if (calls.length === 2) {
        started();
        await blocked;
      }
      return { text: 'native output', success: true, modelId: provider.model, elapsedMs: 7, usage: { inputTokens: 5 } };
    },
  });
  const opening = f.append(f.openingThread.id, 'First actual Owner source');
  const scope = { kind: 'opening', sourceMessageId: opening.id };
  const first = await f.withScope(scope, () =>
    f.port.invokeNative({ prompt: 'full directory', instructions: 'readonly' }),
  );
  assert.deepEqual(first, {
    text: 'native output',
    success: true,
    modelId: 'fixture-model',
    elapsedMs: 7,
    usage: { inputTokens: 5 },
  });
  const pending = f.withScope(scope, () => f.port.invokeNative({ prompt: 'full overview', instructions: 'readonly' }));
  await entered;
  f.controller.abort(new Error('Owner stopped the opening'));
  finish();
  await assert.rejects(pending, /Owner stopped the opening/);
  await assert.rejects(
    f.withScope(scope, () => f.port.invokeNative({ prompt: 'must not run', instructions: 'readonly' })),
    /Owner stopped the opening/,
  );
  assert.deepEqual(calls, [
    { prompt: 'full directory', instructions: 'readonly' },
    { prompt: 'full overview', instructions: 'readonly' },
  ]);
});

test('F321 facade binds the original opening and drill to the verified turn and revision', async () => {
  const f = fixture();
  const first = f.append(f.openingThread.id, 'New Owner work');
  const revision = 'a'.repeat(64);
  const scope = { ownerUserId: owner, threadId: f.openingThread.id, invocationId: 'real-invocation' };
  const historical = {
    threadId: f.history.id,
    title: 'Historical title',
    summary: 'Canonical overview',
    revision,
    directoryLine: 'Historical comparison',
    sources: [{ threadId: f.history.id, messageId: 'cited-message' }],
    legacy: false,
  };
  const dispatch = [];
  const source = createMemoryThreadOverviewCueSource({
    ownerUserId: owner,
    threadStore: f.threadStore,
    messageStore: f.messageStore,
    enabled: () => true,
    provider: {
      async attempt(input, caller) {
        dispatch.push({ input, caller });
        if (input.operation === 'cue.thread_overview.resolve') {
          return {
            status: 'succeeded',
            value: {
              status: 'ready',
              records: [
                {
                  overview: historical,
                  reason: 'Original association',
                  background: 'Supported fact',
                  sourceIds: ['cited-message'],
                },
              ],
            },
          };
        }
        return { status: 'succeeded', value: { status: 'ok', payload: { ...historical, caution: 'Historical lead' } } };
      },
    },
  });
  const seed = await source.prepareOpportunity({
    ownerUserId: owner,
    threadId: scope.threadId,
    sourceMessageId: first.id,
    occurredAt: 100,
  });
  assert.equal(seed.payload.sourceMessageId, first.id);
  const envelopes = await source.resolve(
    { ...seed, scope, v: 1, opportunityId: 'fixture-opportunity' },
    {
      now: 200,
      expiresAt: 300,
      consumerCatId: catId,
      createDrillHandle: () => 'verified-drill',
    },
  );
  assert.equal(envelopes[0].scope.invocationId, scope.invocationId);
  assert.equal(envelopes[0].source.revision, revision);
  assert.match(envelopes[0].summary, /Supported fact/);
  const resolveCaller = dispatch[0].caller;
  assert.equal(resolveCaller.originTriggerMessageId, first.id);
  assert.equal(resolveCaller.memoryThreadOverview.sourceMessageId, first.id);
  assert.equal(resolveCaller.invocationId, scope.invocationId);

  const read = await source.read({
    scope,
    ownerUserId: owner,
    consumerCatId: catId,
    anchor: envelopes[0].source.anchor,
    expectedRevision: revision,
  });
  assert.equal(read.status, 'ok');
  assert.deepEqual(dispatch[1].input, {
    operation: 'cue.thread_overview.read',
    input: { threadId: f.history.id, expectedRevision: revision },
  });
  assert.deepEqual(dispatch[1].caller.memoryThreadOverview, { kind: 'read', threadId: f.history.id });
  assert.equal(dispatch[1].caller.threadId, f.openingThread.id);
  assert.equal(dispatch[1].caller.invocationId, scope.invocationId);
});
