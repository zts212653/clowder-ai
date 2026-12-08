import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readUserPreferences, updateUserPreferences } from '../../../dist/config/user-preferences-store.js';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { withPluginScheduleContext } from '../../../dist/domains/plugin/carrier/plugin-schedule-context.js';
import { createMemoryCurationSource } from '../../../dist/domains/plugin/host-surface/memory/governance/memory-curation-source.js';

async function fixture(t) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'memory-curation-source-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const ownerUserId = 'curation-owner';
  const pluginInstanceId = 'memory-instance';
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const ownerThread = threadStore.create(ownerUserId, 'Owner timeline');
  const foreignThread = threadStore.create('other', 'Private timeline');
  const abort = new AbortController();
  const emitted = [];
  const providerInvocations = [];
  let accountIdentity = 'account-a';
  let active = true;
  let abortOnInvoke = false;
  const port = createMemoryCurationSource({
    projectRoot,
    ownerUserId,
    pluginInstanceId,
    threadStore,
    messageStore,
    agentRegistry: {},
    executions: {},
    assertActivation() {
      if (!active) throw new Error('activation revoked');
    },
    scheduleTimeZone: () => 'Asia/Shanghai',
    async deliver(event) {
      emitted.push(event);
      return 'published';
    },
    resolveProvider(root, catId, _agents, scope) {
      assert.equal(root, projectRoot);
      assert.equal(scope.ownerUserId, ownerUserId);
      assert.equal(scope.sourceThreadId, ownerThread.id);
      assert.equal(scope.purpose, 'summarize');
      return { catId, model: 'model-a', accountIdentity, service: {} };
    },
    async invokeProvider(input) {
      providerInvocations.push(input);
      if (abortOnInvoke) abort.abort(new Error('curation canceled'));
      return { text: 'response', success: true, modelId: 'model-a', elapsedMs: 25, sessionId: 'resume-next' };
    },
  });
  return {
    port,
    projectRoot,
    ownerThread,
    foreignThread,
    emitted,
    providerInvocations,
    setAccount(value) {
      accountIdentity = value;
    },
    cancelNextNative() {
      abortOnInvoke = true;
    },
    revoke() {
      active = false;
    },
    append(thread, timestamp, content, fields = {}) {
      return messageStore.append({
        threadId: thread.id,
        userId: ownerUserId,
        from: { kind: 'user', userId: ownerUserId },
        timestamp,
        content,
        mentions: [],
        ...fields,
      });
    },
    owner(operation, work, overrides = {}) {
      return withPluginCallContext(
        pluginInstanceId,
        {
          userId: ownerUserId,
          catId: 'user',
          threadId: ownerThread.id,
          invocationId: 'request',
          memoryPrivateOwnerAccess: true,
          memoryCuration: operation,
          assertCurrent: async () => {},
          ...overrides,
        },
        work,
      );
    },
    schedule(work, contributionId = 'summary-compact') {
      return withPluginScheduleContext(
        {
          pluginInstanceId,
          contributionId,
          occurrenceId: 'fixture-occurrence',
          signal: abort.signal,
        },
        work,
      );
    },
  };
}

test('curation preference and status use separate exact Owner operations', async (t) => {
  const f = await fixture(t);
  const { port } = f;
  updateUserPreferences(f.projectRoot, (current) => ({
    ...current,
    bubbleDefaults: { cliOutput: 'collapsed' },
  }));
  await assert.rejects(port.readPreference(), /access_denied/);
  await assert.rejects(f.owner('config.get', port.readPreference, { userId: 'other' }), /access_denied/);
  await assert.rejects(
    f.owner('config.get', port.readPreference, { memoryPrivateOwnerAccess: false }),
    /access_denied/,
  );
  await assert.rejects(
    f.owner('config.get', () => port.operationsThread({ ensure: true })),
    /access_denied/,
  );
  await assert.rejects(
    f.owner('config.set', () => port.listThreads()),
    /access_denied/,
  );
  await assert.rejects(
    f.owner('status', () => port.writePreference({ enabled: true })),
    /access_denied/,
  );
  await assert.rejects(
    f.schedule(() => port.writePreference({ enabled: false })),
    /schedule_preference_denied/,
  );
  const systemThreadId = await f.owner('config.set', async () => {
    await port.writePreference({ enabled: true, startedAt: 120, curatorCatId: 'curator' });
    return port.operationsThread({ ensure: true });
  });
  assert.equal(systemThreadId, await f.owner('config.get', () => port.operationsThread({ ensure: false })));
  assert.deepEqual(readUserPreferences(f.projectRoot), {
    bubbleDefaults: { cliOutput: 'collapsed' },
    memoryCuration: { enabled: true, startedAt: 120, curatorCatId: 'curator' },
  });
  const published = f.append(f.ownerThread, 130, 'visible');
  const hidden = f.append(f.foreignThread, 131, 'foreign');
  await f.owner('status', async () => {
    const threads = await port.listThreads();
    assert.ok(threads.some(({ id }) => id === f.ownerThread.id));
    assert.ok(threads.some(({ id }) => id === systemThreadId));
    assert.ok(!threads.some(({ id }) => id === f.foreignThread.id));
    assert.equal(await port.hasStatusSource({ threadId: f.ownerThread.id, messageId: published.id }), true);
    assert.equal(await port.hasStatusSource({ threadId: f.foreignThread.id, messageId: hidden.id }), false);
  });
  f.revoke();
  await assert.rejects(f.owner('config.get', port.readPreference), /activation revoked/);
});

test('the scheduled reader bounds historical pages and leaves pre-enable and private bodies out of live inputs', async (t) => {
  const f = await fixture(t);
  const {
    port,
    ownerThread: { id: threadId },
  } = f;
  const first = f.append(f.ownerThread, 100, 'before first enable');
  const quote = f.append(f.ownerThread, 120, 'quote only body', {
    contentBlocks: [
      {
        type: 'context_attachment',
        attachment: {
          id: 'quote',
          kind: 'quote',
          version: 1,
          source: { kind: 'message', threadId, messageId: first.id },
          text: 'attributed quotation',
          comment: 'author comment',
        },
      },
    ],
  });
  const foreign = f.append(f.foreignThread, 120, 'other thread');
  const privateRow = f.append(f.ownerThread, 121, 'private text', { visibility: 'whisper' });
  const later = f.append(f.ownerThread, 121, 'also eligible');
  await assert.rejects(
    f.owner('status', () => port.readBatch({ threadId, after: null, limit: 200 })),
    /access_denied/,
  );
  await assert.rejects(f.schedule(port.scheduleScope, 'non-curation-schedule'), /access_denied/);
  await f.schedule(async () => {
    assert.deepEqual(await port.scheduleScope(), { timeZone: 'Asia/Shanghai' });
    assert.equal(await port.readThread({ threadId: f.foreignThread.id }), null);
    assert.equal(await port.canonicalizeCursor({ threadId, cursor: foreign.id }), null);
    const retiredCursor = 'v2:0000000000000000:purged-checkpoint';
    assert.equal(await port.canonicalizeCursor({ threadId, cursor: retiredCursor }), retiredCursor);
    const afterPurged = await port.readBatch({ threadId, after: retiredCursor, limit: 1 });
    assert.equal(afterPurged.scannedMessages[0].id, first.id);
    assert.equal(afterPurged.scanIncomplete, true);
    const boundary = await port.canonicalizeCursor({ threadId, cursor: quote.id });
    const historical = await port.readBatch({ threadId, after: null, limit: 200, until: boundary });
    assert.deepEqual(
      historical.messages.map(({ id }) => id),
      [first.id, quote.id],
    );
    assert.equal(historical.scanIncomplete, false);
    assert.equal(historical.scannedMessages.at(-1).cursor, boundary);
    const live = await port.readBatch({ threadId, after: null, limit: 200, startedAt: 120 });
    assert.deepEqual(
      live.scannedMessages.map(({ id }) => id),
      [quote.id, privateRow.id, later.id],
    );
    assert.deepEqual(
      live.messages.map(({ id }) => id),
      [quote.id, later.id],
    );
    assert.deepEqual(
      live.messages[0].parts.slice(1).map(({ text }) => text),
      ['attributed quotation', 'author comment'],
    );
    assert.match(live.messages[0].parts[1].heading, /author user/);
    assert.equal(await port.hasReadableSource({ threadId, messageId: privateRow.id }), false);
    assert.equal(await port.latestCursor({ threadId }), live.scannedMessages.at(-1).cursor);
    await assert.rejects(
      port.readBatch({ threadId, after: foreign.id, limit: 200, startedAt: 120 }),
      /position_unresolved/,
    );
  }, 'thread-overview-backfill');
});

test('native curation pins provider purpose and identity, revokes on cancellation, and publishes on its private carrier', async (t) => {
  const f = await fixture(t);
  const {
    port,
    ownerThread: { id: threadId },
  } = f;
  const curatorCatId = 'curator';
  await f.owner('config.set', () => port.writePreference({ enabled: true, startedAt: 100, curatorCatId }));
  await f.schedule(async () => {
    const { identity, modelId } = await port.resolveProvider({ threadId, curatorCatId });
    assert.equal(modelId, 'model-a');
    const request = {
      threadId,
      curatorCatId,
      providerIdentity: identity,
      prompt: 'bounded',
      instructions: 'curate',
      sessionId: 'resume',
    };
    f.setAccount('account-b');
    await assert.rejects(port.invokeNative(request), /provider_binding_changed/);
    assert.equal(f.providerInvocations.length, 0);
    f.setAccount('account-a');
    const result = await port.invokeNative(request);
    assert.equal(result.sessionId, 'resume-next');
    assert.equal(f.providerInvocations[0].sessionId, 'resume');
    assert.equal(f.providerInvocations[0].signal.aborted, false);
    const systemThreadId = await port.operationsThread({ ensure: false });
    await port.publishAttempt({ content: 'attempt summary', messageCount: 1, elapsedMs: 25, usage: {}, success: true });
    assert.deepEqual(f.emitted, [{ threadId: systemThreadId, userId: 'scheduler', content: 'attempt summary' }]);
    f.cancelNextNative();
    await assert.rejects(port.invokeNative(request), /curation canceled/);
    await assert.rejects(
      port.publishAttempt({ content: 'stale', messageCount: 0, elapsedMs: 0, usage: {}, success: false }),
      /curation canceled/,
    );
    assert.equal(f.emitted.length, 1);
  });
});
