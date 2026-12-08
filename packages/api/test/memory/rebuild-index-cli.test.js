/**
 * F102 Phase B: rebuild-index CLI + auto-create tests
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';

describe('offline index fixtures', () => {
  let tmpDir;
  let docsDir;
  let dbPath;

  beforeEach(() => {
    tmpDir = join(tmpdir(), `f102-cli-${randomUUID().slice(0, 8)}`);
    docsDir = join(tmpDir, 'docs');
    dbPath = join(tmpDir, 'data', 'evidence.sqlite');
    mkdirSync(join(docsDir, 'features'), { recursive: true });
    mkdirSync(join(tmpDir, 'data'), { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('auto-creates evidence.sqlite on first initialize', async () => {
    assert.equal(existsSync(dbPath), false, 'DB should not exist yet');

    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
    const store = new SqliteEvidenceStore(dbPath);
    await store.initialize();

    assert.equal(existsSync(dbPath), true, 'DB should be created');
    assert.equal(await store.health(), true);

    store.close();
  });

  it('rebuild-index indexes docs and creates consistent FTS', async () => {
    writeFileSync(
      join(docsDir, 'features', 'F042.md'),
      `---
feature_ids: [F042]
topics: [prompt, skills]
doc_kind: spec
---

# F042: Prompt Engineering Audit

Content about prompt engineering.
`,
    );

    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
    const { IndexBuilder } = await import('../../dist/domains/memory/IndexBuilder.js');

    const store = new SqliteEvidenceStore(dbPath);
    await store.initialize();

    const builder = new IndexBuilder(store, docsDir);
    const result = await builder.rebuild();

    assert.equal(result.docsIndexed, 1);

    const item = await store.getByAnchor('F042');
    assert.ok(item);
    assert.equal(item.title, 'F042: Prompt Engineering Audit');

    const consistency = await builder.checkConsistency();
    assert.equal(consistency.ok, true);

    store.close();
  });

  it('second rebuild skips unchanged docs (hash-based)', async () => {
    writeFileSync(
      join(docsDir, 'features', 'F001.md'),
      `---
feature_ids: [F001]
doc_kind: spec
---

# F001: Test
`,
    );

    const { SqliteEvidenceStore } = await import('../../dist/domains/memory/SqliteEvidenceStore.js');
    const { IndexBuilder } = await import('../../dist/domains/memory/IndexBuilder.js');

    const store = new SqliteEvidenceStore(dbPath);
    await store.initialize();
    const builder = new IndexBuilder(store, docsDir);

    const r1 = await builder.rebuild();
    assert.equal(r1.docsIndexed, 1);

    const r2 = await builder.rebuild();
    assert.equal(r2.docsSkipped, 1);
    assert.equal(r2.docsIndexed, 0);

    store.close();
  });
});

it('the rebuild CLI forwards the Owner request and cannot write local evidence', async () => {
  const { LibraryCatalog } = await import('../../dist/domains/memory/LibraryCatalog.js');
  const { MemoryProviderCallError } = await import(
    '../../dist/domains/plugin/host-surface/memory/memory-plugin-host.js'
  );
  const { sessionAuthPlugin, sessionRoute } = await import('../../dist/infrastructure/session-auth.js');
  const { libraryRoutes } = await import('../../dist/routes/library.js');
  const root = join(tmpdir(), 'online-index-cli-' + randomUUID());
  mkdirSync(join(root, 'data'), { recursive: true });
  const path = join(root, 'data', 'evidence.sqlite');
  const bytes = Buffer.from('the CLI must not open this path');
  writeFileSync(path, bytes);
  const app = Fastify();
  try {
    await app.register(cookie);
    await app.register(sessionAuthPlugin);
    await app.register(sessionRoute, { ownerUserId: 'index-cli-owner' });
    const project = 'project:cat-cafe';
    const catalog = new LibraryCatalog();
    catalog.register({
      id: project,
      kind: 'project',
      name: 'project',
      displayName: 'Fixture',
      root,
      status: 'active',
      sensitivity: 'internal',
      scannerLevel: 0,
      indexPolicy: { autoRebuild: true },
      reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: false },
      createdAt: '2026-11-30T00:00:00Z',
      updatedAt: '2026-11-30T00:00:00Z',
    });
    const calls = [];
    let enabled = true;
    await app.register(libraryRoutes, {
      catalog,
      stores: new Map([[project, {}]]),
      privateOwnerUserId: 'index-cli-owner',
      indexBuilder: {
        async rebuild(options) {
          calls.push(options);
          if (!enabled) throw new MemoryProviderCallError('not_started');
          return { docsIndexed: 2, docsSkipped: 1, durationMs: 1 };
        },
      },
    });
    const addr = await app.listen({ host: '127.0.0.1', port: 0 });
    const child = () =>
      promisify(execFile)(
        process.execPath,
        [fileURLToPath(new URL('../../dist/scripts/rebuild-index.js', import.meta.url)), '--force'],
        {
          cwd: root,
          env: {
            ...process.env,
            API_SERVER_PORT: new URL(addr).port,
            LOG_DIR: join(root, 'logs'),
            CAT_CAFE_DATA_DIR: join(root, 'data'),
          },
          timeout: 15000,
          windowsHide: true,
        },
      );

    const result = await child();
    assert.match(result.stdout, /Project index rebuilt/);
    assert.deepEqual(calls, [{ force: true }]);
    assert.deepEqual(readFileSync(path), bytes);

    enabled = false;
    await assert.rejects(child(), (error) => error.code === 1 && /HTTP 503/.test(error.stdout + error.stderr));
    assert.equal(catalog.get(project).status, 'active');
    assert.deepEqual(readFileSync(path), bytes);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
