import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MatterMemoryError } from '../dist/domains/memory/matters/matter-source.js';
import { scenario, USER } from './helpers/watcher-shadow-handler-world.js';

for (const group of ['normal', 'shadow'])
  for (const off of [false, true]) {
    test(`${group}: a committed case and original writer finish together before round exit${off ? ' with control off' : ''}`, async (t) => {
      const entered = Promise.withResolvers(),
        release = Promise.withResolvers();
      let pending;
      await scenario(
        t,
        group,
        false,
        async ({ request, shadow }) => {
          const cas = shadow.store.compareAndSwap.bind(shadow.store);
          shadow.store.compareAndSwap = async (...args) => {
            const saved = await cas(...args);
            if (saved && args[3]) {
              entered.resolve();
              await release.promise;
            }
            return saved;
          };
          pending = request('memory-matters/write', {
            operation: 'create',
            requestId: 'commit-wait',
            title: 'memory',
            summary: 'synthetic source',
          });
          await entered.promise;
        },
        async ({ shadow, threadId, matters }) => {
          const response = await pending;
          assert.equal(response.statusCode, group === 'normal' ? 201 : 200, response.body);
          const page = await matters.catalog({ userId: USER, viewer: { type: 'user' } }, { threadId });
          assert.equal(page.items.length, group === 'normal' ? 1 : 0);
          const state = await shadow.store.read(USER);
          assert.ok(state.assignments[threadId].first);
          if (off) assert.equal(state.enabled, false);
        },
        async ({ shadow }) => {
          if (off) {
            const state = await shadow.store.read(USER);
            await shadow.toggle(USER, state.controlRevision, false);
          }
          release.resolve();
          await pending;
        },
      );
    });
  }

test('a normal writer rejection preserves its unsent case and releases first for a valid retry', async (t) => {
  await scenario(t, 'normal', false, async ({ request, shadow, threadId, matters }) => {
    const write = matters.store.write.bind(matters.store);
    matters.store.write = () => {
      throw new MatterMemoryError('stale_revision');
    };
    const rejected = await request('memory-matters/write', {
      operation: 'create',
      requestId: 'reject',
      title: 'rejected',
      summary: 'synthetic source',
    });
    assert.equal(rejected.statusCode, 409, rejected.body);
    const state = await shadow.store.read(USER);
    assert.equal(state.assignments[threadId].first, undefined, 'a rejected request is not the normal first');
    const oldId = state.assignments[threadId].rejectedIntents[0].caseId;
    assert.equal((await shadow.store.readCase(USER, oldId)).receipt.status, 'not_accepted');
    matters.store.write = write;
    const accepted = await request('memory-matters/write', {
      operation: 'create',
      requestId: 'retry',
      title: 'accepted',
      summary: 'synthetic source',
    });
    assert.equal(accepted.statusCode, 201, accepted.body);
    const latest = await shadow.store.read(USER);
    assert.notEqual(latest.assignments[threadId].first.caseId, oldId);
    assert.equal((await shadow.store.readCase(USER, oldId)).receipt.status, 'not_accepted');
    assert.equal(
      (await shadow.store.readCase(USER, latest.assignments[threadId].first.caseId)).receipt.status,
      'accepted',
    );
  });
});

test('a lost writer result remains unverified even if the original store already committed', async (t) => {
  await scenario(t, 'normal', false, async ({ request, shadow, threadId, matters }) => {
    const write = matters.store.write.bind(matters.store);
    matters.store.write = (...args) => {
      write(...args);
      throw new Error('synthetic lost result');
    };
    const response = await request('memory-matters/write', {
      operation: 'create',
      requestId: 'unknown-result',
      title: 'stored',
      summary: 'synthetic source',
    });
    assert.equal(response.statusCode, 500, response.body);
    const state = await shadow.store.read(USER);
    const record = await shadow.store.readCase(USER, state.assignments[threadId].first.caseId);
    assert.equal(record.receipt.status, 'unverified');
    assert.equal(record.receipt.httpStatus, 500);
    const catalog = await matters.catalog({ userId: USER, viewer: { type: 'user' } }, { threadId });
    assert.equal(catalog.items.length, 1, 'an unknown result must not pretend that the prior action never happened');
  });
});
