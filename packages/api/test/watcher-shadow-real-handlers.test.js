import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scenario, USER } from './helpers/watcher-shadow-handler-world.js';

for (const group of ['normal', 'shadow']) {
  test(`${group}: invalid nudge cannot steal first case from valid retry`, async (t) => {
    const f = await scenario(t, group, false, async ({ request, cutoff, shadow, threadId, matters }) => {
      const bad = await request('watcher-nudge', { sentence: 'bad', sourceMessageId: 'other-thread' });
      assert.equal(bad.statusCode, 400, bad.body);
      assert.equal((await shadow.store.read(USER)).assignments[threadId].first, undefined);
      const good = await request('watcher-nudge', { sentence: 'good', sourceMessageId: cutoff.id });
      assert.equal(good.statusCode, 200, good.body);
      assert.equal(good.json().sealed === true, group === 'shadow');
    });
    assert.equal((await f.shadow.store.read(USER)).assignments[f.threadId].first.channel, 'nudge');
  });
  test(`${group}: paused nudge/suggestion do not enroll; permitted remember does`, async (t) => {
    const f = await scenario(t, group, true, async ({ request, cutoff, shadow, threadId, matters }) => {
      const n = await request('watcher-nudge', { sentence: 'quiet', sourceMessageId: cutoff.id });
      assert.equal(n.json().reason, 'quiet', n.body);
      const s = await request('suggestions', {
        messageId: cutoff.id,
        label: 'quiet',
        action: { kind: 'test', params: {} },
      });
      assert.equal(s.statusCode, 403, s.body);
      const d = await request('desk-deliveries', {});
      assert.equal(d.statusCode, 403, d.body);
      assert.equal((await shadow.store.read(USER)).assignments[threadId].first, undefined);
      const m = await request('remember', {
        clientRequestId: 'batch',
        items: [
          {
            itemId: 'one',
            target: 'matter',
            payload: { operation: 'create', title: 'permitted memory', summary: 'remember public source' },
          },
        ],
      });
      assert.equal(m.statusCode, 200, m.body);
      assert.ok(m.json().results[0].statusCode < 400, m.body);
      assert.equal(m.json().results[0].result.sealed === true, group === 'shadow', m.body);
      const page = await matters.catalog({ userId: USER, viewer: { type: 'user' } }, { threadId });
      assert.equal(page.items.length, group === 'shadow' ? 0 : 1, 'the held memory never reaches its real writer');
      const state = await shadow.store.read(USER),
        entry = await shadow.store.readCase(USER, state.assignments[threadId].first.caseId);
      assert.equal(entry.payload.clientRequestId, 'batch', 'archive the original nested remember intent');
      assert.equal(entry.payload.items[0].itemId, 'one');
    });
    assert.equal((await f.shadow.store.read(USER)).assignments[f.threadId].first.channel, 'remember');
  });
}

for (const group of ['normal', 'shadow'])
  test(`${group}: an already occupied suggestion anchor cannot consume the first case`, async (t) => {
    const f = await scenario(t, group, false, async ({ request, cutoff, shadow, threadId, suggestions }) => {
      const input = { messageId: cutoff.id, label: 'existing', action: { kind: 'test', params: {} } };
      const old = await suggestions.service.offer(
        { userId: USER, threadId, catId: 'gpt52', invocationId: 'prior', byline: 'cat' },
        input,
      );
      assert.equal(old.ok, true);
      const duplicate = await request('suggestions', input);
      assert.equal(duplicate.statusCode, 409, duplicate.body);
      assert.equal((await shadow.store.read(USER)).assignments[threadId].first, undefined);
      const next = await request('watcher-nudge', { sentence: 'first valid', sourceMessageId: cutoff.id });
      assert.equal(next.statusCode, 200, next.body);
    });
    assert.equal((await f.shadow.store.read(USER)).assignments[f.threadId].first.channel, 'nudge');
  });

for (const group of ['normal', 'shadow'])
  test(`${group}: an unchanged memory correction is rejected before case selection`, async (t) => {
    const f = await scenario(t, group, false, async ({ request, cutoff, shadow, threadId, matters }) => {
      const actor = { userId: USER, viewer: { type: 'user' }, invocation: { threadId, triggerMessageId: cutoff.id } };
      const source = { threadId, messageId: cutoff.id };
      const seed = await matters.write(actor, {
        operation: 'create',
        requestId: 'seed',
        title: 'existing',
        summary: 'unchanged',
        sources: [source],
      });
      const page = await matters.read(actor, seed.matter.matterId);
      const invalid = await request('remember', {
        clientRequestId: 'no-change',
        items: [
          {
            itemId: 'bad',
            target: 'matter',
            payload: {
              operation: 'correct',
              matterId: page.matter.matterId,
              entryId: page.entries[0].entryId,
              expectedRevision: page.matter.revision,
              summary: 'unchanged',
              source,
              requestId: 'no-change',
            },
          },
        ],
      });
      assert.equal(invalid.json().results[0].statusCode, 400, invalid.body);
      assert.equal((await shadow.store.read(USER)).assignments[threadId].first, undefined);
      const next = await request('watcher-nudge', { sentence: 'valid next', sourceMessageId: cutoff.id });
      assert.equal(next.statusCode, 200, next.body);
    });
    assert.equal((await f.shadow.store.read(USER)).assignments[f.threadId].first.channel, 'nudge');
  });

for (const group of ['normal', 'shadow']) {
  for (const { route, off } of [
    { route: 'remember' },
    { route: 'memory-matters/write' },
    { route: 'remember', off: true },
  ]) {
    test(`${group}: a settled member cannot finish a delayed ${route} write${off ? ' after the study is disabled' : ''}`, async (t) => {
      const entered = Promise.withResolvers(),
        release = Promise.withResolvers();
      let pending;
      await scenario(
        t,
        group,
        false,
        async ({ request, delayWrite }) => {
          delayWrite(async () => {
            entered.resolve();
            await release.promise;
          });
          const payload = {
            operation: 'create',
            requestId: 'delayed',
            title: 'delayed memory',
            summary: 'public synthetic source',
          };
          pending = request(
            route,
            route === 'remember'
              ? {
                  clientRequestId: 'delayed-memory',
                  items: [{ itemId: 'one', target: 'matter', payload }],
                }
              : payload,
          );
          await entered.promise;
        },
        async ({ shadow, threadId, matters }) => {
          if (off) {
            const state = await shadow.store.read(USER);
            await shadow.toggle(USER, state.controlRevision, false);
          }
          release.resolve();
          const response = await pending;
          const status = route === 'remember' ? response.json().results[0].statusCode : response.statusCode;
          const result = route === 'remember' ? response.json().results[0].result : response.json();
          assert.equal(status, 409, response.body);
          assert.equal(result.error, 'watcher_round_inactive', response.body);
          const catalog = await matters.catalog({ userId: USER, viewer: { type: 'user' } }, { threadId });
          assert.equal(catalog.items.length, 0, 'the old round must not write memory');
          assert.equal((await shadow.store.read(USER)).assignments[threadId].first, undefined);
        },
      );
    });
  }
  test(`${group}: a current member can submit a direct memory intent`, async (t) => {
    await scenario(t, group, false, async ({ request, matters, threadId }) => {
      const response = await request('memory-matters/write', {
        operation: 'create',
        requestId: 'current',
        title: 'current memory',
        summary: 'public synthetic source',
      });
      assert.equal(response.statusCode, group === 'normal' ? 201 : 200, response.body);
      assert.equal(response.json().sealed === true, group === 'shadow');
      const catalog = await matters.catalog({ userId: USER, viewer: { type: 'user' } }, { threadId });
      assert.equal(catalog.items.length, group === 'normal' ? 1 : 0);
    });
  });
}
