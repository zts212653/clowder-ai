import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dualCoverage, refreshBothGenerations, testEmbedding } from './collection-dual-generation.js';

const { repo, legacy, work, ready, phase, out } = JSON.parse(process.argv[2]);
const old = phase !== 'force';
const load = (file) =>
  import(
    pathToFileURL(join(old ? legacy : repo, `packages/api/${old ? 'src' : 'dist'}`, `${file}.${old ? 'ts' : 'js'}`))
      .href
  );
const { SqliteEvidenceStore } = await load('domains/memory/SqliteEvidenceStore');
const { LibraryCatalog } = await load('domains/memory/LibraryCatalog');
const { getExternalCollection, saveExternalCollection, resolveCollectionStorePath } = await load(
  'domains/memory/external-collections',
);
const data = join(work, 'data'),
  vault = join(work, 'vault');
const id = 'research:rebuild-receipt';
const manifest = {
  id,
  kind: 'research',
  name: 'rebuild-receipt',
  displayName: 'Synthetic rebuild receipt',
  root: vault,
  sensitivity: 'internal',
  scannerLevel: 1,
  status: 'active',
  indexPolicy: { autoRebuild: true },
  reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: false },
  createdAt: '2026-12-06',
  updatedAt: '2026-12-06',
};
const dbPath = resolveCollectionStorePath(data, id);
mkdirSync(join(dbPath, '..'), { recursive: true });
let store = new SqliteEvidenceStore(dbPath);
await store.initialize();
let app;
const snapshots = {};

async function snapshot(status) {
  const db = store.getDb();
  const probes = [];
  for (const query of ['FreshXToken', 'LegalYToken']) {
    const result = await store.searchWithMeta(query, { mode: 'hybrid', limit: 20 });
    probes.push({
      query,
      ranks: result.items.map((item, index) => ({ rank: index + 1, anchor: item.anchor })),
      meta: result.meta,
    });
  }
  return {
    status,
    persistedStatus: getExternalCollection(data, id).status,
    schemaVersion: db.prepare('SELECT max(version) AS v FROM schema_version').get().v,
    coverage: dualCoverage(db),
    probes,
    firstIndexedAt: db.prepare('SELECT anchor,first_indexed_at FROM evidence_docs ORDER BY anchor').all(),
    summaries: db.prepare('SELECT anchor,summary FROM evidence_docs ORDER BY anchor').all(),
    history: db.prepare('SELECT * FROM recall_events ORDER BY recall_id').all(),
  };
}

try {
  if (phase === 'baseline') {
    mkdirSync(vault);
    for (const [name, token] of [
      ['X', 'FreshXToken'],
      ['Y', 'LegalYToken'],
    ]) {
      writeFileSync(
        join(vault, `${name}.md`),
        `---\nanchor: ${name}\ndoc_kind: decision\n---\n# ${name}\n\n---\n\n[[Navigation]]\n\n${token} summary.\n`,
      );
    }
    const { CollectionIndexBuilder } = await load('domains/memory/CollectionIndexBuilder');
    const { StructuredScanner } = await load('domains/memory/StructuredScanner');
    await new CollectionIndexBuilder(store, manifest, new StructuredScanner(id)).rebuild();
    const db = store.getDb();
    for (const name of ['X', 'Y']) {
      db.prepare(`INSERT INTO evidence_passages (doc_anchor,passage_id,content,position,created_at)
        VALUES (?,'md-0',?,0,'2026-12-06')`).run(`${id}:${name}`, `Passage${name}Token`);
    }
    db.prepare(`INSERT INTO recall_events (recall_id,cat_id,invocation_id,tool_name,query,mode,scope,
      candidates_json,result_count,consumed_json,abandoned,timestamp,thread_id,result_status)
      VALUES ('synthetic-history','fixture-cat','fixture-inv','fixture-tool','history','lexical','docs','[]',0,'[]',0,
      '2026-12-01T00:00:00Z','fixture-thread','counted')`).run();
    await refreshBothGenerations(store);
    saveExternalCollection(data, manifest);
    if (ready) {
      const { prepareCollectionVectorBinding } = await load('domains/memory/collection-vector-binding');
      const service = testEmbedding('g0');
      assert.ok(
        (
          await prepareCollectionVectorBinding(
            store,
            () => service,
            () => 'on',
          )
        )?.publish(),
      );
    }
    snapshots.beforeForce = await snapshot('active');
  } else if (phase === 'force') {
    const { libraryRoutes } = await load('routes/library');
    const { prepareCollectionVectorBinding } = await load('domains/memory/collection-vector-binding');
    const service = ready ? testEmbedding('g0') : undefined;
    if (service)
      (
        await prepareCollectionVectorBinding(
          store,
          () => service,
          () => 'on',
        )
      )?.publish();
    const catalog = new LibraryCatalog();
    catalog.register(getExternalCollection(data, id));
    const require = createRequire(join(repo, 'packages/api/package.json'));
    app = require('fastify')();
    await app.register(libraryRoutes, {
      catalog,
      stores: new Map([[id, store]]),
      dataDir: data,
      getEmbeddingService: () => service,
      getEmbedMode: () => 'on',
    });
    const response = await app.inject({ method: 'POST', url: `/api/library/${id}/rebuild`, payload: { force: true } });
    assert.equal(response.statusCode, 200, response.body);
    snapshots.forceReturned = await snapshot(catalog.get(id).status);
    snapshots.forceReturned.http = response.json();
    await refreshBothGenerations(store);
    snapshots.extraVectorRefresh = await snapshot(catalog.get(id).status);
  } else {
    // Close/reopen in another process running the exact old source, including its startup state derivation.
    store.close();
    const { registerPrivateAndExternalCollections } = await load('domains/memory/private-collection-bindings');
    const catalog = new LibraryCatalog(),
      stores = new Map();
    await registerPrivateAndExternalCollections({
      catalog,
      stores,
      externalManifests: [getExternalCollection(data, id)],
      dataDir: data,
      now: '2026-12-06',
    });
    const reopened = stores.get(id);
    assert.ok(reopened);
    store = reopened;
    if (ready) {
      const { prepareCollectionVectorBinding } = await load('domains/memory/collection-vector-binding');
      const service = testEmbedding('g0');
      assert.ok(
        (
          await prepareCollectionVectorBinding(
            store,
            () => service,
            () => 'on',
          )
        )?.publish(),
      );
    }
    snapshots.legacyReopen = await snapshot(catalog.get(id).status);
  }
  writeFileSync(out, `${JSON.stringify({ phase, providerReady: ready, snapshots }, null, 2)}\n`);
} finally {
  await app?.close();
  store.close();
}
