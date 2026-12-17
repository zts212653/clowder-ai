import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { RetainedRemoteValue } from '../dist/domains/plugin/execution-worker/protocol.js';
import { RemoteValues } from '../dist/domains/plugin/execution-worker/remote-values.js';

for (const [name, alreadyDestroyed, failure] of [
  ['open stream', false, null],
  ['already destroying stream', true, null],
  ['stream cleanup failure', false, new Error('native iterator cleanup failed')],
]) {
  test(`execution close waits for a retained Readable: ${name}`, { timeout: 3_000 }, async () => {
    const codec = new RemoteValues({});
    const cleanup = Promise.withResolvers();
    let cleaned = false;
    const readable = Readable.from(
      (async function* () {
        try {
          yield 'native frame';
        } finally {
          await cleanup.promise;
          cleaned = true;
        }
      })(),
      failure ? { destroy: (_error, callback) => callback(failure) } : undefined,
    );
    const emitted = failure ? new Promise((resolve) => readable.once('error', resolve)) : undefined;
    const { value } = codec.encodeResponse(new RetainedRemoteValue(readable), 'turn', () => codec.end('turn'));
    assert.equal(value.kind, 'readable');
    assert.deepEqual(await value.stream.getReader().read(), { value: 'native frame', done: false });
    if (alreadyDestroyed) readable.destroy();
    const result = codec.close().then((errors) => ({ errors, cleaned }));
    await setImmediate();
    cleanup.resolve();
    assert.deepEqual(await result, { errors: failure ? [failure] : [], cleaned: true });
    if (emitted) assert.equal(await emitted, failure);
  });
}

test('execution close accepts a retained Readable that has naturally finished', { timeout: 3_000 }, async () => {
  const codec = new RemoteValues({});
  const source = Readable.from([]);
  const { value } = codec.encodeResponse(new RetainedRemoteValue(source), 'turn', () => codec.end('turn'));
  assert.equal((await value.stream.getReader().read()).done, true);
  assert.deepEqual(await codec.close(), []);
});

test('execution close reports a retained Readable producer cleanup error', { timeout: 3_000 }, async () => {
  const codec = new RemoteValues({});
  const cleanup = Promise.withResolvers();
  const failure = new Error('native resource cleanup failed');
  const producer = new Readable({
    objectMode: true,
    read() {
      this.push('native frame');
    },
    destroy(_error, callback) {
      void cleanup.promise.then(() => callback(failure));
    },
  });
  const emitted = new Promise((resolve) => producer.once('error', resolve));
  const { value } = codec.encodeResponse(new RetainedRemoteValue(producer), 'turn', () => codec.end('turn'));
  await value.stream.getReader().read();
  const closed = codec.close();
  cleanup.resolve();
  assert.equal(await emitted, failure);
  assert.deepEqual(await closed, [failure]);
});

for (const [name, peerFirst, lateFailure] of [
  ['peer cancellation first', true, null],
  ['owner disposal first', false, null],
  ['cleanup failure after peer cancellation', true, new Error('late producer cleanup failed')],
]) {
  test(`execution close waits after a real stream transfer: ${name}`, { timeout: 3_000 }, async () => {
    const codec = new RemoteValues({});
    const destroying = Promise.withResolvers();
    const native = Promise.withResolvers();
    const finishDestroy = Promise.withResolvers();
    const cleaning = Promise.withResolvers();
    const cleanup = Promise.withResolvers();
    let cleaned = false;
    const producer = Readable.from(
      (async function* () {
        try {
          yield 1;
          await native.promise;
          yield 2;
        } finally {
          cleaning.resolve();
          await cleanup.promise;
          cleaned = true;
        }
      })(),
      {
        destroy(error, callback) {
          destroying.resolve();
          if (lateFailure) void finishDestroy.promise.then(() => callback(lateFailure));
          else callback(error);
        },
      },
    );
    const { value } = codec.encodeResponse(new RetainedRemoteValue(producer), 'turn', () => codec.end('turn'));
    const transferred = structuredClone(value.stream, { transfer: [value.stream] });
    const iterator = Readable.fromWeb(transferred, { objectMode: true, highWaterMark: 1 })[Symbol.asyncIterator]();
    assert.equal((await iterator.next()).value, 1);
    if (peerFirst) {
      await iterator.return();
      await destroying.promise;
    }
    const priorError = producer.errored;
    assert.equal(priorError !== null, peerFirst);
    const closed = codec.close().then((errors) => ({ errors, cleaned }));
    if (!peerFirst) await iterator.return();
    native.resolve();
    finishDestroy.resolve();
    await cleaning.promise;
    assert.equal(producer.closed, false);
    cleanup.resolve();
    assert.deepEqual(await closed, { errors: lateFailure ? [lateFailure] : [], cleaned: true });
    assert.equal(producer.errored, priorError);
  });
}
