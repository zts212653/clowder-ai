import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  currentPluginCallContext,
  withPluginCallContext,
} from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { ModuleExecutionWorker } from '../../../dist/domains/plugin/execution-worker/client.js';
import { loadExecutionDefinition } from '../../../dist/domains/plugin/execution-worker/module-loader.js';
import { createPluginPublishedSnapshot } from '../../../dist/domains/plugin/host-surface/conversation/plugin-published-snapshot.js';

const instanceId = 'isolated-published-snapshot';
const userId = 'synthetic-owner';
const ref = { threadId: 'synthetic-thread', messageId: 'synthetic-message' };
function fixture(overrides = {}) {
  const active = new AbortController();
  const request = new AbortController();
  const scope = {
    userId,
    threadId: ref.threadId,
    catId: 'user',
    invocationId: 'test',
    signal: request.signal,
    async assertCurrent() {},
  };
  const row = { id: ref.messageId, threadId: ref.threadId, userId, content: 'initial body' };
  const thread = { id: ref.threadId, createdBy: userId, title: 'initial title' };
  const visible = [thread];
  const snapshot = createPluginPublishedSnapshot({
    active: active.signal,
    ownerUserId: userId,
    scope: () => currentPluginCallContext(instanceId),
    messages: { getById: () => row },
    threads: { get: () => thread, list: () => visible },
    ...overrides,
  });
  const run = (work, other = scope) => withPluginCallContext(instanceId, other, work);
  return { active, request, scope, snapshot, row, thread, visible, run };
}

test('published snapshot binds one use to exact caller and keeps synchronous source reads anchored', async () => {
  const f = fixture();
  const { snapshot, scope, run } = f;
  assert.equal(await snapshot.beginPublishedSnapshot([ref]), null);
  assert.equal(await run(() => snapshot.beginPublishedSnapshot([{ ...ref, ownerUserId: userId }])), null);
  const current = await run(() => snapshot.beginPublishedSnapshot([ref, ref]));
  assert.deepEqual(Object.keys(current), ['snapshotId']);
  assert.equal(await run(() => snapshot.beginPublishedSnapshot([ref])), null);
  const other = { ...scope };
  assert.equal(await run(() => snapshot.finishPublishedSnapshot(current.snapshotId), other), false);
  f.row.content = 'transient body';
  assert.equal(await run(async () => snapshot.sourceFor(ref).message.content), 'initial body');
  assert.equal(await run(async () => snapshot.sourceFor({ ...ref, messageId: 'outside' })), null);
  f.row.content = 'initial body';
  assert.equal(await run(() => snapshot.finishPublishedSnapshot(current.snapshotId)), true);
  assert.equal(await run(() => snapshot.finishPublishedSnapshot(current.snapshotId)), false);
  const next = await run(() => snapshot.beginPublishedSnapshot([ref]));
  f.visible.length = 0;
  assert.equal(await run(() => snapshot.finishPublishedSnapshot(next.snapshotId)), false);
});

test('published snapshot refuses asynchronous stores without a real fence and revokes authorization immediately', async () => {
  const fallback = fixture({
    messages: {
      async getById() {
        return null;
      },
    },
  });
  assert.equal(await fallback.run(() => fallback.snapshot.beginPublishedSnapshot([ref])), null);
  for (const kind of ['active', 'request']) {
    const f = fixture();
    const current = await f.run(() => f.snapshot.beginPublishedSnapshot([ref]));
    f[kind].abort();
    assert.equal(await f.run(() => f.snapshot.finishPublishedSnapshot(current.snapshotId)), false);
    assert.equal(await f.run(() => f.snapshot.beginPublishedSnapshot([ref])), null);
  }
});

test('plain JSON snapshot lease works across the real Module Worker carrier with exact Host authority', async () => {
  const f = fixture();
  const worker = new ModuleExecutionWorker('thread');
  const entry = fileURLToPath(new URL('./fixtures/published-snapshot-audit.mjs', import.meta.url));
  const { lease, definition } = await loadExecutionDefinition(worker, instanceId, entry, {});
  try {
    const active = await definition.start(
      lease.retain({
        messaging: {
          async beginPublishedSnapshot(refs) {
            return f.snapshot.beginPublishedSnapshot(refs);
          },
          async finishPublishedSnapshot(id) {
            return f.snapshot.finishPublishedSnapshot(id);
          },
          async readPublished(coordinate) {
            return f.snapshot.sourceFor(coordinate)?.message?.content ?? null;
          },
        },
      }),
    );
    assert.deepEqual(await active.actions.read(ref), { content: null, current: false });
    assert.deepEqual(await f.run(() => active.actions.read(ref)), { content: 'initial body', current: true });
    const first = await f.run(() => active.actions.begin(ref));
    assert.match(first.snapshotId, /^[a-f0-9-]{36}$/);
    assert.equal(await f.run(() => active.actions.finish(first.snapshotId), { ...f.scope }), false);
    assert.equal(await f.run(() => active.actions.finish(first.snapshotId)), true);
    await active.stop({ reason: 'synthetic tests complete' });
  } finally {
    await lease.close();
  }
});
