import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import {
  CollectionIndexBuilder,
  CollectionSecretRejectionError,
} from '../../dist/domains/memory/CollectionIndexBuilder.js';
import { getExternalCollection, saveExternalCollection } from '../../dist/domains/memory/external-collections.js';
import { LibraryCatalog } from '../../dist/domains/memory/LibraryCatalog.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import { StructuredScanner } from '../../dist/domains/memory/StructuredScanner.js';
import { libraryRoutes } from '../../dist/routes/library.js';
import {
  documentArtifacts,
  dualCoverage,
  refreshBothGenerations,
  testEmbedding,
} from '../helpers/collection-dual-generation.js';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'collection-rebuild-isolation-'));
  const source = join(root, 'source');
  mkdirSync(source);
  const manifest = {
    id: 'research:isolation',
    kind: 'research',
    name: 'isolation',
    displayName: 'Isolation',
    root: source,
    sensitivity: 'internal',
    scannerLevel: 1,
    status: 'active',
    indexPolicy: { autoRebuild: true },
    reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: false },
    createdAt: '2026-12-06',
    updatedAt: '2026-12-06',
  };
  const x = join(source, 'x.md');
  const y = join(source, 'y.md');
  writeFileSync(x, '---\nanchor: X\ndoc_kind: decision\nsupersedes: Y\n---\n# X\n\nOldXToken summary.');
  writeFileSync(y, '---\nanchor: Y\ndoc_kind: decision\n---\n# Y\n\nLegalYToken summary.');
  const store = new SqliteEvidenceStore(join(root, 'evidence.sqlite'));
  await store.initialize();
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const builder = new CollectionIndexBuilder(store, manifest, new StructuredScanner(manifest.id), undefined, {
    perDocumentSecretRejection: true,
  });
  await builder.rebuild();
  const db = store.getDb();
  for (const id of ['X', 'Y']) {
    db.prepare(`INSERT INTO evidence_passages (doc_anchor,passage_id,content,position,created_at)
      VALUES (?,'md-0',?,0,'2026-12-06')`).run(`${manifest.id}:${id}`, `Passage${id}Token`);
  }
  return { root, manifest, x, y, store, builder, db };
}

test('rejecting only X cannot purge an existing Y that owns the claimed anchor outside the batch', async (t) => {
  const { manifest, x, store, builder, db } = await fixture(t);
  await refreshBothGenerations(store);
  const xa = `${manifest.id}:X`,
    ya = `${manifest.id}:Y`;
  const priorY = documentArtifacts(db, ya);
  assert.ok(priorY.document);
  for (const generation of Object.values(priorY.vectors)) {
    assert.equal(generation.documents.length, 1);
    assert.equal(generation.passages.length, 1);
  }
  writeFileSync(
    x,
    [
      '---',
      'anchor: Y',
      'doc_kind: decision',
      '---',
      '# Rejected X',
      '',
      ['token = gh', 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij'].join(''),
    ].join('\n'),
  );
  await assert.rejects(builder.incrementalUpdate([x]), CollectionSecretRejectionError);
  const afterY = documentArtifacts(db, ya);
  // The outgoing X edge is removed; Y's own document and derived artifacts are unchanged.
  assert.deepEqual({ ...afterY, edges: [] }, { ...priorY, edges: [] });
  assert.equal(await store.getByAnchor(xa), null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM evidence_passages WHERE doc_anchor=?').get(xa).n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM edges WHERE from_anchor=? OR to_anchor=?').get(xa, xa).n, 0);
  for (const [table, token, count] of [
    ['evidence_fts', 'OldXToken', 0],
    ['passage_fts', 'PassageXToken', 0],
    ['evidence_fts', 'LegalYToken', 1],
    ['passage_fts', 'PassageYToken', 1],
  ])
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table} MATCH ?`).get(token).n, count);
  for (const suffix of ['', '_g1']) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM evidence_vectors${suffix}_rowids WHERE id=?`).get(xa).n, 0);
    assert.equal(
      db.prepare(`SELECT count(*) AS n FROM passage_vectors${suffix}_rowids WHERE id=json_array(?,'md-0')`).get(xa).n,
      0,
    );
    const dim = suffix ? 8 : 4;
    const hits = db
      .prepare(`SELECT anchor FROM evidence_vectors${suffix} WHERE embedding MATCH ? AND k=4`)
      .all(Float32Array.from({ length: dim }, (_, i) => Number(i === 0)));
    assert.ok(hits.some((hit) => hit.anchor === ya));
  }
});

for (const providerReady of [false, true]) {
  test(`force rebuild preserves honest dual-generation status (providerReady=${providerReady})`, async (t) => {
    const { root, manifest, store, db } = await fixture(t);
    // Emulate the old scanner's summary before seeding complete G0/G1 vectors.
    db.prepare("UPDATE evidence_docs SET summary='---'").run();
    await refreshBothGenerations(store);
    assert.ok(dualCoverage(db).g0.ready && dualCoverage(db).g1.ready);
    saveExternalCollection(root, manifest);
    const catalog = new LibraryCatalog();
    catalog.register(manifest);
    const app = Fastify();
    t.after(() => app.close());
    await app.register(libraryRoutes, {
      catalog,
      stores: new Map([[manifest.id, store]]),
      dataDir: root,
      getEmbeddingService: () => (providerReady ? testService : undefined),
      getEmbedMode: () => 'on',
    });
    const testService = testEmbedding('g0');
    if (!providerReady) {
      const unchanged = await app.inject({ method: 'POST', url: `/api/library/${manifest.id}/rebuild` });
      assert.equal(unchanged.statusCode, 200, unchanged.body);
      assert.equal(unchanged.json().indexed, 0);
      assert.equal(catalog.get(manifest.id).status, 'active', 'no-change rebuild must retain healthy coverage');
      assert.ok(dualCoverage(db).g0.ready && dualCoverage(db).g1.ready);
    }
    const response = await app.inject({
      method: 'POST',
      url: `/api/library/${manifest.id}/rebuild`,
      payload: { force: true },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().indexed, 2);
    const coverage = dualCoverage(db);
    const expectedStatus = providerReady && coverage.g0.ready ? 'active' : 'stale';
    assert.equal(catalog.get(manifest.id).status, expectedStatus, JSON.stringify(coverage));
    assert.equal(getExternalCollection(root, manifest.id).status, expectedStatus);
    assert.equal(coverage.g1.ready, false, 'force alone must not claim the inactive generation was refreshed');
    if (!providerReady) {
      assert.equal(coverage.g0.ready, false);
      // A no-change retry must not erase persisted stale isolation.
      await app.inject({ method: 'POST', url: `/api/library/${manifest.id}/rebuild` });
      assert.equal(catalog.get(manifest.id).status, 'stale');
    }
  });
}
