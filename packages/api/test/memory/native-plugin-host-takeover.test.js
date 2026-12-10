import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { memoryDescriptor } from '@clowder-ai/plugin-memory-contract';
import Fastify from 'fastify';
import { resolveMemoryDataLocations } from '../../dist/config/memory-data-locations.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { EntityRegistryStore } from '../../dist/domains/memory/EntityRegistry.js';
import { EventMemoryStore } from '../../dist/domains/memory/EventMemoryStore.js';
import { HostedProjectIndex } from '../../dist/domains/memory/HostedProjectIndex.js';
import { runMemoryProjection, runMemoryRead } from '../../dist/domains/memory/MemoryProcess.js';
import { openVectorGeneration } from '../../dist/domains/memory/open-vector-generation.js';
import { PublishedDocumentIndex } from '../../dist/domains/memory/PublishedDocumentIndex.js';
import { PublishedDocumentSource } from '../../dist/domains/memory/PublishedDocumentSource.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import {
  MEMORY_HOST_REQUIRED_OPERATIONS,
  MemoryPluginHost,
} from '../../dist/domains/plugin/host-surface/memory/memory-plugin-host.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../../dist/domains/plugin/index.js';
import { prepareHostInitialPlugins } from '../../dist/domains/plugin/manager/initial-plugin-installation.js';
import { memoryRoutes } from '../../dist/routes/memory.js';
import { createMemoryRouteProvider } from '../../dist/routes/memory-route-provider.js';
import { registerMemorySearchRoutes } from '../../dist/routes/memory-search.js';
import { catalogEntry, manifest, packageArchive } from '../plugin-official-package-installer.fixture.js';

const pluginId = 'official.memory';
const packageName = '@clowder-ai/memory-plugin';
const ownerUserId = 'owner';
const headers = { 'x-cat-cafe-user': ownerUserId };
const require = createRequire(import.meta.url);
const sourceRevisionSql = 'SELECT revision FROM memory_source_revision WHERE id=1';
const nativeAddon = join(
  dirname(require.resolve('better-sqlite3/package.json')),
  'build',
  'Release',
  'better_sqlite3.node',
);
const matterStoreModule = new URL('../../dist/domains/memory/matters/MatterMemoryStore.js', import.meta.url).href;

async function memoryArchive() {
  const packageManifest = manifest({
    pluginId,
    name: 'Memory',
    version: '0.1.0-candidate.44',
    signals: undefined,
    features: [{ id: 'memory', name: 'Memory', resources: [], capabilities: [] }],
    runtime: { transport: 'builtin', entrypoint: 'dist/entrypoint.js', dataDirectory: 'memory' },
  });
  const descriptor = { ...memoryDescriptor(), operations: MEMORY_HOST_REQUIRED_OPERATIONS };
  const archive = await packageArchive({
    packageManifest,
    includeSchema: false,
    extraFiles: {
      'package.json': JSON.stringify({ name: packageName, version: packageManifest.version, type: 'module' }),
      'native/fixture.node': await readFile(nativeAddon),
      'dist/entrypoint.js': `
        import { fileURLToPath } from 'node:url';
        import Database from ${JSON.stringify(pathToFileURL(require.resolve('better-sqlite3')).href)};
        import { MatterMemoryStore } from ${JSON.stringify(matterStoreModule)};
        const nativeBinding = fileURLToPath(new URL('../native/fixture.node', import.meta.url));
        export default { create() { return { async start(host) {
          const probe = new Database(host.memoryDatabase.canonicalPath, { nativeBinding, readonly: true });
          probe.prepare('SELECT revision FROM memory_source_revision WHERE id = 1').pluck().get();
          probe.close();
          const evidence = new Database(host.memoryDatabase.canonicalPath, { nativeBinding });
          const events = new Database(host.memoryData.eventDbPath, { nativeBinding });
          const matters = new MatterMemoryStore(evidence);
          const journals = [evidence, events].map(db => db.pragma('journal_mode = WAL', { simple: true }));
          events.exec('CREATE TABLE IF NOT EXISTS fixture_memory_kv (key TEXT PRIMARY KEY, body TEXT NOT NULL)');
          const opened = { pid: process.pid, journals, evidence: evidence.name, events: events.name };
          return { actions: {
            'memory.describe': () => (${JSON.stringify(descriptor)}),
            async 'memory.dispatch'({operation, input}) {
              if (operation === 'kv.get') {
                if (input.key === 'native-open') return { key: input.key, value: JSON.stringify(opened), threadId: input.threadRef, updatedBy: 'user', updatedAt: 1 };
                const data = events.prepare('SELECT body FROM fixture_memory_kv WHERE key=?').pluck().get(input.key);
                return data === undefined ? null : JSON.parse(data);
              }
              if (operation !== 'kv.put') throw Error('Unexpected test operation: ' + operation);
              const { key, value, updatedBy, threadRef } = input;
              const row = { key, value, threadId: threadRef, updatedBy, updatedAt: 1 };
              events.prepare('INSERT INTO fixture_memory_kv VALUES(?, ?)').run(key, JSON.stringify(row));
              const { matter } = matters.write('owner', 'user:owner',
                { operation: 'create', requestId: 'new-matter', title: 'Persistent fixture', description: 'Cold startup', sources: [] }, []);
              matters.write('owner', 'user:owner',
                { operation: 'retire', requestId: 'retire-matter', matterId: matter.matterId, expectedRevision: matter.revision }, []);
              return row;
            },
          }, stop() { events.close(); evidence.close(); } };
        } }; } };`,
    },
  });
  const entry = catalogEntry(archive.integrity, {
    pluginId,
    packageName,
    catalogId: pluginId,
    version: packageManifest.version,
    archiveUrl: 'https://registry.npmjs.org/@clowder-ai/memory-plugin/-/memory-plugin-0.1.0-candidate.44.tgz',
    presentation: { displayName: 'Memory', publisher: 'Clowder AI' },
  });
  return { archive, entry };
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 15_000,
  }).trim();
}

function readSourceRevisionInChild(dbPath) {
  const code = `
    const [sqliteModule, path, sql] = process.argv.slice(1);
    const Database = require(sqliteModule);
    const db = new Database(path, { readonly: true, fileMustExist: true });
    const revision = db.prepare(sql).pluck().get();
    db.close();
    process.stdout.write(JSON.stringify({ pid: process.pid, revision }));
  `;
  return JSON.parse(
    execFileSync(
      process.execPath,
      ['--input-type=commonjs', '-e', code, '--', require.resolve('better-sqlite3'), dbPath, sourceRevisionSql],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 15_000 },
    ),
  );
}

async function publicationFixture(root) {
  const origin = join(root, 'origin.git');
  const author = join(root, 'author');
  const project = join(root, 'project');
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'init', '-b', 'main', author);
  git(root, 'init', '-b', 'main', project);
  git(author, 'remote', 'add', 'origin', origin);
  git(project, 'remote', 'add', 'origin', origin);
  git(author, 'config', 'user.name', 'Publication Fixture');
  git(author, 'config', 'user.email', 'fixture@example.invalid');
  await mkdir(join(author, 'docs/features'), { recursive: true });
  await mkdir(join(project, 'docs/features'), { recursive: true });
  let initialized = false;
  return {
    project,
    async publish(anchor, title) {
      const path = `docs/features/${anchor}-fixture.md`;
      const content = `---\nanchor: ${anchor}\ndoc_kind: spec\n---\n# ${title}\n\npublicationwitness\n`;
      await writeFile(join(author, path), content);
      await writeFile(join(project, path), content);
      git(author, 'add', path);
      git(author, 'commit', '-m', `Publish ${anchor}`);
      git(author, 'push', 'origin', 'main');
      if (!initialized) {
        git(project, 'fetch', 'origin', 'main');
        initialized = true;
      }
      // Only the real publication refresh fetches later revisions.
      return git(author, 'rev-parse', 'HEAD');
    },
  };
}

// The checkpoint also tracks the independently selected Taste revision and policy.
const indexedProjectSha = ({ indexedVersion }) => indexedVersion?.split(/[+:]/u, 1)[0];

async function until(read, message) {
  const deadline = Date.now() + 30_000;
  do {
    const value = await read();
    if (value) return value;
    await wait(20);
  } while (Date.now() < deadline);
  assert.fail(message);
}

let verifiedFixture;
for (const version of [84, 89]) {
  test(
    `V${version} native Memory survives cold startup and yields both WAL databases before Host publication`,
    { timeout: 180_000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'native-memory-takeover-'));
      const { project, publish } = await publicationFixture(root);
      verifiedFixture ??= memoryArchive();
      const { archive, entry } = await verifiedFixture;
      const dbPath = join(root, 'evidence.sqlite');
      const memoryData = {
        ...resolveMemoryDataLocations({ sqlitePath: dbPath, dataDir: join(root, 'data') }),
        eventDbPath: join(root, 'event-memory.sqlite'),
      };
      const catalogProvider = { snapshot: async () => ({ entries: [entry], status: 'fresh', checkedAt: 100 }) };
      let running;
      t.after(async () => {
        await running?.close();
        await rm(root, { recursive: true, force: true });
      });
      const boot = async (seed) => {
        const failures = [];
        const provider = new MemoryPluginHost();
        const vectorDegrades = [];
        const db = new SqliteEvidenceStore(dbPath, undefined, {
          onVectorSearchDegrade: (event) => vectorDegrades.push(event),
        });
        await db.initialize();
        const sqlite = db.getDb();
        const model = { modelId: 'native-memory-fixture', modelRev: '1', dim: 4 };
        const vectors = openVectorGeneration(sqlite, model, { create: true });
        vectors.vectorStore.initMeta(model);
        const embedDeps = {
          ...vectors,
          embedding: {
            isReady: () => true,
            getModelInfo: () => model,
            load: async () => {},
            reprobeIfNeeded: async () => {},
            embed: async (texts) => texts.map(() => new Float32Array([1, 0, 0, 0])),
          },
        };
        const events = new EventMemoryStore(memoryData.eventDbPath);
        await events.initialize();
        if (seed && version === 89) {
          db.getDb().exec(`ALTER TABLE memory_matters ADD COLUMN description_author_role TEXT;
          INSERT INTO schema_version VALUES(89, '2026-12-04T00:00:00.000Z');`);
        }
        assert.equal(db.getDb().prepare('SELECT MAX(version) FROM schema_version').pluck().get(), version);
        if (seed) {
          new EntityRegistryStore(db.getDb()).upsert([
            {
              entityId: 'person:native-fixture',
              type: 'person',
              canonicalName: 'Publication Witness',
              aliases: ['publicationwitness'],
              provenance: [{ source: 'fixture' }],
              updatedAt: '2026-12-04T00:00:00.000Z',
            },
          ]);
        }
        const documents = new PublishedDocumentIndex(new PublishedDocumentSource(project), db);
        const index = new HostedProjectIndex(db, {
          documents,
          sourceRoot: join(project, 'docs'),
          legacy: { owner: provider, excludes: [] },
        });
        index.setEmbedDeps(embedDeps);
        db.setEmbedDeps({ ...embedDeps, mode: 'on' });
        const completedCycles = [];
        provider.onHostMemoryReady(() => {
          documents.markPending();
          documents.start(async () => {
            if (!index.canRebuildOnHost()) return;
            try {
              await index.refreshHostPublication();
              completedCycles.push(indexedProjectSha(documents.getStatus()));
            } catch (error) {
              failures.push(error);
              throw error;
            }
          }, 750);
        });
        const threads = new ThreadStore();
        const runtime = createDormantPluginRuntimeComposition({
          projectRoot: project,
          messageStore: new MessageStore(),
          threadStore: threads,
          threadOwnerUserId: ownerUserId,
          memory: { provider, evidenceDbPath: dbPath, data: memoryData, ephemeral: true },
        });
        const managerRuntime = createPluginManagerRuntimeComposition({
          runtime,
          catalogProvider,
          catalogManifests: [],
          threads,
          fetchOfficialArchive: async () => archive.bytes,
        });
        const { manager } = managerRuntime;
        const app = Fastify();
        await app.register(memoryRoutes, {
          memoryStore: createMemoryRouteProvider(provider),
          deploymentOwnerUserId: ownerUserId,
          threadStore: threads,
        });
        registerMemorySearchRoutes(app, {
          ownerUserId,
          catalog: {
            list: () => [
              { id: 'project:cat-cafe', root: join(project, 'docs'), sensitivity: 'public', status: 'active' },
            ],
          },
          stores: new Map([['project:cat-cafe', db]]),
          searchProjectDocuments: (input, userId, signal) => provider.searchDocuments(input, userId, signal),
          canSearchEmbeddedProjectDocuments: () => provider.canUseHostMemory(),
        });
        return {
          app,
          db,
          runtime,
          manager,
          managerRuntime,
          provider,
          documents,
          index,
          completedCycles,
          failures,
          vectorDegrades,
          async inspectOpen() {
            const response = await app.inject({ url: '/api/memory?threadId=default&key=native-open', headers });
            assert.equal(response.statusCode, 200, response.body);
            return JSON.parse(response.json().value);
          },
          async close() {
            await app.close();
            await runtime.shutdown('test-cold-restart');
            await documents.stop();
            events.close();
            db.close();
          },
        };
      };
      const prior = await publish('F777', 'Native fixture initial publication');
      running = await boot(true);
      await running.index.refreshHostPublication();
      const priorDocument = await running.db.getByAnchor('F777');
      assert.ok(priorDocument, 'the pre-restart publication must actually index the first fixture');
      const initial = await prepareHostInitialPlugins({
        runtime: running.runtime,
        managerRuntime: running.managerRuntime,
        catalog: catalogProvider,
        signal: new AbortController().signal,
        hostListening: Promise.resolve(),
        loadSelection: async () => ({ schemaVersion: 1, plugins: [{ pluginId, enabled: true }] }),
        onFailure: (_id, error) => {
          throw error;
        },
      });
      await initial.activate();
      const installed = (await running.manager.get(pluginId)).plugin;
      assert.equal(installed.live, 'running');
      const { pluginInstanceId } = installed;
      const firstOpen = await running.inspectOpen();
      assert.notEqual(firstOpen.pid, process.pid);
      assert.deepEqual(firstOpen.journals, ['wal', 'wal']);
      assert.equal(firstOpen.evidence, dbPath);
      assert.equal(firstOpen.events, memoryData.eventDbPath);
      const kv = await running.app.inject({
        method: 'POST',
        url: '/api/memory',
        headers,
        payload: { threadId: 'default', key: 'cold-fixture', value: 'preserved', updatedBy: 'user' },
      });
      assert.equal(kv.statusCode, 201, kv.body);
      const matter = running.db.getDb().prepare('SELECT matter_id, revision, status FROM memory_matters').get();
      assert.equal(matter.status, 'retired');
      await running.close();
      running = await boot(false);
      assert.equal(indexedProjectSha(running.documents.getStatus()), prior);
      assert.equal((await running.db.getByAnchor('F777'))?.sourceHash, priorDocument.sourceHash);
      await running.runtime.recoverAfterRestart();
      const restarted = await until(async () => {
        const plugin = (await running.manager.get(pluginId)).plugin;
        return plugin.live === 'running' ? plugin : null;
      }, 'cold Host restart must resume the same Memory inventory');
      assert.equal(restarted.pluginInstanceId, pluginInstanceId);
      const secondOpen = await running.inspectOpen();
      assert.notEqual(secondOpen.pid, process.pid);
      assert.notEqual(secondOpen.pid, firstOpen.pid);
      assert.deepEqual(secondOpen.journals, ['wal', 'wal']);
      assert.deepEqual(
        running.db.getDb().prepare('SELECT matter_id, revision, status FROM memory_matters').get(),
        matter,
      );
      const retainedKv = await running.app.inject({ url: '/api/memory?threadId=default&key=cold-fixture', headers });
      assert.equal(retainedKv.statusCode, 200, retainedKv.body);
      assert.equal(retainedKv.json().value, 'preserved');

      const witnesses = [];
      const processEvents = channel('cat-cafe.memory-process');
      const capture = (event) => witnesses.push(event);
      processEvents.subscribe(capture);
      t.after(() => processEvents.unsubscribe(capture));
      await running.manager.setEnabled(pluginId, { enabled: false, expectedRevision: restarted.lifecycleRevision });
      assert.equal((await running.manager.get(pluginId)).plugin.live, 'stopped');
      assert.throws(() => process.kill(secondOpen.pid, 0), { code: 'ESRCH' });
      assert.equal(running.provider.canUseHostMemory(), true);
      await until(
        () => running.completedCycles.includes(prior),
        'Host must publish the buffered revision after disable',
      );
      // Constructing Host indexing invalidates its vector projection. Prepare it through
      // the ordinary maintenance path after the first publication has bound the builder.
      await running.index.embedMissingDocumentVectors();

      const sourceRevision = () => running.db.getDb().prepare(sourceRevisionSql).pluck().get();
      for (const [anchor, title] of [
        ['F778', 'NativeFirstCycle'],
        ['F779', 'NativeSecondCycle'],
      ]) {
        const before = sourceRevision();
        const offset = witnesses.length;
        const revision = await publish(anchor, title);
        await until(
          () => running.completedCycles.includes(revision),
          `Host publication checkpoint did not reach ${revision}`,
        );
        await until(() => {
          const status = running.documents.getStatus();
          return (
            indexedProjectSha(status) === revision &&
            status.publicationRef === 'origin/main' &&
            status.state === 'up_to_date'
          );
        }, 'Host did not mark the newly committed checkpoint up to date');
        const actual = sourceRevision();
        assert.ok(actual > before);
        assert.equal(
          witnesses.slice(offset).filter(({ kind }) => kind === 'project-mentions').length,
          1,
          'publication must not need a revision-conflict retry',
        );
        const { result: lexical } = await runMemoryRead({
          kind: 'search',
          dbPath,
          query: title,
          flags: {},
          options: { scope: 'docs', mode: 'lexical', depth: 'raw' },
        });
        assert.equal(lexical.meta.degraded, false);
        assert.ok(
          lexical.items.some((item) => item.anchor === anchor),
          JSON.stringify(lexical),
        );
        const searchOffset = witnesses.length;
        const search = await running.app.inject({
          url: `/api/memory/search?q=${title}&type=documents&depth=raw`,
          headers,
        });
        assert.equal(search.statusCode, 200, search.body);
        const result = search.json();
        assert.equal(result.readStatus, 'ready', JSON.stringify({ result, vectorDegrades: running.vectorDegrades }));
        assert.equal(result.groups[0].degraded, false, search.body);
        assert.ok(
          result.groups[0].results.some(({ id }) => id === `project:cat-cafe:${anchor}`),
          search.body,
        );
        const read = witnesses.slice(searchOffset).find(({ kind }) => kind === 'search');
        assert.ok(typeof read?.pid === 'number' && read.pid > 0, 'the real HTTP search must use the read worker');
        assert.notEqual(read.pid, process.pid);
        const projectionOffset = witnesses.length;
        const projection = await runMemoryProjection({
          kind: 'project-mentions',
          dbPath,
          stagingPath: join(root, `${anchor}.sqlite`),
          operation: 'mentions',
          docAnchors: [anchor],
        });
        const projector = witnesses.slice(projectionOffset).find(({ kind }) => kind === 'project-mentions');
        assert.ok(typeof projector?.pid === 'number' && projector.pid > 0, 'the projection must use a worker');
        assert.notEqual(projector.pid, process.pid);
        assert.equal(projection.sourceRevision, actual);
        const independentRead = readSourceRevisionInChild(dbPath);
        assert.ok(Number.isInteger(independentRead.pid) && independentRead.pid > 0);
        assert.notEqual(independentRead.pid, process.pid);
        assert.notEqual(independentRead.pid, projector.pid);
        assert.notEqual(independentRead.pid, read.pid);
        assert.equal(independentRead.revision, actual);
        assert.equal(sourceRevision(), actual);
        assert.equal(running.db.getDb().prepare('SELECT count(*) FROM entity_mention_generations').pluck().get(), 0);
      }
      assert.deepEqual(running.failures, []);
    },
  );
}
