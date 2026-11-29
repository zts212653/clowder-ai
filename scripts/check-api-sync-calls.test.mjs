import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { findNewApiSyncCalls, REVIEWED_SYNC_CALLS } from './lib/api-sync-calls.mjs';

const route = 'packages/api/src/routes/example.ts';
const named = "import {execFileSync as run} from 'node:child_process';\n";

for (const [name, code] of [
  ['named alias', `${named}export function read(){run('git');}`],
  ['namespace member', "import * as cp from 'node:child_process'; export function read(){cp.spawnSync('git');}"],
  ['default import', "import cp from 'child_process'; export function read(){cp.execSync('git');}"],
  ['constant function alias', `${named}const other=run; export function read(){other('git');}`],
  ['literal computed member', "import * as cp from 'node:child_process'; cp['spawnSync']('git');"],
  ['CommonJS destructuring', "const {execSync:run}=require('node:child_process'); run('git');"],
  ['builtin module loader', "process.getBuiltinModule('node:child_process').execFileSync('git');"],
  ['literal dynamic import', "const cp=await import('node:child_process'); cp.execSync('git');"],
]) {
  test(`new direct synchronous subprocess call: ${name}`, () => {
    const findings = findNewApiSyncCalls(route, '', code);
    assert.equal(findings.length, 1);
    assert.ok(['execSync', 'execFileSync', 'spawnSync'].includes(findings[0].method));
    assert.ok(findings[0].line >= 1);
  });
}

test('a new call through the known synchronous process snapshot wrapper is rejected', () => {
  const code = "import {readUnixProcessSnapshotSync as read} from '../utils/cli-process-ownership.js'; read();";
  const findings = findNewApiSyncCalls('packages/api/src/routes/owners.ts', '', code);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].method, 'readUnixProcessSnapshotSync');
});

test('ordinary async subprocess APIs, unrelated Sync names and literal examples remain allowed', () => {
  const code = `import {execFile,spawn} from 'node:child_process';
    execFile('git',()=>{}); spawn('git'); function localSync(){} localSync();
    const example="cp.execSync('git')";`;
  assert.deepEqual(findNewApiSyncCalls(route, '', code), []);
});

test('a shadowed local identifier is not mistaken for the imported API', () => {
  const code = `${named}export function read(run:()=>void){run();}
    import * as cp from 'node:child_process';
    export function local(cp:{execSync:()=>void}){cp.execSync();}`;
  assert.deepEqual(findNewApiSyncCalls(route, '', code), []);
});

test('formatting existing debt is allowed, while adding or moving a call is rejected', () => {
  const before = `${named}export function cold(){run('git');}`;
  assert.deepEqual(findNewApiSyncCalls(route, before, `${named}\nexport function cold() { run('git'); }`), []);
  assert.equal(findNewApiSyncCalls(route, before, `${named}export function cold(){run('git');run('git');}`).length, 1);
  assert.equal(findNewApiSyncCalls(route, before, `${named}export function another(){run('git');}`).length, 1);
});

test('actual dedicated worker entries are explicit exceptions; a worker-like filename is not', () => {
  const code = `${named}run('git');`;
  assert.deepEqual(findNewApiSyncCalls('packages/api/src/config/codex-login-terminal-worker.ts', '', code), []);
  assert.equal(findNewApiSyncCalls('packages/api/src/routes/example-worker.ts', '', code).length, 1);
  assert.equal(
    findNewApiSyncCalls('packages/api/src/index.ts', '', code).length,
    1,
    'startup on the API loop is still guarded',
  );
});

test('the policy stays scoped to API production source', () => {
  for (const file of ['scripts/task.mjs', 'packages/api/test/fixture.js', 'packages/web/src/component.ts'])
    assert.deepEqual(findNewApiSyncCalls(file, '', `${named}run('git');`), []);
});

test('unparseable production input is reported instead of certifying a clean scan', () => {
  assert.throws(() => findNewApiSyncCalls(route, '', 'export function broken( {'), /parse/i);
});

// --- The one reviewed synchronous call: the legacy start-time reread (#2025 intake). ---
const legacyFile = 'packages/api/src/utils/cli-process-legacy-start.ts';
const legacyKey = 'process:spawnSync:readLegacyProcessStartsSync';
const spawnImport = "import {spawnSync} from 'node:child_process';\n";
const legacyCall = `${spawnImport}export function readLegacyProcessStartsSync(){ spawnSync('ps'); }`;

test('the reviewed allow-list is exactly one file, one scope, one call', () => {
  assert.deepEqual(
    [...REVIEWED_SYNC_CALLS].map(([file, scopes]) => [file, [...scopes]]),
    [[legacyFile, [[legacyKey, 1]]]],
  );
});

test('the reviewed legacy reread is allowed only in its exact file and scope', () => {
  assert.deepEqual(findNewApiSyncCalls(legacyFile, '', legacyCall), []);
});

test('the same call and scope in any other API file is still rejected', () => {
  assert.equal(findNewApiSyncCalls('packages/api/src/utils/other.ts', '', legacyCall).length, 1);
});

test('another scope in the reviewed file is still rejected', () => {
  const other = `${spawnImport}export function somethingElse(){ spawnSync('ps'); }`;
  assert.equal(findNewApiSyncCalls(legacyFile, '', other).length, 1);
});

test('a second call in the reviewed scope is rejected even when the first is already frozen', () => {
  const two = `${spawnImport}export function readLegacyProcessStartsSync(){ spawnSync('ps'); spawnSync('ps'); }`;
  assert.equal(findNewApiSyncCalls(legacyFile, legacyCall, two).length, 1);
  assert.ok(findNewApiSyncCalls(legacyFile, '', two).length >= 1);
});

test('the reviewed call is behind an executable main-thread refusal and the API entry marks first', () => {
  const root = new URL('../packages/api/src/', import.meta.url);
  const legacy = readFileSync(new URL('utils/cli-process-legacy-start.ts', root), 'utf8');
  const body = legacy.slice(legacy.indexOf('export function readLegacyProcessStartsSync'));
  const refusal = body.indexOf('onApiMainThread()');
  const spawn = body.indexOf('spawnSync(');
  assert.ok(refusal !== -1 && spawn !== -1 && refusal < spawn, 'the refusal must come before the spawn');
  assert.match(body.slice(refusal, spawn), /throw new Error\(/u, 'the refusal must throw, not return null');
  const entry = readFileSync(new URL('index.ts', root), 'utf8');
  assert.match(entry.match(/^import .*$/mu)[0], /api-main-thread-mark\.js/u, 'the mark must be the first import');
  assert.match(readFileSync(new URL('utils/api-main-thread-mark.ts', root), 'utf8'), /^markApiMainThread\(\);$/mu);
});
