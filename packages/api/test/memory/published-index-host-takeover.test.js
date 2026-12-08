import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { memoryDescriptor } from '@clowder-ai/plugin-memory-contract';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { EntityRegistryStore } from '../../dist/domains/memory/EntityRegistry.js';
import { HostedProjectIndex } from '../../dist/domains/memory/HostedProjectIndex.js';
import { PublishedDocumentIndex } from '../../dist/domains/memory/PublishedDocumentIndex.js';
import { PublishedDocumentSource } from '../../dist/domains/memory/PublishedDocumentSource.js';
import { RebuildJobTracker } from '../../dist/domains/memory/RebuildJobTracker.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import {
  MEMORY_HOST_REQUIRED_OPERATIONS,
  MemoryPluginHost,
} from '../../dist/domains/plugin/host-surface/memory/memory-plugin-host.js';
import { evidenceRoutes } from '../../dist/routes/evidence.js';

for (const version of [84, 89]) {
  test(`V${version} Host resumes published indexing after the Memory plugin stops`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'published-host-takeover-'));
    const app = Fastify();
    const dbPath = join(root, 'evidence.sqlite');
    const store = new SqliteEvidenceStore(dbPath);
    t.after(async () => {
      await app.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    });
    await store.initialize();
    const db = store.getDb();
    if (version === 89) {
      db.exec(`ALTER TABLE memory_matters ADD COLUMN description_author_role TEXT;
        INSERT INTO schema_version VALUES (89, '2026-12-04T00:00:00.000Z');`);
    }
    assert.equal(db.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), version);
    const entity = {
      entityId: 'person:publication-fixture',
      type: 'person',
      canonicalName: 'Publication Fixture',
      aliases: ['publicationwitness'],
      provenance: [{ source: 'fixture' }],
      updatedAt: '2026-12-04T00:00:00.000Z',
    };
    new EntityRegistryStore(db).upsert([entity]);
    assert.equal(db.prepare('SELECT count(*) FROM entity_mention_generations').pluck().get(), 0);

    const origin = join(root, 'origin.git');
    const author = join(root, 'author');
    const project = join(root, 'project');
    const git = (cwd, ...args) =>
      execFileSync('git', ['-C', cwd, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 10_000,
      });
    git(root, 'init', '--bare', '-b', 'main', origin);
    git(root, 'init', '-b', 'main', author);
    git(author, 'remote', 'add', 'origin', origin);
    git(author, 'config', 'user.name', 'Publication Fixture');
    git(author, 'config', 'user.email', 'fixture@example.invalid');
    mkdirSync(join(author, 'docs/features'), { recursive: true });
    const publish = (anchor, title) => {
      const path = `docs/features/${anchor}-fixture.md`;
      writeFileSync(
        join(author, path),
        `---\nfeature_ids: [${anchor}]\ndoc_kind: spec\n---\n# ${title}\n\npublicationwitness\n`,
      );
      git(author, 'add', path);
      git(author, 'commit', '-m', `Publish ${anchor}`);
      git(author, 'push', 'origin', 'main');
    };
    publish('F777', 'First publication');
    git(root, 'init', '-b', 'main', project);
    git(project, 'remote', 'add', 'origin', origin);
    git(project, 'fetch', 'origin', 'main');
    git(project, 'checkout', '-B', 'main', '--track', 'origin/main');

    const owner = new MemoryPluginHost();
    const pluginInstanceId = 'publication-fixture-memory';
    const admission = {
      instance: { pluginInstanceId },
      packageRecord: {
        pluginId: 'official.memory',
        version: '0.1.0-candidate.43',
        provenance: { kind: 'catalog', catalogId: 'official.memory', packageName: '@clowder-ai/memory-plugin' },
      },
    };
    await owner.beginMemoryStart(admission);
    await owner.admit(admission, {
      exposes: async () => true,
      attempt: async () => ({
        status: 'returned',
        value: { ...memoryDescriptor(), operations: [...MEMORY_HOST_REQUIRED_OPERATIONS] },
      }),
    });
    owner.markReady(pluginInstanceId);
    owner.finishMemoryStart(pluginInstanceId);
    const documents = new PublishedDocumentIndex(new PublishedDocumentSource(project), store);
    const index = new HostedProjectIndex(store, {
      project: undefined,
      documents,
      sourceRoot: project,
      legacy: { owner, excludes: [] },
    });
    await app.register(evidenceRoutes, {
      evidenceStore: store,
      indexBuilder: index,
      publishedDocuments: documents,
      rebuildJobTracker: new RebuildJobTracker(),
    });
    assert.equal(index.canRebuildOnHost(), false);
    owner.beginStop(pluginInstanceId);
    await owner.finishStop(pluginInstanceId);
    assert.equal(index.canRebuildOnHost(), true);

    await t.test('quiet Host takeover publishes mentions on the first projection', async (quiet) => {
      const processEvents = channel('cat-cafe.memory-process');
      let attempts = 0;
      const countProjection = ({ kind }) => {
        if (kind === 'project-mentions') attempts++;
      };
      processEvents.subscribe(countProjection);
      quiet.after(() => processEvents.unsubscribe(countProjection));
      publish('F780', 'Quiet lavender');
      await index.refreshHostPublication();
      assert.equal(attempts, 1);
      assert.equal(documents.getStatus().state, 'up_to_date');
      assert.ok((await store.search('Quiet lavender', { scope: 'docs' })).some(({ anchor }) => anchor === 'F780'));
      assert.equal(db.prepare('SELECT count(*) FROM entity_mention_generations').pluck().get(), 0);
    });

    const projection = channel('cat-cafe.entity-mention-projection');
    const changeSourceDuringStaging = (alias) => {
      const changeSource = ({ phase }) => {
        if (phase !== 'staging') return;
        projection.unsubscribe(changeSource);
        const writer = new Database(dbPath);
        try {
          entity.aliases.push(alias);
          new EntityRegistryStore(writer).upsert([entity]);
        } finally {
          writer.close();
        }
      };
      projection.subscribe(changeSource);
      t.after(() => projection.unsubscribe(changeSource));
    };
    await t.test('periodic refresh catches up to the published document', async () => {
      publish('F778', 'Coppermarjoram');
      changeSourceDuringStaging('coppermarjoram');
      await index.refreshHostPublication();
      assert.equal(documents.getStatus().state, 'up_to_date');
      const hits = await store.search('Coppermarjoram', { scope: 'docs' });
      assert.ok(hits.some(({ anchor }) => anchor === 'F778'));
    });
    await t.test('HTTP rebuild completes on the same Host', async () => {
      publish('F779', 'Saffronwillow');
      git(project, 'fetch', 'origin', 'main');
      changeSourceDuringStaging('saffronwillow');
      const response = await app.inject({ method: 'POST', url: '/api/evidence/rebuild' });
      assert.equal(response.statusCode, 200, response.body);
      const url = `/api/evidence/rebuild/${response.json().taskId}`;
      for (let attempt = 0; attempt < 400; attempt++) {
        const response = await app.inject(url);
        assert.equal(response.statusCode, 200, response.body);
        const { status } = response.json();
        if (status === 'done') break;
        assert.notEqual(status, 'error', response.body);
        assert.ok(attempt < 399, 'rebuild did not finish');
        await delay(25);
      }
      const hits = await store.search('Saffronwillow', { scope: 'docs' });
      assert.ok(hits.some(({ anchor }) => anchor === 'F779'));
    });
    const mentions = db.prepare('SELECT DISTINCT doc_anchor FROM entity_mentions ORDER BY doc_anchor').pluck().all();
    assert.deepEqual(mentions, ['F777', 'F778', 'F779', 'F780']);
    assert.deepEqual(
      db
        .prepare(`SELECT DISTINCT surface_norm FROM entity_mentions
        WHERE surface_norm IN ('coppermarjoram','saffronwillow') ORDER BY surface_norm`)
        .pluck()
        .all(),
      ['coppermarjoram', 'saffronwillow'],
    );
    assert.equal(db.prepare('SELECT count(*) FROM entity_mention_generations').pluck().get(), 0);
  });
}
