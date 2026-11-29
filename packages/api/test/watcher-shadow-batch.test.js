import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scenario, USER } from './helpers/watcher-shadow-handler-world.js';

const memory = (itemId) => ({
  itemId,
  target: 'matter',
  payload: { operation: 'create', title: itemId, summary: 'synthetic public source' },
});

for (const group of ['normal', 'shadow'])
  for (const off of [false, true]) {
    test(`${group}: a sealed remember batch never forwards remaining items${off ? ' even when the experiment is disabled after the first receipt' : ''}`, async (t) => {
      await scenario(t, group, false, async ({ app, request, shadow, threadId, matters }) => {
        const inject = app.inject.bind(app),
          forwarded = [];
        app.inject = (options) => {
          const response = inject(options);
          if (options.url !== '/api/callbacks/memory-matters/write') return response;
          forwarded.push(options.payload.title);
          return Promise.resolve(response).then(async (result) => {
            // The real child has returned; the parent batch has not received this receipt yet.
            if (off && forwarded.length === 1) {
              const state = await shadow.store.read(USER);
              await shadow.toggle(USER, state.controlRevision, false);
            }
            return result;
          });
        };
        const response = await request('remember', {
          clientRequestId: 'two-items',
          items: [memory('first'), memory('second')],
        });
        assert.equal(response.statusCode, 200, response.body);
        const catalog = await matters.catalog({ userId: USER, viewer: { type: 'user' } }, { threadId });
        assert.equal(catalog.items.length, group === 'shadow' ? 0 : 2, 'no tail item of a sealed batch may write');
        assert.deepEqual(forwarded, group === 'shadow' ? ['first'] : ['first', 'second']);
        const results = response.json().results;
        assert.deepEqual(
          results.map((row) => row.itemId),
          ['first', 'second'],
        );
        if (group === 'shadow') {
          assert.equal(results[0].result.sealed, true);
          assert.equal(results[1].result.error, 'watcher_batch_sealed');
          assert.equal(results[1].result.performed, false);
          assert.equal(results[1].result.caseId, results[0].result.caseId);
        } else
          assert.ok(
            results.every((row) => row.statusCode === 201),
            response.body,
          );
        const state = await shadow.store.read(USER);
        assert.equal(state.enabled, !off);
        const saved = await shadow.store.readCase(USER, state.assignments[threadId].first.caseId);
        assert.equal(saved.payload.items.length, 2, 'freeze the whole original batch in exactly one case');
      });
    });
  }

test('remember continues after an invalid row, then stops at the first sealed eligible row', async (t) => {
  await scenario(t, 'shadow', false, async ({ request, shadow, threadId, matters }) => {
    const invalid = memory('invalid');
    invalid.payload.title = '';
    const response = await request('remember', {
      clientRequestId: 'invalid-then-valid',
      items: [invalid, memory('first-valid'), memory('unattempted')],
    });
    const results = response.json().results;
    assert.equal(results[0].statusCode, 400, response.body);
    assert.equal(results[1].result.sealed, true, response.body);
    assert.equal(results[2].result.error, 'watcher_batch_sealed');
    const state = await shadow.store.read(USER);
    assert.equal(results[1].result.caseId, state.assignments[threadId].first.caseId);
    const catalog = await matters.catalog({ userId: USER, viewer: { type: 'user' } }, { threadId });
    assert.equal(catalog.items.length, 0);
  });
});
