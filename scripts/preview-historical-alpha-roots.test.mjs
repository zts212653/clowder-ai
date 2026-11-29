import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { recordedAlphaCheckoutRoots } from './lib/preview-recorded-alpha-configuration.mjs';
import { isQuiescentHistoricalPredecessor } from './lib/preview-standard-alpha-predecessor.mjs';

const main = '/uncreated-f306-legacy/cat-cafe';
const alpha = '/uncreated-f306-legacy/cat-cafe-alpha';
const custom = '/uncreated-f306-custom/alpha';
const current = { startedAt: '2026-11-19T00:00:00Z', cwd: main };
function quiet(cwd, command, active = []) {
  return isQuiescentHistoricalPredecessor(
    { stateDir: '/unused-f306' },
    current,
    'cccccccccccccccc',
    { startedAt: '2026-08-25T00:00:00Z', pid: 900000881, origin: 'detached', cwd, command },
    { isRunning: () => false, groupRunning: () => false, readCwds: () => active },
  );
}
const processAt = (cwd) => [{ pid: 900000882, cwd }];

test('a different physical checkout named cat-cafe retains its own cwd observation', () => {
  const cwd = '/uncreated-foreign/cat-cafe';
  const command = ['pnpm', 'alpha:start', '--env-file', '.env'];
  assert.deepEqual(recordedAlphaCheckoutRoots(command, cwd, main), [cwd, '/uncreated-foreign/cat-cafe-alpha']);
  assert.equal(quiet(cwd, command, processAt(`${cwd}/unlistening-build`)), false);
});

test('missing current-main context cannot exempt a historical cwd by basename', () => {
  const command = ['pnpm', 'alpha:start'];
  assert.deepEqual(recordedAlphaCheckoutRoots(command, main), [main, alpha]);
  assert.equal(
    isQuiescentHistoricalPredecessor(
      { stateDir: '/unused-f306' },
      { startedAt: current.startedAt },
      'cccccccccccccccc',
      { startedAt: '2026-08-25T00:00:00Z', pid: 900000881, origin: 'detached', cwd: main, command },
      { isRunning: () => false, groupRunning: () => false, readCwds: () => processAt(main) },
    ),
    false,
  );
});

for (const args of [['--daemon'], ['--dir', custom]]) {
  test(`direct historical first separator forwards start-dev arguments: ${args[0]}`, () => {
    const command = ['scripts/alpha-worktree.sh', 'start', '--', ...args];
    assert.deepEqual(recordedAlphaCheckoutRoots(command, main, main), [alpha]);
    assert.equal(quiet(main, command, processAt(main)), true);
    assert.equal(quiet(main, command, processAt(`${alpha}/build`)), false);
  });
}

test('direct historical options before the child separator retain the derived Alpha tree', () => {
  const command = ['scripts/alpha-worktree.sh', 'start', '--env-file', '.env', '--', '--daemon'];
  assert.deepEqual(recordedAlphaCheckoutRoots(command, main, main), [alpha]);
  assert.equal(quiet(main, command, processAt(main)), true);
  assert.equal(quiet(main, command, processAt(`${alpha}/build`)), false);
});

test('a physical alias of the actual shared main uses its physical Alpha resource parent', (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'f306-shared-main-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const physicalMain = join(directory, 'cat-cafe');
  const physicalAlpha = join(directory, 'cat-cafe-alpha');
  const alias = join(directory, 'alias-parent', 'cat-cafe');
  mkdirSync(physicalMain);
  mkdirSync(join(directory, 'alias-parent'));
  symlinkSync(physicalMain, alias);
  const command = ['pnpm', 'alpha:start'];
  const logicalAlpha = join(directory, 'alias-parent/cat-cafe-alpha');
  assert.deepEqual(recordedAlphaCheckoutRoots(command, alias, physicalMain), [physicalAlpha, logicalAlpha]);
  for (const [cwd, script] of [
    [alias, physicalMain],
    [physicalMain, alias],
  ])
    assert.deepEqual(recordedAlphaCheckoutRoots([`${script}/scripts/alpha-worktree.sh`, 'start'], cwd, physicalMain), [
      ...new Set([physicalAlpha, join(dirname(script), 'cat-cafe-alpha')]),
    ]);
  const check = (active) =>
    isQuiescentHistoricalPredecessor(
      { stateDir: '/unused-f306', cwd: physicalMain },
      { ...current, cwd: physicalMain },
      'cccccccccccccccc',
      { startedAt: '2026-08-25T00:00:00Z', pid: 900000881, origin: 'detached', cwd: alias, command },
      { isRunning: () => false, groupRunning: () => false, readCwds: () => active },
    );
  assert.equal(check(processAt(physicalMain)), true);
  assert.equal(check(processAt(`${physicalAlpha}/build`)), false);
  assert.equal(check(processAt(`${logicalAlpha}/build`)), false);
});

for (const [label, command] of [
  ['pnpm', ['pnpm', 'alpha:start', '--env-file', '/not-opened/env-source.sh']],
  ['pnpm separator', ['pnpm', 'alpha:start', '--', '--env-file', '.env.local']],
  ['direct', [`${main}/scripts/alpha-worktree.sh`, 'start', '--env-file', '.env.local']],
  ['env direct', ['/usr/bin/env', 'EXAMPLE=literal', 'scripts/alpha-worktree.sh', 'start', '--env-file', '.env']],
]) {
  test(`legacy ${label} observes the derived Alpha build tree`, () => {
    assert.equal(quiet(main, command, processAt(`${alpha}/build`)), false);
  });
  test(`legacy ${label} does not attribute the shared main caller to the old Alpha`, () => {
    assert.deepEqual(recordedAlphaCheckoutRoots(command, main, main), [alpha]);
    assert.equal(quiet(main, command, processAt(main)), true);
  });
}

for (const [label, command] of [
  ['absolute --dir', ['pnpm', 'alpha:start', '--dir', custom]],
  ['relative --dir', ['pnpm', 'alpha:start', '--dir', '../../uncreated-f306-custom/alpha']],
  ['CAT_CAFE_ALPHA_DIR', ['env', `CAT_CAFE_ALPHA_DIR=${custom}`, 'pnpm', 'alpha:start']],
  ['CAT_CAFE_MAIN_TEST_DIR', ['/usr/bin/env', `CAT_CAFE_MAIN_TEST_DIR=${custom}`, 'pnpm', 'alpha:start']],
]) {
  test(`legacy ${label} observes both explicit and default directories`, () => {
    assert.deepEqual(recordedAlphaCheckoutRoots(command, main, main).sort(), [alpha, custom].sort());
    assert.equal(quiet(main, command, processAt(`${custom}/build`)), false);
    assert.equal(quiet(main, command, processAt(`${alpha}/build`)), false);
  });
}

test('historical options preserve all directory candidates without opening an env source', () => {
  const command = [
    'env',
    `CAT_CAFE_ALPHA_DIR=${custom}`,
    'CAT_CAFE_MAIN_TEST_DIR=../older-alpha',
    'pnpm',
    'alpha:start',
    '--dir',
    '../third-alpha',
    '--dir',
    custom,
    '--env-file',
    '/must-not-be-opened/env.sh',
    '--branch',
    'old-branch',
    '--remote',
    'old-remote',
    '--force',
    '--no-install',
    '--no-sync',
    '--no-quick',
    '--foreground',
    '--allow-empty-redis',
  ];
  const roots = [alpha, custom, '/uncreated-f306-legacy/older-alpha', '/uncreated-f306-legacy/third-alpha'];
  assert.deepEqual(recordedAlphaCheckoutRoots(command, main, main).sort(), roots.sort());
  for (const root of roots) assert.equal(quiet(main, command, processAt(`${root}/build`)), false);
});

test('non-main historical launch cwd and derived Alpha tree are both checked', () => {
  const cwd = '/uncreated-f306-legacy/cat-cafe-f290-composable-vertical';
  const command = ['pnpm', 'alpha:start'];
  assert.deepEqual(recordedAlphaCheckoutRoots(command, cwd, main), [cwd, alpha]);
  assert.equal(quiet(cwd, command, processAt(`${cwd}/build`)), false);
  assert.equal(quiet(cwd, command, processAt(`${alpha}/build`)), false);
  assert.equal(quiet(cwd, command, processAt('/unrelated/caller')), true);
});

test('named historical Alpha keeps a non-main cwd and its own derived tree', () => {
  const cwd = '/uncreated-f306-legacy/cat-cafe-feature';
  const command = ['pnpm', 'alpha:start', '--', '--instance', 'older', '--ports', '14311,14312,14313,14314,14315'];
  assert.deepEqual(recordedAlphaCheckoutRoots(command, cwd, main), [cwd, `${alpha}-older`]);
  assert.equal(quiet(cwd, command, processAt(`${alpha}-older/build`)), false);
  assert.equal(quiet(cwd, command, processAt(`${cwd}/build`)), false);
});

test('forwarded start-dev arguments after a later separator cannot select another checkout', () => {
  const command = ['pnpm', 'alpha:start', '--env-file', '.env', '--', '--dir', custom];
  assert.deepEqual(recordedAlphaCheckoutRoots(command, main, main), [alpha]);
  assert.equal(quiet(main, command, processAt(`${alpha}/build`)), false);
});

for (const [label, args] of [
  ['missing dir', ['--dir']],
  ['missing env file', ['--env-file']],
  ['missing branch', ['--branch']],
  ['missing remote', ['--remote']],
  ['empty dir', ['--dir', '']],
  ['NUL dir', ['--dir', '\0bad']],
  ['flag in value position', ['--dir', '--env-file', '.env']],
  ['unknown Alpha option', ['--unproved-root', custom]],
]) {
  test(`malformed historical Alpha ${label} fails closed`, () => {
    const command = ['pnpm', 'alpha:start', ...args];
    assert.throws(() => recordedAlphaCheckoutRoots(command, main, main));
    assert.equal(quiet(main, command), false);
  });
}

test('invalid explicit environment directory fails closed', () => {
  const command = ['env', 'CAT_CAFE_ALPHA_DIR=\0bad', 'pnpm', 'alpha:start'];
  assert.throws(() => recordedAlphaCheckoutRoots(command, main, main));
  assert.equal(quiet(main, command), false);
});

test('ordinary preview retains its own cwd even when it is named cat-cafe', () => {
  const command = ['node', 'server.js'];
  assert.deepEqual(recordedAlphaCheckoutRoots(command, main, main), [main]);
  assert.equal(quiet(main, command, processAt(`${main}/build`)), false);
});
