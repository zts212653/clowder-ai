import assert from 'node:assert/strict';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { sessionAuthPlugin, sessionRoute } from '../../../dist/infrastructure/session-auth.js';
import { recallMetricsRoutes } from '../../../../../../integrations/test/api/routes/recall-metrics.mjs';

const owner = 'recall-owner';
const anchor = 'taste-vignette:private/taste/recall.md';
const revision = 'sha256:fixture-revision';
const personAnchor = 'person-memory:fixture-person';

test('Recall HTTP preserves private projections and reply coordinates through the admitted plugin', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const threads = new ThreadStore();
  const own = threads.create(owner, 'Owner');
  const foreign = threads.create('collaborator', 'Foreign');
  const messageStore = new MessageStore();
  const message = messageStore.append({
    from: { kind: 'agent', catId: 'sonnet' },
    threadId: own.id,
    userId: owner,
    content: 'PRIVATE reply text',
    timestamp: Date.now(),
    extra: { stream: { turnInvocationId: 'turn-trusted', invocationId: 'trusted' } },
  });
  const calls = [];
  let enabled = true;
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: owner });
  await app.register(recallMetricsRoutes, {
    threadStore: threads,
    messageStore,
    recallThreadEvents: {
      provider: {
        async attempt(command, caller, signal) {
          calls.push([command, caller.userId, caller.browserAuthority]);
          assert.deepEqual(caller.conversationRead, { userId: owner, threadId: own.id });
          assert.equal(caller.threadId, own.id);
          assert.equal(caller.memoryPrivateOwnerAccess, true);
          assert.ok(signal);
          await caller.assertCurrent();
          if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('disabled') };
          const privateTaste = {
            kind: 'taste',
            title: 'Private Taste title',
            anchor,
            invocationId: 'trusted',
            cueId: 'trusted',
            sourceRevision: revision,
            href: '/thread/' + own.id + '?message=plugin-source-trusted',
          };
          const privatePerson = {
            ...privateTaste,
            kind: 'person_entity',
            title: 'Private Person title',
            anchor: personAnchor,
            invocationId: 'person',
            cueId: 'person',
          };
          return {
            status: 'returned',
            value: {
              events: [],
              cueInvocationIds: ['trusted', 'person'],
              sourceViews: caller.browserAuthority === 'session' ? [privateTaste, privatePerson] : [],
            },
          };
        },
      },
    },
  });
  const url = (id) => '/api/plugins/official.memory/recall/events?threadId=' + encodeURIComponent(id);
  assert.equal((await app.inject({ url: url(own.id) })).statusCode, 401);
  const session = await app.inject({ url: '/api/session' });
  assert.equal(session.statusCode, 200);
  const headers = { cookie: session.headers['set-cookie'].split(';', 1)[0] };
  assert.equal((await app.inject({ url: url(foreign.id), headers })).statusCode, 403);
  assert.deepEqual(calls, []);
  const response = await app.inject({ url: url(own.id), headers });
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json();
  assert.equal(result.replies[0]?.messageId, message.id);
  assert.equal(result.sourceViews[0]?.title, 'Private Taste title');
  assert.match(result.sourceViews[0]?.href, /plugin-source-trusted/);
  assert.equal(result.sourceViews[1]?.title, 'Private Person title');
  assert.doesNotMatch(response.body, /PRIVATE reply text/);
  assert.deepEqual(calls, [
    [{ operation: 'cue.recall_thread_events', input: { threadId: own.id, limit: 100 } }, owner, 'session'],
  ]);
  enabled = false;
  const disabled = await app.inject({ url: url(own.id), headers });
  assert.equal(disabled.statusCode, 200);
  assert.deepEqual(disabled.json().sourceViews, []);
  assert.equal(disabled.json().replies[0]?.messageId, message.id);
});

test('native Recall projects both scoped users of a shared thread and keeps their reply cursor when memory is disabled', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const messageStore = new MessageStore();
  const now = Date.now();
  const second = 'default-user';
  const thread = { ...new ThreadStore().create(owner, 'Home'), id: 'default', createdBy: 'system' };
  const ask = (userId, invocationId, timestamp) =>
    messageStore.append({
      from: { kind: 'agent', catId: 'codex' },
      threadId: thread.id,
      userId,
      content: 'Private original body',
      timestamp,
      extra: { stream: { invocationId } },
    });
  const firstReply = ask(owner, 'first-invocation', now);
  const secondReply = ask(second, 'second-invocation', now + 1);
  const recentSecondReply = ask(second, 'second-newer-invocation', now + 2);
  const calls = [];
  let disabled = false;
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: owner });
  await app.register(recallMetricsRoutes, {
    threadStore: { get: (id) => (id === 'default' ? thread : null), list: () => [thread] },
    messageStore,
    recallThreadEvents: {
      ownerUserId: owner,
      invocationRecordStore: { get: async () => null },
      turnExecutionStore: { get: async () => null },
      provider: {
        async attempt(command, caller, signal) {
          await caller.assertCurrent();
          assert.ok(signal instanceof AbortSignal);
          assert.equal(caller.memoryPrivateOwnerAccess, true);
          assert.equal(caller.publicReply, true);
          assert.deepEqual(caller.conversationRead, { userId: caller.userId, threadId: 'default' });
          assert.deepEqual(command, {
            operation: 'cue.recall_thread_events',
            input: { threadId: 'default', limit: 2 },
          });
          calls.push(caller.userId);
          if (disabled) return { status: 'failed', effect: 'not_started' };
          return {
            status: 'returned',
            value: {
              events: [],
              cueInvocationIds: [`${caller.userId}-turn`],
              sourceViews: [
                {
                  anchor: 'personal-source',
                  kind: 'person_entity',
                  href: null,
                  invocationId: `${caller.userId}-turn`,
                  cueId: 'cue',
                  sourceRevision: 'revision',
                  title: `${caller.userId} source`,
                },
              ],
            },
          };
        },
      },
    },
  });

  const origin = 'http://localhost:3003';
  const login = async (remoteAddress) => {
    const response = await app.inject({ url: '/api/session', headers: { origin }, remoteAddress });
    return { origin, cookie: response.cookies.map(({ name, value }) => `${name}=${value}`).join('; ') };
  };
  const firstSession = await login();
  const secondSession = await login('192.0.2.3');
  const url = '/api/plugins/official.memory/recall/events?threadId=default&limit=2';
  assert.equal(
    (await app.inject({ url, headers: { 'x-cat-cafe-user': second }, remoteAddress: '192.0.2.3' })).statusCode,
    401,
  );
  assert.equal((await app.inject({ url, headers: { origin } })).statusCode, 401);
  assert.equal(
    (await app.inject({ url: `${url}&replyBeforeTs=bad&replyBeforeId=x`, headers: firstSession })).statusCode,
    400,
  );
  assert.deepEqual(calls, []);
  const first = await app.inject({ url, headers: firstSession });
  assert.equal(first.statusCode, 200);
  assert.deepEqual(
    first.json().replies.map(({ messageId }) => messageId),
    [firstReply.id],
  );
  assert.equal(first.json().sourceViews[0].title, `${owner} source`);
  const earlier = `${url}&replyBeforeTs=${now + 2}&replyBeforeId=${recentSecondReply.id}`;
  const secondResult = await app.inject({ url: earlier, headers: secondSession });
  assert.equal(secondResult.statusCode, 200);
  assert.deepEqual(
    secondResult.json().replies.map(({ messageId }) => messageId),
    [secondReply.id],
  );
  assert.equal(secondResult.json().sourceViews[0].title, `${second} source`);
  assert.doesNotMatch(secondResult.body, /Private original body|recall-owner source/);
  disabled = true;
  const disabledResult = await app.inject({ url: earlier, headers: secondSession });
  assert.equal(disabledResult.statusCode, 200);
  assert.deepEqual(disabledResult.json(), {
    events: [],
    cueInvocationIds: [],
    sourceViews: [],
    replies: secondResult.json().replies,
    replyCursor: secondResult.json().replyCursor,
  });
  assert.deepEqual(calls, [owner, second, second]);
});
