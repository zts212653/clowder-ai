import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryMessageNavigation } from '../../../dist/domains/plugin/host-surface/memory/search/memory-message-navigation.js';

const instanceId = 'navigation-fixture';
const threadId = 'owned-thread';
const source = { threadId, messageId: 'root' };

function fixture() {
  const thread = { id: threadId, title: 'Owned', createdBy: 'owner' };
  const message = {
    id: source.messageId,
    threadId,
    userId: 'owner',
    catId: null,
    content: 'Canonical source',
    timestamp: 1000,
  };
  const follower = { ...message, id: 'readable', content: 'Readable next message' };
  const hidden = { ...message, id: 'hidden', userId: 'different-owner', content: 'Do not disclose' };
  const elsewhere = { ...message, id: 'elsewhere', threadId: 'another-thread' };
  const messages = new Map([message, follower, hidden, elsewhere].map((row) => [row.id, row]));
  const scopes = new WeakMap();
  const afterCalls = [];
  const controller = new AbortController();
  let active = true;
  const port = createMemoryMessageNavigation({
    pluginInstanceId: instanceId,
    assertActivation() {
      if (!active) throw new Error('activation revoked');
    },
    scopeFor: (caller) => scopes.get(caller),
    threadStore: { get: async (id) => (id === threadId ? thread : null), list: async () => [thread] },
    messageStore: {
      getById: async (id) => messages.get(id) ?? null,
      async getByThreadAfter(...args) {
        afterCalls.push(args);
        return [follower, hidden, elsewhere];
      },
    },
  });
  function run(input, fn, override = {}, id = instanceId) {
    const context = {
      catId: 'user',
      userId: 'owner',
      threadId,
      invocationId: 'browser-request',
      async assertCurrent() {},
      ...override,
    };
    if (input) scopes.set(context, { input, signal: controller.signal });
    return withPluginCallContext(id, context, fn);
  }
  return {
    port,
    run,
    thread,
    message,
    follower,
    controller,
    afterCalls,
    deactivate: () => {
      active = false;
    },
  };
}

test('navigation requires the exact direct-local request scope and distinguishes denied thread from missing message', async () => {
  const { port, run, thread, message } = fixture();
  const admit = () => port.admitNavigationThread({ threadId });
  const bare = () => port.projectNavigationMessage({ ...source, includeBody: false });
  await assert.rejects(admit, /access_denied/);
  await assert.rejects(run(undefined, admit), /access_denied/);
  await assert.rejects(run(source, admit, { catId: 'cat' }), /access_denied/);
  await assert.rejects(run(source, admit, {}, 'different-instance'), /access_denied/);
  await assert.rejects(
    run(source, () => port.admitNavigationThread({ threadId: 'other-thread' })),
    /access_denied/,
  );
  assert.deepEqual(await run(source, admit), { status: 'allowed' });
  assert.deepEqual(await run(source, bare), {
    contentRevision: createHash('sha256').update(message.content).digest('hex'),
  });
  await assert.rejects(
    run(source, () => port.projectNavigationMessage({ ...source, includeBody: true })),
    /access_denied/,
  );
  assert.deepEqual(await run(source, admit, { userId: 'different-owner' }), { status: 'forbidden' });
  message.deletedAt = 5;
  assert.equal(await run(source, bare), null);
  thread.createdBy = 'different-owner';
  assert.deepEqual(await run(source, admit), { status: 'forbidden' });
});

test('navigation reads only a bounded authorized follower list and fences successor and anchor reads', async () => {
  const { port, run, afterCalls, follower } = fixture();
  const allowedFollower = { threadId, messageId: 'readable', includeBody: true };
  await run({ ...source, contextCount: 3 }, async () => {
    await assert.rejects(port.projectNavigationMessage(allowedFollower), /access_denied/);
    await assert.rejects(port.listNavigationFollowers({ ...source, limit: 2 }), /access_denied/);
    assert.deepEqual(await port.listNavigationFollowers({ ...source, limit: 3 }), ['readable']);
    assert.equal((await port.projectNavigationMessage(allowedFollower)).message.content, 'Readable next message');
    await assert.rejects(port.projectNavigationMessage({ ...allowedFollower, messageId: 'hidden' }), /access_denied/);
    follower.deliveryStatus = 'queued';
    assert.equal(await port.projectNavigationMessage(allowedFollower), null);
  });
  assert.deepEqual(afterCalls, [[threadId, source.messageId, 3, 'owner']]);
  await assert.rejects(
    run({ ...source, contextCount: 3 }, () => port.projectNavigationMessage(allowedFollower)),
    /access_denied/,
  );
  assert.deepEqual(
    await run({ ...source, contextCount: 0 }, () => port.listNavigationFollowers({ ...source, limit: 0 })),
    [],
  );
  assert.equal(afterCalls.length, 1);
});

test('navigation requires live activation and a current request after canonical projection', async () => {
  const { port, run, controller, deactivate } = fixture();
  let assertions = 0;
  await assert.rejects(
    run(source, () => port.projectNavigationMessage({ ...source, includeBody: false }), {
      async assertCurrent() {
        if (++assertions === 2) controller.abort(new DOMException('Request disconnected', 'AbortError'));
      },
    }),
    { name: 'AbortError' },
  );
  deactivate();
  await assert.rejects(
    run(source, () => port.admitNavigationThread({ threadId })),
    /activation revoked/,
  );
});
