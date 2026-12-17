const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { assertSafeAppRoot, runCleanup } = require('./scripts/uninstall-cleanup.cjs');

function makeApp() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'uninstall-cleanup-'));
  const app = path.join(base, 'app');
  const write = (relative, body = 'x') => {
    const target = path.join(app, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  };
  for (let index = 0; index < 120; index++) {
    write(path.join('packages', 'api', `file-${index}.txt`));
  }
  for (let index = 0; index < 12; index++) {
    write(path.join('packages', 'api', 'node_modules', `dep-${index}.txt`));
  }
  write('desktop-dist/Clowder AI.exe', 'stub');
  write('node/node.exe', 'stub');
  write('bundled/archives/electron.tar.gz', 'stub');
  write('node_modules/.runtime-lock.json', '{}');
  write('user-state/history.json', '{"keep":true}');
  write('user-state/threads/one.json', '{"keep":"thread"}');
  write('desktop-instance.json', '{"CAT_CAFE_DESKTOP_INSTANCE_ROOT":"x"}');
  write('desktop-data-root.json', '{"mode":"install"}');
  return { base, app, write };
}

function parseProgress(lines) {
  return lines
    .filter((line) => line.startsWith('PROGRESS|'))
    .map((line) => {
      const [, percent, module, done, total] = line.split('|');
      return { percent: Number(percent), module, done: Number(done), total: Number(total) };
    });
}

test('removes the extracted payload, reports monotonic progress and preserves user state', () => {
  const { base, app } = makeApp();
  try {
    const lines = [];
    const result = runCleanup(app, { emit: (line) => lines.push(line) });
    assert.equal(result.total > 120, true);
    for (const name of ['packages', 'desktop-dist', 'node', 'bundled', 'node_modules']) {
      assert.equal(fs.existsSync(path.join(app, name)), false, `${name} must be removed`);
    }
    assert.equal(fs.existsSync(path.join(app, 'scripts', 'node_modules')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(app, 'user-state', 'history.json'), 'utf8')), {
      keep: true,
    });
    assert.equal(fs.readFileSync(path.join(app, 'user-state', 'threads', 'one.json'), 'utf8'), '{"keep":"thread"}');
    assert.equal(fs.existsSync(path.join(app, 'desktop-instance.json')), true);
    assert.equal(fs.existsSync(path.join(app, 'desktop-data-root.json')), true);

    const progress = parseProgress(lines);
    assert.equal(progress.length > 0, true);
    assert.equal(progress.at(-1).percent, 100);
    for (let index = 1; index < progress.length; index++) {
      assert.ok(progress[index].percent >= progress[index - 1].percent, 'progress must never move backwards');
    }
    assert.match(lines.at(-1), /^DONE\|/);
    assert.equal(lines.includes('STAGE|unlink|start'), true);
    assert.equal(
      lines.some((line) => line.startsWith('STAGE|packages|start|') && line.endsWith('|132')),
      true,
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test(
  'only removes the scripts/node_modules link and never follows it outside the install',
  { skip: process.platform !== 'win32' },
  () => {
    const { base, app, write } = makeApp();
    const external = path.join(base, 'external-deps');
    fs.mkdirSync(external, { recursive: true });
    fs.writeFileSync(path.join(external, 'keep.txt'), 'external dependency must survive');
    fs.rmSync(path.join(app, 'packages'), { recursive: true, force: true });
    fs.mkdirSync(path.join(app, 'scripts'), { recursive: true });
    fs.symlinkSync(external, path.join(app, 'scripts', 'node_modules'), 'junction');
    try {
      runCleanup(app, { emit: () => {} });
      assert.equal(fs.existsSync(path.join(app, 'scripts', 'node_modules')), false);
      assert.equal(fs.readFileSync(path.join(external, 'keep.txt'), 'utf8'), 'external dependency must survive');
    } finally {
      fs.rmSync(path.join(app, 'scripts', 'node_modules'), { force: true });
      fs.rmSync(base, { recursive: true, force: true });
    }
  },
);

test('dry run counts the payload without deleting it', () => {
  const { base, app } = makeApp();
  try {
    const lines = [];
    runCleanup(app, { dryRun: true, emit: (line) => lines.push(line) });
    assert.equal(fs.existsSync(path.join(app, 'packages', 'api', 'file-0.txt')), true);
    assert.equal(fs.existsSync(path.join(app, 'desktop-dist', 'Clowder AI.exe')), true);
    assert.equal(parseProgress(lines).at(-1).percent, 100);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('skips the running bundled Node executable and leaves the final file to Inno fallback', () => {
  const { base, app } = makeApp();
  try {
    const runningNode = path.join(app, 'node', 'node.exe');
    const lines = [];
    const result = runCleanup(app, { runningNode, emit: (line) => lines.push(line) });
    assert.equal(result.skipped, 1);
    assert.equal(fs.existsSync(runningNode), true);
    assert.equal(fs.existsSync(path.join(app, 'packages')), false);
    assert.match(
      lines.find((line) => line.startsWith('DONE|')),
      /\|1\|/,
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('rejects relative roots, drive roots and a user-state directory', () => {
  const { base, app } = makeApp();
  try {
    assert.throws(() => assertSafeAppRoot('relative-install'), /absolute/);
    assert.throws(() => assertSafeAppRoot(path.parse(app).root), /drive root/);
    assert.throws(() => assertSafeAppRoot(path.join(app, 'user-state')), /user data/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
