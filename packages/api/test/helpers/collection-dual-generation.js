import assert from 'node:assert/strict';
import {
  embeddingRecipeFingerprint,
  readEmbeddingDeployment,
} from '../../dist/domains/memory/embedding-generation-config.js';
import { ShadowVectorGenerationBuilder } from '../../dist/domains/memory/ShadowVectorGenerationBuilder.js';
import { inspectVectorGeneration } from '../../dist/domains/memory/vector-generation-readiness.js';
import { vectorGenerationTables } from '../../dist/domains/memory/vector-generation-tables.js';

export function testEmbedding(generationId) {
  const recipe = { ...readEmbeddingDeployment().generations.g1.recipe, modelId: 'collection-isolation-g1', dim: 8 };
  const model = {
    generationId,
    modelId: generationId === 'g0' ? 'collection-isolation-g0' : recipe.modelId,
    modelRev: '1',
    dim: generationId === 'g0' ? 4 : 8,
    ...(generationId === 'g1' ? { representationFingerprint: embeddingRecipeFingerprint(recipe) } : {}),
  };
  return {
    load: async () => {},
    reprobeIfNeeded: async () => {},
    dispose() {},
    isReady: () => true,
    getModelInfo: () => model,
    embed: async (texts) => texts.map(() => Float32Array.from({ length: model.dim }, (_, i) => Number(i === 0))),
  };
}

export async function refreshBothGenerations(store) {
  for (const id of ['g0', 'g1']) {
    const result = await new ShadowVectorGenerationBuilder(store, testEmbedding(id), false).build({
      deadlineAt: Date.now() + 10_000,
      maxBatches: 16,
      batchSize: 4,
    });
    assert.equal(result.status, 'ready', JSON.stringify(result));
  }
}

export function dualCoverage(db) {
  return Object.fromEntries(
    ['g0', 'g1'].map((id) => [id, inspectVectorGeneration(db, testEmbedding(id).getModelInfo())]),
  );
}

export function documentArtifacts(db, anchor) {
  const vectors = {};
  for (const id of ['g0', 'g1']) {
    const tables = vectorGenerationTables(id);
    vectors[id] = {
      documents: db
        .prepare(`SELECT anchor, hex(embedding) AS embedding FROM ${tables.documents} WHERE anchor=?`)
        .all(anchor),
      passages: db
        .prepare(`SELECT passage_key, hex(embedding) AS embedding FROM ${tables.passages} WHERE passage_key IN
        (SELECT json_array(doc_anchor,passage_id) FROM evidence_passages WHERE doc_anchor=?) ORDER BY passage_key`)
        .all(anchor),
      sources: db.prepare(`SELECT * FROM ${tables.documentSources} WHERE anchor=?`).all(anchor),
    };
  }
  return {
    document: db.prepare('SELECT * FROM evidence_docs WHERE anchor=?').get(anchor) ?? null,
    passages: db.prepare('SELECT * FROM evidence_passages WHERE doc_anchor=? ORDER BY passage_id').all(anchor),
    edges: db
      .prepare('SELECT * FROM edges WHERE from_anchor=? OR to_anchor=? ORDER BY from_anchor,to_anchor')
      .all(anchor, anchor),
    vectors,
  };
}
