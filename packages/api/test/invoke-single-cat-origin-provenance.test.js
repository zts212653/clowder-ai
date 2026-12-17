import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invokeSingleCat } from '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { HostTurnLifecycleHooks } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { LifecycleHookRegistry } from '../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';
import './helpers/setup-cat-registry.js';

test('invokeSingleCat persists the exact turn trigger separately from A2A reply threading', async () => {
  let createArgs;
  const deps = {
    registry: {
      async create(...args) {
        createArgs = args;
        return { invocationId: 'inv-direct-origin', callbackToken: 'tok-direct-origin' };
      },
      async verify() {
        return { ok: false, reason: 'unknown_invocation' };
      },
    },
    sessionManager: {
      async get() {
        return undefined;
      },
      async getOrCreate() {
        return {};
      },
      async store() {},
      async delete() {},
      resolveWorkingDirectory() {
        return '/tmp/test';
      },
    },
    threadStore: null,
    apiUrl: 'http://127.0.0.1:3004',
  };
  const service = {
    async *invoke() {
      yield { type: 'done', catId: 'codex', timestamp: Date.now() };
    },
  };

  for await (const _message of invokeSingleCat(deps, {
    catId: 'codex',
    service,
    prompt: 'direct user request',
    userId: 'user-1',
    threadId: 'thread-1',
    isLastCat: true,
    executionCausal: { triggerMessageId: 'msg-user-direct' },
  })) {
    // Drain the invocation so registry.create is observed through the real path.
  }

  assert.equal(createArgs[4], undefined, 'direct user turns must not become A2A replyTo provenance');
  assert.equal(createArgs[6], 'msg-user-direct', 'exact turn origin must reach callback auth storage');
});

function fixture(t, collect, signal) {
  const messages = new MessageStore();
  const trigger = messages.append({
    from: { kind: 'user', userId: 'owner' },
    userId: 'owner',
    threadId: 'new',
    content: 'new idea',
    mentions: [],
    timestamp: Date.now(),
  });
  const registry = new LifecycleHookRegistry();
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  registry.register(
    { pluginId: 'test.lifecycle', pluginInstanceId: 'test.lifecycle:instance' },
    [{ type: 'lifecycle-hook', hook: 'turn.init', id: 'opening', method: 'opening' }],
    async (_instance, _method, payload, hookSignal) => {
      collect(payload, hookSignal);
      return { fragments: [] };
    },
    lifetime.signal,
  );
  let providerCalls = 0;
  const deps = {
    registry: {
      create: async () => ({ invocationId: 'inv-lifecycle-opening', callbackToken: 'token' }),
      verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
    },
    sessionManager: {
      get: async () => undefined,
      getOrCreate: async () => ({}),
      store: async () => {},
      delete: async () => {},
      resolveWorkingDirectory: () => '/tmp/test',
    },
    threadStore: null,
    messageStore: messages,
    apiUrl: 'https://api.example.invalid',
    turnLifecycleHooks: new HostTurnLifecycleHooks(registry, () => true),
  };
  const params = {
    catId: 'codex',
    service: {
      async *invoke() {
        providerCalls++;
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    },
    prompt: 'new idea',
    userId: 'owner',
    threadId: 'new',
    isLastCat: true,
    invocationOrigin: 'interactive',
    ownerInput: 'interactive',
    ownerAuthProvenance: 'strict',
    executionCausal: { triggerMessageId: trigger.id },
    signal,
  };
  return { deps, params, trigger, providerCalls: () => providerCalls };
}

for (const [label, overrides, expected] of [
  ['interactive Owner', {}, 'interactive'],
  ['queued Owner', { invocationOrigin: 'unknown', ownerInput: 'queued' }, 'queued'],
  ['unknown ingress', { invocationOrigin: 'unknown', ownerInput: undefined }, undefined],
  ['compatibility fallback', { ownerAuthProvenance: 'compatibility_fallback' }, null],
  ['unknown message', { executionCausal: { triggerMessageId: 'missing' } }, null],
  [
    'Live companion',
    {
      liveCompanion: { finished: new Promise(() => {}), ready: async () => {}, observe: async () => {} },
    },
    undefined,
  ],
]) {
  test('turn.init forwards the authenticated causal source for ' + label, async (t) => {
    const received = [];
    const f = fixture(t, (payload) => received.push(payload));
    for await (const _ of invokeSingleCat(f.deps, { ...f.params, ...overrides })) {
      // Drain the real invocation.
    }
    assert.equal(received.length, expected === null ? 0 : 1);
    if (expected !== null) {
      const { ownerUserId, catId, threadId, invocationId, triggerMessage, turnSignals } = received[0];
      assert.deepEqual(
        { ownerUserId, catId, threadId, invocationId },
        {
          ownerUserId: 'owner',
          catId: 'codex',
          threadId: 'new',
          invocationId: 'inv-lifecycle-opening',
        },
      );
      assert.deepEqual(triggerMessage, { id: f.trigger.id, text: 'new idea', origin: 'human' });
      assert.equal(turnSignals.ownerInput, expected);
    }
    assert.equal(f.providerCalls(), 1);
  });
}

test('owner Stop reaches a declared opening hook before provider startup', async (t) => {
  const controller = new AbortController();
  let receivedSignal;
  const f = fixture(
    t,
    (_payload, hookSignal) => {
      receivedSignal = hookSignal;
      controller.abort(new Error('owner Stop'));
    },
    controller.signal,
  );
  for await (const _ of invokeSingleCat(f.deps, f.params)) {
    // Drain the real invocation.
  }
  assert.ok(receivedSignal instanceof AbortSignal);
  assert.equal(receivedSignal.aborted, true);
  assert.equal(f.providerCalls(), 0);
});
