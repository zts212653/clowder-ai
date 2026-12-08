import assert from 'node:assert/strict';
import { test } from 'node:test';

const controlModule = import(
  '../../../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-f322.js'
);
const signal = new AbortController().signal;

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
  const { readAuthorizedCodexStatus } = await controlModule;
  const fixture = nativeWire({ rateLimitFailure: true });
  const result = await readAuthorizedCodexStatus(fixture.wire, 'native-source', '/tmp/project', 1_000, signal);

  assert.deepEqual(result.thread, { status: 'idle', canAcceptDirectInput: true });
  assert.deepEqual(result.capabilities, {
    imageGeneration: true,
    namespaceTools: false,
    webSearch: true,
  });
  assert.deepEqual(result.permissionProfiles, {
    activeId: null,
    profiles: [
      { id: ':workspace', allowed: true },
      { id: ':danger-full-access', allowed: true },
    ],
  });
  assert.deepEqual(result.account, { authenticated: true, kind: 'chatgpt', plan: 'pro' });
  assert.equal(result.rateLimits, 'provider_request_failed');
  assert.deepEqual(result.nativeThreadList, {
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
    readAuthorizedCodexStatus(other.wire, 'native-source', '/tmp/project', 1_000, signal),
    /native_status_session_unavailable/,
  );
});

test('native fork returns binding evidence only and cannot select an ambient provider thread', async () => {
  const { requestAuthorizedCodexFork } = await controlModule;
  const fixture = nativeWire();
  const result = await requestAuthorizedCodexFork(fixture.wire, 'native-source', 1_000, signal);

  assert.equal(result, 'native-fork');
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
    requestAuthorizedCodexFork(wrongSource.wire, 'native-source', 1_000, signal),
    /authoritative_native_fork_response_invalid/,
  );
});
