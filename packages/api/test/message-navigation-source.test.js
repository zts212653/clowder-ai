import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { evidenceRoutes } from '../../../../integrations/test/api/routes/evidence.mjs';
import { createMessageNavigationPluginReader } from '../dist/routes/message-navigation-source-route.js';

describe('click-time source navigation through the installed Memory owner', () => {
  let app;
  let calls;
  let outcome;
  const headers = { 'x-cat-cafe-user': 'owner' };
  const url = '/api/evidence/navigation-source?threadId=visible&messageId=old';
  const target = { threadId: 'visible', messageId: 'old', contentRevision: 'source-revision' };
  beforeEach(async () => {
    calls = [];
    outcome = { status: 'returned', value: { status: 'available', target, updated: false } };
    const messageNavigationSource = createMessageNavigationPluginReader({
      async attempt(request, caller, signal) {
        signal.throwIfAborted();
        calls.push({ request, owner: caller.userId, thread: caller.threadId, grant: caller.conversationRead });
        return outcome;
      },
    });
    app = Fastify();
    await app.register(evidenceRoutes, { messageNavigationSource });
    await app.ready();
  });
  afterEach(() => app.close());

  it('requires direct-local identity, rejects forged redirects and gives the plugin exact thread coordinates', async () => {
    assert.equal((await app.inject(url)).statusCode, 401);
    assert.equal((await app.inject({ url, headers: { ...headers, 'x-forwarded-for': '192.0.2.1' } })).statusCode, 401);
    assert.deepEqual(calls, []);
    const result = await app.inject({ url: url + '&userId=other&catId=other&sourceMessageId=forged', headers });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.json(), { status: 'available', target, updated: false });
    assert.deepEqual(calls, [
      {
        request: {
          operation: 'search.navigation_source',
          input: { threadId: 'visible', messageId: 'old', contextCount: undefined },
        },
        owner: 'owner',
        thread: 'visible',
        grant: { threadId: 'visible' },
      },
    ]);
  });

  it('maps revoked thread, stale or suppressed source, and stopped package independently', async () => {
    for (const [status, expected] of [
      ['forbidden', 403],
      ['missing', 404],
    ]) {
      outcome = { status: 'returned', value: { status } };
      assert.equal((await app.inject({ url, headers })).statusCode, expected);
    }
    outcome = { status: 'failed', effect: 'not_started', error: new Error('inactive') };
    assert.equal((await app.inject({ url, headers })).statusCode, 503);
  });

  it('preserves click-time edited coordinates and allows a thread-only return', async () => {
    outcome = { status: 'returned', value: { status: 'available', target, updated: true } };
    const result = await app.inject({ url: url + '&contentRevision=older-revision', headers });
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().updated, true);
    assert.equal(calls[0].request.input.contentRevision, 'older-revision');
    outcome = { status: 'returned', value: { status: 'available', target: { threadId: 'visible' }, updated: false } };
    const returning = await app.inject({ url: '/api/evidence/navigation-source?threadId=visible', headers });
    assert.deepEqual(returning.json(), outcome.value);
    assert.equal((await app.inject({ url: '/api/evidence/navigation-source?threadId=', headers })).statusCode, 400);
  });
});
