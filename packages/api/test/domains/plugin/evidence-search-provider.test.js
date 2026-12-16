import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { evidenceRoutes } from '../../../.tmp/integration-tests/routes/evidence.mjs';
import { registerMemorySearchRoutes } from '../../../.tmp/integration-tests/routes/memory-search.mjs';

const owner = 'evidence-owner';
const headers = { 'x-cat-cafe-user': owner };
const unavailable = () => ({ status: 'failed', error: new Error('memory_unavailable'), effect: 'none' });
const never = () => assert.fail('Called the legacy memory store while the Plugin was selected');
const privateLegacy = new Proxy({}, { get: never });

test('canonical evidence routes use the owning Plugin for document and Coverage reads', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let stopped = false;
  const calls = [];
  const match = {
    entityId: 'e1',
    type: 'concept',
    canonicalName: 'Evidence',
    matchedAlias: 'Alias',
    surface: 'Evidence',
    source: 'doc',
    docAnchor: 'note',
    provenance: [],
    why: 'indexed alias',
  };
  const meta = {
    flags: {
      authorityBoost: 'off',
      alwaysOnInjection: 'on',
      retrievalRerank: 'off',
      compression: 'off',
      promotionGate: 'off',
      contradictionDetection: 'off',
      reviewQueue: 'off',
    },
    variantId: 'plugin-variant',
    boostSource: ['legacy'],
    injectionSources: ['constitutional'],
  };
  const provider = {
    async attempt(input, actor, signal) {
      calls.push({ input, actor });
      assert.equal(actor.userId, owner);
      assert.equal(actor.ownerAuthProvenance, 'strict');
      assert.equal(actor.signal, signal);
      if (stopped) return unavailable();
      if (input.operation === 'search.evidence_coverage') {
        const { options } = input.input;
        return {
          status: 'returned',
          value: {
            query: input.input.query,
            totalHits: 0,
            matrix: [],
            gaps: [],
            bySource: {
              docs: { count: 0, cap: options.limit },
              threads: { count: 0, cap: 0 },
              conventionGraph: { count: 0, cap: 0 },
            },
            contract: {
              requested: options,
              executed: { scopes: ['docs'], mode: options.mode, limit: options.limit },
              latency: { budgetMs: 15000, elapsedMs: 1, timedOut: false, eventLoopLagMaxMs: 0, abortPropagated: false },
              response: {
                budgetChars: 24000,
                serializedChars: 0,
                truncated: false,
                omittedItems: 0,
                oversizeItems: 0,
                hasMore: false,
              },
            },
          },
        };
      }
      return {
        status: 'returned',
        value: {
          query: input.input.query,
          resolverVersion: 'private-index',
          sources: ['project'],
          meta: { degraded: false },
          results: [
            {
              anchor: 'note',
              kind: 'feature',
              status: 'active',
              title: 'Evidence',
              summary: 'Indexed alias',
              updatedAt: '2026-12-09',
              entityMatches: [match],
              matchReason: 'entity:e1',
            },
          ],
          governance: meta,
        },
      };
    },
  };
  await app.register(evidenceRoutes, {
    evidenceSearchProvider: provider,
    publishedOwnerUserId: owner,
    evidenceStore: privateLegacy,
    catalog: privateLegacy,
    knowledgeResolver: privateLegacy,
  });

  const top = await app.inject({
    url: '/api/plugins/official.memory/evidence/search?q=Alias&activeFeatureIds=F53&include_expansion=0',
    headers,
  });
  assert.equal(top.statusCode, 200);
  assert.equal(top.json().variantId, 'plugin-variant');
  assert.deepEqual(top.json().injectionSources, ['constitutional']);
  assert.deepEqual(top.json().results[0].entityMatches, [match]);
  assert.deepEqual(calls[0].input.input.options.salience, {
    activeFeatureIds: ['F53'],
    truthSourceRef: null,
    recentArtifactRefs: [],
  });
  const coverage = await app.inject({
    url: '/api/plugins/official.memory/evidence/search?q=Alias&intent=coverage&scope=docs&coverage_offset=4&limit=2',
    headers,
  });
  assert.equal(coverage.statusCode, 200);
  assert.equal(coverage.json().contract.requested.offset, 4);
  assert.equal(calls[1].input.operation, 'search.evidence_coverage');
  const exact = await app.inject({
    url: '/api/plugins/official.memory/evidence/search?q=Alias&threadId=other',
    headers,
  });
  assert.deepEqual(exact.json().results, []);
  assert.equal(exact.json().filterExecution.outcome, 'authoritative_empty');

  stopped = true;
  const disabled = await app.inject({ url: '/api/plugins/official.memory/evidence/search?q=Alias', headers });
  assert.equal(disabled.statusCode, 200);
  assert.equal(disabled.json().degradeReason, 'memory_unavailable');
  const unavailableCoverage = await app.inject({
    url: '/api/plugins/official.memory/evidence/search?q=Alias&intent=coverage',
    headers,
  });
  assert.equal(unavailableCoverage.statusCode, 503);
  assert.equal(unavailableCoverage.json().error, 'memory_unavailable');
});

test('legacy memory search group and document preview preserve URL and unavailable surfaces', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let enabled = true;
  const calls = [];
  app.addHook('preHandler', async (request) => {
    request.sessionUserId = owner;
  });
  registerMemorySearchRoutes(app, {
    ownerUserId: owner,
    catalog: privateLegacy,
    stores: privateLegacy,
    pageDocumentsProvider: {
      async attempt(input, actor) {
        calls.push(input);
        assert.equal(actor.userId, owner);
        assert.equal(actor.ownerAuthProvenance, 'strict');
        if (!enabled) return unavailable();
        return {
          status: 'returned',
          value: {
            type: 'documents',
            status: 'ready',
            hasMore: false,
            degraded: false,
            results: [
              {
                id: 'project:note',
                title: 'Document',
                snippet: 'Preserved',
                displayType: 'feature',
                authority: null,
                updatedAt: null,
                destination: null,
                graph: null,
              },
            ],
          },
        };
      },
    },
    async readLibrary(input) {
      assert.equal(input.operation, 'library.search_document');
      return { title: 'Document', content: 'Preserved', truncated: false };
    },
  });
  const grouped = await app.inject({
    url: '/api/plugins/official.memory/search?q=Alias&type=documents&depth=raw',
    headers,
  });
  assert.equal(grouped.statusCode, 200);
  assert.equal(grouped.json().groups[0].results[0].snippet, 'Preserved');
  assert.deepEqual(calls, [
    { operation: 'library.page_search_documents', input: { q: 'Alias', depth: 'raw', limit: 10 } },
  ]);
  const preview = await app.inject({
    url: '/api/plugins/official.memory/search/document?collection=project&anchor=note',
    headers,
  });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.json().content, 'Preserved');
  enabled = false;
  const disabled = await app.inject({ url: '/api/plugins/official.memory/search?q=Alias&type=documents', headers });
  assert.equal(disabled.statusCode, 200);
  assert.equal(disabled.json().groups[0].status, 'unavailable');
});

test('passage warmup uses the owner-scoped Plugin schedule and stays mounted during stop', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  let stopped = false;
  await app.register(evidenceRoutes, {
    publishedOwnerUserId: owner,
    evidenceSearchProvider: {
      async attempt(input, actor) {
        assert.deepEqual(input, { operation: 'index.project.documents', input: { kind: 'warmup' } });
        assert.equal(actor.userId, owner);
        assert.equal(actor.ownerAuthProvenance, 'strict');
        await actor.assertCurrent();
        return stopped
          ? { status: 'failed', effect: 'not_started', error: new Error('memory_unavailable') }
          : { status: 'returned', value: null };
      },
    },
  });
  const request = { method: 'POST', url: '/api/plugins/official.memory/evidence/warmup' };
  assert.equal((await app.inject({ ...request, headers: { 'x-cat-cafe-user': 'other' } })).statusCode, 403);
  assert.deepEqual((await app.inject({ ...request, headers })).json(), { ok: true });
  stopped = true;
  assert.equal((await app.inject({ ...request, headers })).statusCode, 503);
});
