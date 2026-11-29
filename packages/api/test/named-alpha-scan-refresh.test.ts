import assert from 'node:assert/strict';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMemoryServices } from '../src/domains/memory/factory.js';
import { GlobalIndexBuilder } from '../src/domains/memory/GlobalIndexBuilder.js';
import { SqliteEvidenceStore } from '../src/domains/memory/SqliteEvidenceStore.js';
import { namedAlphaPathFixture } from './helpers/named-alpha-path-fixture.js';

test('a later global rebuild rechecks private skills and inner Markdown links before reading', async (t) => {
  const f = namedAlphaPathFixture(t);
  const skills = join(f.data, 'memory-inputs/skills');
  f.write(join(skills, 'example/placeholder'), '');
  const outside = join(f.outside, 'SKILL.md');
  f.write(outside, '---\nname: synthetic-outside\ndescription: Synthetic fixture\n---\n# Synthetic outside skill');
  const store = new SqliteEvidenceStore(':memory:');
  await store.initialize();
  f.disposers.push(() => store.close());
  const builder = new GlobalIndexBuilder({
    skillsRoot: skills,
    memoryRoot: join(f.data, 'memory-inputs/projects'),
    globalStore: store,
  });
  symlinkSync(outside, join(skills, 'example/SKILL.md'));
  await assert.rejects(builder.rebuild(), /Named Alpha/);
  assert.equal((store.getDb().prepare('SELECT COUNT(*) AS n FROM evidence_docs').get() as { n: number }).n, 0);
});

test('a later primary rebuild rechecks session-digest links before production discovery', async (t) => {
  const f = namedAlphaPathFixture(t);
  const docs = join(f.data, 'docs');
  f.write(join(docs, 'features/guide.md'), '# Synthetic guide');
  const services = await createMemoryServices({
    type: 'sqlite',
    sqlitePath: f.env.EVIDENCE_DB,
    dataDir: f.data,
    docsRoot: docs,
    markersDir: join(f.data, 'markers'),
    transcriptDataDir: f.env.TRANSCRIPT_DATA_DIR,
    privateUserId: 'default-user',
    includeRosterEntitySeeds: false,
    embed: { embedMode: 'off' },
  });
  f.disposers.push(() => {
    for (const s of new Set([services.store, services.globalStore, ...(services.collectionStores?.values() ?? [])]))
      s?.close();
  });
  const digest = join(f.data, 'transcripts/threads/thread-synthetic/codex61-sol/sessions/session-synthetic/digest.md');
  f.write(digest + '.placeholder', '');
  const outside = join(f.outside, 'digest.md');
  f.write(outside, '# Synthetic outside digest');
  symlinkSync(outside, digest);
  assert.ok(services.indexBuilder);
  await assert.rejects(services.indexBuilder.rebuild(), /Named Alpha/);
});

for (const input of ['skills', 'memory', 'distilled'] as const) {
  test(`runtime ${input} input uses the same private roots as startup`, async (t) => {
    const f = namedAlphaPathFixture(t);
    const canonical = join(f.main, 'docs/synthetic-input');
    f.write(join(canonical, 'example/SKILL.md'), '---\nname: synthetic\ndescription: Synthetic public source\n---');
    const store = new SqliteEvidenceStore(':memory:');
    await store.initialize();
    f.disposers.push(() => store.close());
    const builder = new GlobalIndexBuilder({
      skillsRoot: input === 'skills' ? canonical : join(f.data, 'skills'),
      memoryRoot: input === 'memory' ? canonical : join(f.data, 'projects'),
      distilledRoot: input === 'distilled' ? canonical : join(f.data, 'distilled'),
      globalStore: store,
    });
    await assert.rejects(builder.rebuild(), /Named Alpha/);
    assert.equal((store.getDb().prepare('SELECT COUNT(*) AS n FROM evidence_docs').get() as { n: number }).n, 0);
  });
}

test('runtime digest discovery cannot borrow canonical docs through a private transcript link', async (t) => {
  const f = namedAlphaPathFixture(t);
  const docs = join(f.data, 'docs');
  f.write(join(docs, 'features/guide.md'), '# Synthetic guide');
  const services = await createMemoryServices({
    type: 'sqlite',
    sqlitePath: f.env.EVIDENCE_DB,
    dataDir: f.data,
    docsRoot: docs,
    markersDir: join(f.data, 'markers'),
    transcriptDataDir: f.env.TRANSCRIPT_DATA_DIR,
    privateUserId: 'default-user',
    includeRosterEntitySeeds: false,
    embed: { embedMode: 'off' },
  });
  f.disposers.push(() => {
    for (const store of new Set([services.store, services.globalStore, ...(services.collectionStores?.values() ?? [])]))
      store?.close();
  });
  f.write(join(f.main, 'docs/synthetic-transcripts/threads/.placeholder'), '');
  const transcripts = f.env.TRANSCRIPT_DATA_DIR;
  assert.ok(transcripts);
  symlinkSync(join(f.main, 'docs/synthetic-transcripts'), transcripts);
  assert.ok(services.indexBuilder);
  await assert.rejects(services.indexBuilder.rebuild(), /Named Alpha/);
});
