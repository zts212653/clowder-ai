import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scenario, USER } from './helpers/watcher-shadow-handler-world.js';

const memory = (itemId) => ({
  itemId,
  target: 'matter',
  payload: { operation: 'create', requestId: itemId, title: itemId, summary: 'synthetic public source' },
});

for (const { group, fault } of [
  { group: 'shadow', fault: 'ledger' },
  ...['normal', 'shadow'].flatMap((group) => ['ack_lost', 'not_submitted'].map((fault) => ({ group, fault }))),
]) {
  test(`${group}: ${fault} leaves500, ends this batch and round across off, and permits the next round`, async (t) => {
    let visits = 0,
      firstRoundId;
    await scenario(
      t,
      group,
      false,
      async ({ app, request, shadow, threadId, matters, ledger, roundId, cutoff }) => {
        if (visits++) {
          const next = await request('memory-matters/write', memory('new round').payload);
          assert.equal(next.statusCode, 201, next.body);
          return;
        }
        firstRoundId = roundId;
        let failed = false,
          children = 0;
        const save = ledger.save.bind(ledger);
        ledger.save = async (round) => {
          if (fault === 'ledger' && round.shadowCaseId && !failed) {
            failed = true;
            throw new Error('synthetic secondary ledger failure');
          }
          return save(round);
        };
        const cas = shadow.store.compareAndSwap.bind(shadow.store);
        shadow.store.compareAndSwap = async (...args) => {
          if (fault !== 'ledger' && args[3] && !failed) {
            failed = true;
            if (fault === 'ack_lost') assert.equal(await cas(...args), true);
            throw new Error('synthetic capture transport failure');
          }
          return cas(...args);
        };
        const inject = app.inject.bind(app);
        app.inject = (options) => {
          const response = inject(options);
          if (options.url !== '/api/callbacks/memory-matters/write') return response;
          const child = ++children;
          return Promise.resolve(response).then(async (result) => {
            if (child === 1) {
              assert.equal(result.statusCode, 500, result.body);
              const state = await shadow.store.read(USER);
              assert.equal(Boolean(state.assignments[threadId].first), fault !== 'not_submitted');
              await shadow.toggle(USER, state.controlRevision, false);
            }
            return result;
          });
        };
        const response = await request('remember', {
          clientRequestId: 'failure-batch',
          items: [memory('first'), memory('unattempted')],
        });
        const page = await matters.catalog({ userId: USER, viewer: { type: 'user' } }, { threadId });
        assert.equal(page.items.length, 0, 'an ambiguous or sealed old round cannot regain its writer through off');
        assert.equal(children, 1, 'the batch stops without forwarding the tail');
        const rows = response.json().results;
        assert.equal(rows[0].statusCode, 500);
        assert.equal(rows[0].result.error, 'watcher_round_unverified');
        assert.notEqual(rows[0].result.sealed, true, 'do not turn an uncertain result into successful sealing');
        assert.equal(rows[1].result.error, 'watcher_batch_stopped');
        assert.equal(rows[1].result.performed, false);
        const late = await request('memory-matters/write', memory('independent late callback').payload);
        assert.equal(late.statusCode, 409, late.body);
        assert.equal(late.json().error, 'watcher_round_inactive');
        const nudge = await request('watcher-nudge', { sentence: 'late', sourceMessageId: cutoff.id });
        assert.notEqual(nudge.json().accepted, true, nudge.body);
        assert.equal(
          (await request('suggestions', { messageId: cutoff.id, label: 'late', action: { kind: 'test', params: {} } }))
            .statusCode,
          403,
        );
        assert.equal((await request('desk-deliveries', {})).statusCode, 403);
      },
      async ({ runner, work, ledger, matters, threadId, shadow }) => {
        assert.equal((await ledger.get(firstRoundId)).status, 'interrupted');
        const [next] = await work('new ordinary work after off');
        runner.offer(next, 0);
        await runner.idle();
        assert.equal(visits, 2, 'a new round still runs while the experiment is off');
        const page = await matters.catalog({ userId: USER, viewer: { type: 'user' } }, { threadId });
        assert.equal(page.items.length, 1);
        assert.equal((await shadow.store.read(USER)).enabled, false);
      },
    );
  });
}

test('a confirmed seal fences a separate callback before the batch receipt, even with control off', async (t) => {
  await scenario(t, 'shadow', false, async ({ app, request, shadow, threadId, matters }) => {
    const inject = app.inject.bind(app);
    let checked = false,
      independent;
    app.inject = (options) => {
      const response = inject(options);
      if (options.url !== '/api/callbacks/memory-matters/write') return response;
      return Promise.resolve(response).then(async (result) => {
        if (!checked) {
          checked = true;
          assert.equal(result.json().sealed, true);
          const state = await shadow.store.read(USER);
          await shadow.toggle(USER, state.controlRevision, false);
          independent = await request('memory-matters/write', memory('separate').payload);
        }
        return result;
      });
    };
    const response = await request('remember', { clientRequestId: 'success-before-parent', items: [memory('first')] });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(independent?.statusCode, 200, independent?.body);
    assert.equal(independent.json().sealed, true, independent.body);
    const page = await matters.catalog({ userId: USER, viewer: { type: 'user' } }, { threadId });
    assert.equal(page.items.length, 0);
  });
});
