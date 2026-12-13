import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

test('negative controls: F02/F03/F04/D9 each reject a working API with a deliberately broken behavior', t => {
  const dir = mkdtempSync(join(process.env.TEMP, 'kernel-negative-'));
  const file = join(dir, 'src', 'kernel', 'index.mjs');
  cpSync(new URL('../src/kernel', import.meta.url), join(dir, 'src', 'kernel'), { recursive: true });
  mkdirSync(join(dir, 'test'));
  copyFileSync(new URL('kernel-m1.test.mjs', import.meta.url), join(dir, 'test', 'kernel-m1.test.mjs'));

  let code = readFileSync(file, 'utf8');
  // Each modification has a different observable symptom. Match exact assertions
  // from the original tests, never process exit alone or a missing interface.
  for (const [original, mutation] of [
    ['text, [memberId], false, turnId', "text, ['alpha', memberId], false, turnId"],
    ["AND status<>'queued'", "AND role='user' AND status<>'queued'"],
  ]) {
    assert.equal(code.split(original).length, 2, 'expected exactly one injection site: ' + original);
    code = code.replace(original, mutation);
  }
  writeFileSync(file, code);
  const execution = join(dir,'src','kernel','execution.mjs');
  const source = readFileSync(execution, 'utf8');
  assert.equal(source.split('!active() || typeof chunk').length,2);
  writeFileSync(execution,source.replace('!active() || typeof chunk','typeof chunk'));
  const projections = join(dir, 'src', 'kernel', 'projections.mjs');
  const original = readFileSync(projections, 'utf8');
  assert.equal(original.split('team.userId !== userId').length, 2);
  writeFileSync(projections, original.replace('team.userId !== userId', 'false'));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', '--test-name-pattern=^(F0[234]|D9)', 'test/kernel-m1.test.mjs',
  ], { cwd: dir, env, windowsHide: true, encoding: 'utf8' });
  const tap = result.stdout;
  writeFileSync(join(dir, 'injections.tap'), tap);
  t.diagnostic('mutated test PID ' + result.pid + ' raw negative evidence ' + join(dir, 'injections.tap'));
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(tap, /TypeError|ReferenceError|SyntaxError|MODULE_NOT_FOUND/);
  const failures = tap.split('# Subtest: ').slice(1);
  assert.equal(failures.length, 5, tap);
  for (const [i, id, symptom] of [
    [0, 'F02', /\+\s+'alpha'/],
    [1, 'F03', /partiallate/],
    [2, 'F03', /partiallate/],
    [3, 'F04', /Missing expected exception/],
    [4, 'D9', /\+\s+'alpha:relay'/],
  ]) {
    const output = failures[i];
    assert.ok(output.startsWith(id), output);
    assert.match(output, /not ok \d+/);
    assert.match(output, /ERR_ASSERTION/);
    assert.match(output, symptom);
  }
});
