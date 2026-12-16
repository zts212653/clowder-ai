import assert from 'node:assert/strict';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { sessionAuthPlugin, sessionRoute } from '../../../dist/infrastructure/session-auth.js';
import { memoryPageReadRoutes } from '../../../../../../integrations/test/api/routes/memory-page-read.mjs';

test('owner Recall proxies shared records with signed pagination and no fallback on plugin disable', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: 'owner' });
  const now = Date.now();
  const next = { to: now, at: now - 750, key: 'recall:shared-current' };
  const calls = [];
  let disabled = false;
  await app.register(memoryPageReadRoutes, {
    ownerUserId: 'owner',
    catalog: { list: () => [] },
    stores: new Map(),
    markerQueue: { list: async () => [] },
    recallSources: { threadStore: { list: () => assert.fail('legacy Recall was called') } },
    recallProvider: {
      async attempt(command, caller, signal) {
        calls.push(command);
        assert.equal(caller.userId, 'owner');
        assert.equal(caller.catId, 'user');
        assert.equal(caller.browserAuthority, 'session');
        assert.equal(caller.memoryPrivateOwnerAccess, true);
        assert.ok(signal);
        await caller.assertCurrent();
        if (disabled) return { status: 'failed', effect: 'not_started' };
        const resume = Boolean(command.input.cursor);
        return {
          status: 'returned',
          value: {
            days: 0,
            from: 0,
            to: now,
            readStatus: 'ready',
            records: [
              {
                threadId: 'shared',
                threadTitle: 'Visible shared conversation',
                event: {
                  id: resume ? 'shared-earlier' : 'shared-current',
                  query: 'Owner query',
                  timestamp: resume ? now - 1000 : now - 750,
                  source: 'pull',
                  results: [],
                },
              },
            ],
            replies: [],
            replyCursors: { shared: null },
            next: resume ? null : next,
          },
        };
      },
    },
  });
  const url = '/api/plugins/official.memory/recall?days=0&limit=1&threadId=shared';
  assert.equal((await app.inject({ url, headers: { 'x-cat-cafe-user': 'owner' } })).statusCode, 401);
  const remoteSession = await app.inject({ url: '/api/session', remoteAddress: '192.0.2.3' });
  const cookieHeader = (login) => login.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  assert.equal((await app.inject({ url, headers: { cookie: cookieHeader(remoteSession) } })).statusCode, 403);
  const login = await app.inject({ url: '/api/session' });
  const headers = { cookie: cookieHeader(login) };
  const first = await app.inject({ url, headers });
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().records[0].event.id, 'shared-current');
  const cursor = encodeURIComponent(first.json().nextCursor);
  assert.deepEqual(calls[0], {
    operation: 'cue.recall_page',
    input: { days: '0', limit: 1, threadId: 'shared', source: 'all' },
  });
  assert.equal((await app.inject({ url: `${url}&source=push&cursor=${cursor}`, headers })).statusCode, 400);
  assert.equal(calls.length, 1);
  const second = await app.inject({ url: `${url}&cursor=${cursor}`, headers });
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().records[0].event.id, 'shared-earlier');
  assert.equal(second.json().nextCursor, null);
  assert.deepEqual(calls[1].input.cursor, next);
  disabled = true;
  assert.equal((await app.inject({ url, headers })).statusCode, 503);
});
