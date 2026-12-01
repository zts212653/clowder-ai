import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { ObservationDiagnostics } from '../src/domains/plugin/desktop-window-runtime/observation-diagnostics.js';
import { PluginStateClient } from '../src/domains/plugin/state-worker/client.js';
import { StateStore } from '../src/domains/plugin/state-worker/state-store.js';

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'f317-state-wait-'));
  const path = join(directory, 'inventory.json');
  const client = new PluginStateClient();
  const store = new StateStore('inventory', path, client);
  t.after(async () => {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.ready();
  const diagnostics = new ObservationDiagnostics();
  const observe = (work) => diagnostics.measure('broker-transaction', work);
  return { path, client, store, diagnostics, observe };
}

test('a queued real transaction distinguishes its predecessor release from execution and pending work', async (t) => {
  const f = await fixture(t);
  const entered = deferred();
  const release = deferred();
  const before = f.store.run(async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const pending = f.observe(() => f.store.run(async (token) => f.store.get({ entity: 'instance' }, token)));
  await delay(35);
  const waiting = f.diagnostics.snapshot().costs.state;
  release.resolve();
  await Promise.all([before, pending]);
  assert.ok(waiting, 'the original observation must retain the real StateStore queue evidence');
  assert.equal(waiting.transactions[0].acquiredMs, undefined, 'unreached execution is unknown, not zero');
  assert.equal(waiting.transactions[0].status, 'pending');
  const state = f.diagnostics.snapshot().costs.state;
  const tx = state.transactions[0];
  assert.ok(tx.acquiredMs - tx.queuedMs >= 25);
  assert.ok(tx.predecessorReleasedMs >= tx.queuedMs);
  assert.ok(tx.acquiredMs >= tx.predecessorReleasedMs);
  assert.equal(tx.status, 'ok');
  for (const phase of ['ready', 'begin', 'callback', 'commit']) assert.equal(tx.phases[phase].status, 'ok');
  assert.equal(state.requests.find((r) => r.op === 'get').transaction, tx.index);
  assert.equal(JSON.stringify(state).includes(f.path), false);
});

test('actual SQLite lock waiting stays in worker execution, not preceding Host queue time', async (t) => {
  const f = await fixture(t);
  const database = new Database(`${f.path}.state.sqlite`);
  t.after(() => database.close());
  database.exec('BEGIN IMMEDIATE');
  const release = setTimeout(() => database.exec('ROLLBACK'), 50);
  t.after(() => {
    clearTimeout(release);
    if (database.inTransaction) database.exec('ROLLBACK');
  });
  await f.observe(() => f.store.run(async (token) => f.store.get({ entity: 'instance' }, token)));
  const state = f.diagnostics.snapshot().costs.state;
  assert.ok(state, 'worker timing must reach the same real observation');
  const begin = state.requests.find((r) => r.op === 'begin');
  assert.ok(begin.workerFinishedMs - begin.workerStartedMs >= 25);
  assert.ok(begin.workerStartedMs >= begin.sentMs, 'main and worker hrtime share a comparable basis');
  assert.ok(begin.receivedMs >= begin.workerFinishedMs);
  assert.equal(state.transactions[0].predecessorReleasedMs, undefined);
});

test('delayed delivery is separate from worker work, and response ownership survives a different caller context', async (t) => {
  const f = await fixture(t);
  const presence = new ObservationDiagnostics('presence');
  const worker = f.client.worker;
  const emit = worker.emit.bind(worker);
  let intercepted = false;
  worker.emit = (event, ...args) => {
    if (event === 'message' && !intercepted) {
      intercepted = true;
      setTimeout(() => {
        void presence.measure('authority', async () => emit(event, ...args));
      }, 45);
      return true;
    }
    return emit(event, ...args);
  };
  await f.observe(() => f.store.get({ entity: 'instance' }));
  const state = f.diagnostics.snapshot().costs.state;
  assert.ok(state, 'the emitted response must update the record captured when sending');
  const read = state.requests.find((r) => r.op === 'get');
  assert.ok(read.receivedMs - read.workerFinishedMs >= 30);
  assert.equal(presence.snapshot().costs.state, undefined, 'presence must not receive the observer reply');
});

test('a lost commit reply keeps unknown worker points and records the existing durable outcome recovery', async (t) => {
  const f = await fixture(t);
  const send = f.client.request.bind(f.client);
  f.client.request = (operation) => {
    if (operation.op === 'commit') {
      const worker = f.client.worker;
      worker.removeAllListeners('message');
      worker.once('message', () => worker.terminate());
    }
    return send(operation);
  };
  assert.equal(await f.observe(() => f.store.run(async () => 'committed')), 'committed');
  const state = f.diagnostics.snapshot().costs.state;
  assert.ok(state, 'commit recovery must keep the original observation record');
  const commit = state.requests.find((r) => r.op === 'commit');
  assert.equal(commit.status, 'worker-exit');
  assert.equal(commit.workerFinishedMs, undefined, 'a dropped message cannot prove when the worker finished');
  assert.equal(state.requests.find((r) => r.op === 'outcome').status, 'ok');
  assert.equal(state.transactions[0].phases.outcome.status, 'ok');
});

test('ordinary calls send no diagnostic flag and receive no extra worker metadata', async (t) => {
  const f = await fixture(t);
  const worker = f.client.worker;
  const post = worker.postMessage.bind(worker);
  const requests = [];
  const replies = [];
  worker.postMessage = (request) => {
    requests.push(request);
    return post(request);
  };
  worker.on('message', (response) => replies.push(response));
  await f.store.run(async (token) => f.store.get({ entity: 'instance' }, token));
  assert.equal(requests.length, 3);
  assert.equal(replies.length, 3);
  assert.ok(requests.every((r) => !Object.hasOwn(r, 'diagnostics')));
  assert.ok(replies.every((r) => !Object.hasOwn(r, 'timing')));
  assert.equal(f.diagnostics.snapshot().costs.state, undefined);
});

test('diagnostic capture and snapshot failures cannot change transaction results or the original error', async (t) => {
  const f = await fixture(t);
  t.mock.method(f.diagnostics.costs.state, 'transaction', () => {
    throw new Error('diagnostic failed');
  });
  assert.equal(await f.observe(() => f.store.run(async () => 'business-result')), 'business-result');
  const failure = new Error('business-error');
  await assert.rejects(
    f.observe(() =>
      f.store.run(async () => {
        throw failure;
      }),
    ),
    (error) => error === failure,
  );
  t.mock.method(f.diagnostics.costs.state, 'request', () => {
    throw new Error('capture failed');
  });
  assert.equal(await f.observe(() => f.store.get({ entity: 'instance' })), undefined);
  t.mock.method(f.diagnostics.costs.state, 'snapshot', () => {
    throw new Error('snapshot failed');
  });
  assert.equal(f.diagnostics.snapshot().costs.state, undefined);
});

test('the per-observation request budget is fixed and ordinary later calls cannot append to it', async (t) => {
  const f = await fixture(t);
  await f.observe(async () => {
    for (let i = 0; i < 40; i++) await f.store.get({ entity: 'instance' });
  });
  const state = f.diagnostics.snapshot().costs.state;
  assert.equal(state.requests.length, 24);
  assert.equal(state.omittedRequests, 16);
  assert.equal(state.capped, true);
  assert.ok(JSON.stringify(state).length < 12_288);
  await f.store.get({ entity: 'instance' });
  assert.deepEqual(f.diagnostics.snapshot().costs.state, state, 'no global collection or idle polling');
});

test('capped transactions count omitted requests without inventing an enclosing recorded transaction', async (t) => {
  const f = await fixture(t);
  await f.observe(async () => {
    for (let i = 0; i < 8; i++) await f.store.run(async () => undefined);
  });
  const state = f.diagnostics.snapshot().costs.state;
  assert.equal(state.transactions.length, 4);
  assert.equal(state.omittedTransactions, 4);
  assert.equal(state.requests.length, 8);
  assert.equal(state.omittedRequests, 8);
  assert.equal(state.capped, true);
  assert.ok(state.requests.every((r) => state.transactions.some((tx) => tx.index === r.transaction)));
});

test('incomparable worker timestamps are explicitly unknown and cannot turn a successful read into a failure', async (t) => {
  const f = await fixture(t);
  const worker = f.client.worker;
  const emit = worker.emit.bind(worker);
  worker.emit = (event, ...args) => {
    if (event === 'message') args[0].timing = { started: Number.NaN, finished: Number.NaN };
    return emit(event, ...args);
  };
  assert.equal(await f.observe(() => f.store.get({ entity: 'instance' })), undefined);
  const request = f.diagnostics.snapshot().costs.state.requests[0];
  assert.equal(request.status, 'ok');
  assert.equal(request.workerClock, 'incomparable');
  assert.equal(request.workerStartedMs, undefined);
  assert.equal(request.workerFinishedMs, undefined);
});
