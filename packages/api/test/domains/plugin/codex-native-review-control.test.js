import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { createCodexAppServerTransport } from '../../../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.js';
import { requestAuthorizedCodexReview } from '../../../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-review-grant.js';
import { setupBundledOfficialAgentRuntime } from '../../helpers/bundled-official-agent-runtime.js';

const sessionId = 'native-thread-1';
const pluginId = 'official.agent-codex';
let dispatch;
before(async (t) => {
  const codex = createCodexAppServerTransport();
  await setupBundledOfficialAgentRuntime(t, [pluginId], {
    resolveAgentAdapterV2Transport(...args) {
      const transport = codex(...args);
      if (transport && args[1].id === 'codex-app-server') dispatch = args[2];
      return transport;
    },
  });
});

function review(t, { wire, request, onUpdate }) {
  return dispatch('review', { sessionId }, t.signal, {
    executeControl(signal, observe) {
      return requestAuthorizedCodexReview({ wire, sessionId, timeoutMs: 2_000, signal, request, observe, onUpdate });
    },
  });
}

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

function reviewWire({ terminalStatus = 'completed' } = {}) {
  const inbox = new Inbox();
  const writes = [];
  return {
    writes,
    wire: {
      read: () => inbox,
      write: async (message) => {
        writes.push(message);
        if (message.method === 'initialize') inbox.push({ id: message.id, result: {} });
        if (message.method === 'thread/resume') {
          inbox.push({ id: message.id, result: { thread: { id: 'native-thread-1' } } });
        }
        if (message.method === 'review/start') {
          inbox.push({
            id: message.id,
            result: {
              reviewThreadId: 'native-thread-1',
              turn: { id: 'review-turn-1', status: 'inProgress', items: [] },
            },
          });
          inbox.push({
            method: 'item/completed',
            params: {
              threadId: 'native-thread-1',
              turnId: 'review-turn-1',
              completedAtMs: 101,
              item: { id: 'enter-1', type: 'enteredReviewMode', review: 'Reviewing current changes' },
            },
          });
          inbox.push({
            method: 'item/completed',
            params: {
              threadId: 'native-thread-1',
              turnId: 'review-turn-1',
              completedAtMs: 102,
              item: { id: 'exit-1', type: 'exitedReviewMode', review: 'P1: reject unsafe delete' },
            },
          });
          inbox.push({
            method: 'turn/completed',
            params: {
              threadId: 'native-thread-1',
              turn: { id: 'review-turn-1', status: terminalStatus, items: [] },
            },
          });
        }
      },
      close: async () => inbox.close(),
      terminate: async () => inbox.close(),
    },
  };
}

test('native review maps provider wire events into structured review lifecycle and result', async (t) => {
  const fixture = reviewWire();
  const updates = [];
  const result = await review(t, {
    wire: fixture.wire,
    request: { target: { kind: 'uncommitted_changes' }, delivery: 'inline' },
    onUpdate: (update) => updates.push(update),
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.runtimeSessionId, 'native-thread-1');
  assert.equal(result.reviewThreadId, 'native-thread-1');
  assert.equal(result.turnId, 'review-turn-1');
  assert.deepEqual(result.items, [
    { id: 'enter-1', kind: 'mode_entered', text: 'Reviewing current changes', completedAt: 101 },
    { id: 'exit-1', kind: 'mode_exited', text: 'P1: reject unsafe delete', completedAt: 102 },
  ]);
  assert.deepEqual(result.result, { status: 'completed', summary: 'P1: reject unsafe delete' });
  assert.equal(updates[0]?.status, 'running');
  assert.ok(updates.slice(0, -1).every(({ status }) => status === 'running'));
  assert.deepEqual(updates.at(-1), result);
  assert.deepEqual(
    fixture.writes.filter((message) => typeof message.method === 'string').map((message) => message.method),
    ['initialize', 'initialized', 'thread/resume', 'review/start'],
  );
  assert.deepEqual(fixture.writes.at(-1).params, {
    threadId: 'native-thread-1',
    target: { type: 'uncommittedChanges' },
    delivery: 'inline',
  });
});

test('native review maps an interrupted provider turn to a failed terminal result', async (t) => {
  const fixture = reviewWire({ terminalStatus: 'interrupted' });

  const result = await review(t, {
    wire: fixture.wire,
    request: { target: { kind: 'uncommitted_changes' }, delivery: 'inline' },
  });

  assert.equal(result.status, 'failed');
  assert.deepEqual(result.result, {
    status: 'failed',
    summary: 'P1: reject unsafe delete',
    errorCode: 'provider_review_interrupted',
  });
});

test('native review rejects a detached response whose turn has no stable identity', async (t) => {
  const fixture = reviewWire();
  const originalWrite = fixture.wire.write;
  fixture.wire.write = async (message) => {
    if (message.method === 'review/start') {
      fixture.writes.push(message);
      fixture.wire
        .read()
        .push({ id: message.id, result: { reviewThreadId: 'detached-1', turn: { status: 'inProgress' } } });
      return;
    }
    return originalWrite(message);
  };
  await assert.rejects(
    review(t, {
      wire: fixture.wire,
      request: { target: { kind: 'commit', sha: 'a'.repeat(40) }, delivery: 'detached' },
    }),
    /authoritative_native_review_response_invalid/,
  );
});

test('an inline review acknowledgement cannot bind another native thread', async (t) => {
  const { wire } = reviewWire();
  const originalWrite = wire.write;
  wire.write = async (message) => {
    if (message.method !== 'review/start') return originalWrite(message);
    wire.read().push({
      id: message.id,
      result: { reviewThreadId: 'foreign-thread', turn: { id: 'review-turn', status: 'completed', items: [] } },
    });
  };
  await assert.rejects(
    review(t, {
      wire,
      request: { target: { kind: 'uncommitted_changes' }, delivery: 'inline' },
      onUpdate: () => assert.fail('A foreign inline review must not publish a binding'),
    }),
    /authoritative_native_review_response_invalid/,
  );
});

test('native review buffers exact detached events before acknowledgement and strips foreign items', async (t) => {
  const { wire } = reviewWire();
  const originalWrite = wire.write;
  wire.write = async (message) => {
    if (message.method !== 'review/start') return originalWrite(message);
    const inbox = wire.read();
    for (const [threadId, turnId, text] of [
      [sessionId, 'review-turn', 'foreign same turn'],
      ['review-thread', 'foreign-turn', 'foreign same thread'],
      ['review-thread', 'review-turn', 'exact review text'],
    ])
      inbox.push({
        method: 'item/completed',
        params: { threadId, turnId, completedAtMs: 101, item: { type: 'agentMessage', id: text, text } },
      });
    inbox.push({
      method: 'turn/completed',
      params: { threadId: 'review-thread', turn: { id: 'review-turn', status: 'completed' } },
    });
    inbox.push({
      id: message.id,
      result: { reviewThreadId: 'review-thread', turn: { id: 'review-turn', status: 'inProgress' } },
    });
  };

  const updates = [];
  const result = await review(t, {
    wire,
    request: { target: { kind: 'commit', sha: 'a'.repeat(40) }, delivery: 'detached' },
    onUpdate: (snapshot) => updates.push(snapshot),
  });
  assert.deepEqual(
    updates.map(({ status, reviewThreadId }) => [status, reviewThreadId]),
    [
      ['running', 'review-thread'],
      ['completed', 'review-thread'],
    ],
  );
  assert.deepEqual(
    result.items.map(({ text }) => text),
    ['exact review text'],
  );
  assert.equal(result.result.summary, 'exact review text');
});

test('native review preserves the initial update and terminal return of an immediate provider result', async (t) => {
  const { wire } = reviewWire();
  const originalWrite = wire.write;
  wire.write = async (message) => {
    if (message.method !== 'review/start') return originalWrite(message);
    wire.read().push({
      id: message.id,
      result: {
        reviewThreadId: sessionId,
        turn: {
          id: 'review-turn',
          status: 'failed',
          error: { message: 'private provider error detail' },
          items: [{ id: 'item', type: 'agentMessage', text: 'Visible partial review' }],
        },
      },
    });
  };
  const updates = [];
  const result = await review(t, {
    wire,
    request: { target: { kind: 'uncommitted_changes' }, delivery: 'inline' },
    onUpdate: (snapshot) => updates.push(snapshot),
  });
  assert.deepEqual(
    updates.map(({ status }) => status),
    ['running'],
  );
  assert.deepEqual(result.result, {
    status: 'failed',
    summary: 'Visible partial review',
    errorCode: 'provider_review_failed',
  });
  assert.doesNotMatch(JSON.stringify([updates, result]), /private provider error detail/);
});

test('the Host discards a Worker review update that changes the authorized review identity', async (t) => {
  const { wire } = reviewWire();
  await assert.rejects(
    dispatch('review', { sessionId }, t.signal, {
      executeControl(signal, observe) {
        return requestAuthorizedCodexReview({
          wire,
          sessionId,
          timeoutMs: 2_000,
          signal,
          request: { target: { kind: 'uncommitted_changes' }, delivery: 'inline' },
          onUpdate: () => assert.fail('A mismatched review update must not be published'),
          observe: async (event) => ({ ...(await observe(event)), reviewThreadId: 'foreign-review-thread' }),
        });
      },
    }),
    /authoritative_native_review_response_invalid/,
  );
});
