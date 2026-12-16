import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { memoryPageReadRoutes } from '../../../../integrations/test/api/routes/memory-page-read.mjs';

test('brake source calls only the admitted plugin with exact authenticated owner and event', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const calls: unknown[] = [];
  let mode: 'available' | 'missing' | 'disabled' = 'available';
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = request.headers['x-test-session'] as string | undefined;
  });
  await app.register(memoryPageReadRoutes, {
    ownerUserId: 'owner',
    provider: {
      async attempt(command, caller) {
        await caller.assertCurrent();
        calls.push([command, caller.userId, caller.catId]);
        if (mode === 'disabled') return { status: 'failed', effect: 'not_started', error: new Error('unavailable') };
        return {
          status: 'returned',
          value:
            mode === 'available'
              ? { title: 'Authorized thread', canOpen: true, threadId: 'thread', messageId: 'message' }
              : { title: null, canOpen: false },
        };
      },
    },
  });
  const url = '/api/plugins/official.memory/brakes/event-a/source';
  const read = (owner?: string) => app.inject({ url, headers: owner ? { 'x-test-session': owner } : {} });
  assert.equal((await read()).statusCode, 401);
  assert.equal((await read('other')).statusCode, 403);
  assert.deepEqual(calls, []);
  const current = await read('owner');
  assert.equal(current.statusCode, 200);
  assert.deepEqual(current.json(), {
    title: 'Authorized thread',
    canOpen: true,
    threadId: 'thread',
    messageId: 'message',
  });
  assert.deepEqual(calls, [[{ operation: 'event.brake_source', input: { eventId: 'event-a' } }, 'owner', 'user']]);
  mode = 'missing';
  assert.deepEqual((await read('owner')).json(), { title: null, canOpen: false });
  mode = 'disabled';
  assert.equal((await read('owner')).statusCode, 503);
});
