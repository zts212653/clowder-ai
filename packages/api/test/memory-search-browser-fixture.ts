/** Browser samples from mounted Host routes with deterministic Plugin response fixtures. */
import assert from 'node:assert/strict';
import type { PageDocumentRow } from '@clowder-ai/plugin-memory-contract/library';
import Fastify from 'fastify';
import { MessageStore } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../src/domains/cats/services/stores/ports/ThreadStore.js';
import { createTasteBrowseProvider } from '../src/domains/plugin/host-surface/memory/taste-browse-provider.js';
import { libraryRoutes } from '../../../../integrations/test/api/routes/library.mjs';
import { libraryReadProvider } from '../../../../integrations/test/api/routes/memory/library-read-provider.mjs';
import type { MessageSearchReader } from '../src/routes/memory/message-search-provider.js';
import { tastePluginBrowserRoutes } from '../../../../integrations/test/api/routes/memory/taste-browser-plugin-routes.mjs';
import { memoryPageReadRoutes } from '../../../../integrations/test/api/routes/memory-page-read.mjs';
import { registerMessageNavigationSourceRoute } from '../src/routes/message-navigation-source-route.js';

const owner = 'owner';
const collection = 'project:search';
const anchor = 'search-design';
const content = '# 搜索设计规范\n\n搜索设计先摆出真实结果；读不到与空分开。';
const memoryId = 'taste-fedcba9876543210fedcba98';
const revision = 'sha256:' + 'a'.repeat(64);
const documentRow: PageDocumentRow = {
  id: collection + ':' + anchor,
  title: '搜索设计规范',
  snippet: '搜索设计：先显示真实结果，再核对类型与来源。',
  displayType: '设计规范',
  authority: 'validated',
  updatedAt: '2026-09-25',
  destination: { kind: 'document', collection, anchor },
  graph: { collection, anchor },
};
const tasteEntry = {
  id: memoryId,
  revision,
  type: 'taste',
  status: 'active',
  visibility: 'public',
  title: '先看真实界面，再讨论布局',
  when: '2026-09-25',
  quotes: ['搜索设计先看真实界面'],
  scene: '搜索设计讨论',
  takeaway: '先看真实界面，再讨论布局',
  tags: ['搜索设计'],
  dimension: null,
  catId: null,
  whenRemembered: '2026-09-25',
  takeawayCandidate: null,
  pendingCorrectionCount: 0,
  approval: { status: 'not_recorded' },
  recall: null,
};
const matches = (query: string) => query === '搜索设计';
const app = Fastify();
try {
  const threadStore = new ThreadStore();
  const messageStore = new MessageStore();
  const own = threadStore.create(owner, '搜索设计的讨论');
  const foreign = threadStore.create('foreign', '其他主人的私有标题');
  const message = messageStore.append({
    userId: owner,
    threadId: own.id,
    from: { kind: 'user', userId: owner },
    mentions: [],
    content: '搜索设计要显示原话和出处。',
    timestamp: Date.parse('2026-09-25T12:00:00Z'),
  });
  messageStore.append({
    userId: 'foreign',
    threadId: foreign.id,
    from: { kind: 'user', userId: 'foreign' },
    mentions: [],
    content: '搜索设计不能泄露这段私有原话。',
    timestamp: Date.parse('2026-09-25T13:00:00Z'),
  });
  const contentRevision = 'b'.repeat(64);
  const messageSearchService: MessageSearchReader = {
    async search(input, caller) {
      assert.equal(caller.userId, owner);
      const source = messageStore.getByThread(own.id, 1, caller.userId)[0];
      return {
        searchId: 'fixture-search',
        query: input.query,
        results:
          !source || !matches(input.query)
            ? []
            : [
                {
                  threadId: own.id,
                  messageId: source.id,
                  threadTitle: own.title,
                  speaker: owner,
                  timestamp: source.timestamp,
                  timelineOrderAt: source.timestamp,
                  snippet: { text: source.content, start: 0, end: source.content.length, source: 'body' },
                  highlights: [],
                  match: 'lexical',
                  contentRevision,
                  publiclyQuotable: false,
                },
              ],
        meta: {
          scope: 'global',
          sort: 'relevance',
          requestedMode: 'hybrid',
          effectiveMode: 'lexical',
          degraded: false,
          partial: false,
          hasMore: false,
          candidateLimit: 20,
          semanticCandidatesLimited: false,
          sourceCoverage: 'unknown',
          freshness: 'unknown',
          response: { budgetChars: 1_000, serializedChars: 400, truncated: false, continuation: 'unavailable' },
        },
      };
    },
  };
  const provider: Parameters<typeof libraryReadProvider>[0] = {
    async attempt(command, caller) {
      assert.equal(caller.userId, owner);
      await caller.assertCurrent();
      const response = (value: unknown) => ({ status: 'returned' as const, value });
      switch (command.operation) {
        case 'taste.search':
          return response({
            type: 'memory',
            status: 'ready',
            hasMore: false,
            results: matches(command.input.query)
              ? [
                  {
                    id: memoryId,
                    title: tasteEntry.title,
                    snippet: tasteEntry.quotes[0],
                    displayType: '品味',
                    authority: null,
                    updatedAt: tasteEntry.when,
                    destination: { kind: 'taste', id: memoryId, revision },
                    graph: null,
                  },
                ]
              : [],
          });
        case 'taste.view.list':
          return response({
            readStatus: 'ready',
            publicationStatus: 'published',
            entries: [tasteEntry],
            coverage: null,
            dimensionHints: null,
          });
        case 'taste.view.detail':
          return response({ ...tasteEntry, correctionProposals: [] });
        case 'taste.view.source':
          return response({ status: 'not_recorded', title: null, canOpen: false });
        case 'library.page_search_documents':
          return response({
            type: 'documents',
            status: 'ready',
            hasMore: false,
            degraded: false,
            results: matches(command.input.q)
              ? [{ ...documentRow, ...(command.input.depth === 'raw' && { snippet: content }) }]
              : [],
          });
        case 'library.search_document':
          return response(
            command.input.anchor === anchor && command.input.collection === collection
              ? { title: documentRow.title, content, truncated: false }
              : { status: 404, error: 'Unavailable' },
          );
        case 'library.graph':
          return response({
            center: anchor,
            depth: 1,
            nodes: [
              {
                anchor,
                collectionId: collection,
                sensitivity: 'public',
                kind: 'architecture',
                title: documentRow.title,
                redacted: false,
              },
              {
                anchor: 'read-states',
                collectionId: collection,
                sensitivity: 'public',
                kind: 'decision',
                title: '可读取状态的约定',
                redacted: false,
              },
            ],
            edges: [
              {
                from: anchor,
                to: 'read-states',
                relation: 'related',
                crossCollection: false,
                edgeSensitivity: 'public',
                provenance: 'fixture',
                redacted: false,
              },
            ],
          });
        default:
          assert.fail('Unexpected operation: ' + command.operation);
      }
    },
  };
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = request.headers['x-test-session'] as string | undefined;
  });
  const readLibrary = libraryReadProvider(provider, owner);
  await app.register(memoryPageReadRoutes, {
    ownerUserId: owner,
    searchSources: {
      pageDocumentsProvider: provider,
      readLibrary,
      tasteBrowse: createTasteBrowseProvider(provider),
      messageSearchService,
    },
  });
  await app.register(libraryRoutes, { readLibrary });
  await app.register(tastePluginBrowserRoutes, { ownerUserId: owner, provider });
  registerMessageNavigationSourceRoute(app, {
    async resolveNavigationReference(ref, caller) {
      if (caller.userId !== owner || ref.threadId !== own.id || ref.messageId !== message.id) return null;
      const target = { threadId: own.id, messageId: message.id, contentRevision };
      return {
        status: 'available',
        target,
        updated: ref.contentRevision !== contentRevision,
        message: {
          ...target,
          content: message.content,
          timestamp: message.timestamp,
          speaker: owner,
          truncated: false,
        },
        following: [],
      };
    },
  });
  await app.ready();
  const samples: Record<string, { status: number; body: unknown }> = {};
  async function sample(url: string) {
    const response = await app.inject({ url, headers: { 'x-test-session': 'owner' } });
    assert.equal(response.statusCode, 200, `Production search fixture read failed: ${url}: ${response.body}`);
    const key = new URL(url, 'http://fixture');
    key.searchParams.sort();
    samples[key.pathname + key.search] = { status: response.statusCode, body: response.json() };
    return response;
  }
  for (const q of ['搜索设计', 'never-seen-token', 'old']) {
    for (const type of ['all', 'memory', 'documents', 'conversations']) {
      for (const depth of ['summary', 'raw'])
        await sample(`/api/plugins/official.memory/search?${new URLSearchParams({ q, type, depth })}`);
    }
  }
  await sample('/api/plugins/official.memory/search/document?collection=project:search&anchor=search-design');
  await sample('/api/plugins/official.memory/library/graph?anchor=search-design&depth=1&collection=project:search');
  const tasteResponse = await sample('/api/plugins/official.memory/taste');
  const taste = tasteResponse.json().entries[0];
  if (!taste) throw new Error('Real taste browser source missing');
  await sample(`/api/plugins/official.memory/taste/${taste.id}?revision=${encodeURIComponent(taste.revision)}`);
  await sample(`/api/plugins/official.memory/taste/${taste.id}/source?revision=${encodeURIComponent(taste.revision)}`);
  const messageResponse =
    samples[
      new URL(
        `/api/plugins/official.memory/search?${new URLSearchParams({ q: '搜索设计', type: 'conversations', depth: 'summary' })}`,
        'http://fixture',
      ).pathname +
        '?' +
        new URLSearchParams({ depth: 'summary', q: '搜索设计', type: 'conversations' })
    ];
  const body = messageResponse?.body as {
    groups: Array<{
      results: Array<{ destination: { threadId: string; messageId: string; contentRevision: string } }>;
    }>;
  };
  const target = body.groups[0]?.results[0]?.destination;
  if (!target) throw new Error('Real canonical message search did not return its owner source');
  await sample(
    `/api/evidence/navigation-source?${new URLSearchParams({ threadId: target.threadId, messageId: target.messageId, contentRevision: target.contentRevision })}`,
  );
  const ownMessages = { messages: messageStore.getByThread(own.id, 100), hasMore: false };
  samples[`/api/threads/${own.id}`] = { status: 200, body: own };
  samples[`/api/threads/${own.id}/messages?limit=50`] = { status: 200, body: ownMessages };
  process.stdout.write(`F321_SEARCH_JSON=${JSON.stringify({ samples, ownThreadId: own.id, messageId: message.id })}\n`);
} finally {
  await app.close();
}
