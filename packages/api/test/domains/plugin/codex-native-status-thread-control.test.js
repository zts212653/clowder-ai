import assert from 'node:assert/strict';
import { before, test } from 'node:test';

import { setupCodexNativeControls } from '../../helpers/codex-native-control-fixture.js';

let controls;
before(async (t) => {
  controls = await setupCodexNativeControls(t);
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

function nativeWire({ rateLimitFailure = false, readId = 'native-source', forkedFromId = 'native-source' } = {}) {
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
          inbox.push({
            id: message.id,
            result: {
              thread: { id: 'native-source', status: { type: 'idle' }, canAcceptDirectInput: true },
              activePermissionProfile: { id: ':danger-full-access' },
            },
          });
        }
        if (message.method === 'thread/read') {
          inbox.push({
            id: message.id,
            result: { thread: { id: readId, status: { type: 'idle' }, canAcceptDirectInput: true } },
          });
        }
        if (message.method === 'modelProvider/capabilities/read') {
          inbox.push({ id: message.id, result: { imageGeneration: true, namespaceTools: false, webSearch: true } });
        }
        if (message.method === 'permissionProfile/list') {
          inbox.push({
            id: message.id,
            result: {
              data: [
                { id: ':workspace', allowed: true },
                { id: ':danger-full-access', allowed: true },
              ],
            },
          });
        }
        if (message.method === 'account/read') {
          inbox.push({
            id: message.id,
            result: {
              account: { type: 'chatgpt', email: 'must-not-leak@example.com', planType: 'pro' },
              requiresOpenaiAuth: true,
            },
          });
        }
        if (message.method === 'account/rateLimits/read') {
          inbox.push(
            rateLimitFailure
              ? { id: message.id, error: { code: -32000, message: 'rate backend unavailable' } }
              : {
                  id: message.id,
                  result: {
                    rateLimits: {
                      primary: { usedPercent: 17, resetsAt: 200 },
                      secondary: null,
                      rateLimitReachedType: null,
                    },
                  },
                },
          );
        }
        if (message.method === 'thread/list') {
          inbox.push({
            id: message.id,
            result: {
              data: [{ id: 'native-source' }, { id: 'provider-only-history' }],
              nextCursor: 'opaque-cursor',
            },
          });
        }
        if (message.method === 'thread/fork') {
          inbox.push({
            id: message.id,
            result: {
              thread: { id: 'native-fork', forkedFromId },
              activePermissionProfile: { id: ':danger-full-access' },
            },
          });
        }
      },
      close: async () => inbox.close(),
      terminate: async () => inbox.close(),
    },
  };
}

test('status reads authoritative groups independently and keeps provider list diagnostic-only', async () => {
  const fixture = nativeWire({ rateLimitFailure: true });
  const result = await controls.invoke('status', { sessionId: 'native-source', cwd: '/tmp/project' }, fixture);

  assert.deepEqual(result.thread, { availability: 'available', status: 'idle', canAcceptDirectInput: true });
  assert.deepEqual(result.capabilities, {
    availability: 'available',
    imageGeneration: true,
    namespaceTools: false,
    webSearch: true,
  });
  assert.deepEqual(result.permissionProfiles, {
    availability: 'available',
    activeId: null,
    profiles: [
      { id: ':workspace', allowed: true },
      { id: ':danger-full-access', allowed: true },
    ],
  });
  assert.deepEqual(result.account, { availability: 'available', authenticated: true, kind: 'chatgpt', plan: 'pro' });
  assert.deepEqual(result.rateLimits, { availability: 'unavailable', reason: 'provider_request_failed' });
  assert.deepEqual(result.nativeThreadList, {
    availability: 'available',
    count: 2,
    boundThreadPresent: true,
    hasMore: true,
  });
  assert.equal(JSON.stringify(result).includes('must-not-leak'), false);
  assert.equal(JSON.stringify(result).includes('provider-only-history'), false);
  assert.equal(
    fixture.writes.some(({ method }) => method === 'thread/resume'),
    false,
  );
  const other = nativeWire({ readId: 'different-source' });
  await assert.rejects(
    controls.invoke('status', { sessionId: 'native-source', cwd: '/tmp/project' }, other),
    /native_status_session_unavailable/,
  );
});

test('native fork returns binding evidence only and cannot select an ambient provider thread', async () => {
  const fixture = nativeWire();
  const result = await controls.invoke('fork', { sessionId: 'native-source' }, fixture);

  assert.equal(result.forkedRuntimeSessionId, 'native-fork');
  const initialize = fixture.writes.find((message) => message.method === 'initialize');
  assert.equal(initialize.params.capabilities.experimentalApi, true);
  const fork = fixture.writes.find((message) => message.method === 'thread/fork');
  assert.deepEqual(fork.params, {
    threadId: 'native-source',
    excludeTurns: true,
    deferGoalContinuation: true,
  });
  const wrongSource = nativeWire({ forkedFromId: 'another-source' });
  await assert.rejects(
    controls.invoke('fork', { sessionId: 'native-source' }, wrongSource),
    /authoritative_native_fork_response_invalid/,
  );
});
