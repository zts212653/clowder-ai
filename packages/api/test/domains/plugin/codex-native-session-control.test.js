import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../../dist/domains/plugin/bundled-package-index.js';
import { setupCodexNativeControls } from '../../helpers/codex-native-control-fixture.js';

const pluginId = 'official.agent-codex';
const sessionId = 'native-thread-1';
let controls;
before(async (t) => { controls = await setupCodexNativeControls(t); });

function compact(wire, timeoutMs = 1_000) {
  return controls.invoke('compact', { sessionId }, { wire, timeoutMs });
}

test('the verified Codex archive projects the current control connection and revokes a disabled activation', async (t) => {
  assert.equal((await controls.manager.get(pluginId)).plugin.packageDigest, BUNDLED_PACKAGE_ARCHIVES[pluginId].packageDigest);
  let controlCalls = 0;
  const invokeGoal = () =>
    controls.dispatch('goal', { sessionId, request: { action: 'get' } }, t.signal, {
      withControlConnection(signal, run) {
        signal.throwIfAborted();
        controlCalls++;
        return run({
          async request(method, params) {
            assert.deepEqual(params, { threadId: sessionId });
            if (method === 'thread/resume') return { thread: { id: sessionId } };
            assert.equal(method, 'thread/goal/get');
            return { goal: null };
          },
        });
      },
    });
  assert.deepEqual(await invokeGoal(), { action: 'get', runtimeSessionId: sessionId, goal: null });
  const revoke = await setupCodexNativeControls(t);
  const admitted = revoke.dispatch;
  await revoke.setEnabled(pluginId, false);
  assert.throws(() => admitted('goal', { sessionId }, t.signal, {
    withControlConnection: () => assert.fail('disabled activation must not reach the connection'),
  }), /Agent control activation changed/);
  assert.equal(controlCalls, 1);
});

class Inbox {
  #values = [];
  #waiters = [];
  #closed = false;

  push(value) {
    const waiter = this.#waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.#values.push(value);
  }

  close() {
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        const value = this.#values.shift();
        if (value !== undefined) return Promise.resolve({ value, done: false });
        if (this.#closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.#waiters.push(resolve));
      },
    };
  }
}

function rejectAfter(ms) {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('test_guard_timeout')), ms);
    timer.unref?.();
  });
}

test('native session control filters notifications and completes only after provider acknowledgement', async () => {
  const inbox = new Inbox();
  const writes = [];
  const dispatched = Promise.withResolvers();
  const wire = {
    read: () => inbox,
    write: async (message) => {
      writes.push(message);
      if (message.method === 'initialize') inbox.push({ id: message.id, result: {} });
      if (message.method === 'thread/resume') {
        inbox.push({ id: message.id, result: { thread: { id: 'native-thread-1' } } });
      }
      if (message.method === 'thread/compact/start') {
        inbox.push({
          method: 'item/started',
          params: {
            threadId: 'native-thread-1',
            turnId: 'compact-turn-1',
            item: { id: 'compact-item-1', type: 'contextCompaction', auth: 'hidden-fixture' },
          },
        });
        inbox.push({
          method: 'turn/completed',
          params: {
            threadId: 'native-thread-1',
            turn: { id: 'compact-turn-1', status: 'completed' },
          },
        });
        dispatched.resolve();
      }
    },
    close: async () => inbox.close(),
    terminate: async () => inbox.close(),
  };

  const settled = compact(wire);
  let consumed = false;
  void settled.then(() => {
    consumed = true;
  });
  await dispatched.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(consumed, false);
  inbox.push({ id: writes.find(({ method }) => method === 'thread/compact/start').id, result: {} });
  const observation = await settled;
  assert.equal(observation.eventId, 'context-compaction:codex:app_server:native-thread-1:compact-turn-1:compact-item-1');
  assert.doesNotMatch(JSON.stringify(observation), /hidden-fixture/);
  assert.deepEqual(
    writes.filter((message) => typeof message.method === 'string').map((message) => message.method),
    ['initialize', 'initialized', 'thread/resume', 'thread/compact/start'],
  );
});

test('native session control refuses to compact when rejoin returns a different runtime', async () => {
  const inbox = new Inbox();
  const methods = [];
  const wire = {
    read: () => inbox,
    write: async (message) => {
      if (typeof message.method === 'string') methods.push(message.method);
      if (message.method === 'initialize') inbox.push({ id: message.id, result: {} });
      if (message.method === 'thread/resume') {
        inbox.push({ id: message.id, result: { thread: { id: 'other-thread' } } });
      }
    },
    close: async () => inbox.close(),
    terminate: async () => inbox.close(),
  };

  await assert.rejects(
    compact(wire, 300),
    /authoritative_compaction_rejoin_mismatch/,
  );
  assert.deepEqual(methods, ['initialize', 'initialized', 'thread/resume']);
});

test('native session control rejects a compaction minted for another runtime', async () => {
  const inbox = new Inbox();
  const wire = {
    read: () => inbox,
    write: async (message) => {
      if (message.method === 'initialize') inbox.push({ id: message.id, result: {} });
      if (message.method === 'thread/resume') {
        inbox.push({ id: message.id, result: { thread: { id: 'native-thread-1' } } });
      }
      if (message.method === 'thread/compact/start') {
        inbox.push({ id: message.id, result: {} });
        inbox.push({
          method: 'item/started',
          params: {
            threadId: 'other-thread',
            turnId: 'compact-turn-1',
            item: { id: 'compact-item-1', type: 'contextCompaction' },
          },
        });
      }
    },
    close: async () => inbox.close(),
    terminate: async () => inbox.close(),
  };

  await assert.rejects(
    compact(wire, 100),
    /authoritative_compaction_observation_timeout/,
  );
});

test('native session control settles and releases the wire when the provider stream closes during initialize', async () => {
  const inbox = new Inbox();
  inbox.close();
  let closeCalls = 0;
  const wire = {
    read: () => inbox,
    write: async () => {},
    close: async () => {
      closeCalls += 1;
    },
    terminate: async () => {},
  };

  await assert.rejects(
    Promise.race([
      compact(wire, 200),
      rejectAfter(1000),
    ]),
    /authoritative_compaction_stream_closed/,
  );
  assert.equal(closeCalls, 1);
});

test('native session control deadline covers an initialize request that never answers', async () => {
  const inbox = new Inbox();
  let closeCalls = 0;
  const wire = {
    read: () => inbox,
    write: async () => {},
    close: async () => {
      closeCalls += 1;
      inbox.close();
    },
    terminate: async () => inbox.close(),
  };

  await assert.rejects(
    Promise.race([
      compact(wire, 200),
      rejectAfter(1000),
    ]),
    /authoritative_compaction_observation_timeout/,
  );
  assert.equal(closeCalls, 1);
});
