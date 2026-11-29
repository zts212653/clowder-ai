import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { MatterMemoryService } from '../../dist/domains/memory/matters/MatterMemoryService.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import { headers, matterCallbackFixture } from '../helpers/matter-callback-fixture.js';

const owner = { userId: 'owner-a', viewer: { type: 'user' } };
const astra = { userId: 'owner-a', viewer: { type: 'cat', catId: 'codex-astra' } };
const sol = { userId: 'owner-a', viewer: { type: 'cat', catId: 'codex61-sol' } };
const WATCHER = { kind: 'system', service: 'watcher-panel' };

/** Persisted shape of deliverWatcherPanelRound: anonymous sender, addressed to one working cat. */
function watcherDelivery(id, recipient, changes = {}) {
  return {
    id,
    threadId: 'thread_recipient',
    userId: 'owner-a',
    catId: null,
    from: WATCHER,
    content: `@${recipient}\n\n守望猫看了刚结束的这一轮，有 1 句：\n\n**甲**：先核实际入口再下结论。`,
    timestamp: 100,
    mentions: [recipient],
    source: { connector: 'watcher-panel', label: '守望猫', icon: 'watcher', meta: { roundId: 'r1', labels: ['甲'] } },
    extra: { targetCats: [recipient] },
    ...changes,
  };
}
/** A cross-thread delivery: stored in the recipient thread although the sender wrote it elsewhere. */
function catMessage(id, changes = {}) {
  return {
    id,
    threadId: 'thread_recipient',
    userId: 'owner-a',
    catId: 'codex61-sol',
    from: { kind: 'agent', catId: 'codex61-sol' },
    content: 'Delivered from the sender thread.',
    timestamp: 200,
    mentions: ['codex-astra'],
    ...changes,
  };
}
const quote = (message, threadId = message.threadId) => ({
  threadId,
  messageId: message.id,
  segment: 'body',
  start: 0,
  end: message.content.length,
  quote: message.content,
});
const rejectsOpaquely = (promise) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.code, 'not_available');
    assert.equal(error.detail, undefined, 'an unavailable source reveals nothing about where it lives');
    return true;
  });

describe('matter sources use read-side source admission, not public reply-parent eligibility', () => {
  let directory, evidence, service, messages, threads, sequence;
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'matter-source-admission-'));
    evidence = new SqliteEvidenceStore(join(directory, 'memory.sqlite'));
    await evidence.initialize();
    messages = new Map();
    threads = new Map(
      [
        { id: 'thread_recipient', createdBy: 'owner-a' },
        { id: 'thread_sender', createdBy: 'owner-a' },
        { id: 'thread_closed', createdBy: 'owner-a', deletedAt: 10 },
        { id: 'thread_foreign', createdBy: 'owner-b' },
      ].map((thread) => [thread.id, thread]),
    );
    sequence = 0;
    service = new MatterMemoryService({
      db: evidence.getDb(),
      runWrite: (operation) => evidence.runExclusive(operation),
      messageStore: { getById: (id) => messages.get(id) ?? null },
      threadStore: {
        get: (id) => threads.get(id) ?? null,
        list: (userId) => [...threads.values()].filter((thread) => thread.createdBy === userId),
      },
    });
  });
  afterEach(async () => {
    await evidence.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const create = (actor, sources, content = { summary: 'The watcher asked to verify the real entry first.' }) =>
    service.write(actor, {
      operation: 'create',
      requestId: `create-${sequence++}`,
      title: 'Watcher review',
      ...content,
      sources,
    });
  const matterCount = () => evidence.getDb().prepare('SELECT COUNT(*) AS n FROM memory_matters').get().n;

  it('admits an explicit watcher delivery for its recipient, anonymous to cats, readable by the owner and withheld from other cats', async () => {
    const delivery = watcherDelivery('watcher', 'codex-astra');
    messages.set(delivery.id, delivery);
    const pointer = await create(astra, [{ threadId: delivery.threadId, messageId: delivery.id }]);
    const quoted = await create(astra, [quote(delivery)], { description: 'Exact watcher words' });
    for (const created of [pointer, quoted]) {
      const id = created.matter.matterId;
      assert.deepEqual((await service.read(astra, id)).entries[0].source.author, WATCHER, 'cats see only 守望猫');
      assert.deepEqual((await service.read(owner, id)).entries[0].source.author, WATCHER);
      await assert.rejects(service.read(sol, id), /not_available/, 'another cat is not the addressed recipient');
    }
    assert.equal((await service.read(astra, quoted.matter.matterId)).entries[0].quote, delivery.content);
    assert.deepEqual(await service.catalog(sol), { items: [] });
  });

  it('defaults watcher-woken writes without sources to thread-only so shared pages stay visible to other cats', async () => {
    const delivery = watcherDelivery('watcher-wake', 'codex-astra');
    const normal = catMessage('normal-wake');
    messages.set(delivery.id, delivery);
    messages.set(normal.id, normal);
    const watcherWakeActor = { ...astra, invocation: { threadId: delivery.threadId, triggerMessageId: delivery.id } };

    // Creating without sources when woken by a watcher delivery binds the thread alone.
    const created = await service.write(watcherWakeActor, {
      operation: 'create',
      requestId: 'watcher-invocation-create',
      title: 'Shared status from watcher wake',
      summary: 'Checked the real entry after the watcher nudge.',
    });
    const createdPage = await service.read(sol, created.matter.matterId);
    assert.deepEqual(createdPage.entries[0].source, {
      kind: 'thread',
      threadId: delivery.threadId,
      origin: 'invocation',
    });
    assert.equal(createdPage.entries[0].sourceStatus, 'thread_only');
    assert.equal((await service.read(owner, created.matter.matterId)).entries[0].source.kind, 'thread');

    // Appending to an existing shared page when woken by a watcher delivery does not hide the shared page.
    const shared = await create(sol, [{ threadId: normal.threadId, messageId: normal.id }]);
    await service.write(watcherWakeActor, {
      operation: 'append',
      requestId: 'watcher-invocation-append',
      matterId: shared.matter.matterId,
      expectedRevision: shared.matter.revision,
      summary: 'Updated after watcher review.',
    });
    const sharedForSol = await service.read(sol, shared.matter.matterId);
    assert.equal(sharedForSol.entries.length, 2);
    assert.deepEqual(sharedForSol.entries[0].source, {
      kind: 'thread',
      threadId: delivery.threadId,
      origin: 'invocation',
    });
    const catalogIds = (await service.catalog(sol)).items.map((item) => item.matterId);
    assert.ok(catalogIds.includes(created.matter.matterId));
    assert.ok(catalogIds.includes(shared.matter.matterId));

    // Non-watcher triggers still bind the message itself as the invocation source.
    const normalDefault = await service.write(
      { ...astra, invocation: { threadId: normal.threadId, triggerMessageId: normal.id } },
      { operation: 'create', requestId: 'normal-invocation-create', title: 'Normal wake', summary: 'Noted.' },
    );
    const normalSource = (await service.read(sol, normalDefault.matter.matterId)).entries[0].source;
    assert.deepEqual(
      [normalSource.kind, normalSource.origin, normalSource.messageId],
      ['message', 'invocation', normal.id],
    );
  });

  it('keeps refusing other recipients and tenants, withdrawn, briefing, unpublished or hidden rows and unadmitted system notices', async () => {
    const refused = [
      watcherDelivery('other-recipient', 'codex61-sol'),
      watcherDelivery('queued', 'codex-astra', { deliveryStatus: 'queued' }),
      watcherDelivery('hidden', 'codex-astra', {
        extra: { targetCats: ['codex-astra'], scheduler: { hiddenTrigger: true } },
      }),
      watcherDelivery('recalled', 'codex-astra', { recall: { recalledAt: 5 } }),
      watcherDelivery('tombstoned', 'codex-astra', { _tombstone: true }),
      watcherDelivery('deleted', 'codex-astra', { deletedAt: 5 }),
      watcherDelivery('foreign-thread', 'codex-astra', { threadId: 'thread_foreign', userId: 'owner-b' }),
      watcherDelivery('foreign-row', 'codex-astra', { userId: 'owner-b' }),
      catMessage('briefing', { origin: 'briefing' }),
      { ...watcherDelivery('system-notice', 'codex-astra'), from: { kind: 'system', service: 'scheduler' } },
    ];
    for (const message of refused) {
      messages.set(message.id, message);
      // Only the recipient check is cat-specific: the owner reads every delivery in their own thread.
      for (const actor of message.id === 'other-recipient' ? [astra] : [astra, owner])
        for (const source of [{ threadId: message.threadId, messageId: message.id }, quote(message)])
          await rejectsOpaquely(create(actor, [source]));
    }
    assert.equal(matterCount(), 0);
  });

  it('names the real thread only when the cited message is admitted at its real coordinate', async () => {
    const delivered = catMessage('delivered');
    messages.set(delivered.id, delivered);
    const cited = { threadId: 'thread_sender', messageId: delivered.id };
    for (const attempt of [
      () => create(astra, [cited]),
      () => create(astra, [quote(delivered, 'thread_sender')]),
      () => service.selectSource(owner, { ...cited, quote: delivered.content }),
    ])
      await assert.rejects(attempt, (error) => {
        assert.equal(error.code, 'invalid_source');
        assert.equal(error.detail?.reason, 'thread_mismatch');
        assert.ok(error.detail.hint.includes('thread_recipient'), error.detail.hint);
        return true;
      });
    for (const unreadable of [
      catMessage('closed-thread', { threadId: 'thread_closed' }),
      catMessage('foreign-tenant', { threadId: 'thread_foreign', userId: 'owner-b' }),
      catMessage('whisper', { visibility: 'whisper', whisperTo: ['codex61-sol'] }),
      watcherDelivery('addressed-to-sol', 'codex61-sol'),
    ]) {
      messages.set(unreadable.id, unreadable);
      await rejectsOpaquely(create(astra, [{ threadId: 'thread_sender', messageId: unreadable.id }]));
    }
    assert.equal(matterCount(), 0);
  });
});

describe('matter callback writes: admitted watcher sources and wrong-thread coordinates', () => {
  let world;
  beforeEach(async () => {
    world = await matterCallbackFixture();
  });
  afterEach(async () => {
    await world.app.close();
    await world.evidenceStore.close();
  });
  const write = (sources, requestId) =>
    world.app.inject({
      method: 'POST',
      url: '/api/callbacks/memory-matters/write',
      headers: headers('call-a'),
      payload: { operation: 'create', requestId, title: 'Watcher review', summary: 'Verify first.', sources },
    });

  it('a cat cites the watcher delivery addressed to it; the owner reads the page and another cat does not', async () => {
    const { app, messageStore, threadA } = world;
    const delivery = messageStore.append({
      from: WATCHER,
      userId: 'owner-a',
      threadId: threadA.id,
      content: '@codex-astra\n\n守望猫看了刚结束的这一轮，有 1 句：\n\n**甲**：先核实际入口。',
      mentions: ['codex-astra'],
      timestamp: 3_000,
      source: { connector: 'watcher-panel', label: '守望猫', icon: 'watcher', meta: { roundId: 'r1', labels: ['甲'] } },
      extra: { targetCats: ['codex-astra'] },
    });
    const created = await write([{ threadId: threadA.id, messageId: delivery.id }], 'watcher-source');
    assert.equal(created.statusCode, 201, created.body);
    const matterId = created.json().matter.matterId;
    const ownerPage = await app.inject({
      url: `/api/memory/matters/${matterId}`,
      headers: { 'x-test-owner-session': 'owner-a' },
    });
    assert.equal(ownerPage.statusCode, 200, ownerPage.body);
    assert.deepEqual(ownerPage.json().entries[0].source.author, WATCHER);
    const otherCat = await app.inject({ url: `/api/callbacks/memory-matters/${matterId}`, headers: headers('call-b') });
    assert.equal(otherCat.statusCode, 404, otherCat.body);
  });

  it('a watcher-woken callback write without sources binds the thread alone and remains readable by another cat', async () => {
    const { app, credentials, messageStore, threadA } = world;
    const delivery = messageStore.append({
      from: WATCHER,
      userId: 'owner-a',
      threadId: threadA.id,
      content: '@codex-astra\n\n守望猫看了刚结束的这一轮，有 1 句：\n\n**甲**：先核实际入口。',
      mentions: ['codex-astra'],
      timestamp: 3_500,
      source: { connector: 'watcher-panel', label: '守望猫', icon: 'watcher', meta: { roundId: 'r2', labels: ['甲'] } },
      extra: { targetCats: ['codex-astra'] },
    });
    credentials.set('call-watcher-wake', {
      threadId: threadA.id,
      catId: 'codex-astra',
      originTriggerMessageId: delivery.id,
    });
    const created = await app.inject({
      method: 'POST',
      url: '/api/callbacks/memory-matters/write',
      headers: headers('call-watcher-wake'),
      payload: {
        operation: 'create',
        requestId: 'watcher-wake-default',
        title: 'Shared watcher note',
        summary: 'Verified the real entry.',
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const matterId = created.json().matter.matterId;
    const otherCat = await app.inject({ url: `/api/callbacks/memory-matters/${matterId}`, headers: headers('call-b') });
    assert.equal(otherCat.statusCode, 200, otherCat.body);
    assert.deepEqual(otherCat.json().entries[0].source, {
      kind: 'thread',
      threadId: threadA.id,
      origin: 'invocation',
    });
  });

  it('a message cited under the wrong thread returns invalid_source naming its real thread instead of a bare 404', async () => {
    const { threadA, threadB, original } = world;
    const response = await write([{ threadId: threadB.id, messageId: original.id }], 'wrong-thread');
    assert.equal(response.statusCode, 400, response.body);
    const body = response.json();
    assert.equal(body.error, 'invalid_source');
    assert.equal(body.reason, 'thread_mismatch');
    assert.ok(body.message.includes(threadA.id), body.message);
    const missing = await write([{ threadId: threadB.id, messageId: 'missing-message' }], 'missing');
    assert.equal(missing.statusCode, 404, missing.body);
    assert.equal(missing.json().error, 'not_available');
  });
});
