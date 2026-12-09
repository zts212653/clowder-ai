import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getRichBlockBuffer } from '../../../dist/domains/cats/services/agents/invocation/RichBlockBuffer.js';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { ModuleExecutionWorker } from '../../../dist/domains/plugin/execution-worker/client.js';
import { loadExecutionDefinition } from '../../../dist/domains/plugin/execution-worker/module-loader.js';
import { createPluginThreadHost } from '../../../dist/domains/plugin/host-surface/plugin-thread-host.js';

const ownerUserId = 'history-owner';
const foreignUserId = 'other-owner';

function fixture() {
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const owned = threadStore.create(ownerUserId, 'Owner timeline');
  const foreign = threadStore.create(foreignUserId, 'Foreign timeline');
  const system = threadStore.create(ownerUserId, 'System timeline');
  threadStore.updateSystemKind(system.id, 'eval_domain');
  let active = true;
  const adapter = {
    pluginId: 'dev.fixture.retention-audit',
    ownerUserId,
    projectPath: '',
    threadStore,
    messageStore,
    threadDeepLinkUrl: (id) => id,
    assertCurrent() {
      if (!active) throw new Error('fixture activation revoked');
    },
  };
  return {
    adapter,
    threadStore,
    messageStore,
    owned,
    foreign,
    system,
    threadHost: createPluginThreadHost(adapter),
    revoke() {
      active = false;
    },
    append(threadId, timestamp, content, fields = {}) {
      return messageStore.append({
        threadId,
        userId: ownerUserId,
        timestamp,
        content,
        mentions: [],
        from: { kind: 'user', userId: ownerUserId },
        ...fields,
      });
    },
  };
}

test('strict invocation reads only originally public exact owner messages under its granted history scope', async () => {
  const f = fixture();
  const instanceId = 'scoped-history-fixture';
  const host = createPluginThreadHost({ ...f.adapter, pluginInstanceId: instanceId });
  const second = { userId: foreignUserId, from: { kind: 'user', userId: foreignUserId } };
  const shared = f.append('default', 100, 'current owner source', second);
  const other = f.append('default', 101, 'configured owner source');
  const sibling = f.append(f.foreign.id, 102, 'same owner historical source', second);
  const whisper = f.append(f.foreign.id, 103, 'originally private even after disclosure', {
    ...second,
    visibility: 'whisper',
    whisperTo: ['opus'],
    revealedAt: 104,
  });
  const scope = {
    ...second,
    catId: 'opus',
    invocationId: 'turn',
    threadId: 'default',
    ownerAuthProvenance: 'strict',
    publicReply: true,
    conversationRead: { userId: foreignUserId, threadId: 'default' },
    async assertCurrent() {},
  };
  const inspect = (row, caller = scope, visibilityOnly) =>
    withPluginCallContext(instanceId, caller, () =>
      host.history(row.threadId, { kind: 'inspect', messageId: row.id, ...(visibilityOnly && { visibilityOnly }) }),
    );
  const historyScope = { ...scope, conversationRead: { ...scope.conversationRead, inspectOwnerHistory: true } };
  const miss = { kind: 'inspect', published: false, message: null };
  assert.equal((await inspect(shared)).message?.id, shared.id);
  assert.deepEqual(await inspect(other), miss);
  assert.deepEqual(await inspect(sibling), miss);
  assert.equal((await inspect(sibling, historyScope)).message?.id, sibling.id);
  assert.equal((await inspect(whisper, historyScope)).message, null);
  assert.deepEqual(await inspect(other, historyScope), miss);
  assert.deepEqual(await inspect(shared, { ...scope, ownerAuthProvenance: 'compatibility_fallback' }), miss);
  assert.deepEqual(await inspect(shared, { ...scope, readOnlyOpening: true }), miss);
  assert.deepEqual(await inspect(shared, { ...scope, catId: 'user' }), miss);
  assert.deepEqual(await inspect(shared, { ...scope, conversationRead: undefined }), miss);
  assert.deepEqual(await inspect(shared, scope, true), miss);
  await assert.rejects(
    withPluginCallContext(instanceId, scope, () => host.history('default', { kind: 'head' })),
    /thread history is unavailable/,
  );
});

test('message navigation exposes only a live browser destination under the current owner scope', async () => {
  const f = fixture();
  const pluginInstanceId = 'navigation-fixture';
  const host = createPluginThreadHost({ ...f.adapter, pluginInstanceId });
  const pending = f.append(f.owned.id, 100, 'not a body read', { deliveryStatus: 'queued' });
  const deleted = f.append(f.owned.id, 101, 'deleted');
  assert.ok(f.messageStore.softDelete(deleted.id, ownerUserId));
  const partner = f.append('default', 102, 'other owner', {
    userId: foreignUserId,
    from: { kind: 'user', userId: foreignUserId },
  });
  const ownerMessage = f.append('default', 103, 'record in shared thread');
  const context = {
    userId: ownerUserId,
    catId: 'user',
    threadId: 'default',
    invocationId: 'request',
    async assertCurrent() {},
  };
  const nav = (threadId, messageId, scope = context) =>
    withPluginCallContext(pluginInstanceId, scope, () => host.history(threadId, { kind: 'navigation', messageId }));
  const miss = { kind: 'navigation', target: null };
  assert.deepEqual(await nav(f.owned.id, pending.id), {
    kind: 'navigation',
    target: { threadId: f.owned.id, messageId: pending.id, title: 'Owner timeline' },
  });
  assert.equal((await nav('default', ownerMessage.id)).target?.messageId, ownerMessage.id);
  assert.deepEqual(await nav('default', partner.id), miss);
  assert.deepEqual(await nav(f.owned.id, deleted.id), miss);
  assert.deepEqual(await nav(f.foreign.id, pending.id), miss);
  assert.deepEqual(await nav(f.owned.id, pending.id, { ...context, catId: 'member' }), miss);
  assert.deepEqual(await nav(f.owned.id, pending.id, { ...context, userId: foreignUserId }), miss);
  assert.deepEqual(await nav(f.owned.id, pending.id, { ...context, conversationRead: { threadId: 'default' } }), miss);
  assert.deepEqual(await host.history(f.owned.id, { kind: 'navigation', messageId: pending.id }), miss);
  const secondOwner = {
    ...context,
    userId: foreignUserId,
    conversationRead: { userId: foreignUserId, threadId: 'default' },
  };
  assert.equal((await nav('default', partner.id, secondOwner)).target?.messageId, partner.id);
  assert.deepEqual(await nav('default', ownerMessage.id, secondOwner), miss);
  assert.deepEqual(await nav(f.owned.id, pending.id, secondOwner), miss);
  assert.deepEqual(await nav('default', partner.id, { ...secondOwner, threadId: f.foreign.id }), miss);
});

test('trusted thread read grant binds a second owner to its exact invocation and thread', async () => {
  const f = fixture();
  const pluginInstanceId = 'invocation-history-fixture';
  const invocationSource = {
    invocations: {
      async get(id) {
        return new Map([
          ['second-shared', { userId: foreignUserId, threadId: 'default' }],
          ['first-shared', { userId: ownerUserId, threadId: 'default' }],
          ['second-other', { userId: foreignUserId, threadId: f.foreign.id }],
        ]).get(id);
      },
    },
    turns: {
      async get() {
        return undefined;
      },
    },
  };
  const host = createPluginThreadHost({ ...f.adapter, pluginInstanceId, invocationSource });
  const secondOwner = {
    userId: foreignUserId,
    catId: 'user',
    threadId: 'default',
    invocationId: 'request',
    conversationRead: { userId: foreignUserId, threadId: 'default' },
    async assertCurrent() {},
  };
  const binding = (id, caller = secondOwner) =>
    withPluginCallContext(pluginInstanceId, caller, () => host.invocationBinding(id));

  assert.deepEqual(await binding('second-shared'), { kind: 'owned', threadId: 'default' });
  assert.deepEqual(await binding('missing'), { kind: 'unverified' });
  assert.deepEqual(await binding('first-shared'), { kind: 'foreign' });
  assert.deepEqual(await binding('second-other'), { kind: 'foreign' });
  assert.deepEqual(await binding('second-shared', { ...secondOwner, threadId: f.foreign.id }), { kind: 'foreign' });
  await assert.rejects(binding('second-shared', { ...secondOwner, conversationRead: undefined }), /owner scope/);
  await assert.rejects(binding('second-shared', { ...secondOwner, catId: 'codex' }), /owner scope/);
  assert.deepEqual(
    await binding('first-shared', {
      ...secondOwner,
      userId: ownerUserId,
      conversationRead: undefined,
    }),
    { kind: 'owned', threadId: 'default' },
  );
});

test('an independent audit plugin can traverse owner history in canonical position order without accessing hidden bodies', async () => {
  const f = fixture();
  const id = f.owned.id;
  const first = f.append(id, 110, 'first');
  const queued = f.append(id, 120, 'persisted cat speech', {
    from: { kind: 'agent', catId: 'member' },
    deliveryStatus: 'queued',
    origin: 'callback',
  });
  const deleted = f.append(id, 130, 'deleted material');
  assert.ok(f.messageStore.softDelete(deleted.id, ownerUserId));
  const whispered = f.append(id, 140, 'private material', { visibility: 'whisper' });
  const last = f.append(id, 105, 'later publication with earlier authoring timestamp');

  const source = f.threadHost;
  assert.ok(source.history);
  const head = await source.history(id, { kind: 'head' });
  assert.equal(head.kind, 'head');
  assert.match(head.cursor, new RegExp(`^v2:\\d{16}:${last.id}$`));
  const empty = await source.history(f.system.id, { kind: 'head' });
  assert.deepEqual(empty, { kind: 'head', cursor: null, lastActivityAt: null });
  assert.equal((await source.get(f.system.id)).systemManaged, true);
  assert.equal((await source.get(id)).systemManaged, undefined);

  const exact = await source.history(id, { kind: 'resolve', cursor: deleted.id });
  assert.equal(exact.kind, 'resolve');
  assert.match(exact.cursor, /^v2:\d{16}:/);
  const page = await source.history(id, { kind: 'forward', until: exact.cursor, limit: 10 });
  assert.deepEqual(
    page.scanned.map(({ id }) => id),
    [first.id, queued.id, deleted.id],
  );
  assert.deepEqual(
    page.scanned.map(({ message }) => message?.id ?? null),
    [first.id, queued.id, null],
  );
  assert.equal(page.scanned[2].textLength, 'deleted material'.length);
  assert.equal(page.scanned[2].cursor, exact.cursor);
  assert.equal(page.scanIncomplete, false);
  const publishedWhisper = await source.history(id, { kind: 'inspect', messageId: whispered.id });
  assert.deepEqual(publishedWhisper, { kind: 'inspect', published: true, authorCatId: null, message: null });
  const queuedBody = await source.history(id, { kind: 'inspect', messageId: queued.id });
  assert.equal(queuedBody.published, false);
  assert.equal(queuedBody.authorCatId, 'member');
  assert.equal(queuedBody.message?.id, queued.id);
  const deletedPoint = await source.history(id, { kind: 'inspect', messageId: deleted.id });
  assert.deepEqual(deletedPoint, { kind: 'inspect', published: false, message: null });

  const continuation = await source.history(id, { kind: 'forward', after: exact.cursor, limit: 1 });
  assert.deepEqual(
    continuation.scanned.map(({ id, message }) => [id, message]),
    [[whispered.id, null]],
  );
  assert.equal(continuation.scanIncomplete, true);
  const tail = await source.history(id, { kind: 'forward', after: continuation.scanned[0].cursor, limit: 5 });
  assert.deepEqual(
    tail.scanned.map(({ id, timestamp, message }) => [id, timestamp, message?.from]),
    [[last.id, 105, { kind: 'user', userId: ownerUserId }]],
  );
  assert.equal(tail.scanIncomplete, false);

  const prior = 'v2:0000000000000000:purged-position';
  assert.deepEqual(await source.history(id, { kind: 'resolve', cursor: prior }), { kind: 'resolve', cursor: prior });
  assert.equal((await source.history(id, { kind: 'forward', after: prior, limit: 1 })).scanned[0].id, first.id);
  await assert.rejects(source.history(id, { kind: 'forward', after: 'missing-v1', limit: 10 }), /position_unavailable/);
  await assert.rejects(source.history(id, { kind: 'forward', limit: 201 }), /200/);
  await assert.rejects(source.history(id, { kind: 'resolve', cursor: 'v2:invalid' }), /Malformed v2/);
});

test('history preserves start-time baselines, never reads a foreign thread or position and rechecks activation after awaits', async () => {
  const f = fixture();
  const { history } = f.threadHost;
  assert.ok(history);
  const before = f.append(f.owned.id, 100, 'before baseline');
  const onBoundary = f.append(f.owned.id, 110, 'at baseline');
  const foreign = f.append(f.foreign.id, 120, 'foreign');
  const page = await history(f.owned.id, { kind: 'forward', startedAt: 110, limit: 10 });
  assert.deepEqual(
    page.scanned.map(({ id }) => id),
    [onBoundary.id],
  );
  assert.equal(page.scanned[0].message?.id, onBoundary.id);
  assert.notEqual(page.scanned[0].id, before.id);
  await assert.rejects(history(f.foreign.id, { kind: 'head' }), /unavailable/);
  await assert.rejects(history('unknown-thread', { kind: 'head' }), /thread history is unavailable/);
  assert.deepEqual(await history(f.owned.id, { kind: 'resolve', cursor: foreign.id }), {
    kind: 'resolve',
    cursor: null,
  });

  const shared = f.threadStore.get('default');
  assert.ok(shared);
  const mine = f.append(shared.id, 150, 'my message');
  const notMine = f.append(shared.id, 160, 'another owner', {
    userId: foreignUserId,
    from: { kind: 'user', userId: foreignUserId },
  });
  const hiddenSystem = f.append(shared.id, 170, 'bounded internal trigger', {
    from: { kind: 'system', service: 'hold-ball' },
    source: { connector: 'hold-ball', label: 'Scheduler', icon: 'clock', meta: { threadId: shared.id } },
    extra: { scheduler: { hiddenTrigger: true } },
  });
  assert.deepEqual(await history(shared.id, { kind: 'inspect', messageId: hiddenSystem.id }), {
    kind: 'inspect',
    published: false,
    message: null,
  });
  assert.deepEqual(await history(shared.id, { kind: 'resolve', cursor: hiddenSystem.id }), {
    kind: 'resolve',
    cursor: null,
  });
  const sharedPage = await history(shared.id, { kind: 'forward', limit: 10 });
  assert.deepEqual(
    sharedPage.scanned.map(({ id }) => id),
    [mine.id],
  );
  const sharedHead = await history(shared.id, { kind: 'head' });
  assert.ok(sharedHead.cursor.endsWith(`:${mine.id}`));
  assert.deepEqual(await history(shared.id, { kind: 'resolve', cursor: notMine.id }), {
    kind: 'resolve',
    cursor: null,
  });

  let release;
  const started = new Promise((ready) => {
    f.messageStore.getByThreadAfter = () =>
      new Promise((resolve) => {
        release = resolve;
        ready();
      });
  });
  const pending = createPluginThreadHost(f.adapter).history(f.owned.id, { kind: 'forward', limit: 2 });
  await started;
  f.revoke();
  release([]);
  await assert.rejects(pending, /activation revoked/);
});

test('an independent module receives neutral history through the existing worker lease', async () => {
  const f = fixture();
  const visible = f.append(f.owned.id, 1, 'visible body');
  const hidden = f.append(f.owned.id, 2, 'hidden body', { visibility: 'whisper' });
  const worker = new ModuleExecutionWorker('thread');
  const entry = fileURLToPath(new URL('./fixtures/thread-history-audit.mjs', import.meta.url));
  const { lease, definition } = await loadExecutionDefinition(worker, 'isolated-audit', entry, {});
  try {
    const active = await definition.start(lease.retain({ threads: f.threadHost }));
    const { kind, matches, complete } = await active.actions['audit.readOwnerTimeline'](f.owned.id);
    assert.equal(kind, 'forward');
    assert.equal(complete, true);
    assert.deepEqual(
      matches.map(({ id, readable }) => [id, readable]),
      [
        [visible.id, true],
        [hidden.id, false],
      ],
    );
    assert.ok(matches.every(({ cursor }) => /^v2:\d{16}:/.test(cursor)));
    assert.deepEqual(await active.actions['audit.readOwnerVisibility'](f.owned.id, [visible.id, hidden.id]), {
      supported: true,
      result: { kind: 'visibility', states: { [visible.id]: 'published' } },
    });
    await active.stop({ reason: 'isolated fixture done' });
  } finally {
    await lease.close();
  }
});

test('retained invocation bindings expose only the current owner and exact parent coordinates through a worker', async () => {
  const f = fixture();
  const pluginInstanceId = 'isolated-invocation-binding';
  const invocations = new Map([
    ['owned', { userId: ownerUserId, threadId: f.owned.id }],
    ['foreign', { userId: foreignUserId, threadId: f.foreign.id }],
  ]);
  const events = new Map([
    ['child', { userId: ownerUserId, threadId: f.owned.id, parentInvocationId: 'owned' }],
    ['changed', { userId: ownerUserId, threadId: f.foreign.id, parentInvocationId: 'owned' }],
  ]);
  const reads = [];
  const threadHost = createPluginThreadHost({
    ...f.adapter,
    pluginInstanceId,
    invocationSource: {
      invocations: {
        async get(id) {
          reads.push(id);
          return invocations.get(id);
        },
      },
      turns: {
        async get(id) {
          return events.get(id);
        },
      },
      epochs: {
        async get() {
          return { contextEpoch: 42 };
        },
      },
    },
  });
  const worker = new ModuleExecutionWorker('invocation-history');
  const entry = fileURLToPath(new URL('./fixtures/thread-history-audit.mjs', import.meta.url));
  const { lease, definition } = await loadExecutionDefinition(worker, pluginInstanceId, entry, {});
  let live = true;
  try {
    const active = await definition.start(lease.retain({ threads: threadHost }));
    const classify = (id, userId = ownerUserId) =>
      withPluginCallContext(
        pluginInstanceId,
        {
          userId,
          catId: 'user',
          invocationId: 'request',
          threadId: 'default',
          async assertCurrent() {
            if (!live) throw new Error('owner read expired');
          },
        },
        () => active.actions['audit.invocationBinding'](id),
      );
    assert.deepEqual(await classify('owned'), { kind: 'owned', threadId: f.owned.id });
    assert.deepEqual(await classify('foreign'), { kind: 'foreign' });
    assert.deepEqual(await classify('child'), { kind: 'owned', threadId: f.owned.id });
    assert.deepEqual(await classify('changed'), { kind: 'unverified' });
    assert.deepEqual(await classify('absent'), { kind: 'unverified' });
    assert.equal(await active.actions['audit.activeInvocation'](), null);
    const memberContext = {
      userId: ownerUserId,
      catId: 'sonnet',
      invocationId: 'current-member',
      threadId: f.owned.id,
      ownerAuthProvenance: 'strict',
      conversationRead: { threadId: f.owned.id },
      async assertCurrent() {},
    };
    const readActive = (caller) =>
      withPluginCallContext(pluginInstanceId, caller, () => active.actions['audit.activeInvocation']());
    assert.equal(await readActive({ ...memberContext, userId: foreignUserId }), null);
    assert.deepEqual(await readActive(memberContext), { contextEpoch: 42, richBlockKinds: [] });
    const count = reads.length;
    await assert.rejects(classify('owned', foreignUserId), /owner scope/);
    assert.equal(reads.length, count);
    live = false;
    await assert.rejects(classify('owned'), /owner read expired/);
    assert.equal(reads.length, count);
    await active.stop({ reason: 'isolated fixture done' });
  } finally {
    await lease.close();
  }
});

test('active invocation reads only the admitted member epoch and its pending rich-block kinds', async (t) => {
  const f = fixture();
  const pluginInstanceId = 'active-invocation-fixture';
  const caller = {
    userId: ownerUserId,
    catId: 'sonnet',
    threadId: f.owned.id,
    invocationId: 'active-invocation',
    ownerAuthProvenance: 'strict',
    conversationRead: { threadId: f.owned.id },
    async assertCurrent() {},
  };
  const reads = [];
  let epoch = 7;
  let pauseRead;
  const started = Promise.withResolvers();
  const host = createPluginThreadHost({
    ...f.adapter,
    pluginInstanceId,
    invocationSource: {
      invocations: {
        async get() {
          assert.fail('the plugin cannot select an invocation');
        },
      },
      turns: {
        async get() {
          assert.fail('the plugin cannot select a turn');
        },
      },
      epochs: {
        async get(key) {
          reads.push(key);
          if (pauseRead) {
            started.resolve();
            await pauseRead.promise;
          }
          return { contextEpoch: epoch };
        },
      },
    },
  });
  const buffer = getRichBlockBuffer();
  t.after(() => buffer.destroy());
  const { catId, threadId, invocationId } = caller;
  const html = { id: 'active-html', kind: 'html_widget', v: 1, html: '<p>private pending body</p>' };
  assert.equal(buffer.add(threadId, catId, html, invocationId), 'added');
  const writer = buffer.reserve(threadId, catId, invocationId);
  assert.equal(typeof writer, 'object');
  assert.equal(
    buffer.add(threadId, catId, { id: 'other-invocation', kind: 'card', v: 1, title: 'Another turn' }, 'other-turn'),
    'added',
  );
  assert.equal(
    buffer.add(threadId, 'opus', { id: 'other-member', kind: 'card', v: 1, title: 'Another member' }, invocationId),
    'added',
  );
  const read = (override = {}, ...parameters) =>
    withPluginCallContext(pluginInstanceId, { ...caller, ...override }, () => host.activeInvocation(...parameters));

  assert.equal(await host.activeInvocation(), null);
  assert.deepEqual(await read(), { contextEpoch: 7, richBlockKinds: ['html_widget'] });
  epoch = 8;
  assert.deepEqual(await read({}, 'other-turn'), { contextEpoch: 8, richBlockKinds: ['html_widget'] });
  for (const override of [
    { userId: foreignUserId },
    { threadId: f.foreign.id },
    { conversationRead: { threadId: f.foreign.id } },
    { readOnlyOpening: true },
    { ownerAuthProvenance: undefined },
    { catId: 'user' },
  ]) {
    assert.equal(await read(override), null);
  }
  const epochKey = [ownerUserId, catId, threadId].join('::');
  assert.deepEqual(reads, [epochKey, epochKey]);

  writer.commit({ publicationId: writer.publicationId, blocks: [html] });
  writer.release();
  assert.deepEqual(await read(), { contextEpoch: 8, richBlockKinds: [] });

  pauseRead = Promise.withResolvers();
  const revoked = assert.rejects(read(), /fixture activation revoked/);
  await started.promise;
  f.revoke();
  pauseRead.resolve();
  await revoked;
});

test('thread list persisted context requires a strict current owner and never expands participant visibility', async () => {
  const f = fixture();
  const pluginInstanceId = 'stored-context-fixture';
  f.threadStore.addParticipants(f.owned.id, ['fixture-cat']);
  f.owned.backlogItemId = 'F012';
  f.threadStore.updateThreadMemory(f.owned.id, {
    v: 1,
    summary: 'Owner only summary',
    sessionsIncorporated: 1,
    updatedAt: 100,
  });
  f.threadStore.updateThreadMemory(f.foreign.id, {
    v: 1,
    summary: 'Foreign only summary',
    sessionsIncorporated: 1,
    updatedAt: 100,
  });
  const host = createPluginThreadHost({
    ...f.adapter,
    pluginInstanceId,
    threadStore: {
      // The ordinary thread directory may include shared rows whose creator is still foreign.
      async list() {
        return [f.owned, f.foreign];
      },
      async listCandidates(_owner, ids) {
        return [f.owned, f.foreign].filter(({ id }) => ids.includes(id));
      },
    },
  });
  const owner = {
    userId: ownerUserId,
    catId: 'user',
    invocationId: 'owner-request',
    threadId: f.owned.id,
    ownerAuthProvenance: 'strict',
    async assertCurrent() {},
  };
  const read = (actor, options = { includeStoredContext: true }) =>
    withPluginCallContext(pluginInstanceId, actor, () => host.list(options));
  const plain = await host.list();
  assert.ok(plain.every((row) => !Object.hasOwn(row, 'storedContext')));
  assert.deepEqual(await read(owner, {}), plain);
  await assert.rejects(host.list({ includeStoredContext: true }), /current owner request/);
  await assert.rejects(read({ ...owner, ownerAuthProvenance: 'compatibility_fallback' }), /current owner request/);
  await assert.rejects(read({ ...owner, readOnlyOpening: true }), /current owner request/);
  await assert.rejects(read({ ...owner, publicReply: true }), /current owner request/);
  await assert.rejects(read({ ...owner, userId: foreignUserId }), /current owner request/);
  const scoped = await read(owner, { includeStoredContext: true, threadIds: [f.owned.id, f.foreign.id] });
  assert.deepEqual(scoped.find(({ id }) => id === f.owned.id)?.storedContext, {
    participants: ['fixture-cat'],
    backlogItemId: 'F012',
    summary: 'Owner only summary',
  });
  assert.equal(scoped.find(({ id }) => id === f.foreign.id)?.storedContext, undefined);
  assert.deepEqual(
    (await read({ ...owner, conversationRead: { threadId: f.owned.id } })).map(({ id }) => id),
    [f.owned.id],
  );
  f.revoke();
  await assert.rejects(read(owner), /activation revoked/);
});

test('bulk persisted message fields stay on the exact current owner thread', async () => {
  const f = fixture();
  const pluginInstanceId = 'stored-message-fixture';
  const host = createPluginThreadHost({ ...f.adapter, pluginInstanceId });
  const message = f.append(f.owned.id, 100, 'Visible body', {
    origin: 'briefing',
    contentBlocks: [{ type: 'text', text: 'Stored block' }],
    extra: { rich: { v: 1, blocks: [{ type: 'text', text: 'Stored rich block' }] } },
  });
  const request = { limit: 50, includeStoredContent: true };
  const actor = {
    userId: ownerUserId,
    catId: 'user',
    threadId: f.owned.id,
    invocationId: 'owner-rebuild',
    ownerAuthProvenance: 'strict',
    async assertCurrent() {},
  };
  const read = (threadId, context = actor) =>
    withPluginCallContext(pluginInstanceId, context, () => host.readMessages(threadId, request));
  assert.equal((await host.readMessages(f.owned.id, { limit: 50 }))[0]?.storedContent, undefined);
  await assert.rejects(host.readMessages(f.owned.id, request), /current owner request/);
  await assert.rejects(read(f.owned.id, { ...actor, readOnlyOpening: true }), /current owner request/);
  await assert.rejects(read(f.owned.id, { ...actor, userId: foreignUserId }), /current owner request/);
  await assert.rejects(read(f.foreign.id), /exact owner thread/);
  await assert.rejects(
    read(f.owned.id, { ...actor, conversationRead: { threadId: f.foreign.id } }),
    /exact owner thread/,
  );
  const [stored] = await read(f.owned.id);
  assert.equal(stored.id, message.id);
  assert.deepEqual(stored.storedContent, {
    timestamp: 100,
    origin: 'briefing',
    contentBlocks: [{ type: 'text', text: 'Stored block' }],
    richBlocks: [{ type: 'text', text: 'Stored rich block' }],
  });
  let assertions = 0;
  await assert.rejects(
    read(f.owned.id, {
      ...actor,
      async assertCurrent() {
        if (++assertions === 2) throw new Error('owner revoked during bulk read');
      },
    }),
    /owner revoked during bulk read/,
  );
});

test('body-free inspect distinguishes exact owned publication, queued input and recall from unavailable sources', async () => {
  const f = fixture();
  const threadId = f.owned.id;
  const own = f.append(threadId, 101, 'owner body never projected to visibility reader');
  const pending = f.append(threadId, 102, 'pending owner body', { deliveryStatus: 'queued' });
  const privateMessage = f.append(threadId, 103, 'private body', { visibility: 'whisper' });
  const foreign = f.append(f.foreign.id, 104, 'foreign thread should not be probed');
  const pluginInstanceId = 'fixture-visibility';
  const batchReads = [];
  f.messageStore.getByIds = async (ids) => {
    batchReads.push(ids);
    return new Map(ids.map((id) => [id, f.messageStore.getById(id)]));
  };
  const host = createPluginThreadHost({ ...f.adapter, pluginInstanceId });
  assert.equal(host.historyVisibility, true);
  assert.equal(host.historyVisibilityBatch, true);
  const batch = (ids, id = threadId) => host.history(id, { kind: 'visibility', messageIds: ids });
  const read = (id, messageId) => host.history(id, { kind: 'inspect', messageId, visibilityOnly: true });
  assert.deepEqual(await read(threadId, own.id), {
    kind: 'inspect',
    published: true,
    message: null,
    visibility: 'published',
  });
  assert.deepEqual(await read(threadId, pending.id), {
    kind: 'inspect',
    published: false,
    message: null,
    visibility: 'queued',
  });
  assert.deepEqual(await batch([own.id, pending.id, privateMessage.id, foreign.id, 'missing', own.id]), {
    kind: 'visibility',
    states: { [own.id]: 'published', [pending.id]: 'queued' },
  });
  assert.deepEqual(batchReads, [[own.id, pending.id, privateMessage.id, foreign.id, 'missing']]);
  const recalled = await f.messageStore.recallMessageToComposerDraft(pending.id, {
    ownerUserId,
    threadId,
    expectedDraftRevision: 0,
    merge: 'replace',
    recalledAt: 110,
  });
  assert.equal(recalled.kind, 'recalled');
  assert.deepEqual(await read(threadId, pending.id), {
    kind: 'inspect',
    published: false,
    message: null,
    visibility: 'recalled',
  });
  const unavailable = { kind: 'inspect', published: false, message: null };
  assert.deepEqual(await read(threadId, privateMessage.id), unavailable);
  assert.deepEqual(await read(threadId, 'missing'), unavailable);
  assert.deepEqual(await read(threadId, foreign.id), unavailable);
  assert.deepEqual(await read(f.foreign.id, foreign.id), unavailable);
  const actor = {
    userId: ownerUserId,
    catId: 'member',
    threadId,
    invocationId: 'ineligible',
    async assertCurrent() {},
  };
  assert.deepEqual(await withPluginCallContext(pluginInstanceId, actor, () => read(threadId, pending.id)), unavailable);
  assert.deepEqual(await batch([own.id, pending.id]), {
    kind: 'visibility',
    states: { [own.id]: 'published', [pending.id]: 'recalled' },
  });
  const denied = { kind: 'visibility', states: {} };
  assert.deepEqual(await batch([foreign.id], f.foreign.id), denied);
  assert.deepEqual(await withPluginCallContext(pluginInstanceId, actor, () => batch([own.id])), denied);
  assert.equal(batchReads.length, 2);
  await assert.rejects(batch(Array.from({ length: 129 }, (_, index) => String(index))), /128/);
  assert.equal((await host.history(threadId, { kind: 'inspect', messageId: own.id })).message.id, own.id);
});

test('scoped owner history can include queued author positions without exposing unpublished bodies', async () => {
  const f = fixture();
  const pluginInstanceId = 'queued-history-fixture';
  const host = createPluginThreadHost({ ...f.adapter, pluginInstanceId });
  const queued = f.append(f.owned.id, 100, 'queued private text', { deliveryStatus: 'queued' });
  const delivered = f.append(f.owned.id, 101, 'delivered owner text');
  const scope = {
    userId: ownerUserId,
    catId: 'opus',
    invocationId: 'queued-opening',
    threadId: f.owned.id,
    ownerAuthProvenance: 'strict',
    conversationRead: { userId: ownerUserId, threadId: f.owned.id },
    async assertCurrent() {},
  };
  const query = { kind: 'forward', limit: 10, includeQueuedUserMessages: true };
  const ordinary = await host.history(f.owned.id, { kind: 'forward', limit: 10 });
  assert.deepEqual(
    ordinary.scanned.map((row) => row.id),
    [delivered.id],
  );
  const read = (caller, id = f.owned.id) =>
    withPluginCallContext(pluginInstanceId, caller, () => host.history(id, query));
  const authorized = await read(scope);
  assert.deepEqual(
    authorized.scanned.map((row) => row.id),
    [queued.id, delivered.id],
  );
  assert.equal(authorized.scanned[0].ownerAuthored, true);
  assert.equal(authorized.scanned[0].message, null);
  assert.equal(authorized.scanned[0].textLength, 0);
  assert.equal(authorized.scanned[1].ownerAuthored, true);
  assert.equal(authorized.scanned[1].message?.content, 'delivered owner text');
  await assert.rejects(host.history(f.owned.id, query), /thread history is unavailable/);
  const sibling = f.threadStore.create(ownerUserId, 'Sibling timeline');
  await assert.rejects(read({ ...scope, conversationRead: undefined }, sibling.id), /thread history is unavailable/);
  await assert.rejects(read({ ...scope, userId: foreignUserId }), /thread history is unavailable/);
  await assert.rejects(read({ ...scope, ownerAuthProvenance: 'legacy_fallback' }), /thread history is unavailable/);
  await assert.rejects(read({ ...scope, readOnlyOpening: true }), /thread history is unavailable/);
  await assert.rejects(
    read({ ...scope, conversationRead: { userId: ownerUserId, threadId: f.foreign.id } }),
    /thread history is unavailable/,
  );
});
