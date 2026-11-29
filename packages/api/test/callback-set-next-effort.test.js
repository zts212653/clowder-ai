import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';

const { registerCallbackSetNextEffortRoutes } = await import('../dist/routes/callback-set-next-effort-routes.js');
const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');

// The test template ships `sonnet` on 4.6; the real deployment overrides it. Same override mechanism here.
process.env.CAT_SONNET_MODEL = 'claude-sonnet-5-5';
const TRIAL_CAT = 'sonnet';
const OTHER_CAT = 'opus-47'; // claude-opus-4-7: Claude Code rewrites the whole cache on an effort change

async function fixture(t, { catId = TRIAL_CAT, enabled = true, latest = true, authed = true } = {}) {
  const threadStore = new ThreadStore();
  const thread = threadStore.create('owner', 'self effort');
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('preHandler', async (request) => {
    if (authed)
      request.callbackAuth = { invocationId: 'inv-1', userId: 'owner', catId, threadId: thread.id, createdAt: 0 };
  });
  registerCallbackSetNextEffortRoutes(app, {
    registry: { isLatest: async () => latest },
    threadStore,
    settings: { isEnabled: async () => enabled },
    now: () => 1234,
  });
  const post = (payload) => app.inject({ method: 'POST', url: '/api/callbacks/set-next-effort', payload });
  return { threadStore, thread, post, catId };
}

test('F262 Phase C: a trial cat sets its own next effort; it lands as a one-shot and the human override is untouched', async (t) => {
  const f = await fixture(t);
  const res = await f.post({ effort: 'xhigh', why: 'hard debugging ahead' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.effort, 'xhigh');
  assert.match(body.appliesTo, /下一次启动/);
  assert.deepEqual(f.threadStore.getMemberNextEfforts(f.thread.id), {
    [f.catId]: { effort: 'xhigh', setAt: 1234, why: 'hard debugging ahead' },
  });
  assert.equal(f.threadStore.getMemberEffort(f.thread.id, f.catId, 'owner'), undefined);
});

test('F262 Phase C: null cancels a pending one-shot', async (t) => {
  const f = await fixture(t);
  await f.post({ effort: 'high' });
  const res = await f.post({ effort: null });
  assert.deepEqual(res.json(), { status: 'ok', cleared: true });
  assert.deepEqual(f.threadStore.getMemberNextEfforts(f.thread.id), {});
});

test('F262 Phase C: the cat cannot choose max (or ultra) and is told whose choice that is', async (t) => {
  const f = await fixture(t);
  for (const effort of ['max', 'ultra']) {
    const body = (await f.post({ effort })).json();
    assert.equal(body.status, 'rejected');
    assert.equal(body.reason, 'level_not_allowed');
    assert.match(body.message, /low \/ medium \/ high \/ xhigh/);
  }
  assert.deepEqual(f.threadStore.getMemberNextEfforts(f.thread.id), {});
});

test('F262 Phase C: a human override on this thread wins and the request is refused with the human value named', async (t) => {
  const f = await fixture(t);
  f.threadStore.updateMemberEffort(f.thread.id, f.catId, 'max');
  const body = (await f.post({ effort: 'low' })).json();
  assert.equal(body.status, 'rejected');
  assert.equal(body.reason, 'human_override');
  assert.match(body.message, /max/);
  assert.deepEqual(f.threadStore.getMemberNextEfforts(f.thread.id), {});
});

test('F262 Phase C: switched off, off-trial model, shared default thread and stale invocation all change nothing', async (t) => {
  const off = await fixture(t, { enabled: false });
  assert.equal((await off.post({ effort: 'high' })).json().reason, 'switch_off');
  assert.deepEqual(off.threadStore.getMemberNextEfforts(off.thread.id), {});

  const other = await fixture(t, { catId: OTHER_CAT });
  assert.equal((await other.post({ effort: 'high' })).json().reason, 'model_not_supported');
  assert.deepEqual(other.threadStore.getMemberNextEfforts(other.thread.id), {});

  const stale = await fixture(t, { latest: false });
  assert.deepEqual((await stale.post({ effort: 'high' })).json(), { status: 'stale_ignored' });
  assert.deepEqual(stale.threadStore.getMemberNextEfforts(stale.thread.id), {});
});

test('F262 Phase C: unauthenticated calls and bodies that try to name a target are rejected', async (t) => {
  const anon = await fixture(t, { authed: false });
  assert.equal((await anon.post({ effort: 'high' })).statusCode, 401);

  const f = await fixture(t);
  for (const payload of [
    { effort: 'high', catId: 'someone-else' },
    { effort: 'high', threadId: 'other-thread' },
    { effort: 'turbo' },
    { effort: 'high', why: 'x'.repeat(201) },
    {},
  ]) {
    assert.equal((await f.post(payload)).statusCode, 400, JSON.stringify(payload));
  }
  assert.deepEqual(f.threadStore.getMemberNextEfforts(f.thread.id), {});
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

for (const clearing of [false, true]) {
  test(`F262 Phase C: a callback superseded during its I/O does not ${clearing ? 'clear' : 'overwrite'} its successor's choice`, async (t) => {
    const entered = deferred();
    const release = deferred();
    const threadStore = new ThreadStore();
    const thread = threadStore.create('owner', 'supersession');
    const app = Fastify();
    t.after(() => app.close());
    let latest = true;
    app.addHook('preHandler', async (request) => {
      request.callbackAuth = {
        invocationId: 'old-inv',
        userId: 'owner',
        catId: TRIAL_CAT,
        threadId: thread.id,
        createdAt: 0,
      };
    });
    registerCallbackSetNextEffortRoutes(app, {
      registry: { isLatest: async () => latest },
      threadStore,
      settings: {
        isEnabled: async () => {
          entered.resolve();
          await release.promise;
          return true;
        },
      },
      now: () => 100,
    });
    const response = app.inject({
      method: 'POST',
      url: '/api/callbacks/set-next-effort',
      payload: { effort: clearing ? null : 'low' },
    });
    await entered.promise;
    latest = false; // a newer invocation became latest while the old one was still reading
    threadStore.setMemberNextEffort(thread.id, TRIAL_CAT, { effort: 'xhigh', setAt: 200 });
    release.resolve();
    const res = await response;
    assert.equal(res.json().status, 'stale_ignored');
    assert.deepEqual(threadStore.getMemberNextEfforts(thread.id), { [TRIAL_CAT]: { effort: 'xhigh', setAt: 200 } });
  });
}
