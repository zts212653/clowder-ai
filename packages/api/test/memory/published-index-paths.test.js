import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createMemoryServices } from '../../dist/domains/memory/factory.js';
import { MemoryPluginHost } from '../../dist/domains/plugin/host-surface/memory/memory-plugin-host.js';
import { evidenceRoutes } from '../../dist/routes/evidence.js';
import { configureIdentity, createRemoteFixture, git } from '../taste-publication-fixtures.js';

test('Host incrementally indexes and reads a nested document published by another clone', async () => {
  const fixture = createRemoteFixture();
  const { root, runtime, origin } = fixture;
  const docsRoot = join(runtime, 'docs');
  const path = 'docs/features/published-source.md';
  const publisher = join(root, 'publisher');
  git(root, ['clone', origin, publisher]);
  configureIdentity(publisher);
  mkdirSync(join(publisher, 'docs/features'), { recursive: true });
  const publish = (title) => {
    writeFileSync(join(publisher, path), `# ${title}\n\nPublished source from another clone.\n`);
    git(publisher, ['add', path]);
    git(publisher, ['-c', 'commit.gpgsign=false', 'commit', '-m', `publish ${title}`]);
    git(publisher, ['push', 'origin', 'main']);
  };
  const services = await createMemoryServices({
    type: 'sqlite',
    docsRoot,
    publishedProjectRoot: runtime,
    sqlitePath: join(root, 'evidence.sqlite'),
    dataDir: join(root, 'data'),
    globalDbPath: join(root, 'global.sqlite'),
    skillsRoot: join(root, 'skills'),
    memoryRoot: join(root, 'memory'),
    includeRosterEntitySeeds: false,
    embed: { embedMode: 'off' },
    hostFallback: new MemoryPluginHost(),
  });
  const { indexBuilder, publishedDocuments, store } = services;
  const app = Fastify();
  try {
    await indexBuilder.rebuild({ deferThreadIndexing: true });
    publish('PublishedNestedOriginal');
    await indexBuilder.refreshHostPublication();
    assert.equal((await store.search('PublishedNestedOriginal')).length, 1);
    publish('PublishedNestedRevision');
    await indexBuilder.refreshHostPublication();
    assert.equal((await store.search('PublishedNestedOriginal')).length, 0);
    const matches = await store.search('PublishedNestedRevision');
    assert.equal(matches.length, 1);
    const [match] = matches;
    const read = await publishedDocuments.read(match.anchor, match.sourceHash);
    assert.equal(read.status, 'ready');
    assert.match(read.content, /PublishedNestedRevision/);
    assert.equal(publishedDocuments.getStatus().state, 'up_to_date');

    store.getDb().prepare('UPDATE evidence_docs SET source_hash = NULL WHERE anchor = ?').run(match.anchor);
    await indexBuilder.refreshHostPublication();
    assert.equal((await store.getByAnchor(match.anchor)).sourceHash, match.sourceHash);

    await app.register(evidenceRoutes, { evidenceStore: store, publishedDocuments });
    // A repeat commit at the same Git revision leaves the persisted checkpoint unchanged.
    await publishedDocuments.commit(await publishedDocuments.open());
    const query = '/api/evidence/search?q=AbsentPublishedEvidence';
    publishedDocuments.markPending();
    for (const state of ['pending', 'degraded']) {
      if (state === 'degraded') publishedDocuments.failure(new Error('published refresh failed'));
      const plain = (await app.inject(query)).json();
      assert.equal(plain.sourceProjection.state, state);
      assert.equal(plain.degraded, true);
      assert.equal(plain.degradeReason, `published_index_${state}`);
      const coverage = (await app.inject(`${query}&intent=coverage&scope=docs`)).json();
      assert.deepEqual(coverage.degraded, [{ source: 'docs', reason: `published_index_${state}` }]);
    }
    const threads = (await app.inject(`${query}&intent=coverage&scope=threads`)).json();
    assert.equal(threads.degraded, undefined);
  } finally {
    await app.close();
    await services.embeddingLifecycle.deactivate();
    store.close();
    services.globalStore?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
