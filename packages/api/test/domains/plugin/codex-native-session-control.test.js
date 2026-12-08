import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../../dist/domains/plugin/bundled-package-index.js';
import { createCodexAppServerTransport } from '../../../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';

const controlModule = import(
  '../../../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-f322.js'
);

test('the verified Codex archive uses only its current control grant', async (t) => {
  const pluginId = 'official.agent-codex';
  const sessionId = 'native-thread-1';
  const codex = createCodexAppServerTransport();
  let dispatch;
  const { manager, setEnabled } = await setupBundledOfficialAgentRuntime(t, [pluginId], {
    resolveAgentAdapterV2Transport(...args) {
      const transport = codex(...args);
      if (transport && args[1].id === 'codex-app-server') dispatch = args[2];
      return transport;
    },
  });
  assert.equal((await manager.get(pluginId)).plugin.packageDigest, BUNDLED_PACKAGE_ARCHIVES[pluginId].packageDigest);
  assert.equal(typeof dispatch, 'function');
  let controlCalls = 0;
  const invokeGoal = () =>
    dispatch('goal', { sessionId, action: 'get' }, t.signal, {
      async executeControl(signal) {
        signal.throwIfAborted();
        controlCalls++;
        return { goal: null };
      },
    });
  assert.deepEqual(await invokeGoal(), { action: 'get', runtimeSessionId: sessionId, goal: null });
  const compact = await dispatch('compact', { sessionId }, t.signal, {
    async executeControl(signal, observe) {
      signal.throwIfAborted();
      assert.equal(
        await observe({ kind: 'compaction', threadId: sessionId, turnId: 'turn-1', itemId: 'item-1' }),
        false,
      );
      assert.equal(
        await observe({ kind: 'settled', threadId: sessionId, turnId: 'turn-1', status: 'completed' }),
        true,
      );
      controlCalls++;
    },
  });
  assert.deepEqual(compact, {
    eventId: 'context-compaction:codex:app_server:native-thread-1:turn-1:item-1',
    runtimeSessionId: sessionId,
    evidenceRef: 'codex_app_server_context_compaction:native-thread-1:turn-1:item-1',
  });
  const skills = await dispatch('capabilitySource', { sessionId }, t.signal, {
    async executeControl(signal) {
      signal.throwIfAborted();
      controlCalls++;
      return {
        providerVersion: '0.174.0',
        skillsAvailable: true,
        skills: { data: [{ skills: [{ name: 'project-skill' }], errors: [] }] },
      };
    },
  });
  assert.equal(skills.availability, 'degraded');
  assert.deepEqual(
    skills.artifacts.map(({ name }) => name),
    ['project-skill'],
  );
  const status = await dispatch('status', { sessionId }, t.signal, {
    async executeControl(signal) {
      signal.throwIfAborted();
      controlCalls++;
      return {
        thread: { status: 'active', canAcceptDirectInput: true },
        capabilities: { imageGeneration: true, namespaceTools: false, webSearch: false },
        permissionProfiles: { activeId: null, profiles: [] },
        account: { authenticated: false },
        rateLimits: 'provider_request_failed',
        nativeThreadList: { count: 1, boundThreadPresent: true, hasMore: false },
      };
    },
  });
  assert.deepEqual(status.thread, { availability: 'available', status: 'active', canAcceptDirectInput: true });
  assert.deepEqual(status.rateLimits, { availability: 'unavailable', reason: 'provider_request_failed' });
  const fork = await dispatch('fork', { sessionId }, t.signal, {
    async executeControl(signal) {
      signal.throwIfAborted();
      controlCalls++;
      return 'native-fork';
    },
  });
  assert.equal(fork.forkedRuntimeSessionId, 'native-fork');
  assert.equal(fork.sourceRuntimeSessionId, sessionId);
  await setEnabled(pluginId, false);
  assert.throws(invokeGoal, /Agent control activation changed/);
  assert.equal(controlCalls, 5);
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
  const { requestAuthorizedCodexCompaction } = await controlModule;
  const inbox = new Inbox();
  const writes = [];
  const events = [];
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
      }
    },
    close: async () => inbox.close(),
    terminate: async () => inbox.close(),
  };

  const dispatched = Promise.withResolvers();
  const settled = requestAuthorizedCodexCompaction(
    wire,
    'native-thread-1',
    1_000,
    new AbortController().signal,
    (event) => {
      events.push(event);
      if (event.kind === 'settled') dispatched.resolve();
      return event.kind === 'settled';
    },
  );
  let consumed = false;
  void settled.then(() => {
    consumed = true;
  });
  await dispatched.promise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(consumed, false);
  inbox.push({ id: writes.find(({ method }) => method === 'thread/compact/start').id, result: {} });
  await settled;
  assert.deepEqual(events, [
    { kind: 'compaction', threadId: 'native-thread-1', turnId: 'compact-turn-1', itemId: 'compact-item-1' },
    { kind: 'settled', threadId: 'native-thread-1', turnId: 'compact-turn-1', status: 'completed' },
  ]);
  assert.deepEqual(
    writes.filter((message) => typeof message.method === 'string').map((message) => message.method),
    ['initialize', 'initialized', 'thread/resume', 'thread/compact/start'],
  );
});

test('native session control refuses to compact when rejoin returns a different runtime', async () => {
  const { requestAuthorizedCodexCompaction } = await controlModule;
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
    requestAuthorizedCodexCompaction(wire, 'native-thread-1', 100, new AbortController().signal, () =>
      assert.fail('unexpected event'),
    ),
    /authoritative_compaction_rejoin_mismatch/,
  );
  assert.deepEqual(methods, ['initialize', 'initialized', 'thread/resume']);
});

test('native session control rejects a compaction minted for another runtime', async () => {
  const { requestAuthorizedCodexCompaction } = await controlModule;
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
    requestAuthorizedCodexCompaction(wire, 'native-thread-1', 20, new AbortController().signal, () =>
      assert.fail('unexpected event'),
    ),
    /authoritative_compaction_observation_timeout/,
  );
});

test('native session control settles and releases the wire when the provider stream closes during initialize', async () => {
  const { requestAuthorizedCodexCompaction } = await controlModule;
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
      requestAuthorizedCodexCompaction(wire, 'native-thread-1', 40, new AbortController().signal, () =>
        assert.fail('unexpected event'),
      ),
      rejectAfter(200),
    ]),
    /authoritative_compaction_stream_closed/,
  );
  assert.equal(closeCalls, 1);
});

test('native session control deadline covers an initialize request that never answers', async () => {
  const { requestAuthorizedCodexCompaction } = await controlModule;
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
      requestAuthorizedCodexCompaction(wire, 'native-thread-1', 40, new AbortController().signal, () =>
        assert.fail('unexpected event'),
      ),
      rejectAfter(200),
    ]),
    /authoritative_compaction_observation_timeout/,
  );
  assert.equal(closeCalls, 1);
});
