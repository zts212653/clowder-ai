import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { evidenceRoutes } from '../../../../integrations/test/api/routes/evidence.mjs';

test('evidence HTTP status preserves separate document and rebuild clocks from the owning plugin', async () => {
  const app = Fastify();
  await app.register(evidenceRoutes, {
    readIndexStatus: async () => ({
      docs_count: 10,
      threads_count: 2,
      edges_count: 4,
      passages_count: 8,
      passage_vectors_count: 8,
      vectors_count: 8,
      passageVectorsReadable: true,
      generationQuarantined: false,
      last_rebuild_at: '2026-08-01T00:00:00Z',
      last_document_updated_at: '2026-10-01T00:00:00Z',
      embedding_model: 'cl100k_base',
    }),
  });
  try {
    const response = await app.inject({ url: '/api/plugins/official.memory/evidence/status' });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().healthy, true);
    assert.equal(response.json().last_document_updated_at, '2026-10-01T00:00:00Z');
    assert.equal(response.json().last_rebuild_at, '2026-08-01T00:00:00Z');
  } finally {
    await app.close();
  }
});
