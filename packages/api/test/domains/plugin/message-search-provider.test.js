import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { InvocationRegistry } from '../../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { buildConciergeMessageSearchContext } from '../../../dist/domains/concierge/concierge-message-search.js';
import { registerCallbackAuthHook } from '../../../dist/routes/callback-auth-prehandler.js';
import { registerCallbackMemoryRoutes } from '../../../../../../integrations/test/api/routes/callback-memory-routes.mjs';
import { evidenceRoutes } from '../../../../../../integrations/test/api/routes/evidence.mjs';
import {
  createMessageSearchPluginProvider,
  MessageSearchAccessError,
  MessageSearchProviderUnavailable,
} from '../../../dist/routes/memory/message-search-provider.js';
import { registerMemorySearchRoutes } from '../../../../../../integrations/test/api/routes/memory-search.mjs';

const owner = 'message-owner';
const threadId = 'owned';
const source = { threadId, messageId: 'trusted-origin' };
const authority = { invocationId: 'invocation', threadId, ownerAuthProvenance: 'strict', async assertCurrent() {} };
const principal = { userId: owner, viewer: { type: 'user' }, publicReply: true, source, authority };
const input = { query: 'keyword', threadId, sort: 'relevance', mode: 'lexical' };
function fixture() {
  const state = { active: true };
  const readers = {
    threadStore: {
      async get(id) {
        return { id, createdBy: id === 'foreign' ? 'other' : owner };
      },
      async list() {
        return [];
      },
    },
    messageStore: {
      async getById(id) {
        return state.active ? { id, userId: owner, threadId, content: 'question', deliveryStatus: 'queued' } : null;
      },
    },
  };
  return { readers, state };
}
const response = {
  query: input.query,
  searchId: 'read',
  results: [],
  meta: {
    scope: 'thread',
    threadId,
    sort: 'relevance',
    requestedMode: 'lexical',
    effectiveMode: 'lexical',
    degraded: false,
    partial: true,
    hasMore: false,
    candidateLimit: 2000,
    semanticCandidatesLimited: false,
    sourceCoverage: 'unknown',
    freshness: 'unknown',
    resultKind: 'sources',
    response: { budgetChars: 24000, serializedChars: 0, truncated: false, continuation: 'unavailable' },
  },
};

test('message provider binds the accepted scope, prevents owner/foreign search, and revokes a late origin', async () => {
  const { readers, state } = fixture();
  let dispatches = 0;
  let revokeAfterRequest = false;
  const provider = createMessageSearchPluginProvider(
    {
      async attempt(request, caller, signal) {
        dispatches++;
        assert.deepEqual(request, { operation: 'search.messages', input });
        assert.equal(caller.signal, signal);
        assert.equal(caller.publicReply, true);
        assert.equal(caller.threadId, threadId);
        assert.deepEqual(caller.conversationRead, { threadId, userId: owner });
        assert.equal(caller.originTriggerMessageId, source.messageId);
        assert.equal(caller.invocationId, authority.invocationId);
        assert.equal(caller.ownerAuthProvenance, 'strict');
        await caller.assertCurrent();
        if (revokeAfterRequest) state.active = false;
        return { status: 'returned', value: response };
      },
    },
    readers,
  );
  assert.deepEqual(await provider.search(input, principal), response);
  await assert.rejects(provider.search(input, { ...principal, userId: 'other' }), MessageSearchAccessError);
  await assert.rejects(provider.search({ ...input, threadId: 'foreign' }, principal), MessageSearchAccessError);
  assert.equal(dispatches, 1);
  revokeAfterRequest = true;
  await assert.rejects(provider.search(input, principal), /Invocation source is not accessible/);
});

test('message provider distinguishes unavailable and timeout and cannot publish after cancellation', async () => {
  const { readers } = fixture();
  const disabled = createMessageSearchPluginProvider(
    {
      async attempt() {
        return { status: 'failed', effect: 'not_started', error: new Error('memory_unavailable') };
      },
    },
    readers,
  );
  await assert.rejects(disabled.search(input, principal), MessageSearchProviderUnavailable);
  await assert.rejects(disabled.search(input, principal, { deadlineAt: Date.now() - 1 }), { name: 'TimeoutError' });
  let entered;
  const starting = new Promise((resolve) => {
    entered = resolve;
  });
  const controller = new AbortController();
  const pending = createMessageSearchPluginProvider(
    {
      async attempt(_request, _caller, signal) {
        entered(signal);
        return new Promise(() => {});
      },
    },
    readers,
  );
  const operation = pending.search(input, principal, { signal: controller.signal });
  const signal = await starting;
  controller.abort(new DOMException('Disconnected', 'AbortError'));
  assert.equal(signal.aborted, true);
  await assert.rejects(operation, { name: 'AbortError' });
});

test('canonical, callback, memory-page, and Concierge adapters share the same read provider', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const { readers } = fixture();
  const calls = [];
  let enabled = true;
  const provider = createMessageSearchPluginProvider(
    {
      async attempt(command, actor) {
        await actor.assertCurrent();
        calls.push({ input: command.input, actor });
        if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('memory_unavailable') };
        const { input: request } = command;
        return {
          status: 'returned',
          value: {
            ...response,
            query: request.query,
            results: [
              {
                threadId: request.threadId ?? threadId,
                messageId: 'readable',
                threadTitle: 'Conversation',
                contentRevision: 'r1',
                speaker: 'user',
                timestamp: 2,
                timelineOrderAt: 3,
                match: 'lexical',
                publiclyQuotable: true,
                snippet: { start: 0, end: 7, text: 'keyword', source: 'body' },
                highlights: [],
              },
            ],
          },
        };
      },
    },
    readers,
  );
  app.addHook('preHandler', async (request) => {
    if (request.url.startsWith('/api/plugins/official.memory/')) request.sessionUserId = owner;
  });
  const registry = new InvocationRegistry();
  const invocation = await registry.create(
    owner,
    'codex',
    threadId,
    undefined,
    undefined,
    undefined,
    source.messageId,
    'strict',
  );
  registerCallbackAuthHook(app, registry);
  await app.register(evidenceRoutes, { evidenceStore: {}, messageSearchService: provider });
  await registerCallbackMemoryRoutes(app, { messageSearchService: provider, registry });
  registerMemorySearchRoutes(app, {
    ownerUserId: owner,
    catalog: { list: () => [] },
    stores: new Map(),
    messageSearchService: provider,
  });

  const route = '/api/plugins/official.memory/evidence/search?resultUnit=message&mode=lexical&threadId=owned&q=keyword';
  const canonical = await app.inject({ url: route, headers: { 'x-cat-cafe-user': owner } });
  assert.equal(canonical.statusCode, 200);
  assert.equal(canonical.json().results[0].messageId, 'readable');
  assert.equal(calls[0].actor.ownerAuthProvenance, 'strict');
  assert.equal(calls[0].actor.originTriggerMessageId, undefined);
  const secondRoute = route.replace('threadId=owned', 'threadId=foreign');
  const second = await app.inject({ url: secondRoute, headers: { 'x-cat-cafe-user': 'other' } });
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().results[0].threadId, 'foreign');
  assert.deepEqual(calls.at(-1).actor.conversationRead, { threadId: 'foreign', userId: 'other' });
  assert.equal((await app.inject({ url: route, headers: { 'x-cat-cafe-user': 'other' } })).statusCode, 403);
  assert.equal((await app.inject(route)).statusCode, 401);

  const callback = route.replace('/api/plugins/official.memory/evidence/search', '/api/callbacks/search-evidence');
  const headers = { 'x-invocation-id': invocation.invocationId, 'x-callback-token': invocation.callbackToken };
  const callbackRead = await app.inject({ url: callback + '&originTriggerMessageId=spoof', headers });
  assert.equal(callbackRead.statusCode, 200);
  assert.equal(calls[2].actor.invocationId, invocation.invocationId);
  assert.equal(calls[2].actor.originTriggerMessageId, source.messageId);
  assert.equal(calls[2].actor.catId, 'codex');
  assert.equal((await app.inject(callback)).statusCode, 401);

  const pageRoute = '/api/plugins/official.memory/search?type=conversations&q=keyword';
  const page = await app.inject({ url: pageRoute });
  assert.equal(page.statusCode, 200);
  assert.equal(page.json().readStatus, 'partial');
  assert.equal(page.json().groups[0].results[0].destination.messageId, 'readable');
  assert.equal(calls[3].actor.userId, owner);

  const concierge = (request) => provider.search(request, principal);
  const quoted = await buildConciergeMessageSearchContext('keyword', concierge, 4, (label) => label);
  assert.equal(quoted.handles[0].anchor.messageId, 'readable');
  assert.equal(calls[4].actor.publicReply, true);
  assert.equal(calls[4].actor.originTriggerMessageId, source.messageId);

  enabled = false;
  const unavailable = await app.inject({ url: route, headers: { 'x-cat-cafe-user': owner } });
  assert.equal(unavailable.statusCode, 503);
  assert.equal(unavailable.json().degradeReason, 'message_search_unavailable');
  assert.equal((await app.inject({ url: callback, headers })).statusCode, 503);
  assert.equal((await app.inject(pageRoute)).json().readStatus, 'unavailable');
  const noQuote = await buildConciergeMessageSearchContext('keyword', concierge, 4, (label) => label);
  assert.equal(noQuote.handleCount, 0);
  assert.match(noQuote.contextString, /消息检索暂不可用/u);
});
