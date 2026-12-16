const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, test } = require('node:test');

let readFrozenRuntimeInputs;
before(async () => {
  ({ readFrozenRuntimeInputs } = await import('./scripts/frozen-runtime-inputs.mjs'));
});

function sourceDirectory(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const source = fs.mkdtempSync(path.join(parent, 'frozen-runtime-inputs-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(source)), parent);
    fs.rmSync(source, { recursive: true, force: true });
  });
  return source;
}

test('reads every tracked runtime input beyond 1 MiB without adding untracked or unrelated files', async (t) => {
  const source = sourceDirectory(t);
  execFileSync('git', ['init', '-q'], { cwd: source });
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: source, input: 'fixture' })
    .toString()
    .trim();
  const runtime = [
    ...Array.from(
      { length: 9000 },
      (_, index) => `packages/web/src/${String(index).padStart(5, '0')}-${'x'.repeat(120)}.ts`,
    ),
    'packages/web/src/猫猫 空格.ts',
    'scripts/setup.mjs',
    'patches/fix.patch',
  ];
  assert.ok(Buffer.byteLength(`${runtime.join('\0')}\0`) > 1024 * 1024);
  const tracked = [...runtime, 'docs/design.md', 'packages-archive/not-a-runtime-input.ts'];
  execFileSync('git', ['update-index', '-z', '--index-info'], {
    cwd: source,
    input: tracked.map((relative) => `100644 ${blob}\t${relative}\0`).join(''),
  });
  fs.mkdirSync(path.join(source, 'packages'));
  fs.writeFileSync(path.join(source, 'packages/untracked.txt'), 'not in the index');
  const actual = await readFrozenRuntimeInputs(source);
  assert.equal(actual.length, runtime.length);
  assert.deepEqual(new Set(actual), new Set(runtime));
});

test('reads prepared release inventory without a Git checkout and keeps the runtime path scope', async (t) => {
  const source = sourceDirectory(t);
  const runtime = ['packages/api/src/index.ts', 'scripts/setup.mjs', 'patches/fix.patch'];
  fs.writeFileSync(path.join(source, '.build-input-files.json'), JSON.stringify([...runtime, 'docs/design.md']));
  assert.deepEqual(await readFrozenRuntimeInputs(source), runtime);
});

const SOURCE_PLUGIN_ROOT = 'packages/api/src/domains/plugin';
const SOURCE_FEATURE_RECEIPT = `${SOURCE_PLUGIN_ROOT}/bundled-feature-archive-inputs.json`;
const DIST_FEATURE_RECEIPT = 'packages/api/dist/domains/plugin/bundled-feature-archive-inputs.json';
const SOURCE_FEEDBACK_ARCHIVES = [
  `${SOURCE_PLUGIN_ROOT}/bundled-packages/official.feedback/0.1.1-alpha.2/package.tgz`,
  `${SOURCE_PLUGIN_ROOT}/bundled-packages/official.feedback-intern/0.1.0-alpha.1/package.tgz`,
];

function assertSourceFeedbackArchivesAreNotCopied(actual) {
  assert.equal(
    actual.some((relative) => relative.startsWith(`${SOURCE_PLUGIN_ROOT}/bundled-packages/`)),
    false,
    'source bundled-packages archives must not be copied into the frozen runtime second time',
  );
  assert.equal(
    actual.includes(SOURCE_FEATURE_RECEIPT),
    false,
    'the source feedback variant receipt must not be copied into the frozen runtime',
  );
}

test('git inventory does not mix source feedback archives into the frozen runtime', async (t) => {
  const source = sourceDirectory(t);
  execFileSync('git', ['init', '-q'], { cwd: source });
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: source, input: 'fixture' })
    .toString()
    .trim();
  const tracked = [
    `${SOURCE_PLUGIN_ROOT}/bundled-plugin-definitions.ts`,
    ...SOURCE_FEEDBACK_ARCHIVES,
    SOURCE_FEATURE_RECEIPT,
    DIST_FEATURE_RECEIPT,
    'docs/design.md',
  ];
  execFileSync('git', ['update-index', '-z', '--index-info'], {
    cwd: source,
    input: tracked.map((relative) => `100644 ${blob}\t${relative}\0`).join(''),
  });
  const actual = await readFrozenRuntimeInputs(source);
  assert.ok(actual.includes(`${SOURCE_PLUGIN_ROOT}/bundled-plugin-definitions.ts`));
  assertSourceFeedbackArchivesAreNotCopied(actual);
});

test('prepared release inventory does not mix source feedback archives into the frozen runtime', async (t) => {
  const source = sourceDirectory(t);
  fs.writeFileSync(
    path.join(source, '.build-input-files.json'),
    JSON.stringify([
      `${SOURCE_PLUGIN_ROOT}/bundled-plugin-definitions.ts`,
      ...SOURCE_FEEDBACK_ARCHIVES,
      SOURCE_FEATURE_RECEIPT,
      DIST_FEATURE_RECEIPT,
      'docs/design.md',
    ]),
  );
  const actual = await readFrozenRuntimeInputs(source);
  assert.ok(actual.includes(`${SOURCE_PLUGIN_ROOT}/bundled-plugin-definitions.ts`));
  assertSourceFeedbackArchivesAreNotCopied(actual);
});

test('rejects a failed Git enumeration instead of silently returning an empty artifact inventory', async (t) => {
  const source = sourceDirectory(t);
  await assert.rejects(async () => readFrozenRuntimeInputs(source), /not a git repository|exit/i);
});
