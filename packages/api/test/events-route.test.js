import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';

import { EventMemoryStore } from '../dist/domains/memory/EventMemoryStore.js';
import { eventsRoutes } from '../dist/routes/events.js';

/**
 * F227 PR-1 Task 3 — GET /api/memory/events route.
 * End-to-end: fastify inject → real EventMemoryStore(:memory:) → JSON.
 */

function baseRecord(overrides = {}) {
  return {
    type: 'scaffold',
    trigger: 'human_brake',
    cat: 'cat-opus',
    threadId: 'thread_a',
    messageId: 'msg_1',
    timestamp: 1000,
    summary: '脚手架',
    cognitiveTransition: 'user_brake',
    relatedHarness: null,
    confidence: 'high',
    ...overrides,
  };
}

describe('GET /api/memory/events (F227 PR-1)', () => {
  let app;
  let store;
  // GET is owner-scoped (cloud-review P1): seed events owned by the test's session user.
  const mark = (record) => store.markEvent(record, 'test-user');

  beforeEach(async () => {
    store = new EventMemoryStore(':memory:');
    await store.initialize();
    app = Fastify();
    app.addHook('onRequest', async (req) => {
      req.sessionUserId = 'test-user'; // F227: simulate an authenticated Hub session
    });
    await app.register(eventsRoutes, { eventMemoryStore: store });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns all events newest-first with meta', async () => {
    mark(baseRecord({ timestamp: 100, messageId: 'm1' }));
    mark(baseRecord({ timestamp: 200, messageId: 'm2' }));

    const res = await app.inject({ method: 'GET', url: '/api/memory/events' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.events.length, 2);
    assert.equal(body.events[0].timestamp, 200);
    assert.equal(body.meta.count, 2);
    assert.equal(body.meta.limit, 50);
    assert.equal(body.meta.offset, 0);
  });

  it('F324: an omitted limit returns a bounded first page with a real offset', async () => {
    for (let index = 0; index < 250; index += 1) {
      mark(baseRecord({ timestamp: index + 1, messageId: `event-${index}` }));
    }
    const first = (await app.inject({ method: 'GET', url: '/api/memory/events' })).json();
    assert.equal(first.events.length, 50);
    assert.equal(first.meta.limit, 50);
    assert.equal(first.meta.hasMore, true);
    assert.equal(first.meta.nextOffset, 50);
    const second = (
      await app.inject({ method: 'GET', url: `/api/memory/events?offset=${first.meta.nextOffset}` })
    ).json();
    assert.equal(second.events.length, 50);
    assert.equal(second.events[0].messageId, 'event-199');
  });

  it('F324: 200 requested events are byte bounded and a giant record can be read exactly', async () => {
    const large = mark(baseRecord({ timestamp: 1_000, messageId: 'giant', summary: 'z'.repeat(250_000) })).event;
    for (let index = 0; index < 100; index += 1) {
      mark(baseRecord({ timestamp: 2_000 + index, messageId: `medium-${index}`, summary: 'x'.repeat(1_000) }));
    }
    const first = await app.inject({ method: 'GET', url: '/api/memory/events?limit=200' });
    assert.equal(first.statusCode, 200);
    assert.ok(first.body.length <= 24_000, `event list used ${first.body.length} chars`);
    assert.equal(first.json().meta.hasMore, true);
    assert.ok(first.json().meta.nextOffset > 0 && first.json().meta.nextOffset < 101);
    const giantPage = await app.inject({
      method: 'GET',
      url: `/api/memory/events?limit=1&offset=100`,
    });
    assert.equal(giantPage.json().events[0].eventId, large.eventId);
    assert.equal(giantPage.json().events[0].summaryTruncated, true);
    assert.deepEqual(giantPage.json().events[0].drillDown?.tool, 'cat_cafe_list_events');
    const listRevision = giantPage.json().events[0].revision;
    assert.deepEqual(giantPage.json().events[0].drillDown?.args, {
      eventId: large.eventId,
      charOffset: 0,
      revision: listRevision,
    });
    const detail = await app.inject({ method: 'GET', url: `/api/memory/events/${large.eventId}` });
    assert.equal(detail.statusCode, 200);
    assert.equal(detail.json().oversized, true);
    assert.equal(detail.json().revision, listRevision);
    let offset = 0;
    let recovered = '';
    for (let page = 0; page < 40; page += 1) {
      const slice = await app.inject({
        method: 'GET',
        url: `/api/memory/events/${large.eventId}?charOffset=${offset}&revision=${detail.json().revision}`,
      });
      assert.equal(slice.statusCode, 200);
      assert.ok(slice.body.length <= 24_000);
      assert.equal(slice.json().revision, detail.json().revision);
      recovered += slice.json().eventSlice;
      if (slice.json().nextCharOffset === undefined) break;
      offset = slice.json().nextCharOffset;
    }
    const expected = JSON.stringify({ ...large, revision: detail.json().revision });
    assert.equal(recovered.length, expected.length);
    assert.equal(
      createHash('sha256').update(recovered).digest('hex'),
      createHash('sha256').update(expected).digest('hex'),
    );
  });

  it('F324: exact event continuation keeps the existing owner boundary', async () => {
    const foreign = store.markEvent(baseRecord({ messageId: 'foreign' }), 'other-owner').event;
    const response = await app.inject({ method: 'GET', url: `/api/memory/events/${foreign.eventId}?charOffset=0` });
    assert.equal(response.statusCode, 404);
    assert.equal(response.body.includes('foreign'), false);
  });

  it('filters by trigger query param', async () => {
    mark(baseRecord({ trigger: 'human_brake', messageId: 'm1' }));
    mark(baseRecord({ trigger: 'cat_brake', messageId: 'm2' }));

    const res = await app.inject({ method: 'GET', url: '/api/memory/events?trigger=human_brake' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.events.length, 1);
    assert.equal(body.events[0].trigger, 'human_brake');
  });

  it('filters by threadId + cat (AND)', async () => {
    mark(baseRecord({ cat: 'cat-opus', threadId: 'thread_a', messageId: 'm1' }));
    mark(baseRecord({ cat: 'cat-codex', threadId: 'thread_a', messageId: 'm2' }));
    mark(baseRecord({ cat: 'cat-opus', threadId: 'thread_b', messageId: 'm3' }));

    const res = await app.inject({ method: 'GET', url: '/api/memory/events?cat=cat-opus&threadId=thread_a' });
    const body = res.json();
    assert.equal(body.events.length, 1);
    assert.equal(body.events[0].messageId, 'm1');
  });

  it('coerces limit/offset from query strings (paging)', async () => {
    for (let i = 1; i <= 5; i++) {
      mark(baseRecord({ timestamp: i * 100, messageId: `m${i}` }));
    }

    const res = await app.inject({ method: 'GET', url: '/api/memory/events?limit=2&offset=2' });
    const body = res.json();
    assert.equal(body.events.length, 2);
    assert.equal(body.events[0].timestamp, 300);
    assert.equal(body.meta.limit, 2);
    assert.equal(body.meta.offset, 2);
  });

  it('filters by time window since/until', async () => {
    mark(baseRecord({ timestamp: 100, messageId: 'm1' }));
    mark(baseRecord({ timestamp: 200, messageId: 'm2' }));
    mark(baseRecord({ timestamp: 300, messageId: 'm3' }));

    const res = await app.inject({ method: 'GET', url: '/api/memory/events?since=150&until=250' });
    const body = res.json();
    assert.equal(body.events.length, 1);
    assert.equal(body.events[0].timestamp, 200);
  });

  it('rejects an invalid trigger enum with 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/memory/events?trigger=bogus' });
    assert.equal(res.statusCode, 400);
  });

  it('rejects limit over the 200 cap with 400', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/memory/events?limit=999' });
    assert.equal(res.statusCode, 400);
  });

  it('returns empty list (not error) when no events match', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/memory/events?threadId=thread_none' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(body.events, []);
    assert.equal(body.meta.count, 0);
  });
});

describe('POST /api/memory/teleport (F227 PR-1)', () => {
  let app;
  let store;
  /** @type {Array<{ event: string; data: { threadId: string; messageId: string; eventId: string }; room: string }>} */
  let emitted;

  beforeEach(async () => {
    emitted = [];
    store = new EventMemoryStore(':memory:');
    await store.initialize();
    app = Fastify();
    app.addHook('onRequest', async (req) => {
      req.sessionUserId = 'test-user'; // F227: simulate an authenticated Hub session
    });
    await app.register(eventsRoutes, {
      eventMemoryStore: store,
      socketEmit: (event, data, room) => {
        emitted.push({ event, data, room });
      },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('emits thread:teleport on workspace:global with threadId+messageId+eventId', async () => {
    // cloud-review P1: teleport only resolves to one of the caller's OWN event coords.
    store.markEvent(baseRecord({ threadId: 'thread_a', messageId: 'm1' }), 'test-user');
    const res = await app.inject({
      method: 'POST',
      url: '/api/memory/teleport',
      payload: { threadId: 'thread_a', messageId: 'm1' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].event, 'thread:teleport');
    assert.equal(emitted[0].room, 'workspace:global');
    assert.equal(emitted[0].data.threadId, 'thread_a');
    assert.equal(emitted[0].data.messageId, 'm1');
    assert.ok(emitted[0].data.eventId, 'dedup eventId present');
  });

  it('rejects missing messageId with 400 and emits nothing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/memory/teleport',
      payload: { threadId: 'thread_a' },
    });
    assert.equal(res.statusCode, 400);
    assert.equal(emitted.length, 0);
  });

  it('rejects missing threadId with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/memory/teleport',
      payload: { messageId: 'm1' },
    });
    assert.equal(res.statusCode, 400);
  });
});

describe('Event Memory routes — auth gate (F227 砚砚 P1)', () => {
  let app;
  let emitted;

  beforeEach(async () => {
    emitted = [];
    const store = new EventMemoryStore(':memory:');
    await store.initialize();
    // No onRequest hook → no sessionUserId, no callbackPrincipal → unauthenticated.
    app = Fastify();
    await app.register(eventsRoutes, {
      eventMemoryStore: store,
      socketEmit: (event, data, room) => emitted.push({ event, data, room }),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('rejects unauthenticated GET /api/memory/events with 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/memory/events' });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error, 'auth required');
  });

  it('rejects unauthenticated POST /api/memory/teleport with 401 and does NOT broadcast', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/memory/teleport',
      payload: { threadId: 'thread_a', messageId: 'm1' },
    });
    assert.equal(res.statusCode, 401);
    assert.equal(emitted.length, 0); // must not broadcast thread:teleport when unauthenticated
  });

  // 砚砚 R2 P1: exercise the REAL MCP callback path (registerCallbackAuthHook
  // verifies headers), not a manually-stubbed request.callbackPrincipal.
  const fakeCallbackRegistry = {
    verify: async (invocationId, token) =>
      token === 'good-token'
        ? { ok: true, record: { invocationId, threadId: 't', userId: 'u', catId: 'opus' } }
        : { ok: false, reason: 'invalid_token' },
  };

  it('allows GET via the real MCP callback path (verified X-Invocation-Id/X-Callback-Token)', async () => {
    const store = new EventMemoryStore(':memory:');
    await store.initialize();
    const cbApp = Fastify();
    await cbApp.register(eventsRoutes, {
      eventMemoryStore: store,
      socketEmit: () => {},
      callbackRegistry: fakeCallbackRegistry,
    });
    await cbApp.ready();
    const res = await cbApp.inject({
      method: 'GET',
      url: '/api/memory/events',
      headers: { 'x-invocation-id': 'inv-1', 'x-callback-token': 'good-token' },
    });
    assert.equal(res.statusCode, 200);
    await cbApp.close();
  });

  it('F324: callback-authenticated detail slices keep the caller owner boundary', async () => {
    const store = new EventMemoryStore(':memory:');
    await store.initialize();
    const own = store.markEvent(baseRecord({ messageId: 'own-large', summary: 'a'.repeat(250_000) }), 'u').event;
    const foreign = store.markEvent(
      baseRecord({ messageId: 'foreign-large', summary: 'secret'.repeat(40_000) }),
      'v',
    ).event;
    const cbApp = Fastify();
    await cbApp.register(eventsRoutes, { eventMemoryStore: store, callbackRegistry: fakeCallbackRegistry });
    await cbApp.ready();
    const headers = { 'x-invocation-id': 'inv-1', 'x-callback-token': 'good-token' };
    const ownDetail = await cbApp.inject({ method: 'GET', url: `/api/memory/events/${own.eventId}`, headers });
    assert.equal(ownDetail.statusCode, 200);
    const ownSlice = await cbApp.inject({
      method: 'GET',
      url: `/api/memory/events/${own.eventId}?charOffset=0&revision=${ownDetail.json().revision}`,
      headers,
    });
    assert.equal(ownSlice.statusCode, 200);
    assert.equal(ownSlice.json().charOffset, 0);
    assert.ok(ownSlice.json().nextCharOffset > 0);
    const foreignSlice = await cbApp.inject({
      method: 'GET',
      url: `/api/memory/events/${foreign.eventId}?charOffset=0`,
      headers,
    });
    assert.equal(foreignSlice.statusCode, 404);
    assert.equal(foreignSlice.body.includes('secret'), false);
    await cbApp.close();
  });

  it('rejects GET with an invalid callback token (real registry.verify path)', async () => {
    const store = new EventMemoryStore(':memory:');
    await store.initialize();
    const cbApp = Fastify();
    await cbApp.register(eventsRoutes, {
      eventMemoryStore: store,
      socketEmit: () => {},
      callbackRegistry: fakeCallbackRegistry,
    });
    await cbApp.ready();
    const res = await cbApp.inject({
      method: 'GET',
      url: '/api/memory/events',
      headers: { 'x-invocation-id': 'inv-1', 'x-callback-token': 'bad-token' },
    });
    assert.equal(res.statusCode, 401); // registerCallbackAuthHook rejects before the route runs
    await cbApp.close();
  });

  it('allows POST teleport via the real MCP callback path and broadcasts', async () => {
    const store = new EventMemoryStore(':memory:');
    await store.initialize();
    // cloud-review P1: teleport requires one of the caller's OWN events at the coord
    // (the callback principal's userId is 'u').
    store.markEvent(baseRecord({ threadId: 'thread_a', messageId: 'm1' }), 'u');
    let emittedCount = 0;
    const cbApp = Fastify();
    await cbApp.register(eventsRoutes, {
      eventMemoryStore: store,
      socketEmit: () => {
        emittedCount += 1;
      },
      callbackRegistry: fakeCallbackRegistry,
    });
    await cbApp.ready();
    const res = await cbApp.inject({
      method: 'POST',
      url: '/api/memory/teleport',
      headers: { 'x-invocation-id': 'inv-1', 'x-callback-token': 'good-token' },
      payload: { threadId: 'thread_a', messageId: 'm1' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(emittedCount, 1);
    await cbApp.close();
  });
});

describe('POST /api/memory/events/backfill (F227 PR-2 Task 7)', () => {
  it('forwards authenticated browser and callback backfill under their exact scope, returning 503 when disabled', async (t) => {
    const app = Fastify();
    t.after(() => app.close());
    app.addHook('onRequest', async (req) => {
      if (req.headers['x-fixture-session']) req.sessionUserId = 'browser-owner';
    });
    const calls = [];
    let enabled = true;
    const stats = { scanned: 2, marked: 1, skipped: 0, failed: 0 };
    await app.register(eventsRoutes, {
      eventMemoryStore: {},
      callbackRegistry: {
        async verify(invocationId, token) {
          if (invocationId !== 'backfill-invocation' || token !== 'backfill-token')
            return { ok: false, reason: 'invalid_token' };
          return {
            ok: true,
            record: { invocationId, userId: 'callback-owner', catId: 'opus', threadId: 'active-thread' },
          };
        },
      },
      eventPageProvider: {
        async attempt(command, caller, signal) {
          await caller.assertCurrent();
          assert.equal(caller.signal, signal);
          assert.equal(signal.aborted, false);
          calls.push({ command, caller });
          return enabled ? { status: 'returned', value: stats } : { status: 'failed', effect: 'not_started' };
        },
      },
    });
    const url = '/api/memory/events/backfill';
    const post = (headers, payload) => app.inject({ method: 'POST', url, headers, payload });
    const callbackHeaders = { 'x-invocation-id': 'backfill-invocation', 'x-callback-token': 'backfill-token' };
    assert.equal((await post({ ...callbackHeaders, 'x-callback-token': 'wrong' })).statusCode, 401);
    assert.equal(calls.length, 0);
    const browser = await post({ 'x-fixture-session': '1' });
    assert.equal(browser.statusCode, 200);
    assert.deepEqual(browser.json(), { ok: true, ...stats });
    assert.equal(calls[0].caller.userId, 'browser-owner');
    assert.equal(calls[0].caller.catId, 'user');
    const callback = await post(callbackHeaders, { governanceContent: 'untrusted governance override' });
    assert.equal(callback.statusCode, 200);
    assert.deepEqual(callback.json(), { ok: true, ...stats });
    const { command, caller } = calls[1];
    assert.equal(command.operation, 'event.backfill');
    assert.equal(typeof command.input.governanceContent, 'string');
    assert.doesNotMatch(JSON.stringify(command), /untrusted governance override|backfill-token/);
    assert.deepEqual(
      [caller.userId, caller.catId, caller.threadId, caller.invocationId],
      ['callback-owner', 'opus', 'active-thread', 'backfill-invocation'],
    );
    const legacy = await post({}, { invocationId: 'backfill-invocation', callbackToken: 'backfill-token' });
    assert.equal(legacy.statusCode, 200);
    assert.equal(calls[2].caller.userId, 'callback-owner');
    enabled = false;
    const disabled = await post(callbackHeaders);
    assert.equal(disabled.statusCode, 503);
    assert.deepEqual(disabled.json(), { error: 'memory_unavailable', effect: 'not_started' });
  });

  it('rejects an unauthenticated backfill with 401', async () => {
    const store = new EventMemoryStore(':memory:');
    await store.initialize();
    const app = Fastify();
    await app.register(eventsRoutes, {
      eventMemoryStore: store,
      eventPageProvider: { attempt: () => assert.fail('unauthenticated request tried backfill') },
    });
    await app.ready();
    const res = await app.inject({ method: 'POST', url: '/api/memory/events/backfill' });
    assert.equal(res.statusCode, 401);
    await app.close();
  });

  it('returns 501 when the backfill provider is not configured', async () => {
    const store = new EventMemoryStore(':memory:');
    await store.initialize();
    const app = Fastify();
    app.addHook('onRequest', async (req) => {
      req.sessionUserId = 'default-user';
    });
    await app.register(eventsRoutes, { eventMemoryStore: store });
    await app.ready();
    const res = await app.inject({ method: 'POST', url: '/api/memory/events/backfill' });
    assert.equal(res.statusCode, 501);
    await app.close();
  });
});

describe('GET /api/memory/magic-words (F227 PR-2 AC-A5)', () => {
  it('returns magic-word meanings sourced from injected governance (no hardcoded table)', async () => {
    const store = new EventMemoryStore(':memory:');
    await store.initialize();
    const app = Fastify();
    app.addHook('onRequest', async (req) => {
      req.sessionUserId = 'u';
    });
    await app.register(eventsRoutes, { eventMemoryStore: store });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/memory/magic-words' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.magicWords));
    const scaffold = body.magicWords.find((m) => m.word === '脚手架');
    assert.ok(scaffold, '脚手架 meaning present');
    assert.ok(scaffold.meaning.length > 0 && scaffold.action.length > 0);
    const quadrants = body.magicWords.find((m) => m.word === '四象限');
    const alias = body.magicWords.find((m) => m.word === 'unknown-first');
    assert.ok(quadrants && alias, 'current L0 includes 四象限 and its alias');
    assert.equal(alias.meaning, quadrants.meaning);
    assert.equal(alias.action, quadrants.action);
    assert.match(quadrants.action, /未知/);
    assert.ok(body.magicWords.some((m) => m.word === '钛合金内裤'));
    assert.ok(!body.magicWords.some((m) => ['绕路了', '喵约', '下次一定', '我能猜出来', '碎片够了'].includes(m.word)));
    await app.close();
  });

  it('rejects an unauthenticated meanings request with 401', async () => {
    const store = new EventMemoryStore(':memory:');
    await store.initialize();
    const app = Fastify();
    await app.register(eventsRoutes, { eventMemoryStore: store });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/api/memory/magic-words' });
    assert.equal(res.statusCode, 401);
    await app.close();
  });
});
