import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import {
  isApiMainThreadMarked,
  legacyProcessStartOf,
  legacyStartUnavailableFor,
  markApiMainThread,
  readLegacyProcessStartsSync,
} from '../dist/utils/cli-process-legacy-start.js';
import {
  compareUnixProcess,
  readUnixProcessSnapshot,
  readUnixProcessSnapshotSync,
  sameUnixProcess,
} from '../dist/utils/cli-process-ownership.js';

// Home-side boundary for the #2025 locale fix (intake of clowder-ai#2099). The public change attaches a second,
// blocking `ps` reread to every synchronous snapshot in a non-English locale. Here the API main thread must never
// run it: it reads the current format only and tags what it read, so a legacy-shaped record compared with that
// snapshot is "unverifiable" (never silently "different"), while workers and separate processes keep the exact
// legacy comparison and asynchronous reads stay exact everywhere.
const C_LSTART = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/u;
const ZH = 'zh_CN.UTF-8';

function setLocale(t, locale) {
  const keys = ['LANG', 'LC_ALL', 'LC_TIME'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) process.env[key] = locale;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/**
 * The identity a pre-fix build recorded: the caller-locale line, split exactly as its snapshot parser did (its
 * start-time text also swallowed the first word of the command). When `ps` cannot read a process's arguments at
 * that instant it prints the command as "(name)"; wait for the real command instead of recording that transient.
 */
function preFixIdentity(pid, locale) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const line = cp.spawnSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'pid=,ppid=,pgid=,lstart=,command='], {
      encoding: 'utf8',
      env: { ...process.env, LANG: locale, LC_ALL: locale, LC_TIME: locale },
    }).stdout;
    const parts = line.trim().split(/\s+/);
    const startedAt = parts.slice(3, 8).join(' ');
    if (!/^\(.+\)$/u.test(parts[7] ?? '') && !/\(.+\)$/u.test(startedAt.split(' ').at(-1) ?? ''))
      return { pid, ppid: Number(parts[1]), pgid: Number(parts[2]), startedAt };
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  throw new Error(`ps never showed the real command for ${pid}`);
}

async function startChild(t) {
  const child = cp.spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  await once(child.stdout, 'data');
  return child;
}

async function stopChild(child) {
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

/** Counts blocking subprocess calls made on THIS thread (workers have their own module instances). */
function countMainThreadSyncSpawns(t) {
  const calls = [];
  const originals = { spawnSync: cp.spawnSync, execFileSync: cp.execFileSync, execSync: cp.execSync };
  for (const name of Object.keys(originals)) {
    cp[name] = (...args) => {
      calls.push({ name, file: String(args[0]) });
      return originals[name](...args);
    };
  }
  syncBuiltinESMExports();
  t.after(() => {
    Object.assign(cp, originals);
    syncBuiltinESMExports();
  });
  return calls;
}

function markApiLoop(t) {
  markApiMainThread(true);
  t.after(() => markApiMainThread(false));
}

for (const apiLocale of [ZH, 'en_US.UTF-8', 'C']) {
  test(`API loop under ${apiLocale}: sync snapshot is current-only, spawns no legacy reread, legacy record is unverifiable`, async (t) => {
    if (process.platform === 'win32') return t.skip('Unix process table only');
    const child = await startChild(t);
    const legacy = preFixIdentity(child.pid, ZH);
    if (C_LSTART.test(legacy.startedAt)) return t.skip('zh_CN locale is not installed on this host');
    setLocale(t, apiLocale);
    markApiLoop(t);
    assert.equal(isApiMainThreadMarked(), true);
    const spawned = countMainThreadSyncSpawns(t);

    const entry = readUnixProcessSnapshotSync({ pids: [child.pid] }).get(child.pid);
    assert.equal(spawned.filter((call) => call.file === '/bin/ps').length, 1, 'only the current-format read ran');
    assert.match(entry.startedAt, C_LSTART);
    assert.equal(legacyStartUnavailableFor(entry), true, 'the source is tagged whatever the inherited locale');
    assert.equal(compareUnixProcess(legacy, entry), 'unverifiable');
    assert.throws(() => sameUnixProcess(legacy, entry), /legacy_start_comparison_needs_async_or_worker_read/);
    assert.equal(
      compareUnixProcess({ ...legacy, startedAt: entry.startedAt }, entry),
      'same',
      'a current-format record is still decided exactly on the API loop',
    );

    await stopChild(child);
    const gone = readUnixProcessSnapshotSync({ pids: [child.pid] });
    assert.equal(
      compareUnixProcess(legacy, gone.get(child.pid)),
      'different',
      'a PID absent from a successful read is a real difference, not unverifiable',
    );
  });
}

test('the blocking legacy reread is refused on the API loop before any process is spawned', (t) => {
  setLocale(t, ZH);
  markApiLoop(t);
  const spawned = countMainThreadSyncSpawns(t);
  assert.throws(
    () => readLegacyProcessStartsSync(false, [process.pid], () => null),
    /legacy_start_sync_read_refused_on_api_main_thread/,
  );
  assert.equal(spawned.length, 0, 'the refusal comes first: nothing was spawned');
});

test('outside the API loop (worker, CLI process) the exact legacy comparison is unchanged', async (t) => {
  if (process.platform === 'win32') return t.skip('Unix process table only');
  const child = await startChild(t);
  const legacy = preFixIdentity(child.pid, ZH);
  if (C_LSTART.test(legacy.startedAt)) return t.skip('zh_CN locale is not installed on this host');
  setLocale(t, ZH);
  assert.equal(isApiMainThreadMarked(), false, 'a worker or CLI process is never marked');
  const spawned = countMainThreadSyncSpawns(t);

  const entry = readUnixProcessSnapshotSync({ pids: [child.pid] }).get(child.pid);
  assert.equal(spawned.filter((call) => call.file === '/bin/ps').length, 2, 'current read plus the legacy reread');
  assert.equal(legacyStartUnavailableFor(entry), false);
  assert.equal(
    compareUnixProcess(legacy, entry),
    'same',
    `legacy=${JSON.stringify(legacy)} attached=${JSON.stringify(legacyProcessStartOf(entry))} current=${entry.startedAt}`,
  );
  const reused = { ...legacy, startedAt: legacy.startedAt.replace(/\d{2}:\d{2}:\d{2}/u, '00:00:00') };
  assert.equal(compareUnixProcess(reused, entry), 'different', 'a reused PID never matches');

  await stopChild(child);
  const gone = readUnixProcessSnapshotSync({ pids: [child.pid] });
  assert.equal(compareUnixProcess(legacy, gone.get(child.pid)), 'different');
});

test('the asynchronous reader stays exact on the API loop and never blocks it', async (t) => {
  if (process.platform === 'win32') return t.skip('Unix process table only');
  const child = await startChild(t);
  const legacy = preFixIdentity(child.pid, ZH);
  if (C_LSTART.test(legacy.startedAt)) return t.skip('zh_CN locale is not installed on this host');
  setLocale(t, ZH);
  markApiLoop(t);
  const spawned = countMainThreadSyncSpawns(t);

  const entry = (await readUnixProcessSnapshot({ pids: [child.pid] })).get(child.pid);
  assert.equal(spawned.length, 0, 'no blocking subprocess call on the API loop');
  assert.equal(legacyStartUnavailableFor(entry), false);
  assert.equal(
    compareUnixProcess(legacy, entry),
    'same',
    `legacy=${JSON.stringify(legacy)} attached=${JSON.stringify(legacyProcessStartOf(entry))} current=${entry.startedAt}`,
  );
  assert.equal(sameUnixProcess(legacy, entry), true);
});
