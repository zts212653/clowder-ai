import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { handleSearchEvidence } from '../../mcp-server/.tmp/integration-tests/tools/evidence-tools.mjs';
import { handleGetThreadContext } from '../../mcp-server/dist/tools/callback-tools.js';
import { registerCallbackMemoryRoutes } from '../.tmp/integration-tests/routes/callback-memory-routes.mjs';
import { AgentKeyRegistry } from '../dist/domains/cats/services/agents/agent-key/AgentKeyRegistry.js';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { messageContentRevision } from '../dist/domains/cats/services/stores/message-content-projection.js';
import { RedisMessageStore } from '../dist/domains/cats/services/stores/redis/RedisMessageStore.js';
import { RedisThreadStore } from '../dist/domains/cats/services/stores/redis/RedisThreadStore.js';
import { extractConciergeActions } from '../dist/domains/concierge/concierge-reply-validator.js';
import {
  buildConciergeSearchContext,
  formatConciergeHandleBinding,
} from '../dist/domains/concierge/concierge-search-context.js';
import { withPluginCallContext } from '../dist/domains/plugin/carrier/plugin-call-context.js';
import { readScopedPluginTimeline } from '../dist/domains/plugin/host-surface/conversation/plugin-thread-timeline.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import { callbacksRoutes } from '../dist/routes/callbacks.js';
import { createMessageSearchPluginProvider } from '../dist/routes/memory/message-search-provider.js';
import { registerMessageSearchRoute } from '../dist/routes/message-search-handler.js';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';

const redisFixture = ownedRedisFixture('message-search-journey', { windowsTcp: true });

async function runMessageSearchJourney() {
  const redis = redisFixture.client();
  await redis.connect();
  const messageStore = new RedisMessageStore(redis, { ttlSeconds: 0 });
  const threadStore = new RedisThreadStore(redis, { ttlSeconds: 0 });
  const registry = new InvocationRegistry(); // Explicit isolated memory auth; no durability claim.
  const agentKeyRegistry = new AgentKeyRegistry(); // Test-only in-memory keys; no live credential access.
  const app = Fastify();
  const priorEnv = { ...process.env };
  try {
    await redis.ping();
    const original = await threadStore.create('owner', '最初的琴键讨论');
    const foreground = await threadStore.create('owner', '最近的转述');
    const privateThread = await threadStore.create('other-owner', '不可读的历史');
    const append = (thread, content, timestamp, extra = {}) =>
      messageStore.append({
        userId: thread.createdBy,
        threadId: thread.id,
        from: { kind: 'agent', catId: 'codex61-sol' },
        mentions: [],
        content,
        timestamp,
        ...extra,
      });
    const content = '最初讨论琴键导航如何保住阅读位置。findoldpiano 是这次来源的记号。';
    const first = await append(original, content, Date.parse('2026-09-01T00:00:00Z'));
    const again = await append(original, content, Date.parse('2026-09-02T00:00:00Z'));
    const retold = await append(foreground, content, Date.parse('2026-09-03T00:00:00Z'));
    const question = await append(foreground, content, Date.parse('2026-10-01T00:00:00Z'), {
      from: { kind: 'user', userId: foreground.createdBy },
      deliveryStatus: 'queued',
    });
    const foreign = await append(privateThread, content, Date.parse('2026-08-01T00:00:00Z'));
    assert.deepEqual((await messageStore.getById(first.id))?.from, { kind: 'agent', catId: 'codex61-sol' });
    assert.deepEqual((await messageStore.getById(question.id))?.from, {
      kind: 'user',
      userId: foreground.createdBy,
    });
    const instanceId = 'message-search-fixture';
    const readers = { messageStore, threadStore };
    const candidates = [first, again, retold, question, foreign];
    // Pre-ranked fixture coordinates exercise real Host admission and narrow live
    // reads. Candidate selection and ranking have their private SQLite tests.
    const service = createMessageSearchPluginProvider(
      {
        async attempt({ operation, input }, caller) {
          assert.equal(operation, 'search.messages');
          return withPluginCallContext(instanceId, caller, async () => {
            const results = [];
            for (const candidate of candidates) {
              if (
                (input.threadId && candidate.threadId !== input.threadId) ||
                candidate.id === caller.originTriggerMessageId
              )
                continue;
              const timeline = await readScopedPluginTimeline(
                candidate.threadId,
                {
                  kind: 'timeline',
                  selection: { kind: 'exact', messageIds: [candidate.id] },
                },
                { ...readers, instanceId, pluginInstanceId: instanceId, ownerUserId: 'owner' },
              );
              if (timeline.access !== 'allowed' || !timeline.messages[0]) continue;
              const live = timeline.messages[0];
              const at = live.content.indexOf(input.query);
              if (at < 0) continue;
              results.push({
                threadId: candidate.threadId,
                messageId: candidate.id,
                threadTitle: timeline.threadTitle,
                speaker: live.attribution.speaker,
                timestamp: live.timestamp,
                timelineOrderAt: live.timelineOrderAt,
                snippet: { text: live.content, start: 0, end: live.content.length, source: 'body' },
                highlights: [{ start: at, end: at + input.query.length }],
                match: 'lexical',
                matchEvidence: { kind: 'literal', terms: [input.query] },
                contentRevision: messageContentRevision(candidate),
                publiclyQuotable: live.publiclyQuotable,
              });
            }
            const sort = input.sort ?? 'relevance';
            const limit = input.limit ?? 10;
            return {
              status: 'returned',
              value: {
                searchId: 'readable-journey',
                query: input.query,
                results: results.slice(0, limit),
                meta: {
                  scope: input.threadId ? 'thread' : 'global',
                  ...(input.threadId && { threadId: input.threadId }),
                  sort,
                  requestedMode: input.mode,
                  effectiveMode: 'lexical',
                  degraded: input.mode !== 'lexical',
                  partial: false,
                  hasMore: results.length > limit,
                  candidateLimit: 2000,
                  semanticCandidatesLimited: false,
                  sourceCoverage: 'unknown',
                  freshness: 'unknown',
                  resultKind: 'sources',
                  ...(sort === 'time' && { timeWindow: { limit: 32, admitted: results.length, complete: true } }),
                  response: { budgetChars: 24000, serializedChars: 0, truncated: false, continuation: 'unavailable' },
                },
              },
            };
          });
        },
      },
      readers,
    );
    registerMessageSearchRoute(app, service);
    await app.register(async (scoped) => {
      registerCallbackAuthHook(scoped, registry, { agentKeyRegistry });
      await registerCallbackMemoryRoutes(scoped, { registry, messageSearchService: service });
    });
    await app.register(callbacksRoutes, {
      messageSearchService: service,
      registry,
      agentKeyRegistry,
      messageStore,
      threadStore,
      socketManager: { broadcastAgentMessage() {} },
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    assert.ok(![3001, 3002, 3011, 3012, 4111].includes(Number(new URL(address).port)));
    const auth = await registry.create(
      'owner',
      'codex61-sol',
      foreground.id,
      undefined,
      undefined,
      undefined,
      question.id,
      'strict',
    );
    delete process.env.CAT_CAFE_CREDENTIAL_FILE;
    delete process.env.CAT_CAFE_NATIVE_TURN_CREDENTIAL_FILE;
    process.env.CAT_CAFE_API_URL = address;
    process.env.CAT_CAFE_INVOCATION_ID = auth.invocationId;
    process.env.CAT_CAFE_CALLBACK_TOKEN = auth.callbackToken;
    process.env.CAT_CAFE_USER_ID = 'forged-environment-user';
    const ids = [first.id, again.id, retold.id];
    const query = 'findoldpiano';
    const catResult = await handleSearchEvidence({ query, resultUnit: 'message', mode: 'hybrid' });
    assert.equal(catResult.isError, undefined, catResult.content[0].text);
    const cat = JSON.parse(catResult.content[0].text);
    assert.deepEqual(
      cat.results.map((hit) => hit.messageId),
      ids,
    );
    assert.deepEqual(
      cat.results.map((hit) => hit.speaker),
      ['codex61-sol', 'codex61-sol', 'codex61-sol'],
    );
    assert.equal(cat.meta.scope, 'global');
    assert.equal(cat.meta.effectiveMode, 'lexical');
    assert.equal(cat.meta.freshness, 'unknown');
    assert.equal(cat.meta.resultKind, 'sources');
    assert.equal(cat.meta.qualification, undefined);
    assert.equal(cat.meta.sort, 'relevance');
    assert.equal(cat.meta.timeWindow, undefined);
    assert.deepEqual(cat.results[0].matchEvidence, { kind: 'literal', terms: [query] });
    const humanResponse = await fetch(`${address}/api/messages/search?q=${query}&resultUnit=message`, {
      headers: { 'x-cat-cafe-user': 'owner' },
    });
    assert.equal(humanResponse.status, 200);
    const human = await humanResponse.json();
    assert.equal(human.meta.sort, 'relevance');
    assert.deepEqual(human.results, cat.results, 'same readable candidates for the shared query contract');
    const explicitRelevance = JSON.parse(
      (await handleSearchEvidence({ query, resultUnit: 'message', messageSort: 'relevance' })).content[0].text,
    );
    assert.deepEqual(explicitRelevance.results, cat.results, 'omission keeps the existing relevance ranking');
    const explicitTime = JSON.parse(
      (await handleSearchEvidence({ query, resultUnit: 'message', messageSort: 'time' })).content[0].text,
    );
    assert.equal(explicitTime.meta.sort, 'time');
    assert.equal(explicitTime.meta.timeWindow.limit, 32);
    assert.deepEqual(
      explicitTime.results.map((hit) => hit.messageId),
      ids,
    );
    const boundedCatResult = await handleSearchEvidence({
      query,
      resultUnit: 'message',
      mode: 'lexical',
      messageSort: 'relevance',
      limit: 1,
    });
    assert.equal(boundedCatResult.isError, undefined, boundedCatResult.content[0].text);
    const boundedCat = JSON.parse(boundedCatResult.content[0].text);
    const boundedHumanResponse = await fetch(
      `${address}/api/messages/search?q=${query}&resultUnit=message&mode=lexical&messageSort=relevance&limit=1`,
      { headers: { 'x-cat-cafe-user': 'owner' } },
    );
    assert.equal(boundedHumanResponse.status, 200);
    const boundedHuman = await boundedHumanResponse.json();
    assert.equal(boundedCat.results.length, 1);
    assert.equal(boundedCat.meta.hasMore, true);
    assert.equal(boundedCat.meta.sort, 'relevance');
    assert.deepEqual(boundedHuman.results, boundedCat.results);
    assert.equal(boundedHuman.meta.hasMore, true);
    const current = JSON.parse(
      (
        await handleSearchEvidence({
          query,
          resultUnit: 'message',
          threadId: foreground.id,
          mode: 'lexical',
        })
      ).content[0].text,
    );
    assert.deepEqual(
      current.results.map((hit) => hit.messageId),
      [retold.id],
    );
    const originalRead = await handleGetThreadContext({
      threadId: first.threadId,
      messageId: first.id,
      before: 0,
      after: 0,
      responseMode: 'full',
    });
    assert.equal(originalRead.isError, undefined, originalRead.content[0].text);
    const envelope = JSON.parse(originalRead.content[0].text);
    const originalMessage = envelope.messages.find((message) => message.id === first.id);
    assert.equal(originalMessage?.content, content);
    assert.deepEqual(originalMessage?.from, { kind: 'agent', catId: 'codex61-sol' });
    const concierge = await buildConciergeSearchContext({
      userMessage: query,
      threadId: foreground.id,
      messageSearch: (input) =>
        service.search(input, {
          userId: 'owner',
          viewer: { type: 'user' },
          publicReply: true,
          source: { threadId: foreground.id, messageId: question.id },
        }),
    });
    assert.deepEqual(
      concierge.handles.map((handle) => handle.anchor.messageId),
      ids,
    );
    assert.deepEqual(concierge.messageSearch.results, cat.results);
    assert.equal(concierge.messageSearch.meta.sort, 'relevance');
    assert.match(concierge.contextString, /排序：按相关/);
    const marker = formatConciergeHandleBinding(concierge.handles[0].label, concierge.handles[0].anchor);
    const actions = extractConciergeActions(`[跳过去 ${marker}]`, concierge.handles);
    assert.equal(actions.length, 1, 'the real query projection reaches the existing navigation action consumer');
    assert.equal(actions[0].payload.threadId, first.threadId);
    assert.equal(actions[0].payload.messageId, first.id);
    const denied = await fetch(`${address}/api/callbacks/search-evidence?q=${query}&resultUnit=message`, {
      headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': 'wrong-token' },
    });
    assert.equal(denied.status, 401);
    console.log(
      JSON.stringify({
        source: 'controlled persisted Redis and canonical Host timeline + compiled HTTP/MCP/reader',
        query,
        globalHits: cat.results.length,
        currentHits: current.results.length,
        exactOriginalRead: true,
        sourceExcluded: !cat.results.some((hit) => hit.messageId === question.id),
        privateThreadExcluded: !cat.results.some((hit) => hit.threadId === privateThread.id),
        providerLatency: 'unknown; no generative judge or real embedding provider',
        liveUserHistory: false,
      }),
    );
    const chinese = JSON.parse(
      (
        await handleSearchEvidence({
          query: '琴键',
          resultUnit: 'message',
          mode: 'lexical',
        })
      ).content[0].text,
    );
    assert.deepEqual(
      chinese.results.map((hit) => hit.messageId),
      ids,
      'Chinese substring in natural original text',
    );
    const key = await agentKeyRegistry.issue('codex61-sol', 'owner');
    delete process.env.CAT_CAFE_INVOCATION_ID;
    delete process.env.CAT_CAFE_CALLBACK_TOKEN;
    delete process.env.CAT_CAFE_AGENT_KEY_BOUND_CAT_ID;
    delete process.env.CAT_CAFE_AGENT_KEY_FILES;
    delete process.env.CAT_CAFE_AGENT_KEY_FILE;
    process.env.CAT_CAFE_AGENT_KEY_SECRET = key.secret;
    const agentResult = await handleSearchEvidence({ query, resultUnit: 'message', mode: 'lexical' });
    assert.equal(agentResult.isError, undefined, agentResult.content[0].text);
    const agent = JSON.parse(agentResult.content[0].text);
    assert.deepEqual(
      agent.results.map((hit) => hit.messageId),
      ids,
      'verified persistent cat gets only its owner-readable canonical messages',
    );
    assert.equal(agent.meta.excludeSource, undefined, 'persistent agent has no authenticated invocation question');
    const agentOriginalRead = await handleGetThreadContext({
      threadId: first.threadId,
      messageId: first.id,
      before: 0,
      after: 0,
      responseMode: 'full',
    });
    assert.equal(agentOriginalRead.isError, undefined, agentOriginalRead.content[0].text);
    const agentOriginalMessage = JSON.parse(agentOriginalRead.content[0].text).messages.find(
      (message) => message.id === first.id,
    );
    assert.equal(agentOriginalMessage?.content, content);
    assert.deepEqual(agentOriginalMessage?.from, { kind: 'agent', catId: 'codex61-sol' });
    const crossOwner = await fetch(
      `${address}/api/callbacks/search-evidence?q=${query}&resultUnit=message&threadId=${privateThread.id}&userId=other-owner`,
      { headers: { 'x-agent-key-secret': key.secret } },
    );
    assert.equal(crossOwner.status, 403);
    await agentKeyRegistry.revoke(key.agentKeyId, 'isolated fixture cleanup');
    const revoked = await handleSearchEvidence({ query, resultUnit: 'message' });
    assert.equal(revoked.isError, true, 'revoked persistent key cannot query');
  } finally {
    await app.close();
    redis.disconnect();
    for (const key of Object.keys(process.env)) if (!(key in priorEnv)) delete process.env[key];
    Object.assign(process.env, priorEnv);
  }
}

test('isolated Redis timeline → Host plugin search → HTTP/MCP/Concierge navigation', runMessageSearchJourney);
