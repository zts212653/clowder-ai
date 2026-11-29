import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { parseAlphaLaunchChild } from './lib/alpha-launch-contract.mjs';
import { recordedAlphaCheckoutRoots, recordedAlphaConfiguration } from './lib/preview-recorded-alpha-configuration.mjs';
import { isQuiescentHistoricalPredecessor } from './lib/preview-standard-alpha-predecessor.mjs';
import { unclaimed } from './lib/preview-unclaimed-test-fixture.mjs';

function fixture(t, layout) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'f306-recorded-paths-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const main = join(directory, 'physical', 'cat-cafe');
  const alias = join(directory, 'alias', 'cat-cafe');
  const alpha = join(directory, 'physical', 'cat-cafe-alpha');
  const custom = join(directory, 'custom-alpha');
  mkdirSync(main, { recursive: true });
  mkdirSync(join(directory, 'alias'));
  symlinkSync(main, alias);
  if (layout !== 'missing scripts') mkdirSync(join(main, 'scripts'));
  if (layout === 'existing script') writeFileSync(join(main, 'scripts/alpha-worktree.sh'), '# metadata only\n');
  if (layout === 'removed alias') rmSync(alias);
  return { directory, main, alias, alpha, custom };
}

function quiet(f, cwd, command, active = []) {
  return isQuiescentHistoricalPredecessor(
    { stateDir: '/unused-f306', cwd: f.main },
    { startedAt: '2026-11-19T00:00:00Z', cwd: f.main },
    'cccccccccccccccc',
    { startedAt: '2026-08-25T00:00:00Z', pid: 900000881, origin: 'detached', cwd, command },
    { isRunning: () => false, groupRunning: () => false, readCwds: () => active },
  );
}
const processAt = (cwd) => [{ pid: 900000882, cwd }];

function launcherDefault(script, cwd) {
  // Only the launcher's directory arithmetic, never source or execute the launcher.
  const source = [
    'SCRIPT_DIR="$(cd "$(dirname "$1")" && pwd)"',
    'PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"',
    'printf "%s/cat-cafe-alpha" "$(cd "$PROJECT_DIR/.." && pwd)"',
  ].join('\n');
  return execFileSync('/bin/bash', ['-c', source, 'metadata-only', script], {
    cwd,
    env: { ...process.env, PWD: cwd, CDPATH: '' },
    encoding: 'utf8',
  });
}

function launcherOperand(value, cwd, physical) {
  const launcher = readFileSync(new URL('./alpha-worktree.sh', import.meta.url), 'utf8');
  const source = `${launcher.match(/^abs_path\(\) \{[\s\S]*?^\}/m)[0]}\nabs_path "$1"`;
  return execFileSync('/bin/bash', [...(physical ? ['-P'] : []), '-c', source, 'metadata-only', value], {
    cwd,
    env: { ...process.env, PWD: cwd, CDPATH: '' },
    encoding: 'utf8',
  }).trim();
}

for (const value of ['link/..', 'link/../build']) {
  for (const physical of [false, true]) {
    test(`historical dir parent keeps the launcher's cd reading: ${value}, physical=${physical}`, (t) => {
      const f = fixture(t, 'existing script');
      const destination = join(f.directory, 'destination');
      mkdirSync(join(destination, 'child'), { recursive: true });
      symlinkSync(join(destination, 'child'), join(f.main, 'link'));
      const selected = realpathSync(destination) + (value.endsWith('build') ? '/build' : '');
      const observed = launcherOperand(value, f.main, physical);
      const expected = physical || value === 'link/..' ? selected : `${f.main}/build`;
      assert.equal(resolve(observed), expected);
      assert.equal(quiet(f, f.main, ['pnpm', 'alpha:start', '--dir', value], processAt(`${expected}/worker`)), false);
      assert.equal(quiet(f, f.main, ['pnpm', 'alpha:start', '--dir', value], processAt(f.main)), true);
    });
  }
}

test('an explicit filesystem root keeps descendant processes in its observation scope', (t) => {
  const f = fixture(t, 'existing script');
  assert.equal(quiet(f, f.main, ['pnpm', 'alpha:start', '--dir', '/'], processAt(f.main)), false);
});

for (const entry of ['absolute direct alias', 'relative direct alias', 'pnpm alias cwd']) {
  test(`logical launcher sibling remains observed: ${entry}`, (t) => {
    const f = fixture(t, 'existing script');
    const cwd = entry === 'absolute direct alias' ? f.main : f.alias;
    const script =
      entry === 'absolute direct alias' ? `${f.alias}/scripts/alpha-worktree.sh` : 'scripts/alpha-worktree.sh';
    const command = entry === 'pnpm alias cwd' ? ['pnpm', 'alpha:start'] : [script, 'start'];
    const logicalAlpha = launcherDefault(script, cwd);
    assert.notEqual(logicalAlpha, f.alpha);
    assert.equal(quiet(f, cwd, command, processAt(`${logicalAlpha}/build`)), false);
    assert.ok(recordedAlphaCheckoutRoots(command, cwd, f.main).includes(logicalAlpha));
    assert.equal(quiet(f, cwd, command, processAt(f.main)), true);
  });
}

test('a physical direct argv from alias cwd does not inherit the unused logical sibling', (t) => {
  const f = fixture(t, 'existing script');
  const script = `${f.main}/scripts/alpha-worktree.sh`;
  const unused = launcherDefault(`${f.alias}/scripts/alpha-worktree.sh`, f.main);
  assert.equal(launcherDefault(script, f.alias), f.alpha);
  assert.equal(quiet(f, f.alias, [script, 'start'], processAt(`${unused}/build`)), true);
});

for (const layout of ['missing scripts', 'missing script', 'existing script', 'removed alias']) {
  for (const direction of ['alias cwd', 'alias argv']) {
    test(`historical direct physical paths agree with ${layout}, ${direction}`, (t) => {
      const f = fixture(t, layout);
      const cwd = direction === 'alias cwd' ? f.alias : f.main;
      const scriptRoot = direction === 'alias cwd' ? f.main : f.alias;
      const command = [`${scriptRoot}/scripts/alpha-worktree.sh`, 'start'];
      assert.equal(quiet(f, cwd, command, processAt(`${f.alpha}/build`)), false);
      const roots =
        layout === 'removed alias' && direction === 'alias cwd'
          ? [f.alias, join(dirname(f.alias), 'cat-cafe-alpha'), f.alpha]
          : [...new Set([f.alpha, join(dirname(scriptRoot), 'cat-cafe-alpha')])];
      assert.deepEqual(recordedAlphaCheckoutRoots(command, cwd, f.main), roots);
      for (const root of roots.filter((root) => root !== f.alias))
        assert.equal(quiet(f, cwd, command, processAt(`${root}/build`)), false);
      assert.equal(quiet(f, cwd, command), true);
      assert.equal(quiet(f, cwd, command, processAt(f.main)), true);
      for (const prefix of [
        ['--dir', f.custom],
        ['env', `CAT_CAFE_ALPHA_DIR=${f.custom}`],
      ]) {
        const customCommand = prefix[0] === 'env' ? [...prefix, ...command] : [...command, ...prefix];
        assert.equal(quiet(f, cwd, customCommand, processAt(`${f.custom}/build`)), false);
      }
      const legacyEnv = ['/usr/bin/env', `CAT_CAFE_MAIN_TEST_DIR=${f.custom}`, ...command];
      assert.equal(quiet(f, cwd, legacyEnv, processAt(`${f.custom}/build`)), false);
    });
  }
}

for (const layout of ['missing scripts', 'removed alias']) {
  for (const direction of ['alias cwd', 'alias argv']) {
    for (const args of [['stop'], ['start', '--unproved-root', '/foreign']]) {
      test(`crossed direct ${layout}, ${direction} keeps lifecycle and option refusals: ${args[0]}`, (t) => {
        const f = fixture(t, layout);
        const cwd = direction === 'alias cwd' ? f.alias : f.main;
        const scriptRoot = direction === 'alias cwd' ? f.main : f.alias;
        const command = [`${scriptRoot}/scripts/alpha-worktree.sh`, ...args];
        assert.throws(() => recordedAlphaCheckoutRoots(command, cwd, f.main));
        assert.equal(quiet(f, cwd, command), false);
      });
    }
  }
}

test('recorded named configuration shares direct physical identity without authorizing new launches', (t) => {
  const f = unclaimed(t);
  const alias = join(f.directory, 'main-alias');
  symlinkSync(f.mainRoot, alias);
  const options = ['start', '--instance', 'f290-communication', '--ports', '5311,5312,5411,15397'];
  const original = recordedAlphaConfiguration([`${f.mainRoot}/scripts/alpha-worktree.sh`, ...options], f.mainRoot);
  const command = ['/usr/bin/env', 'PATH=/never-executed', `${alias}/scripts/alpha-worktree.sh`, ...options];
  assert.deepEqual(recordedAlphaConfiguration(command, f.mainRoot), original);
  assert.equal(original.recordedDirect, true);
  assert.throws(() => parseAlphaLaunchChild(command, f.mainRoot), /Managed Alpha requires pnpm alpha:start/);
  assert.throws(
    () => recordedAlphaConfiguration([...command, '--dir', '../foreign'], f.mainRoot),
    /Unsupported managed Alpha option: --dir/,
  );
  assert.throws(
    () => recordedAlphaConfiguration([`${alias}/scripts/alpha-worktree.sh`, 'stop'], f.mainRoot),
    /recorded Alpha lifecycle is not a start configuration/,
  );
  assert.throws(
    () => recordedAlphaConfiguration([`${f.mainRoot}/scripts/alpha-worktree.sh`, ...options], alias),
    /Alpha directory aliases are not permitted/,
  );
});

test('another checkout using the same script basename retains its ordinary cwd boundary', (t) => {
  const f = fixture(t, 'missing scripts');
  const command = [`${f.directory}/foreign/scripts/alpha-worktree.sh`, 'start'];
  assert.ok(recordedAlphaCheckoutRoots(command, f.main, f.main).includes(f.main));
  assert.equal(quiet(f, f.main, command, processAt(f.main)), false);
});

test('an existing physically different cat-cafe entry keeps cwd observed and cannot admit target configuration', (t) => {
  const f = fixture(t, 'existing script');
  const foreign = join(f.directory, 'foreign', 'cat-cafe');
  mkdirSync(foreign, { recursive: true });
  const command = [`${foreign}/scripts/alpha-worktree.sh`, 'start'];
  const roots = recordedAlphaCheckoutRoots(command, f.main, f.main);
  assert.ok(roots.includes(f.main));
  assert.equal(quiet(f, f.main, command, processAt(f.main)), false);
  assert.equal(quiet(f, f.main, command, processAt(`${dirname(foreign)}/cat-cafe-alpha/build`)), false);
  assert.throws(
    () =>
      recordedAlphaConfiguration([...command, '--instance', 'historical', '--ports', '5311,5312,5411,15397'], f.main),
    /Managed Alpha requires pnpm alpha:start/,
  );
});

for (const direction of ['alias cwd', 'alias argv']) {
  test(`released direct entry ${direction} observes resources without admitting target configuration`, (t) => {
    const f = fixture(t, 'removed alias');
    const cwd = direction === 'alias cwd' ? f.alias : f.main;
    const scriptRoot = direction === 'alias cwd' ? f.main : f.alias;
    const command = [
      `${scriptRoot}/scripts/alpha-worktree.sh`,
      'start',
      '--instance',
      'historical',
      '--ports',
      '5311,5312,5411,15397',
    ];
    assert.equal(quiet(f, cwd, command), true);
    assert.equal(quiet(f, cwd, command, processAt(f.main)), true);
    assert.equal(quiet(f, cwd, command, processAt(`${dirname(scriptRoot)}/cat-cafe-alpha-historical/build`)), false);
    assert.equal(quiet(f, cwd, command, processAt(`${f.alpha}-historical/build`)), false);
    assert.equal(quiet(f, cwd, command, processAt(`${dirname(f.alias)}/cat-cafe-alpha-historical/build`)), false);
    assert.throws(() => recordedAlphaConfiguration(command, cwd), /Managed Alpha requires pnpm alpha:start/);
    assert.throws(() => parseAlphaLaunchChild(command, cwd), /Managed Alpha requires pnpm alpha:start/);
  });
}

test('explicit released Alpha resources inherit the physical identity of their existing alias ancestor', (t) => {
  const f = fixture(t, 'missing scripts');
  const directory = `${f.alias}/released-alpha`;
  const physical = `${f.main}/released-alpha`;
  const command = ['pnpm', 'alpha:start', '--dir', directory];
  assert.deepEqual(recordedAlphaCheckoutRoots(command, f.main, f.main), [f.alpha, physical]);
  assert.equal(quiet(f, f.main, command, processAt(`${physical}/build`)), false);
});

test('a dangling directory alias is unknown, not an empty released checkout', (t) => {
  const f = fixture(t, 'missing scripts');
  const dangling = join(f.directory, 'dangling');
  symlinkSync(join(f.directory, 'never-created'), dangling);
  assert.throws(() => recordedAlphaCheckoutRoots(['pnpm', 'alpha:start'], dangling, f.main));
  assert.equal(quiet(f, dangling, ['pnpm', 'alpha:start']), false);
});
