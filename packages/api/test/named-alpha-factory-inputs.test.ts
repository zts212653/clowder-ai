import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { namedAlphaEnvironment } from '../../../scripts/lib/alpha-coordinates.mjs';

if (process.argv.includes('--factory-probe')) {
  const { createMemoryServices } = await import('../src/domains/memory/factory.js');
  const dataDir = process.env.CAT_CAFE_DATA_DIR;
  assert.ok(dataDir);
  const services = await createMemoryServices({
    type: 'sqlite',
    dataDir,
    sqlitePath: process.env.EVIDENCE_DB,
    docsRoot: join(dataDir, 'docs'),
    markersDir: join(dataDir, 'markers'),
    transcriptDataDir: process.env.TRANSCRIPT_DATA_DIR,
    privateUserId: 'default-user',
    includeRosterEntitySeeds: false,
    embed: { embedMode: 'off' },
  });
  try {
    await services.globalIndexBuilder?.rebuild();
    await services.indexBuilder?.rebuild();
    const rows = services.globalStore?.getDb().prepare('SELECT anchor FROM evidence_docs ORDER BY anchor').all();
    process.stdout.write(
      `${JSON.stringify({
        rows,
        personalRoot: services.catalog?.get('domain:personal-memory')?.root,
        sessions: services.store
          .getDb()
          .prepare("SELECT anchor, keywords FROM evidence_docs WHERE kind = 'session'")
          .all(),
      })}\n`,
    );
  } finally {
    const stores = new Set([services.store, services.globalStore, ...(services.collectionStores?.values() ?? [])]);
    for (const store of stores) store?.close?.();
  }
} else {
  test('real factory rebuild reads synthetic named inputs and never imports the separate synthetic home', (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'named-factory-inputs-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, 'home');
    const data = join(root, 'alpha/.cat-cafe');
    const write = (path: string, body: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
    };
    for (const [input, label] of [
      [join(home, '.claude'), 'outside'],
      [join(data, 'memory-inputs'), 'private'],
    ]) {
      write(join(input, `skills/${label}/SKILL.md`), `---\nname: ${label}\n---\n# Synthetic ${label} skill`);
      write(
        join(input, `projects/${label}/memory/fixture.md`),
        `---\ntype: reference\n---\n# Synthetic ${label} memory`,
      );
    }
    write(join(data, 'docs/features/fixture.md'), '# Synthetic admitted document');
    write(
      join(data, 'transcripts/threads/thread_private/cat_private/sessions/session_private/digest.extractive.json'),
      JSON.stringify({
        sessionId: 'session_private',
        threadId: 'thread_private',
        catId: 'cat_private',
        seq: 1,
        time: { createdAt: 0, sealedAt: 1000 },
        invocations: [{ toolNames: ['synthetic-private-tool'] }],
      }),
    );
    const result = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url), '--factory-probe'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: {
        ...process.env,
        ...namedAlphaEnvironment({
          v: 1,
          instance: 'factory-fixture',
          mainRoot: join(root, 'main'),
          alphaRoot: join(root, 'alpha'),
          branch: 'alpha/factory-fixture-main-sync',
          targetSha: 'a'.repeat(40),
          ports: { frontend: 5511, api: 5512, preview: 5611, redis: 15398 },
        }),
        HOME: home,
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const lastLine = result.stdout.trim().split('\n').at(-1);
    assert.ok(lastLine);
    const observed = JSON.parse(lastLine) as {
      rows: { anchor: string }[];
      personalRoot: string;
      sessions: { keywords: string }[];
    };
    assert.equal(observed.personalRoot, join(data, 'memory-inputs/projects'));
    assert.ok(observed.rows.some((row: { anchor: string }) => row.anchor === 'global:skill/private'));
    assert.ok(observed.rows.some((row: { anchor: string }) => row.anchor === 'global:memory/private/fixture'));
    assert.ok(observed.rows.every((row: { anchor: string }) => !row.anchor.includes('outside')));
    assert.ok(observed.sessions.some((row) => row.keywords.includes('synthetic-private-tool')));
    assert.match(readFileSync(join(home, '.claude/skills/outside/SKILL.md'), 'utf8'), /Synthetic outside/);
  });

  test('the final native bootstrap refuses missing coordinates before importing production API', () => {
    const env = { ...process.env };
    delete env.CAT_CAFE_ALPHA_COORDINATES;
    delete env.NODE_OPTIONS;
    delete env.npm_config_node_options;
    const result = spawnSync(process.execPath, ['dist/bootstrap/named-alpha.js'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(result.status, 78, result.stderr);
    assert.match(result.stderr, /requires launcher-owned coordinates/);
    assert.doesNotMatch(result.stdout, /F102|API admission .*pid|Listening/);
  });
}
