import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import { createCatId, createCompanionIdentitySnapshot } from '@cat-cafe/shared';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { MessageStore } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import { persistLiveTranscriptItem, persistLiveUserText } from '../src/domains/concierge/live/live-transcript.js';
import { projectLiveTranscript } from '../src/domains/concierge/live/live-transcript-projection.js';
import { sessionAuthPlugin, sessionRoute } from '../src/infrastructure/session-auth.js';
import { registerLiveTranscriptRoutes } from '../src/routes/concierge-live-transcript.js';

describe('transcript', () => {
  test('typed text has durable call/source identity; equal text and retries remain distinct by identity', async () => {
    const store = new MessageStore();
    const binding = { userId: 'owner', threadId: 'home', callId: 'call-one' };
    const first = await persistLiveUserText(store, binding, 'same words', 'client-one');
    const replay = await persistLiveUserText(store, binding, 'same words', 'client-one');
    const second = await persistLiveUserText(store, binding, 'same words', 'client-two');
    const nextCall = await persistLiveUserText(store, { ...binding, callId: 'call-two' }, 'same words', 'client-one');
    assert.deepEqual(first.message.extra?.liveCompanion, {
      modality: 'typed',
      role: 'user',
      callId: 'call-one',
      clientMessageId: 'client-one',
    });
    assert.equal(first.message.id, replay.message.id);
    assert.equal(replay.idempotent, true);
    assert.notEqual(first.message.id, second.message.id);
    assert.notEqual(first.message.id, nextCall.message.id);
    assert.deepEqual(
      (await store.getByThread('home', 10, 'owner')).map((row) => row.extra?.liveCompanion?.callId),
      ['call-one', 'call-one', 'call-two'],
    );
    await assert.rejects(persistLiveUserText(store, binding, 'different text', 'client-one'), /identity conflict/);
  });

  test('canonical spoken segments persist once with real authorship; delegation is never a user message', async () => {
    const messageStore = new MessageStore();
    const identity = createCompanionIdentitySnapshot({
      duty: { catId: 'fable-5', displayName: '宪宪' },
      carrier: { catId: 'codex-astra', displayName: '砚砚' },
      skin: 'black-cat',
      liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    });
    const binding = {
      userId: 'owner',
      threadId: 'home',
      catId: createCatId('codex-astra'),
      callId: 'call',
      nativeThreadId: 'native',
      realtimeSessionId: 'rtc',
    };
    const envelope = (role = 'user', itemId = 'spoken-1') => ({
      method: 'thread/realtime/item/completed',
      params: {
        threadId: 'native',
        item: { id: itemId, realtimeSessionId: 'rtc', type: 'transcriptSegment', role, text: '合成语音记录' },
      },
    });
    const user = await persistLiveTranscriptItem(messageStore, binding, envelope(), identity);
    assert.equal(user?.catId, null);
    assert.equal(user?.threadId, 'home');
    assert.equal(user?.extra?.liveCompanion?.nativeItemId, 'spoken-1');
    assert.equal(user?.extra?.liveCompanion?.role, 'user');
    assert.deepEqual(user?.extra?.liveCompanion?.identity, identity);
    const replay = await persistLiveTranscriptItem(messageStore, { ...binding, callId: 'reconnect' }, envelope());
    assert.equal(replay, null, 'a replay must not publish the same committed speech again');
    const cat = await persistLiveTranscriptItem(messageStore, binding, envelope('assistant', 'spoken-2'), identity);
    assert.equal(cat?.catId, 'codex-astra');
    assert.equal(cat?.extra?.liveCompanion?.role, 'assistant');
    assert.deepEqual(cat?.extra?.liveCompanion?.identity, identity);
    const wrongIdentity = createCompanionIdentitySnapshot({
      duty: { catId: 'fable-5', displayName: '宪宪' },
      carrier: { catId: 'other-cat', displayName: '别的猫' },
      skin: 'black-cat',
      liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    });
    await assert.rejects(
      persistLiveTranscriptItem(messageStore, binding, envelope('assistant', 'spoken-3'), wrongIdentity),
      /identity mismatch/,
    );
    const foreign = envelope();
    foreign.params.threadId = 'foreign';
    assert.equal(await persistLiveTranscriptItem(messageStore, binding, foreign), null);
    assert.equal(
      await persistLiveTranscriptItem(messageStore, binding, {
        method: 'thread/realtime/itemAdded',
        params: { threadId: 'native', item: { type: 'handoffRequested', input_transcript: '模型生成的任务摘要' } },
      }),
      null,
    );
    assert.equal(await persistLiveTranscriptItem(messageStore, binding, envelope('system')), null);
  });

  test('committed native answers remain in the conversation with their real author and source', async () => {
    const store = new MessageStore();
    const identity = createCompanionIdentitySnapshot({
      duty: { catId: 'fable-5', displayName: '宪宪' },
      carrier: { catId: 'codex-astra', displayName: '砚砚' },
      skin: 'black-cat',
      liveTransport: { kind: 'gpt_live_v3', verifiedModel: null },
    });
    const binding = {
      userId: 'owner',
      threadId: 'home',
      catId: createCatId('codex-astra'),
      callId: 'call',
      nativeThreadId: 'native',
      realtimeSessionId: 'rtc',
      nativeTurnId: 'turn',
    };
    const answer = {
      method: 'item/completed',
      params: {
        threadId: 'native',
        turnId: 'turn',
        item: {
          type: 'agentMessage',
          id: 'answer-1',
          phase: 'final_answer',
          text: '已回读文档：[原文](docs/source.md)。',
        },
      },
    };
    const stored = await persistLiveTranscriptItem(store, binding, answer, identity);
    assert.equal(stored?.content, answer.params.item.text);
    assert.equal(stored?.catId, 'codex-astra');
    assert.equal(stored?.extra?.liveCompanion?.modality, 'result');
    assert.deepEqual(stored?.extra?.liveCompanion?.identity, identity);
    assert.equal(await persistLiveTranscriptItem(store, { ...binding, callId: 'reconnected' }, answer), null);
    const rows = await store.getByThread('home', 10, 'owner');
    assert.equal(rows.length, 1, 'replay cannot duplicate the full answer');
    assert.equal(
      await persistLiveTranscriptItem(store, binding, { ...answer, params: { ...answer.params, turnId: 'foreign' } }),
      null,
    );
    assert.equal(
      await persistLiveTranscriptItem(store, binding, {
        ...answer,
        params: { ...answer.params, item: { ...answer.params.item, id: 'draft', phase: 'commentary', text: 'draft' } },
      }),
      null,
    );
    assert.equal(await persistLiveTranscriptItem(store, { ...binding, nativeTurnId: undefined }, answer), null);
  });
});

describe('transcript-projection', () => {
  const scope = { userId: 'owner', threadId: 'home', callId: 'call-one' };
  const binding = { ...scope, catId: createCatId('codex-astra'), nativeThreadId: 'native', realtimeSessionId: 'rtc' };
  const speech = (id: string, role: string, text = 'same words') => ({
    method: 'thread/realtime/item/completed',
    params: { threadId: 'native', item: { id, role, text, type: 'transcriptSegment', realtimeSessionId: 'rtc' } },
  });

  test('only explicitly sourced same-call voice and typing enter captions, in stored source order', async () => {
    const store = new MessageStore();
    const input = await persistLiveTranscriptItem(store, binding, speech('input-one', 'user'));
    const typed = await persistLiveUserText(store, scope, 'same words', 'client-one');
    const output = await persistLiveTranscriptItem(store, binding, speech('output-one', 'assistant'));
    await persistLiveTranscriptItem(
      store,
      { ...binding, nativeTurnId: 'turn' },
      {
        method: 'item/completed',
        params: {
          threadId: 'native',
          turnId: 'turn',
          item: { id: 'result-one', text: 'same words', type: 'agentMessage', phase: 'final_answer' },
        },
      },
    );
    await persistLiveTranscriptItem(store, { ...binding, callId: 'older-call' }, speech('older-input', 'user'));
    await store.appendIdempotent({
      userId: 'owner',
      threadId: 'home',
      from: { kind: 'user', userId: 'owner' },
      content: 'legacy typed',
      mentions: [],
      timestamp: Date.now(),
      idempotencyKey: 'legacy',
    });
    const rows = await store.getByThread('home', 32, 'owner');
    const projected = projectLiveTranscript(rows, scope);
    assert.deepEqual(
      projected.messages.map((row) => row.id),
      [input?.id, typed.message.id, output?.id],
    );
    assert.deepEqual(
      projected.messages.map((row) => row.source.kind),
      ['voice', 'typed', 'voice'],
    );
    assert.equal(projected.messages[0].source.nativeItemId, 'input-one');
    assert.equal(projected.messages[1].source.clientMessageId, 'client-one');
    assert.equal(projected.messages[0].role, 'user');
    assert.equal(projected.messages[2].role, 'assistant');
    assert.equal(projected.hasMore, false);
    assert.equal(
      (await store.getByThread('home', 32, 'owner')).length,
      6,
      'complete chat retains all original records',
    );
    assert.deepEqual(projectLiveTranscript(rows, { ...scope, userId: 'foreign' }).messages, []);
    assert.deepEqual(projectLiveTranscript(rows, { ...scope, threadId: 'foreign' }).messages, []);
  });

  test('replay never duplicates captions; bounds explain omitted rows and text without reordering', async () => {
    const store = new MessageStore();
    for (let index = 0; index < 35; index++) await persistLiveUserText(store, scope, 'same words', `client-${index}`);
    await persistLiveUserText(store, scope, 'same words', 'client-34');
    const rows = await store.getByThread('home', 100, 'owner');
    const bounded = projectLiveTranscript(rows, scope);
    assert.equal(bounded.messages.length, 32);
    assert.equal(bounded.messages[0].id, rows[3].id);
    assert.equal(bounded.hasMore, true);
    assert.equal(projectLiveTranscript(rows.slice(-1), scope, true).hasMore, true);
    await persistLiveTranscriptItem(store, binding, speech('long', 'assistant', 'x'.repeat(32000)));
    const textBounded = projectLiveTranscript(await store.getByThread('home', 100, 'owner'), scope);
    assert.ok(textBounded.messages.reduce((sum, row) => sum + row.text.length, 0) <= 24000);
    assert.equal(textBounded.hasMore, true);
    assert.equal(textBounded.messages.at(-1)?.truncated, true);
  });
});

describe('transcript-route', () => {
  test('owner captions read durable sources after call retirement; no foreign scope or selector crosses the route', async () => {
    const previousOwner = process.env.DEFAULT_OWNER_USER_ID;
    process.env.DEFAULT_OWNER_USER_ID = 'caption-owner';
    const app = Fastify();
    await app.register(cookie);
    await app.register(sessionAuthPlugin);
    await app.register(sessionRoute, { ownerUserId: 'caption-owner' });
    const store = new MessageStore();
    const callId = randomUUID();
    const owner = 'caption-owner';
    const saved = await persistLiveUserText(
      store,
      { userId: owner, threadId: 'home', callId },
      'durable typing',
      randomUUID(),
    );
    await persistLiveUserText(store, { userId: 'foreign', threadId: 'home', callId }, 'secret', randomUUID());
    let current = true;
    registerLiveTranscriptRoutes(app, {
      ownerUserId: owner,
      messages: store,
      sessions: { get: () => undefined },
      threads: { getOrCreate: async () => 'home', isCurrent: async () => current },
    });
    const session = await app.inject({ method: 'GET', url: '/api/session' });
    const headers = { cookie: String(session.headers['set-cookie']).split(';')[0] };
    try {
      const result = await app.inject({ url: `/api/concierge/live/${callId}/transcript`, headers });
      assert.equal(result.statusCode, 200);
      assert.deepEqual(
        result.json().messages.map((row: { id: string }) => row.id),
        [saved.message.id],
      );
      assert.equal(result.json().hasMore, false);
      assert.equal((await app.inject({ url: `/api/concierge/live/${callId}/transcript` })).statusCode, 401);
      assert.equal(
        (await app.inject({ url: `/api/concierge/live/${callId}/transcript?threadId=foreign`, headers })).statusCode,
        400,
      );
      assert.equal(
        (await app.inject({ url: `/api/concierge/live/${callId}/transcript`, headers, remoteAddress: '192.0.2.1' }))
          .statusCode,
        403,
      );
      current = false;
      assert.equal((await app.inject({ url: `/api/concierge/live/${callId}/transcript`, headers })).statusCode, 409);
    } finally {
      await app.close();
      if (previousOwner === undefined) delete process.env.DEFAULT_OWNER_USER_ID;
      else process.env.DEFAULT_OWNER_USER_ID = previousOwner;
    }
  });
});
