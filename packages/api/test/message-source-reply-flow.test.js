import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import Fastify from 'fastify';
import './helpers/setup-cat-registry.js';
import { registerCollabToolset } from '../../mcp-server/dist/server-toolsets.js';
import { handleGetMessage, handlePostMessage } from '../../mcp-server/dist/tools/callback-tools.js';
import { registerCallbackMemoryRoutes } from '../.tmp/integration-tests/routes/callback-memory-routes.mjs';
import { AgentKeyRegistry } from '../dist/domains/cats/services/agents/agent-key/AgentKeyRegistry.js';
import { InvocationQueue } from '../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { MemoryCloudReturnGrantStore } from '../dist/domains/cats/services/cloud-bridge/cloud-return-grant.js';
import { messageContentRevision } from '../dist/domains/cats/services/stores/message-content-projection.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { callbacksRoutes } from '../dist/routes/callbacks.js';
import { createSearchAnswerPublicationProvider } from '../dist/routes/memory/search-answer-publication-provider.js';
import { createSearchAnswerPluginReader } from '../dist/routes/message-search-answer-route.js';

const human = { userId: 'owner', viewer: { type: 'user' } };

async function harness(t, agentKey, cloud = false) {
  const messages = new MessageStore();
  const registry = new InvocationRegistry();
  const agentKeyRegistry = new AgentKeyRegistry();
  const cloudReturnGrantStore = new MemoryCloudReturnGrantStore();
  const threadStore = new ThreadStore(),
    thread = threadStore.create('owner', 'Original-source reply');
  const source = messages.append({
    userId: 'owner',
    threadId: thread.id,
    from: { kind: 'user', userId: 'owner' },
    content: 'Keep the original conditions; this is not final approval.',
    mentions: [],
    timestamp: Date.now(),
  });
  const question = cloud
    ? messages.append({
        userId: 'owner',
        threadId: thread.id,
        from: { kind: 'user', userId: 'owner' },
        content: 'What was decided?',
        mentions: [],
        timestamp: Date.now(),
      })
    : source;
  const catId = cloud ? 'gpt-pro' : 'opus';
  const auth = await registry.create('owner', catId, thread.id);
  const key = await agentKeyRegistry.issue(catId, 'owner', cloud ? { scope: 'cloud-conversation' } : undefined);
  const grantScope = { userId: 'owner', threadId: thread.id, sourceMessageId: question.id, targetCatId: catId };
  if (cloud)
    assert.equal(
      (await cloudReturnGrantStore.issue({ ...grantScope, dispatchInvocationId: 'original-dispatch' })).ok,
      true,
    );
  const readers = { messageStore: messages, threadStore };
  const publicationRef = 'message-search-answer:' + 'a'.repeat(64);
  const calls = [];
  let draft;
  let binding;
  const transport = {
    async attempt(command, actor) {
      await actor.assertCurrent();
      if (command.operation === 'search.answer.read') {
        const answer = messages.getById(command.input.messageId);
        const available =
          answer?.extra?.messageSearchAnswer?.blockId === command.input.blockId &&
          draft &&
          draft.result.results[0].contentRevision === messageContentRevision(messages.getById(source.id));
        return {
          status: 'returned',
          value: available
            ? {
                status: 'available',
                publicationRef,
                createdAt: source.timestamp,
                responseJson: JSON.stringify(draft.result),
                changedSources: 0,
                decisionUpdated: false,
                readRefs: [],
              }
            : { status: 'unavailable' },
        };
      }
      assert.equal(command.operation, 'search.answer.publication');
      const input = command.input;
      calls.push(input);
      assert.equal(actor.userId, 'owner');
      assert.equal(actor.threadId, thread.id);
      if (input.kind === 'prepare') {
        if (input.acceptedUseRef && !draft && !actor.acceptedSource)
          return { status: 'returned', value: { kind: 'failure', error: 'accepted_use_required' } };
        const [selection] = input.selections ?? [];
        assert.equal(selection?.messageId, source.id);
        assert.equal(selection.contentRevision, messageContentRevision(source));
        assert.equal(selection.quote, source.content);
        const result = {
          searchId: 'source-reply-fixture',
          query: input.input.query,
          results: [
            {
              threadId: thread.id,
              messageId: source.id,
              threadTitle: thread.title,
              speaker: 'user',
              timelineOrderAt: source.timestamp,
              timestamp: source.timestamp,
              snippet: { text: selection.quote, start: 0, end: selection.quote.length, source: 'body' },
              highlights: [],
              match: 'selected',
              contentRevision: selection.contentRevision,
              publiclyQuotable: true,
            },
          ],
          meta: {
            scope: 'global',
            sort: 'selected',
            requestedMode: 'selected',
            effectiveMode: 'selected',
            degraded: false,
            partial: false,
            hasMore: false,
            candidateLimit: 20,
            semanticCandidatesLimited: false,
            sourceCoverage: 'unknown',
            freshness: 'unknown',
            resultKind: 'selected-answer',
            response: { budgetChars: 24000, serializedChars: 0, truncated: false, continuation: 'unavailable' },
          },
        };
        const responseJson = JSON.stringify(result);
        draft = { result, responseJson };
        binding = {
          v: 1,
          blockId: 'source-card',
          publicationRef,
          responseDigest: createHash('sha256').update(responseJson).digest('hex'),
        };
        return {
          status: 'returned',
          value: {
            kind: 'draft',
            status: 'prepared',
            publicationRef,
            searchId: result.searchId,
            responseJson,
            changedSources: 0,
            decisionUpdated: false,
            readRefs: [],
          },
        };
      }
      assert.equal(input.request.publicationRef, publicationRef);
      if (input.kind === 'prepare_post') return { status: 'returned', value: { kind: 'post_plan', binding } };
      assert.equal(input.kind, 'publish_post');
      actor.assertWriteCurrent();
      const attached = await messages.attachMessageSearchAnswer(input.messageId, {
        ownerUserId: actor.userId,
        threadId: actor.threadId,
        catId: actor.catId,
        binding,
      });
      return { status: 'returned', value: { kind: 'attachment', attached: Boolean(attached) } };
    },
  };
  const service = createSearchAnswerPublicationProvider(transport, readers);
  const reader = createSearchAnswerPluginReader(transport);
  const app = Fastify();
  await app.register(callbacksRoutes, {
    registry,
    agentKeyRegistry,
    cloudReturnGrantStore,
    threadStore,
    messageStore: messages,
    // The plugin prepares the answer. Host publication consumes the same plan and grant.
    registerContributions: (scope) =>
      registerCallbackMemoryRoutes(scope, {
        registry,
        threadStore,
        cloudReturnGrantStore,
        messageSearchAnswerService: service,
      }),
    messageSearchAnswerService: service,
    router: {},
    invocationRecordStore: {},
    invocationQueue: new InvocationQueue(),
    queueProcessor: {
      async requestDrain() {},
      async tryAutoAppendExactEntry() {
        return { outcome: 'rejected' };
      },
      registerCallerDispatchInitialTargets() {},
    },
    socketManager: { broadcastAgentMessage() {}, emitToUser() {} },
  });
  const savedEnv = { ...process.env },
    savedFetch = globalThis.fetch,
    paths = [];
  for (const name of [
    'CAT_CAFE_CREDENTIAL_FILE',
    'CAT_CAFE_NATIVE_TURN_CREDENTIAL_FILE',
    'CAT_CAFE_AGENT_KEY_FILES',
    'CAT_CAFE_AGENT_KEY_FILE',
    'CAT_CAFE_AGENT_KEY_BOUND_CAT_ID',
    'CAT_CAFE_INVOCATION_ID',
    'CAT_CAFE_CALLBACK_TOKEN',
    'CAT_CAFE_AGENT_KEY_SECRET',
    'CAT_CAFE_DESKTOP_MODE',
    'CAT_CAFE_READONLY',
    'CAT_CAFE_READONLY_AGENT_KEY_UNION',
    'CAT_CAFE_WATCHER_TOOL_NAMES',
    'CAT_CAFE_MCP_PROFILE',
  ])
    delete process.env[name];
  process.env.CAT_CAFE_API_URL = 'http://127.0.0.1:49153';
  if (agentKey) process.env.CAT_CAFE_AGENT_KEY_SECRET = key.secret;
  else {
    process.env.CAT_CAFE_INVOCATION_ID = auth.invocationId;
    process.env.CAT_CAFE_CALLBACK_TOKEN = auth.callbackToken;
  }
  // Exercise the production MCP adapters and authenticated Fastify handlers without network or Redis.
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.origin, 'http://127.0.0.1:49153');
    paths.push(parsed.pathname);
    const result = await app.inject({
      method: init.method ?? 'GET',
      url: parsed.pathname + parsed.search,
      headers: init.headers,
      ...(init.body ? { payload: init.body } : {}),
    });
    return new Response(result.body, { status: result.statusCode, headers: result.headers });
  };
  t.after(async () => {
    globalThis.fetch = savedFetch;
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv);
    await app.close();
  });
  return { messages, app, reader, calls, source, question, thread, paths, auth, cloudReturnGrantStore, grantScope };
}

function resultBody(result) {
  assert.notEqual(result.isError, true, result.content[0]?.text);
  return JSON.parse(result.content.find((item) => item.type === 'text').text);
}

for (const mode of ['explicit-post', 'agent-key-post']) {
  test(`${mode}: full original -> chosen quotation -> common reply -> real Host card, with correction invalidation`, async (t) => {
    const h = await harness(t, mode === 'agent-key-post');
    const original = resultBody(await handleGetMessage({ messageId: h.source.id, mode: 'full' })).message;
    assert.match(original.contentRevision, /^[a-f0-9]{64}$/);
    assert.deepEqual(h.calls, [], 'reading an original does not prepare a card');
    const selections = [
      {
        threadId: original.threadId,
        messageId: original.id,
        contentRevision: original.contentRevision,
        quote: original.content,
        reason: 'The original explicitly withholds final approval.',
        part: original.sourceParts[0].part,
      },
    ];
    const send = () =>
      handlePostMessage({
        content: 'The conditions remain.',
        clientMessageId: 'reply-purpose',
        searchAnswer: { query: 'What was decided?', selections },
        ...(mode === 'agent-key-post' ? { threadId: h.thread.id } : {}),
      });
    const messageId = resultBody(await send()).messageId;
    assert.equal(resultBody(await send()).messageId, messageId, 'retry recovers the same actual reply');
    const stored = h.messages.getById(messageId),
      binding = stored.extra.messageSearchAnswer;
    assert.ok(binding);
    assert.equal(
      stored.content,
      'The conditions remain.',
      'the card must bind to the actual answer, never its query label',
    );
    assert.equal(stored.extra.rich.blocks.filter((block) => block.meta?.domain === 'message-search-answer').length, 1);
    const card = await h.reader.read(messageId, binding.blockId, human);
    assert.equal(card.status, 'available');
    assert.equal(card.response.results[0].snippet.text, original.content);
    assert.equal(card.response.results[0].messageId, h.source.id);
    h.messages.getById(h.source.id).content = 'Corrected original.';
    assert.notEqual((await h.reader.read(messageId, binding.blockId, human)).status, 'available');
  });
}

test('full thread-context supplies the same original revision; previews and oversized anchors do not claim a full read', async (t) => {
  const h = await harness(t, false);
  const read = async (mode) => {
    const result = await h.app.inject({
      url: `/api/callbacks/thread-context?responseMode=${mode}`,
      headers: { 'x-invocation-id': h.auth.invocationId, 'x-callback-token': h.auth.callbackToken },
    });
    assert.equal(result.statusCode, 200, result.body);
    return result.json().messages.find((row) => row.id === h.source.id);
  };
  const original = resultBody(await handleGetMessage({ messageId: h.source.id, mode: 'full' })).message;
  const full = await read('full');
  assert.equal(full.contentRevision, original.contentRevision);
  assert.deepEqual(full.sourceParts, original.sourceParts);
  assert.equal((await read('anchor')).contentRevision, undefined);
  h.messages.getById(h.source.id).content = 'x'.repeat(100000);
  const oversized = await read('full');
  assert.equal(oversized.oversized, true);
  assert.equal(oversized.contentRevision, undefined);
});

for (const profile of ['full', 'cloud-pro-phase0']) {
  test(`registered ${profile} agent-key reply keeps the actual answer, card and single return grant together`, async (t) => {
    const h = await harness(t, true, true);
    if (profile === 'cloud-pro-phase0') {
      process.env.CAT_CAFE_DESKTOP_MODE = profile;
      process.env.CAT_CAFE_READONLY = 'true';
    }
    const server = new McpServer({ name: 'source-reply-contract', version: '1' });
    registerCollabToolset(server);
    const client = new Client({ name: 'source-reply-consumer', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    t.after(async () => {
      await client.close();
      await server.close();
    });
    const { tools } = await client.listTools();
    assert.equal(
      tools.some((tool) => tool.name === 'cat_cafe_create_rich_block'),
      profile === 'full',
    );
    const original = resultBody(
      await client.callTool({ name: 'cat_cafe_get_message', arguments: { messageId: h.source.id, mode: 'full' } }),
    ).message;
    const searchAnswer = {
      query: 'What was decided?',
      selections: [
        {
          threadId: original.threadId,
          messageId: original.id,
          contentRevision: original.contentRevision,
          quote: original.content,
          reason: 'The source preserves the conditions.',
        },
      ],
    };
    const replies = () => h.messages.getByThread(h.thread.id).filter((message) => message.from?.kind === 'agent');
    if (profile === 'full') {
      const rejected = await client.callTool({
        name: 'cat_cafe_create_rich_block',
        arguments: {
          threadId: h.thread.id,
          block: JSON.stringify({
            kind: 'sources',
            v: 1,
            id: 'reply-purpose',
            ...searchAnswer,
            replyTo: h.question.id,
          }),
        },
      });
      assert.equal(
        replies().length,
        0,
        `source-card input alone must not send a query as the answer: ${JSON.stringify(replies().map((message) => message.content))}`,
      );
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /post_message/);
    }
    const request = {
      threadId: h.thread.id,
      replyTo: h.question.id,
      clientMessageId: 'actual-answer',
      content: 'Only merge after review.',
      searchAnswer,
    };
    const noGrant = await client.callTool({
      name: 'cat_cafe_post_message',
      arguments: { ...request, replyTo: 'not-granted' },
    });
    assert.equal(noGrant.isError, true);
    assert.equal(replies().length, 0);
    assert.deepEqual(h.calls, []);
    const stillPending = await h.cloudReturnGrantStore.claim(h.grantScope);
    assert.equal(stillPending.ok, true, 'neither a rejected rich call nor an incorrect return may consume the grant');
    assert.equal(await h.cloudReturnGrantStore.release(stillPending), true);
    const posted = resultBody(await client.callTool({ name: 'cat_cafe_post_message', arguments: request }));
    const retried = resultBody(await client.callTool({ name: 'cat_cafe_post_message', arguments: request }));
    assert.equal(retried.messageId, posted.messageId);
    assert.equal(replies().length, 1);
    const answer = replies()[0];
    assert.equal(answer.content, request.content);
    assert.equal(answer.id, posted.messageId);
    const binding = answer.extra.messageSearchAnswer;
    assert.ok(binding);
    assert.equal((await h.reader.read(answer.id, binding.blockId, human)).status, 'available');
    assert.deepEqual(await h.cloudReturnGrantStore.claim(h.grantScope), { ok: false, reason: 'consumed' });
  });
}
