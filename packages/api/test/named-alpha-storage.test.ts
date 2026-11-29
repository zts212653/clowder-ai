import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { namedAlphaEnvironment } from '../../../scripts/lib/alpha-coordinates.mjs';
import type { NamedAlphaCoordinates } from '../src/config/alpha-coordinates.js';
import { validateNamedAlphaStorage } from '../src/config/named-alpha-storage.js';
import { resolveMemoryStoragePaths } from '../src/utils/memory-paths.js';

function fixture(t: { after(callback: () => void): void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'alpha-storage-admission-')));
  // macOS tmpdir is an alias; the launcher tuple uses physical roots.
  const mainRoot = join(root, 'main');
  const alphaRoot = join(root, 'alpha');
  for (const path of [mainRoot, alphaRoot]) {
    mkdirSync(join(path, 'docs'), { recursive: true });
    writeFileSync(join(path, 'pnpm-workspace.yaml'), 'packages: []\n');
  }
  mkdirSync(join(alphaRoot, '.cat-cafe'), { recursive: true });
  const coordinates: NamedAlphaCoordinates = {
    v: 1,
    instance: 'synthetic',
    mainRoot,
    alphaRoot,
    branch: 'alpha/synthetic-main-sync',
    targetSha: 'a'.repeat(40),
    ports: { frontend: 5511, api: 5512, preview: 5611, redis: 15398 },
  };
  const env = { ...namedAlphaEnvironment(coordinates) };
  const data = join(alphaRoot, '.cat-cafe');
  const outside = join(root, 'outside');
  mkdirSync(outside);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, coordinates, env, data, outside };
}

test('named admission and the factory share private knowledge roots; ordinary runtime keeps its home defaults', (t) => {
  const f = fixture(t);
  const plan = validateNamedAlphaStorage(f.coordinates, f.env);
  const paths = resolveMemoryStoragePaths({ dataDir: f.data }, f.env, f.outside);
  assert.equal(plan.inputs.skills, paths.skillsRoot);
  assert.equal(plan.inputs.memory, paths.memoryRoot);
  assert.equal(plan.inputs.distilled, paths.distilledRoot);
  assert.equal(paths.memoryRoot, join(f.data, 'memory-inputs/projects'));
  assert.equal(resolveMemoryStoragePaths({}, {}, f.outside).memoryRoot, join(f.outside, '.claude/projects'));
  assert.equal(plan.inputs.docs, join(f.coordinates.mainRoot, 'docs'), 'canonical workspace docs remain legal');
  assert.equal(Object.keys(plan.databases).length, 6);
  for (const path of Object.values(plan.databases)) assert.ok(path.startsWith(`${f.data}/`));
});

for (const [name, variable] of [
  ['evidence', 'EVIDENCE_DB'],
  ['event', 'EVENT_MEMORY_DB'],
  ['global', 'GLOBAL_KNOWLEDGE_DB'],
  ['world', 'WORLD_DB'],
  ['task outcome', 'TASK_OUTCOME_DB'],
  ['listen', 'LISTEN_MODE_DB'],
]) {
  test(`${name} database refuses an inherited outside path or a dangling file link before creation`, (t) => {
    const f = fixture(t);
    assert.throws(
      () => validateNamedAlphaStorage(f.coordinates, { ...f.env, [variable]: join(f.outside, 'db') }),
      /outside/,
    );
    symlinkSync(join(f.outside, 'not-created.sqlite'), f.env[variable]);
    assert.throws(() => validateNamedAlphaStorage(f.coordinates, f.env), /symbolic link/);
  });
}

test('a dangling database parent and linked SQLite WAL cannot escape the private root', (t) => {
  const f = fixture(t);
  symlinkSync(join(f.outside, 'not-created'), join(f.data, 'dbs'));
  assert.throws(
    () => validateNamedAlphaStorage(f.coordinates, { ...f.env, EVIDENCE_DB: join(f.data, 'dbs/main.sqlite') }),
    /symbolic link/,
  );
  symlinkSync(join(f.outside, 'wal'), `${f.env.EVIDENCE_DB}-wal`);
  assert.throws(() => validateNamedAlphaStorage(f.coordinates, f.env), /symbolic link/);
});

for (const input of [
  'memory-inputs/skills',
  'memory-inputs/projects',
  'distilled-truths',
  'profiles/default-user',
  'transcripts',
]) {
  test(`source ${input} rejects both a linked root and links nested inside a regular directory`, (t) => {
    const f = fixture(t);
    const path = join(f.data, input);
    mkdirSync(resolve(path, '..'), { recursive: true });
    symlinkSync(f.outside, path);
    assert.throws(() => validateNamedAlphaStorage(f.coordinates, f.env), /escapes/);
    rmSync(path);
    mkdirSync(join(path, 'synthetic'), { recursive: true });
    writeFileSync(join(f.outside, 'fixture.md'), '# Synthetic outside input');
    symlinkSync(join(f.outside, 'fixture.md'), join(path, 'synthetic/SKILL.md'));
    assert.throws(() => validateNamedAlphaStorage(f.coordinates, f.env), /escapes/);
    rmSync(join(path, 'synthetic/SKILL.md'));
    symlinkSync(f.outside, join(path, 'child'));
    assert.throws(() => validateNamedAlphaStorage(f.coordinates, f.env), /escapes/);
  });
}

test('DOCS_ROOT permits canonical read-only knowledge or private synthetic docs, and rejects unrelated roots and nested links', (t) => {
  const f = fixture(t);
  assert.throws(() => validateNamedAlphaStorage(f.coordinates, { ...f.env, DOCS_ROOT: f.outside }), /outside/);
  const docs = join(f.data, 'synthetic-docs');
  mkdirSync(docs);
  writeFileSync(join(docs, 'guide.md'), '# Synthetic Alpha guide');
  assert.equal(validateNamedAlphaStorage(f.coordinates, { ...f.env, DOCS_ROOT: docs }).inputs.docs, docs);
  symlinkSync(join(f.outside, 'missing.md'), join(f.coordinates.mainRoot, 'docs/dangling.md'));
  assert.throws(() => validateNamedAlphaStorage(f.coordinates, f.env), /ENOENT/);
});

test('derived personal/profile/external libraries are private and external source manifests are checked before scanning', (t) => {
  const f = fixture(t);
  const profile = join(f.data, 'profiles/default-user');
  const library = join(f.data, 'library');
  mkdirSync(profile, { recursive: true });
  mkdirSync(library);
  const collection = { id: 'research:fixture', kind: 'research', root: join(f.coordinates.mainRoot, 'docs') };
  writeFileSync(join(library, 'collections.json'), JSON.stringify([collection]));
  const plan = validateNamedAlphaStorage(f.coordinates, f.env);
  assert.deepEqual(
    plan.derivedLibraries.map((item) => item.id),
    ['domain:personal-memory', 'domain:user-profile', 'world:diary', 'research:fixture'],
  );
  for (const item of plan.derivedLibraries) assert.ok(item.database.startsWith(`${library}/`));
  symlinkSync(f.outside, join(library, 'research-fixture'));
  assert.throws(() => validateNamedAlphaStorage(f.coordinates, f.env), /symbolic link/);
  rmSync(join(library, 'research-fixture'));
  writeFileSync(join(library, 'collections.json'), JSON.stringify([{ ...collection, root: f.outside }]));
  assert.throws(() => validateNamedAlphaStorage(f.coordinates, f.env), /outside/);
});
