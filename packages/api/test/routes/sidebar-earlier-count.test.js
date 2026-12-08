import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { ThreadStore } from '../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { threadsRoutes } from '../../dist/routes/threads.js';

test('both startup projections count only visible history and full reads include it', async (t) => {
  const threadStore = new ThreadStore();
  const userId = 'sidebar-reader';
  const visible = Array.from({ length: 40 }, (_, i) => threadStore.create(userId, 'Conversation ' + i));
  threadStore.updatePin(visible[0].id, true);
  threadStore.create('other-owner', 'Private conversation');
  const app = Fastify();
  t.after(() => app.close());
  await app.register(threadsRoutes, { threadStore, messageStore: {} });
  const headers = { 'x-cat-cafe-user': userId };
  const url = '/api/threads?view=sidebar';

  for (const details of ['', '&details=deferred']) {
    const startup = await app.inject({ url: url + '&scope=startup' + details, headers });
    assert.equal(startup.statusCode, 200);
    const payload = startup.json();
    assert.equal(payload.hasOlderThreads, true);
    assert.equal(payload.totalThreadCount, visible.length);
    assert.equal(payload.olderThreadCount, 7);
    assert.equal(payload.olderThreadCount, visible.length - payload.threads.length);
    assert(payload.threads.some((row) => row.id === visible[0].id));
  }

  const full = await app.inject({ url, headers });
  assert.equal(full.statusCode, 200);
  assert.equal(full.json().threads.length, visible.length);
});
