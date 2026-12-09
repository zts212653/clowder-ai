import assert from 'node:assert/strict';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { MessageStore } from '../../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { MemoryCueEpisodeStore } from '../../../dist/domains/memory/cue/MemoryCueEpisodeStore.js';
import { SqliteEvidenceStore } from '../../../dist/domains/memory/SqliteEvidenceStore.js';
import { sessionAuthPlugin, sessionRoute } from '../../../dist/infrastructure/session-auth.js';
import { recallMetricsRoutes } from '../../../dist/routes/recall-metrics.js';

const owner = 'recall-owner';
const anchor = 'taste-vignette:private/taste/recall.md';
const revision = 'sha256:fixture-revision';
const personAnchor = 'person-memory:fixture-person';

test('Recall HTTP joins signed owner Taste results, preserves history and reply coordinates, and rejects foreign bindings', async (t) => {
  const app = Fastify();
  const evidence = new SqliteEvidenceStore(':memory:');
  await evidence.initialize();
  t.after(async () => {
    await app.close();
    await evidence.close();
  });
  const db = evidence.getDb();
  const now = Date.now();
  const threads = new ThreadStore();
  const thread = threads.create(owner, 'Owner');
  const foreignThread = threads.create('collaborator', 'Foreign');
  const shared = { ...thread, id: 'default', createdBy: 'system' };
  const messageStore = new MessageStore();
  const reply = messageStore.append({
    from: { kind: 'agent', catId: 'sonnet' },
    threadId: thread.id,
    userId: owner,
    content: 'PRIVATE reply text',
    timestamp: now,
    extra: { stream: { turnInvocationId: 'turn-trusted', invocationId: 'trusted' } },
  });
  const records = new Map([
    ['trusted', { userId: owner, threadId: thread.id }],
    ['fresh', { userId: owner, threadId: thread.id }],
    ['event', { userId: owner, threadId: thread.id }],
    ['person', { userId: owner, threadId: thread.id }],
    ['person-foreign', { userId: 'collaborator', threadId: thread.id }],
    ['foreign', { userId: 'collaborator', threadId: thread.id }],
    ['plugin-foreign', { userId: 'collaborator', threadId: thread.id }],
    ['wrong-thread', { userId: owner, threadId: foreignThread.id }],
    ['shared', { userId: owner, threadId: shared.id }],
  ]);
  const episodes = new MemoryCueEpisodeStore(db);
  for (const [id, threadId] of [
    ['trusted', thread.id],
    ['unknown', thread.id],
    ['foreign', thread.id],
    ['wrong-thread', thread.id],
    ['shared', shared.id],
    ['event', thread.id],
    ['person', thread.id],
    ['person-foreign', thread.id],
  ]) {
    episodes.append({
      eventId: id,
      idempotencyKey: id,
      cueId: id,
      opportunityId: id,
      scope: { ownerUserId: owner, threadId, invocationId: id },
      consumerCatId: 'sonnet',
      resolverFamily: id.startsWith('person') ? 'person_entity' : id === 'event' ? 'event' : 'taste',
      sourceAnchor: id.startsWith('person') ? personAnchor : id === 'event' ? 'event-memory:non-taste' : anchor,
      sourceRevision: revision,
      axis: 'consumption',
      consumptionOutcome: 'presented',
      catalogVersion: 1,
      resolverVersion: 1,
      occurredAt: now,
    });
  }
  const pluginView = (id, title, kind = 'taste') => ({
    kind,
    title,
    anchor: kind === 'person_entity' ? personAnchor : anchor,
    invocationId: id,
    cueId: id,
    sourceRevision: revision,
    href: `/thread/${thread.id}?message=plugin-source-${id}`,
  });
  const calls = [];
  let enabled = true;
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: owner });
  await app.register(recallMetricsRoutes, {
    evidenceDb: db,
    threadStore: { get: (id) => (id === shared.id ? shared : threads.get(id)), list: () => [shared, thread] },
    messageStore,
    cueSourceReader: {
      async read(input) {
        return input.family === 'event'
          ? { status: 'ok', payload: { summary: 'Old Event title' } }
          : { status: 'ok', payload: { vignette: { takeaway: 'Old Taste title' } } };
      },
    },
    recallThreadEvents: {
      ownerUserId: owner,
      invocationRecordStore: { get: async (id) => records.get(id) ?? null },
      turnExecutionStore: { get: async () => null },
      provider: {
        async attempt(command, caller, signal) {
          calls.push(command);
          assert.equal(caller.userId, owner);
          assert.equal(caller.threadId, thread.id);
          assert.equal(caller.memoryPrivateOwnerAccess, true);
          assert.ok(signal);
          await caller.assertCurrent();
          if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('disabled') };
          return {
            status: 'returned',
            value: {
              events: [],
              cueInvocationIds: ['trusted', 'fresh', 'foreign', 'plugin-foreign'],
              sourceViews: [
                pluginView('trusted', 'Private Taste title'),
                pluginView('fresh', 'Plugin-only Taste title'),
                pluginView('person', 'Private Person title', 'person_entity'),
                pluginView('person-foreign', 'Foreign Person title', 'person_entity'),
                pluginView('unknown', 'Unverified plugin title'),
                pluginView('foreign', 'Foreign plugin title'),
                pluginView('plugin-foreign', 'Plugin-only foreign title'),
              ],
            },
          };
        },
      },
    },
  });
  const session = await app.inject({ url: '/api/session' });
  assert.equal(session.statusCode, 200);
  const headers = { cookie: session.headers['set-cookie'].split(';', 1)[0] };
  const path = (id) => `/api/recall/events?threadId=${encodeURIComponent(id)}`;

  assert.equal((await app.inject({ url: path(thread.id) })).statusCode, 401);
  const headerOnly = await app.inject({ url: path(thread.id), headers: { 'x-cat-cafe-user': owner } });
  assert.equal(headerOnly.statusCode, 200);
  assert.equal(headerOnly.json().sourceViews.find((item) => item.cueId === 'trusted')?.title, 'Old Taste title');
  assert.equal(calls.length, 0);
  assert.equal((await app.inject({ url: path(foreignThread.id), headers })).statusCode, 403);

  const res = await app.inject({ url: path(thread.id), headers });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  const view = (id) => body.sourceViews.find((item) => item.cueId === id);
  assert.equal(view('trusted')?.title, 'Private Taste title');
  assert.ok(view('trusted')?.href.endsWith('plugin-source-trusted'));
  assert.equal(view('fresh')?.title, 'Plugin-only Taste title');
  assert.equal(view('person')?.title, 'Private Person title');
  assert.equal(view('person-foreign')?.sourceUnavailableReason, 'scope_revoked');
  assert.doesNotMatch(res.body, /Foreign Person title/);
  assert.ok(body.cueInvocationIds.includes('fresh'));
  assert.equal(view('unknown')?.title, 'Old Taste title');
  assert.equal(view('event')?.title, 'Old Event title');
  assert.equal(view('foreign')?.sourceUnavailableReason, 'scope_revoked');
  assert.equal(view('wrong-thread')?.sourceUnavailableReason, 'scope_revoked');
  assert.equal(view('plugin-foreign'), undefined);
  assert.equal(body.replies[0]?.messageId, reply.id);
  assert.doesNotMatch(res.body, /PRIVATE reply text|Unverified plugin title|[Ff]oreign (plugin )?title/);
  assert.deepEqual(calls, [{ operation: 'cue.recall_thread_events', input: { threadId: thread.id, limit: 100 } }]);

  const sharedReply = await app.inject({ url: path(shared.id), headers });
  assert.equal(sharedReply.statusCode, 200, sharedReply.body);
  assert.equal(sharedReply.json().sourceViews.find((item) => item.cueId === 'shared')?.title, 'Old Taste title');
  assert.equal(calls.length, 1);

  enabled = false;
  const disabled = await app.inject({ url: path(thread.id), headers });
  assert.equal(disabled.statusCode, 200);
  assert.equal(disabled.json().sourceViews.find((item) => item.cueId === 'trusted')?.titleStatus, 'unavailable');
  assert.equal(disabled.json().sourceViews.find((item) => item.cueId === 'unknown')?.title, 'Old Taste title');
  assert.equal(disabled.json().sourceViews.find((item) => item.cueId === 'event')?.title, 'Old Event title');
  assert.equal(disabled.json().replies[0]?.messageId, reply.id);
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
  const url = '/api/recall/events?threadId=default&limit=2';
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
