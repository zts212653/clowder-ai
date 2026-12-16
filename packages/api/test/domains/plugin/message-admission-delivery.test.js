import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { LifecycleHookRegistry } from '../../../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';
import {
  createMessageAdmissionDelivery,
  createMessageAdmissionJournal,
} from '../../../dist/domains/plugin/declared/lifecycle/message-admission-delivery.js';
import { createMessageAdmissionTransfer } from '../../../dist/infrastructure/scheduler/legacy/adopt-message-admission-journal.js';
import { stageLegacyPendingActions } from '../../../dist/infrastructure/scheduler/legacy/stage-legacy-pending-actions.js';

test('startup stages only pending recall envelopes across pages without changing source rows', async () => {
  const db = new Database(':memory:');
  let staged;
  try {
    assert.equal(await stageLegacyPendingActions(db), undefined);
    db.exec('CREATE TABLE memory_event_outbox (id TEXT PRIMARY KEY, payload TEXT)');
    const insert = db.prepare('INSERT INTO memory_event_outbox VALUES (?, ?)');
    const expected = Array.from({ length: 35 }, (_, index) => ({
      id: `recall-${index}`,
      payload: JSON.stringify({ kind: 'recall', arguments: [{ ...coordinate, index }] }),
    }));
    insert.run('magic', JSON.stringify({ kind: 'magic_word' }));
    insert.run('malformed', '{');
    for (const { id, payload } of expected) insert.run(id, payload);
    const before = db.prepare('SELECT * FROM memory_event_outbox ORDER BY rowid').all();
    staged = await stageLegacyPendingActions(db);
    assert.ok(staged);
    const stagedRows = (await readFile(staged.path, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(stagedRows, expected);
    assert.deepEqual(db.prepare('SELECT * FROM memory_event_outbox ORDER BY rowid').all(), before);
  } finally {
    await staged?.close();
    db.close();
  }
});

const coordinate = {
  ownerUserId: 'owner',
  threadId: 'thread',
  messageId: 'message',
  catId: 'codex',
  timestamp: 17,
};
const declare = { type: 'lifecycle-hook', id: 'input', hook: 'message.admitted', method: 'observeInput' };

test('legacy coordinates copy in bounded pages, survive interrupted acknowledgment, and preserve the source rows', async () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE memory_event_outbox (id TEXT PRIMARY KEY, payload TEXT)');
    const insert = db.prepare('INSERT INTO memory_event_outbox VALUES (?, ?)');
    const { ownerUserId, catId, ...message } = coordinate;
    const legacyRedis = [];
    for (let index = 0; index < 35; index++) {
      insert.run(
        `event-${index}`,
        JSON.stringify({
          kind: 'magic_word',
          owner: ownerUserId,
          event: { ...message, messageId: `sqlite-${index}`, cat: catId, type: 'literal' },
        }),
      );
      legacyRedis.push(
        JSON.stringify({ ...message, messageId: `redis-${index}`, owner: ownerUserId, catId, words: ['literal'] }),
      );
    }
    insert.run('recall', JSON.stringify({ kind: 'recall' }));
    const readSource = () => db.prepare('SELECT * FROM memory_event_outbox ORDER BY rowid').all();
    const before = readSource();
    const redisPages = [];
    const redis = {
      zrange: async (key, start, end) => {
        redisPages.push([key, start, end]);
        return legacyRedis.slice(start, end + 1);
      },
    };
    const journal = createMessageAdmissionJournal(db);
    const interrupted = new AbortController();
    const first = createMessageAdmissionTransfer(
      db,
      (entries) => {
        journal.import(entries);
        interrupted.abort(new Error('interrupted after stage'));
      },
      redis,
    );
    await assert.rejects(first(interrupted.signal), /interrupted after stage/);
    assert.equal(db.prepare('SELECT COUNT(*) FROM message_admission_transfer').pluck().get(), 0);
    const staged = [];
    const transfer = createMessageAdmissionTransfer(
      db,
      (entries) => {
        staged.push(entries.length);
        return journal.import(entries);
      },
      redis,
    );
    const signal = new AbortController().signal;
    assert.equal(await transfer(signal), false);
    assert.equal(await transfer(signal), false);
    assert.equal(await transfer(signal), true);
    assert.equal(await transfer(signal), true);
    assert.deepEqual(staged, [32, 3, 32, 3]);
    assert.deepEqual(redisPages, [
      ['msg:memory-events:pending', 0, 31],
      ['msg:memory-events:pending', 32, 63],
    ]);
    assert.deepEqual(db.prepare('SELECT cursor, complete FROM message_admission_transfer ORDER BY source').all(), [
      { cursor: 35, complete: 1 },
      { cursor: 35, complete: 1 },
    ]);
    assert.equal(db.prepare('SELECT COUNT(*) FROM message_admission_pending').pluck().get(), 70);
    assert.deepEqual(readSource(), before);
  } finally {
    db.close();
  }
});

test('disabling a consumer aborts dispatch and restart replays the exact owner source', async () => {
  const db = new Database(':memory:');
  const registry = new LifecycleHookRegistry();
  const source = { ...coordinate, userId: 'owner', catId: null, content: 'stored text', deliveryStatus: 'queued' };
  const otherSource = { ...source, userId: 'foreign' };
  const messages = { getById: async (id) => (id === coordinate.messageId ? source : otherSource) };
  const journal = createMessageAdmissionJournal(db);
  const errors = [];
  const options = { registry, messages, journal, onError: (error) => errors.push(error) };
  let delivery = createMessageAdmissionDelivery(options);
  try {
    assert.equal(delivery.active(), false);
    const started = Promise.withResolvers();
    const disable = registry.register(
      { pluginId: 'listener', pluginInstanceId: 'first' },
      [declare],
      async (_id, _method, _payload, signal) => {
        started.resolve(signal);
        return new Promise(() => {});
      },
      new AbortController().signal,
    );
    delivery.committed(coordinate);
    const flushing = delivery.flush();
    const signal = await started.promise;
    disable();
    await flushing;
    assert.equal(signal.aborted, true);
    assert.equal(journal.pending(Date.now()).length, 1);
    await delivery.close();

    const observed = [];
    registry.register(
      { pluginId: 'listener', pluginInstanceId: 'second' },
      [declare],
      async (_id, _method, payload) => observed.push(payload),
      new AbortController().signal,
    );
    journal.committed({ ...coordinate, messageId: 'different-owner' });
    delivery = createMessageAdmissionDelivery(options);
    await delivery.flush();
    assert.deepEqual(observed, [{ ...coordinate, content: 'stored text' }]);
    assert.deepEqual(journal.pending(Date.now()), []);
    assert.deepEqual(errors, []);
  } finally {
    await delivery.close();
    db.close();
  }
});

test('Host records before a reader exists and rechecks the current source when a reader appears', async () => {
  const db = new Database(':memory:');
  const registry = new LifecycleHookRegistry();
  const journal = createMessageAdmissionJournal(db);
  const observed = [];
  const errors = [];
  const messages = {
    getById: async (id) => ({
      id,
      threadId: coordinate.threadId,
      userId: id === 'other' ? 'another-owner' : coordinate.ownerUserId,
      catId: null,
      content: 'latest content',
      ...(id === 'withdrawn' && { recall: { version: 1 } }),
    }),
  };
  const delivery = createMessageAdmissionDelivery({ registry, messages, journal, onError: (err) => errors.push(err) });
  try {
    for (const messageId of ['withdrawn', 'other', coordinate.messageId]) {
      delivery.committed({ ...coordinate, messageId });
    }
    await delivery.flush();
    const pending = journal.pending(Date.now());
    assert.equal(pending.length, 3);
    assert.ok(pending.every((text) => !text.includes('content')));
    registry.register(
      { pluginId: 'listener', pluginInstanceId: 'reader' },
      [declare],
      async (_id, _method, payload) => observed.push(payload),
      new AbortController().signal,
    );
    await delivery.flush();
    await delivery.flush();
    assert.deepEqual(observed, [{ ...coordinate, content: 'latest content' }]);
    assert.deepEqual(journal.pending(Date.now()), []);
    assert.deepEqual(errors, []);
  } finally {
    await delivery.close();
    db.close();
  }
});
