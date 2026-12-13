import assert from 'node:assert/strict';
import test from 'node:test';
import { projectionGate, projectionReader, moveRequest } from '../src/web/live.js';
import { privateRoute } from '../src/web/composer.js';

test('old pulls, replayed notifications and late projections never replace a newer view', () => {
  const gate = projectionGate(11);
  const first = gate.start();
  assert.equal(gate.event('message.received', 12), true);
  assert.equal(gate.event('turn.started', 12), false);
  assert.equal(gate.event('turn.started', 10), false);
  const second = gate.start();
  assert.equal(gate.commit(first, 11), false);
  assert.equal(gate.commit(second, 12), true);
  assert.equal(gate.commit(gate.start(), 9), false);
  const beforeReset = gate.start();
  assert.equal(gate.event('projection.reset', 3), true);
  assert.equal(gate.commit(beforeReset, 15), false);
  assert.equal(gate.commit(gate.start(), 3), true);
  assert.equal(gate.event('turn.started', 2), false);
  assert.equal(gate.commit(gate.start(), 3), true);
});

function scenario() {
  const gate = projectionGate(7);
  const pending = [];
  const applied = [];
  const load = async () => {
    const request = gate.start();
    const response = Promise.withResolvers();
    pending.push(response);
    const next = await response.promise;
    if (gate.commit(request, next.cursor)) applied.push(next);
  };
  return { gate, pending, applied, ...projectionReader(load) };
}

test('a completed restore is reflected in the still-open member list when SSE races its GET', async () => {
  const { gate, pending, applied, pull, invalidate } = scenario();
  let list = false;
  const command = pull().then(() => { list = applied.at(-1)?.active ?? false; });
  assert.ok(gate.event('member.restore', 8));
  const sse = invalidate();
  await Promise.resolve();
  pending[0].resolve({ cursor: 8, active: true });
  await command;
  assert.equal(list, true, 'the dialog drew from the old projection');
  await Promise.resolve();
  assert.equal(pending.length, 2);
  pending[1].resolve({ cursor: 8, active: true });
  await sse;
});

test('continuous deltas permit intermediate paints and collapse into one trailing projection', async () => {
  const { gate, pending, applied, pull, invalidate } = scenario();
  const first = pull();
  const burst = [];
  for (let i=8; i<=30; i++) {
    assert.ok(gate.event('response.event', i));
    burst.push(invalidate());
  }
  assert.equal(pending.length, 1);
  pending[0].resolve({ cursor: 10 });
  await first;
  await Promise.resolve();
  assert.equal(applied[0].cursor, 10);
  assert.equal(pending.length, 2);
  assert.ok(gate.event('response.event', 31));
  const tail = invalidate();
  pending[1].resolve({ cursor: 30 });
  await Promise.all(burst);
  assert.equal(pending.length, 3);
  pending[2].resolve({ cursor: 31 });
  await tail;
  assert.deepEqual(applied.map(p=>p.cursor), [10, 30, 31]);
});

test('overlapping foreground reads follow the last selection and discard older results', async () => {
  const { gate, pending, applied, pull, invalidate } = scenario();
  let saved;
  const a = pull().then(() => { saved = applied.at(-1)?.id ?? 'stale'; });
  assert.ok(gate.event('draft.saved', 8));
  const notice = invalidate();
  const b = pull();
  const c = pull();
  assert.equal(pending.length, 3);
  pending[0].resolve({ cursor: 8, id:'first' });
  pending[1].resolve({ cursor: 8, id:'second' });
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(saved, undefined);
  pending[2].resolve({ cursor: 9, id:'third' });
  await Promise.all([a,b,c,notice]);
  assert.equal(saved, 'third');
  assert.deepEqual(applied, [{ cursor: 9, id:'third' }]);
  assert.equal(pending.length, 3);
});

test('a rejected foreground read surfaces its error, then a pending refresh can recover', async () => {
  const { pending, applied, pull, invalidate } = scenario();
  const read = pull();
  const refresh = invalidate();
  assert.equal(pending.length, 1);
  pending[0].reject(Error('offline'));
  await assert.rejects(read,/offline/);
  assert.equal(pending.length, 2);
  pending[1].resolve({ cursor: 10 });
  await refresh;
  assert.deepEqual(applied,[{ cursor: 10 }]);
});

test('ledger reset during a pending read rejects the old higher cursor and admits the next ledger', async () => {
  const { gate, pending, applied, pull, invalidate } = scenario();
  const read = pull();
  assert.ok(gate.event('projection.reset', 0));
  const refresh = invalidate();
  pending[0].resolve({ cursor: 512, id: 'retired' });
  await read;
  assert.deepEqual(applied, []);
  assert.equal(pending.length, 2);
  pending[1].resolve({ cursor: 1, id: 'new' });
  await refresh;
  assert.deepEqual(applied, [{ cursor: 1, id: 'new' }]);
});

test('a failed new selection surfaces to both callers and never draws the old thread on reconnect', async () => {
  const { gate, pending, applied, pull, invalidate } = scenario();
  const first = pull();
  assert.ok(gate.event('draft.saved', 8));
  const notice = invalidate();
  const selected = pull();
  pending[0].resolve({ cursor: 8, id: 'first' });
  const rejected = Promise.all([first, selected].map(read => assert.rejects(read, /offline/)));
  pending[1].reject(Error('offline'));
  await rejected;
  await notice;
  assert.deepEqual(applied, []);
  const reconnect = invalidate();
  await Promise.resolve();
  assert.equal(pending.length, 3);
  pending[2].resolve({ cursor: 10, id: 'selected' });
  await reconnect;
  assert.deepEqual(applied, [{ cursor: 10, id: 'selected' }]);
});

test('moving a queue entry uses the projected identity and revision without changing the source', () => {
  const items = Object.freeze(['a', 'b', 'c'].map(id => Object.freeze({id, text: 'same'})));
  const queue = { items, revision: 8 };
  assert.deepEqual(moveRequest(queue, 1, -1), { order: ['b', 'a', 'c'], revision: 8 });
  assert.deepEqual(moveRequest(queue, 0, 1), { order: ['b', 'a', 'c'], revision: 8 });
  assert.deepEqual(items.map(row => row.id), ['a', 'b', 'c']);
});

test('a private route is pinned to the selected member even when text mentions the whole team', () => {
  assert.deepEqual(privateRoute('m'), { privateTo: 'm', targets: ['m'], relay: false, mode: 'direct' });
  assert.deepEqual(privateRoute(''), {});
});
