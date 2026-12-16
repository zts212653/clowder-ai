/**
 * Evidence Search Route Tests
 * Covers: normal return, degraded fallback, limit validation.
 * F102 Phase D1: SQLite-only — no Hindsight paths.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Fastify from 'fastify';
import { evidenceRoutes } from '../.tmp/integration-tests/routes/evidence.mjs';
import { blockedExpansionHealth } from '../.tmp/integration-tests/routes/evidence-helpers.mjs';

describe('GET /api/plugins/official.memory/evidence/search', () => {
  let app;

  async function setup(searchFixture = {}, routeOptions = {}) {
    app = Fastify();
    await app.register(evidenceRoutes, {
      evidenceSearchProvider: {
        async attempt(command, caller, signal) {
          assert.equal(caller.signal, signal);
          const { query, options } = command.input;
          if (command.operation === 'search.evidence_coverage') {
            const { threads = [], docs = [], degraded } = await searchFixture.coverage(options, signal);
            const scopes = options.scope === 'all' ? ['docs', 'threads'] : [options.scope];
            return {
              status: 'returned',
              value: {
                query,
                totalHits: docs.length + threads.length,
                matrix: [],
                gaps: [],
                bySource: {
                  docs: { count: docs.length, cap: options.limit },
                  threads: { count: threads.length, cap: options.limit },
                  conventionGraph: { count: 0, cap: 0 },
                },
                ...(degraded && { degraded }),
                contract: {
                  requested: options,
                  executed: { scopes, mode: options.mode, limit: options.limit },
                  latency: {
                    budgetMs: 15_000,
                    elapsedMs: 1,
                    timedOut: false,
                    eventLoopLagMaxMs: 0,
                    abortPropagated: false,
                  },
                  response: {
                    budgetChars: 24_000,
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
          assert.equal(command.operation, 'search.evidence');
          const {
            items = [],
            meta = { degraded: false },
            expansionMeta,
          } = searchFixture.searchWithMeta
            ? await searchFixture.searchWithMeta(query, options)
            : {
                items: (await searchFixture.search?.(query, options)) ?? [],
                expansionMeta: searchFixture.expansionMeta,
              };
          return {
            status: 'returned',
            value: {
              query,
              resolverVersion: 'fixture-plugin',
              sources: ['project'],
              meta,
              results: items.slice(0, options.limit),
              expansionMeta,
            },
          };
        },
      },
      ...routeOptions,
    });
    await app.ready();
  }

  it('marks only document coverage degraded while the project index writer is unavailable', async () => {
    const thread = { anchor: 'thread-needle', kind: 'thread', status: 'active', title: 'Needle thread' };
    await setup({
      coverage: async ({ scope }) => ({
        threads: scope === 'docs' ? [] : [thread],
        ...(scope !== 'threads' && { degraded: [{ source: 'docs', reason: 'project_index_unavailable' }] }),
      }),
    });
    try {
      const query = '/api/plugins/official.memory/evidence/search?q=needle&intent=coverage';
      const docs = await app.inject(`${query}&scope=docs`);
      assert.equal(docs.statusCode, 200);
      assert.deepEqual(docs.json().degraded, [{ source: 'docs', reason: 'project_index_unavailable' }]);

      const all = await app.inject(`${query}&scope=all`);
      assert.equal(all.statusCode, 200);
      assert.equal(all.json().bySource.threads.count, 1);
      assert.ok(
        all.json().degraded.some(({ source, reason }) => source === 'docs' && reason === 'project_index_unavailable'),
      );

      const threads = await app.inject(`${query}&scope=threads`);
      assert.equal(threads.statusCode, 200);
      assert.equal(threads.json().bySource.threads.count, 1);
      assert.equal(threads.json().degraded, undefined);
    } finally {
      await app.close();
    }
  });

  it('fails closed when a resolver returns evidence outside the exact thread filter', async () => {
    let resolverOptions;
    await setup({
      search: async (_query, options) => {
        resolverOptions = options;
        return [
          {
            anchor: 'thread-thread_other',
            kind: 'thread',
            status: 'active',
            title: 'Unrelated historical thread',
            updatedAt: '2026-07-15T00:00:00Z',
          },
        ];
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=needle&scope=threads&threadId=thread_target&include_expansion=false',
    });

    assert.equal(res.statusCode, 200);
    assert.equal(resolverOptions.threadId, 'thread_target', 'route must propagate the structured filter');
    const body = res.json();
    assert.deepEqual(body.results, [], 'response boundary must reject evidence from every other thread');
    assert.deepEqual(body.filterExecution, {
      requestedThreadId: 'thread_target',
      executedThreadId: 'thread_target',
      outcome: 'authoritative_empty',
    });
  });

  it('does not emit unscoped expansion hints for an exact thread search', async () => {
    const target = {
      anchor: 'thread-thread_target',
      kind: 'thread',
      status: 'active',
      title: 'Target thread',
      summary: 'Needle lives in the requested thread.',
      keywords: ['global-noise'],
      updatedAt: '2026-07-15T00:00:00Z',
    };
    await setup({ search: async () => [target] });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=needle&scope=threads&threadId=thread_target',
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(
      body.results.map((item) => item.anchor),
      ['thread-thread_target'],
    );
    assert.equal(body.expansionHints, undefined, 'exact thread responses must not contain global related directions');
    assert.equal(body.filterExecution.outcome, 'matched');
    assert.equal(body.expansionMeta?.eligible, false);
    assert.equal(body.expansionMeta?.gateReason, 'exact_thread_filter');
    assert.equal(body.expansionMeta?.attempted, false);
  });

  it('records an explicit no-results gate in the expansion health funnel', async () => {
    await setup({ expansionMeta: blockedExpansionHealth('no_results') });

    const res = await app.inject({ method: 'GET', url: '/api/plugins/official.memory/evidence/search?q=missing' });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(body.results, []);
    assert.equal(body.expansionMeta?.eligible, false);
    assert.equal(body.expansionMeta?.gateReason, 'no_results');
    assert.equal(body.expansionMeta?.attempted, false);
    assert.equal(body.expansionMeta?.sourceRevision, 'f332-discovery-v1');
  });

  it('records expansion failures instead of swallowing the health-funnel dropout', async () => {
    await setup({
      search: async () => [
        {
          anchor: 'F256',
          kind: 'feature',
          status: 'active',
          title: 'Memory Search Strategy',
          updatedAt: '2026-08-04T00:00:00Z',
        },
      ],
      expansionMeta: {
        ...blockedExpansionHealth('search_error'),
        gateReason: 'expansion_error',
        eligible: true,
        attempted: true,
      },
    });

    const res = await app.inject({ method: 'GET', url: '/api/plugins/official.memory/evidence/search?q=F256' });

    assert.equal(res.statusCode, 200, 'expansion remains fail-open for the search result');
    const body = res.json();
    assert.equal(body.results.length, 1);
    assert.equal(body.expansionMeta?.eligible, true);
    assert.equal(body.expansionMeta?.gateReason, 'expansion_error');
    assert.equal(body.expansionMeta?.attempted, true);
    assert.equal(body.expansionMeta?.presented, 0);
  });

  it('returns results from the plugin', async () => {
    await setup({
      search: async () => [
        {
          anchor: 'docs/decisions/005-hindsight-integration-decisions.md',
          kind: 'decision',
          status: 'active',
          title: 'ADR-005 Hindsight Integration',
          summary: 'ADR-005 decided single bank strategy for Hindsight integration',
          updatedAt: '2026-01-01T00:00:00Z',
          authority: 'validated',
          retrievalScore: 0.92,
        },
        {
          anchor: 'docs/phases/phase-4.0-direction.md',
          kind: 'plan',
          status: 'active',
          title: 'Phase 4 Direction',
          summary: 'Phase 4 completed with 460 tests',
          updatedAt: '2026-01-01T00:00:00Z',
          authority: 'candidate',
        },
      ],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=hindsight+bank',
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.degraded, false);
    assert.equal(body.results.length, 2);
    assert.equal(body.results[0].sourceType, 'decision');
    // F263: matchRank = f(rank), independent from retrieval score and authority.
    assert.equal(body.results[0].matchRank, 'high');
    assert.equal(body.results[0].confidence, undefined);
    assert.equal(body.results[0].retrievalScore, 0.92);
    assert.equal(body.results[0].updatedAt, '2026-01-01T00:00:00Z');
    assert.equal(body.results[0].status, 'active');
    assert.equal(body.results[0].authority, 'validated');
    assert.equal(body.results[1].sourceType, 'phase');
    // Phase E: rank 1 of 2 → high
    assert.equal(body.results[1].matchRank, 'high');
    assert.equal(body.results[1].updatedAt, '2026-01-01T00:00:00Z');
    assert.equal(body.results[1].authority, 'candidate');
  });

  it('attaches suggested cross-post action for non-current thread hits', async () => {
    await setup({
      search: async () => [
        {
          anchor: 'thread:cross-feature',
          kind: 'thread',
          status: 'active',
          title: 'Cross-feature discussion',
          summary: 'Important finding from another thread',
          updatedAt: '2026-01-01T00:00:00Z',
          passages: [
            {
              passageId: 'p1',
              content: 'finding',
              threadId: 'thread-other',
              messageId: 'msg-1',
            },
          ],
        },
      ],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=finding&scope=threads&currentThreadId=thread-current',
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(body.results[0].suggestedAction, {
      type: 'cross_post',
      threadId: 'thread-other',
      reason: 'Search result came from another thread; dispatch relevant findings back to that thread.',
      source: 'search_evidence',
    });
  });

  it('does not attach cross-post action for current-thread hits', async () => {
    await setup({
      search: async () => [
        {
          anchor: 'thread:same-feature',
          kind: 'thread',
          status: 'active',
          title: 'Same-thread discussion',
          summary: 'Already in current thread',
          updatedAt: '2026-01-01T00:00:00Z',
          passages: [{ passageId: 'p1', content: 'finding', threadId: 'thread-current' }],
        },
      ],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=finding&scope=threads&currentThreadId=thread-current',
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.results[0].suggestedAction, undefined);
  });

  it('normalizes synthetic thread anchors before attaching evidence cross-post action', async () => {
    await setup({
      search: async () => [
        {
          anchor: 'thread-default',
          kind: 'thread',
          status: 'active',
          title: 'Default thread',
          summary: 'Indexed thread without passage metadata',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=finding&scope=threads&currentThreadId=thread-current',
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.results[0].suggestedAction.threadId, 'default');
  });

  it('suppresses current-thread evidence action after normalizing synthetic anchors', async () => {
    await setup({
      search: async () => [
        {
          anchor: 'thread-default',
          kind: 'thread',
          status: 'active',
          title: 'Default thread',
          summary: 'Indexed current thread without passage metadata',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=finding&scope=threads&currentThreadId=default',
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.results[0].suggestedAction, undefined);
  });

  it('does not use synthetic thread anchor fallback for non-thread evidence', async () => {
    await setup({
      search: async () => [
        {
          anchor: 'thread-looking-feature-anchor',
          kind: 'feature',
          status: 'active',
          title: 'Feature doc with thread-looking anchor',
          summary: 'Non-thread evidence should stay inert without explicit thread metadata',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=finding&currentThreadId=thread-current',
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.results[0].suggestedAction, undefined);
  });

  it('F263: matchRank reflects rank position, not authority', async () => {
    await setup({
      search: async () =>
        Array.from({ length: 6 }, (_, i) => ({
          anchor: `doc-${i}`,
          kind: 'feature',
          status: 'active',
          title: `Doc ${i}`,
          summary: `Summary ${i}`,
          updatedAt: '2026-01-01T00:00:00Z',
          authority: 'constitutional',
        })),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&limit=6',
    });

    const body = res.json();
    assert.equal(body.results[0].matchRank, 'high');
    assert.equal(body.results[1].matchRank, 'high');
    assert.equal(body.results[2].matchRank, 'mid');
    assert.equal(body.results[4].matchRank, 'mid');
    assert.equal(body.results[5].matchRank, 'low');
    // all have same authority despite different match rank
    for (const r of body.results) {
      assert.equal(r.authority, 'constitutional');
    }
  });

  it('passes query and limit to the plugin', async () => {
    let capturedArgs;
    await setup({
      search: async (query, opts) => {
        capturedArgs = { query, opts };
        return [];
      },
    });

    await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&limit=10',
    });

    assert.equal(capturedArgs.query, 'test');
    assert.equal(capturedArgs.opts.limit, 10);
  });

  it('defaults limit to 5 when omitted', async () => {
    let capturedOpts;
    await setup({
      search: async (_q, opts) => {
        capturedOpts = opts;
        return [];
      },
    });

    await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test',
    });

    assert.equal(capturedOpts.limit, 5);
  });

  it('degrades with an explicit filter outcome when exact-thread retrieval throws', async () => {
    await setup({
      search: async () => {
        throw new Error('SQLite error');
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&scope=threads&threadId=thread_target',
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.degraded, true);
    assert.equal(body.degradeReason, 'evidence_store_error');
    assert.deepEqual(body.results, []);
    assert.deepEqual(body.filterExecution, {
      requestedThreadId: 'thread_target',
      executedThreadId: 'thread_target',
      outcome: 'degraded_empty',
    });
  });

  // ── F209 Phase A: raw non-lexical modes degrade only when passage vectors are unavailable ──
  it('returns degraded=false for depth=raw + mode=hybrid when store reports raw hybrid execution', async () => {
    await setup({
      searchWithMeta: async () => ({
        items: [
          {
            anchor: 'thread-1',
            kind: 'thread',
            status: 'active',
            title: 'Thread 1',
            summary: 'A thread',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
        meta: {
          degraded: false,
        },
      }),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&depth=raw&mode=hybrid',
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.degraded, false);
    assert.equal(body.degradeReason, undefined);
    assert.equal(body.effectiveMode, undefined);
    assert.equal(body.results.length, 1);
  });

  it('returns passage_embedding_unavailable when raw semantic falls back to lexical', async () => {
    await setup({
      searchWithMeta: async () => ({
        items: [],
        meta: {
          degraded: true,
          degradeReason: 'passage_embedding_unavailable',
          effectiveMode: 'lexical',
        },
      }),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&depth=raw&mode=semantic',
    });

    const body = res.json();
    assert.equal(body.degraded, true);
    assert.equal(body.degradeReason, 'passage_embedding_unavailable');
    assert.equal(body.effectiveMode, 'lexical');
  });

  it('returns passage_vector_search_error when raw hybrid vector search fails open', async () => {
    await setup({
      searchWithMeta: async () => ({
        items: [],
        meta: {
          degraded: true,
          degradeReason: 'passage_vector_search_error',
          effectiveMode: 'lexical',
        },
      }),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&depth=raw&mode=hybrid',
    });

    const body = res.json();
    assert.equal(body.degraded, true);
    assert.equal(body.degradeReason, 'passage_vector_search_error');
    assert.equal(body.effectiveMode, 'lexical');
  });

  it('preserves the raw lexical-only fallback reported by the owning plugin', async () => {
    await setup({
      searchWithMeta: async () => ({
        items: [
          {
            anchor: 'thread-legacy',
            kind: 'thread',
            status: 'active',
            title: 'Legacy thread hit',
            updatedAt: '2026-01-01T00:00:00Z',
          },
        ],
        meta: { degraded: true, degradeReason: 'raw_lexical_only', effectiveMode: 'lexical' },
      }),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&depth=raw&mode=semantic',
    });

    const body = res.json();
    assert.equal(body.degraded, true);
    assert.equal(body.degradeReason, 'raw_lexical_only');
    assert.equal(body.effectiveMode, 'lexical');
    assert.equal(body.results.length, 1);
  });

  it('returns degraded=false for depth=raw + mode=lexical (no degradation)', async () => {
    await setup({ search: async () => [] });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&depth=raw&mode=lexical',
    });

    const body = res.json();
    assert.equal(body.degraded, false);
    assert.equal(body.effectiveMode, undefined);
  });

  it('returns degraded=false when depth is not raw', async () => {
    await setup({ search: async () => [] });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&mode=semantic',
    });

    const body = res.json();
    assert.equal(body.degraded, false);
  });

  it('returns 400 for missing q parameter', async () => {
    await setup();

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search',
    });

    assert.equal(res.statusCode, 400);
  });

  it('F263: accepts a query at the 2,000-character contract boundary', async () => {
    await setup({ search: async () => [] });

    const res = await app.inject({
      method: 'GET',
      url: `/api/plugins/official.memory/evidence/search?q=${'q'.repeat(2_000)}`,
    });

    assert.equal(res.statusCode, 200);
  });

  it('F263: rejects a query above the 2,000-character contract boundary', async () => {
    await setup({ search: async () => [] });

    const res = await app.inject({
      method: 'GET',
      url: `/api/plugins/official.memory/evidence/search?q=${'q'.repeat(2_001)}`,
    });

    assert.equal(res.statusCode, 400);
  });

  it('returns 400 for limit out of range', async () => {
    await setup();

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&limit=50',
    });

    assert.equal(res.statusCode, 400);
  });

  it('returns 400 for limit=0', async () => {
    await setup();

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&limit=0',
    });

    assert.equal(res.statusCode, 400);
  });

  it('F263: coverage honors scope and mode while using a fixed bounded candidate envelope', async () => {
    const calls = [];
    await setup({
      coverage: async (options, signal) => {
        calls.push({ options, signal });
        return {};
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=wide&intent=coverage&scope=threads&mode=hybrid&limit=15',
    });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      calls.map(({ options }) => options),
      [{ scope: 'threads', mode: 'hybrid', limit: 15, offset: 0 }],
    );
    assert.ok(calls[0].signal instanceof AbortSignal);
    assert.deepEqual(res.json().contract.executed.scopes, ['threads']);
    assert.equal(res.json().contract.latency.budgetMs, 15_000);
    assert.equal(typeof res.json().contract.latency.eventLoopLagMaxMs, 'number');
    assert.equal(typeof res.json().contract.latency.abortPropagated, 'boolean');
  });

  it('F263: coverage rejects scopes it cannot execute instead of silently broadening them', async () => {
    await setup({ searchWithMeta: async () => ({ items: [], meta: { degraded: false } }) });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&intent=coverage&scope=memory',
    });

    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /coverage scope/i);
  });

  it('returns empty results for no matches', async () => {
    await setup({ search: async () => [] });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=nonexistent_topic_xyz',
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.degraded, false);
    assert.equal(body.results.length, 0);
  });

  it('respects limit parameter', async () => {
    await setup({
      search: async (_q, opts) => {
        return Array.from({ length: opts.limit }, (_, i) => ({
          anchor: `F${i}`,
          kind: 'feature',
          status: 'active',
          title: `Feature ${i}`,
          summary: `Summary ${i}`,
          updatedAt: '2026-01-01T00:00:00Z',
        }));
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test&limit=3',
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.results.length, 3);
  });

  it('F324: bounds the complete topk envelope with a large derived entity appendix', async () => {
    const entityMatches = Array.from({ length: 2_456 }, (_, index) => ({
      entityId: 'person:sol',
      type: 'person',
      canonicalName: 'Sol',
      matchedAlias: 'Sol',
      surface: `mention-${index}`,
      source: 'passage',
      docAnchor: 'thread:sol',
      passageId: `passage-${index}`,
      why: 'derived entity explanation '.repeat(8),
      provenance: [{ source: 'entity registry', anchor: `passage-${index}` }],
    }));
    await setup({
      search: async () =>
        Array.from({ length: 3 }, (_, index) => ({
          anchor: `thread:sol-${index}`,
          kind: 'thread',
          status: 'active',
          title: `Sol naming ${index}`,
          summary: 'Source remains available through its thread anchor.',
          updatedAt: '2026-09-27T00:00:00Z',
          entityMatches,
        })),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=Sol%20naming&scope=threads&mode=hybrid&limit=3&include_expansion=false',
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(res.body.length <= 24_000, `topk API envelope used ${res.body.length} chars`);
    assert.deepEqual(
      body.results.map((item) => item.anchor),
      ['thread:sol-0', 'thread:sol-1', 'thread:sol-2'],
    );
    assert.equal(body.response.truncated, true);
    assert.equal(body.response.serializedChars, res.body.length);
    assert.equal(
      body.response.omittedEntityMatches,
      2_456 * 3 - body.results.reduce((n, item) => n + (item.entityMatches?.length ?? 0), 0),
    );
    assert.ok(body.results.every((item) => item.entityMatchesOmitted > 0));
    assert.ok(body.results.every((item) => item.entityMatchesDrillUnavailable === 'derived-appendix-not-pageable'));
  });

  // ── F163: variantId + boostSource in response ─────────────────────
  it('F163: response includes variantId (12-char hex)', async () => {
    await setup({ search: async () => [] });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test',
    });

    const body = res.json();
    assert.ok(body.variantId, 'variantId should be present');
    assert.equal(body.variantId.length, 12);
    assert.match(body.variantId, /^[0-9a-f]{12}$/);
  });

  it('F163: each result has boostSource array with legacy when flags off', async () => {
    // Ensure all F163 flags are off
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('F163_')) delete process.env[key];
    }

    await setup({
      search: async () => [
        {
          anchor: 'test-1',
          kind: 'lesson',
          status: 'active',
          title: 'Test',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test',
    });

    const body = res.json();
    assert.ok(body.results[0].boostSource);
    assert.ok(Array.isArray(body.results[0].boostSource));
    assert.deepEqual(body.results[0].boostSource, ['legacy']);
  });

  it('F163: degraded response also has variantId', async () => {
    await setup({
      search: async () => {
        throw new Error('db error');
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test',
    });

    const body = res.json();
    assert.ok(body.variantId, 'degraded response should still have variantId');
    assert.equal(body.variantId.length, 12);
  });

  it('maps evidence kinds to source types correctly', async () => {
    await setup({
      search: async () => [
        { anchor: 'A1', kind: 'decision', status: 'active', title: 'D', updatedAt: '2026-01-01T00:00:00Z' },
        { anchor: 'A2', kind: 'plan', status: 'active', title: 'P', updatedAt: '2026-01-01T00:00:00Z' },
        { anchor: 'A3', kind: 'feature', status: 'active', title: 'F', updatedAt: '2026-01-01T00:00:00Z' },
        { anchor: 'A4', kind: 'session', status: 'active', title: 'S', updatedAt: '2026-01-01T00:00:00Z' },
      ],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/plugins/official.memory/evidence/search?q=test',
    });

    const body = res.json();
    assert.equal(body.results[0].sourceType, 'decision');
    assert.equal(body.results[1].sourceType, 'phase');
    assert.equal(body.results[2].sourceType, 'feature');
    assert.equal(body.results[3].sourceType, 'discussion');
  });
});

// ── GET /api/plugins/official.memory/evidence/status (AC-D8) ──────────────────────────────────
describe('POST /api/plugins/official.memory/evidence/reindex', () => {
  it('routes incremental writes to the private provider only for the direct owner and keeps stop typed', async (t) => {
    const app = Fastify();
    t.after(() => app.close());
    const owner = 'evidence-fixture-owner';
    const paths = ['docs/features/F042.md'];
    const attempts = [];
    let enabled = true;
    await app.register(evidenceRoutes, {
      publishedOwnerUserId: owner,
      evidenceSearchProvider: {
        async attempt(command, caller, signal) {
          attempts.push({ command, userId: caller.userId, provenance: caller.ownerAuthProvenance, signal });
          if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('fixture stopped') };
          return {
            status: 'returned',
            value: { docsIndexed: 1, docsSkipped: 0, durationMs: 4, invalidated: ['fixture-dependent'] },
          };
        },
      },
    });
    const call = (headers, remoteAddress = '127.0.0.1', payload = { paths }) =>
      app.inject({
        method: 'POST',
        url: '/api/plugins/official.memory/evidence/reindex',
        payload,
        remoteAddress,
        headers,
      });

    assert.equal((await call({})).statusCode, 403);
    assert.equal((await call({ 'x-cat-cafe-user': 'other-owner' })).statusCode, 403);
    assert.equal((await call({ 'x-cat-cafe-user': owner, origin: 'http://localhost:3003' })).statusCode, 403);
    assert.equal((await call({ 'x-cat-cafe-user': owner }, '192.0.2.1')).statusCode, 403);
    assert.equal((await call({ 'x-cat-cafe-user': owner, 'x-forwarded-for': '192.0.2.1' })).statusCode, 403);
    assert.equal((await call({ 'x-cat-cafe-user': owner }, '127.0.0.1', { paths: [] })).statusCode, 400);
    assert.deepEqual(attempts, []);

    const response = await call({ 'x-cat-cafe-user': owner });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { ok: true, paths, invalidated: ['fixture-dependent'] });
    assert.equal(attempts.length, 1);
    assert.deepEqual(attempts[0].command, { operation: 'index.project.documents', input: { kind: 'reindex', paths } });
    assert.equal(attempts[0].userId, owner);
    assert.equal(attempts[0].provenance, 'strict');
    assert.ok(attempts[0].signal instanceof AbortSignal);

    enabled = false;
    const stopped = await call({ 'x-cat-cafe-user': owner });
    assert.equal(stopped.statusCode, 503);
    assert.equal(attempts.length, 2);
  });

  it('returns 400 for invalid body', async () => {
    const app = Fastify();
    await app.register(evidenceRoutes);
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/plugins/official.memory/evidence/reindex',
      payload: { paths: [] },
      remoteAddress: '127.0.0.1',
    });
    assert.equal(res.statusCode, 400);
  });

  it('returns 503 when the index provider is unavailable', async () => {
    const app = Fastify();
    await app.register(evidenceRoutes);
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/plugins/official.memory/evidence/reindex',
      payload: { paths: ['docs/features/F042.md'] },
      remoteAddress: '127.0.0.1',
    });
    assert.equal(res.statusCode, 503);
  });
});
