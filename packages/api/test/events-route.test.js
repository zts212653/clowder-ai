import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { eventsRoutes } from '../../../../integrations/test/api/routes/events.mjs';

it('uses the verified callback principal and validated filters for Event list and detail reads', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const registry = new InvocationRegistry();
  const owner = 'event-route-owner';
  const credentials = await registry.create(owner, 'codex', 'fixture-thread');
  const calls = [];
  const page = { events: [], meta: { count: 0, limit: 5, offset: 3, hasMore: false } };
  await app.register(eventsRoutes, {
    callbackRegistry: registry,
    eventPageProvider: {
      async attempt(command, caller) {
        await caller.assertCurrent();
        calls.push([command, caller]);
        return {
          status: 'returned',
          value: command.operation === 'event.view.list' ? page : { status: 404, error: 'Event not found' },
        };
      },
    },
  });
  const headers = { 'x-invocation-id': credentials.invocationId, 'x-callback-token': credentials.callbackToken };
  const path = '/api/plugins/official.memory/events';
  assert.equal((await app.inject({ url: path })).statusCode, 401);
  assert.equal((await app.inject({ url: path, headers: { ...headers, 'x-callback-token': 'wrong' } })).statusCode, 401);
  for (const filter of ['limit=201', 'trigger=invalid']) {
    assert.equal((await app.inject({ url: path + '?' + filter, headers })).statusCode, 400);
  }
  assert.equal(calls.length, 0);
  const result = await app.inject({ url: path + '?limit=5&offset=3&trigger=human_brake', headers });
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json(), page);
  const [[command, caller]] = calls;
  assert.equal(command.operation, 'event.view.list');
  assert.deepEqual(command.input.filters, { limit: 5, offset: 3, trigger: 'human_brake' });
  assert.equal(command.input.acknowledgement.principal.invocationId, credentials.invocationId);
  assert.equal(caller.userId, owner);
  assert.equal(caller.threadId, 'fixture-thread');
  const detail = await app.inject({ url: path + '/missing-event?charOffset=1', headers });
  assert.equal(detail.statusCode, 404);
  assert.equal(calls[1][0].operation, 'event.view.detail');
  assert.equal(calls[1][0].input.eventId, 'missing-event');
});

describe('POST /api/plugins/official.memory/events/backfill (F227 PR-2 Task 7)', () => {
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
    const url = '/api/plugins/official.memory/events/backfill';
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
});

it('magic meanings require authentication and forward Host governance through the plugin', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-fixture-session']) request.sessionUserId = 'browser-owner';
  });
  const words = [{ word: '别编', meaning: 'Look up the source', action: 'verify' }];
  const calls = [];
  await app.register(eventsRoutes, {
    eventPageProvider: {
      async attempt(command, caller, signal) {
        calls.push([command, caller.userId, signal]);
        return { status: 'returned', value: { magicWords: words } };
      },
    },
  });
  const url = '/api/plugins/official.memory/magic-words';
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal(calls.length, 0);
  const response = await app.inject({ url, headers: { 'x-fixture-session': '1' } });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { magicWords: words });
  assert.equal(calls[0][0].operation, 'event.magic_word_meanings');
  assert.equal(typeof calls[0][0].input.governanceContent, 'string');
  assert.equal(calls[0][1], 'browser-owner');
  assert.ok(calls[0][2] instanceof AbortSignal);
});
