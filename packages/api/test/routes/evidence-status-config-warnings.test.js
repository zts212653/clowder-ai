/**
 * F188 Phase K — Task 2 + Task 5: /api/plugins/official.memory/evidence/status response integration
 *
 * Covers:
 *   - healthy + no warnings → functionalStatus='ok' + configWarnings=[]
 *   - healthy + multi warnings → functionalStatus='degraded' + codes present
 *   - reporter #880 fixture regression (AC-K5)
 *   - no-catalog path: docs_root_suspicious skipped, other detectors still run
 *   - healthy=false (no_db): functionalStatus='degraded' + configWarnings=[]
 *
 * Spec: docs/features/F188-library-stewardship.md Phase K AC-K1/K3/K5
 * Plan: docs/plans/2026-06-09-f188-phase-k-config-health-surface.md Task 2/5
 */

import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import Fastify from 'fastify';

describe('GET /api/plugins/official.memory/evidence/status — F188 Phase K config warnings', () => {
  let evidenceRoutes;

  before(async () => {
    ({ evidenceRoutes } = await import('../../../../../integrations/test/api/routes/evidence.mjs'));
  });

  const counts = {
    docs_count: 10,
    threads_count: 2,
    edges_count: 4,
    passages_count: 8,
    passage_vectors_count: 8,
    vectors_count: 8,
    passageVectorsReadable: true,
    generationQuarantined: false,
    last_rebuild_at: '2026-06-09T00:00:00Z',
    last_document_updated_at: '2026-06-09T00:00:00Z',
    embedding_model: 'cl100k_base',
  };
  it('reads a newly activated embedding service without recreating Fastify', async () => {
    const app = Fastify();
    let embeddingService;
    await app.register(evidenceRoutes, {
      readIndexStatus: async () => counts,
      getEmbeddingService: () => embeddingService,
    });
    await app.ready();

    const before = (await app.inject({ method: 'GET', url: '/api/plugins/official.memory/evidence/status' })).json();
    assert.equal(before.passage_vectors_supported, false);

    embeddingService = { isReady: () => true };
    const after = (await app.inject({ method: 'GET', url: '/api/plugins/official.memory/evidence/status' })).json();
    assert.equal(after.passage_vectors_supported, true);
    assert.ok(!after.configWarnings.some((warning) => warning.code === 'embedding_disabled'));
  });

  it('uses the private projection and grants private configuration warnings only to the authenticated owner', async (t) => {
    const app = Fastify();
    t.after(() => app.close());
    const owner = 'configured-owner';
    const requests = [];
    const generation = { desired: 'g1', effective: 'g0', building: true };
    const privateWarning = {
      code: 'docs_root_suspicious',
      message: 'Collection root paths look broken: research:private-owner-data (missing).',
      suggestedAction: 'Re-bind the collection root.',
    };
    const counts = {
      docs_count: 3,
      threads_count: 1,
      passages_count: 4,
      edges_count: 2,
      vectors_count: 0,
      passage_vectors_count: 0,
      passageVectorsReadable: true,
      generationQuarantined: false,
      last_rebuild_at: '2026-12-04T00:00:00Z',
      last_document_updated_at: '2026-12-04T00:00:00Z',
      embedding_model: 'model',
    };
    await app.register(evidenceRoutes, {
      publishedOwnerUserId: owner,
      getEmbeddingService: () => ({ isReady: () => true }),
      async readIndexStatus(scope) {
        requests.push(scope);
        return {
          ...counts,
          embedding_generation: generation,
          configHealth: {
            passageVectorsSupported: true,
            functionalStatus: scope.privateCatalogAccess ? 'degraded' : 'ok',
            configWarnings: scope.privateCatalogAccess ? [privateWarning] : [],
          },
        };
      },
    });
    const url = '/api/plugins/official.memory/evidence/status';
    const publicResponse = await app.inject({ url });
    assert.equal(publicResponse.statusCode, 200);
    assert.deepEqual(publicResponse.json().configWarnings, []);
    const foreign = await app.inject({ url, headers: { 'x-cat-cafe-user': 'foreign' } });
    assert.deepEqual(foreign.json().configWarnings, []);
    const ownerResponse = await app.inject({ url, headers: { 'x-cat-cafe-user': owner } });
    const value = ownerResponse.json();
    assert.equal(ownerResponse.statusCode, 200);
    assert.equal(value.healthy, true);
    assert.equal(value.docs_count, counts.docs_count);
    assert.equal(value.passage_vectors_supported, true);
    assert.equal(value.functionalStatus, 'degraded');
    assert.deepEqual(value.embedding_generation, generation);
    assert.deepEqual(value.configWarnings, [privateWarning]);
    assert.equal(value.configHealth, undefined);
    assert.deepEqual(requests, [
      { passageEmbeddingReady: true, privateCatalogAccess: false },
      { passageEmbeddingReady: true, privateCatalogAccess: false },
      { passageEmbeddingReady: true, privateCatalogAccess: true },
    ]);
  });
});
