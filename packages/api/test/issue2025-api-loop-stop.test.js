import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import {
  initializeDurableManagedGateJob,
  recordDurableManagedGateProcess,
} from '../dist/domains/ball-custody/durable-managed-gate-job.js';
import { rawDurableGateRecord } from '../dist/domains/managed-job/durable-managed-gate-job-store.js';
import {
  CURRENT_DURABLE_GATE_SUPERVISOR_EPOCH,
  claimDurableGateSupervisor,
  writeDurableGateRecordFenced,
} from '../dist/domains/managed-job/durable-managed-gate-supervisor.js';
import { ManagedJobService } from '../dist/domains/managed-job/ManagedJobService.js';
import { closeSupervisorStore, openSupervisorStore } from '../dist/domains/managed-job/managed-job-database.js';
import { markApiMainThread } from '../dist/utils/cli-process-legacy-start.js';
import { readUnixProcessSnapshotSync } from '../dist/utils/cli-process-ownership.js';

// Home-side regression for the #2025 locale fix (intake of clowder-ai#2099) once identity reads moved off the API
// loop: every real worker thread has its own random module epoch, so the API's supervisor epoch has to reach the
// final claim, and "unverifiable" on the API loop may only ever mean "not proven dead / not proven writable".
const C_LSTART = /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/u;
const ZH = 'zh_CN.UTF-8';
const principal = { userId: 'user-1', threadId: 'thread-1', catId: 'gemini38' };
const wakeTarget = { threadId: 'thread-1', catId: 'codex', userId: 'user1' };
const API_EPOCH = 'api-epoch-under-test';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function setEnv(t, entries) {
  const saved = Object.fromEntries(Object.keys(entries).map((key) => [key, process.env[key]]));
  Object.assign(process.env, entries);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function setLocale(t, locale) {
  setEnv(t, { LANG: locale, LC_ALL: locale, LC_TIME: locale });
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'issue2025-stop-'));
  setEnv(t, { CAT_CAFE_DATA_DIR: root });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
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

function zhInstalled() {
  const probe = preFixIdentity(process.pid, ZH);
  return !C_LSTART.test(probe.startedAt);
}

/** A live owner in its own process group, so signalling that group can never touch the test process. */
async function startOwner(t) {
  const child = cp.spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = once(child, 'exit');
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  await once(child.stdout, 'data');
  const current = readUnixProcessSnapshotSync({ pids: [child.pid] }).get(child.pid);
  assert.equal(current.pgid, child.pid, 'the owner leads its own process group');
  return {
    child,
    exited,
    current: { pid: current.pid, ppid: current.ppid, pgid: current.pgid, startedAt: current.startedAt },
    legacy: preFixIdentity(child.pid, ZH),
  };
}

/** A live owner in its own group that counts every SIGTERM it receives and keeps running. */
async function startCountingOwner(t, root) {
  const countFile = join(root, 'sigterm-count');
  const child = cp.spawn(
    process.execPath,
    [
      '-e',
      'process.on("SIGTERM",()=>require("fs").appendFileSync(process.env.COUNT_FILE,"x"));console.log("ready");setInterval(()=>{},1000)',
    ],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, COUNT_FILE: countFile } },
  );
  const exited = once(child, 'exit');
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  await once(child.stdout, 'data');
  const current = readUnixProcessSnapshotSync({ pids: [child.pid] }).get(child.pid);
  return {
    child,
    exited,
    current: { pid: current.pid, ppid: current.ppid, pgid: current.pgid, startedAt: current.startedAt },
    sigterms: () => (existsSync(countFile) ? readFileSync(countFile, 'utf8').length : 0),
  };
}

async function deadPid() {
  const child = cp.spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(child, 'exit');
  return child.pid;
}

function legacyGateJob(root, name, epoch) {
  const managedRoot = join(root, 'managed-gate-jobs');
  return {
    kind: 'full_gate',
    jobId: `managed-gate-${name}`,
    originTaskId: `hold-ball-${name}`,
    supervisorEpoch: epoch,
    recordPath: join(managedRoot, `managed-gate-${name}.json`),
    gateReceiptPath: join(managedRoot, `managed-gate-${name}.gate.json`),
    logPath: join(managedRoot, `managed-gate-${name}.log`),
    executionSlaMs: 3_600_000,
    wallSlaMs: 10_800_000,
    wakeTarget,
  };
}

function lease(job) {
  const database = openSupervisorStore(job);
  try {
    return database.prepare('SELECT * FROM durable_gate_supervisors WHERE job_id = ?').get(job.jobId);
  } finally {
    closeSupervisorStore(database);
  }
}

function rewriteLease(job, columns) {
  const database = openSupervisorStore(job);
  try {
    const sets = Object.keys(columns)
      .map((key) => `${key} = ?`)
      .join(', ');
    database
      .prepare(`UPDATE durable_gate_supervisors SET ${sets} WHERE job_id = ?`)
      .run(...Object.values(columns), job.jobId);
  } finally {
    closeSupervisorStore(database);
  }
}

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

const OWNER_KINDS = [
  ['current-format identity', 'current'],
  ['pre-fix zh-shaped identity', 'legacy'],
];

function ownerIdentity(owner, kind, t) {
  if (kind === 'legacy') {
    if (!zhInstalled()) return t.skip('zh_CN locale is not installed on this host');
    setLocale(t, ZH);
  }
  return owner[kind];
}

// ---------------------------------------------------------------------------------------------------------
// R3: the API's supervisor epoch reaches the final claim in all three off-loop kinds, across real workers.
// ---------------------------------------------------------------------------------------------------------
for (const [label, kind] of OWNER_KINDS) {
  test(`inspect_descriptor: two real workers keep the API epoch/fence and reach the owner identity read (${label})`, async (t) => {
    if (process.platform === 'win32') return t.skip('Unix process table only');
    const root = workspace(t);
    const owner = await startOwner(t);
    const identity = ownerIdentity(owner, kind, t);
    if (!identity) return;
    const job = legacyGateJob(root, `inspect-${kind}`, API_EPOCH);
    initializeDurableManagedGateJob(job);
    assert.equal(recordDurableManagedGateProcess(job, identity), true);
    assert.equal(lease(job).supervisor_epoch, API_EPOCH);
    assert.equal(lease(job).fencing_token, 1);
    const service = new ManagedJobService(root, 4, undefined, API_EPOCH);

    for (const round of [1, 2]) {
      const inspection = await service.inspectDescriptorOffLoop(job);
      assert.equal(inspection.state, 'adopted', `worker ${round} must pass the claim and see the live owner`);
      assert.equal(inspection.record.state, 'running');
      const row = lease(job);
      assert.equal(row.supervisor_epoch, API_EPOCH, `worker ${round} leaves the API epoch on the lease`);
      assert.equal(row.fencing_token, 1, `worker ${round} does not bump the fence`);
    }
  });

  test(`cancel_descriptor then inspect: same epoch across workers, SIGTERM only after the claim, cleanup is observed (${label})`, async (t) => {
    if (process.platform === 'win32') return t.skip('Unix process table only');
    const root = workspace(t);
    const owner = await startOwner(t);
    const identity = ownerIdentity(owner, kind, t);
    if (!identity) return;
    const job = legacyGateJob(root, `cancel-${kind}`, API_EPOCH);
    initializeDurableManagedGateJob(job);
    assert.equal(recordDurableManagedGateProcess(job, identity), true);
    const service = new ManagedJobService(root, 4, undefined, API_EPOCH);

    const first = await service.cancelDescriptorOffLoop(job, {
      cancelledBy: 'operator:user1',
      reason: 'explicit_hold_cancel',
    });
    assert.equal(first.state, 'pending', 'the owner has only been asked to stop');
    assert.equal(rawDurableGateRecord(job).state, 'cancelling', 'the worker passed the claim and the identity read');
    const [code, signal] = await Promise.race([owner.exited, sleep(10_000).then(() => ['timeout'])]);
    assert.equal(signal, 'SIGTERM', `owner stopped by the exact SIGTERM (code=${code})`);
    assert.equal(lease(job).supervisor_epoch, API_EPOCH);
    assert.equal(lease(job).fencing_token, 1);

    const second = await service.cancelDescriptorOffLoop(job, {
      cancelledBy: 'operator:user1',
      reason: 'explicit_hold_cancel',
    });
    assert.equal(second.state, 'cancelled', 'a later worker proves the exit and settles the cancellation');
    assert.equal(lease(job).supervisor_epoch, API_EPOCH);
    assert.equal(lease(job).fencing_token, 1, 'the fence is continuous across both workers');
  });
}

test('cancel (sqlite_v1): the real worker claims under the API epoch and settles an ownerless queued job', async (t) => {
  const root = workspace(t);
  const service = new ManagedJobService(root, 4);
  const job = await service.submit(principal, {
    command: 'echo epoch',
    cwd: root,
    originTaskId: 'hold-ball-epoch',
    originInvocationId: 'invocation-1',
    idempotencyKey: 'epoch',
    executionSlaMs: 5000,
    wakeTarget: principal,
  });
  assert.equal(lease(job).supervisor_epoch, CURRENT_DURABLE_GATE_SUPERVISOR_EPOCH);
  const outcome = await service.cancelOffLoop(principal, job.jobId);
  assert.equal(outcome.state, 'cancelled', 'the worker is not fenced out by the API supervisor lease');
  assert.equal(lease(job).supervisor_epoch, CURRENT_DURABLE_GATE_SUPERVISOR_EPOCH);
  assert.equal(lease(job).fencing_token, 1);
});

test('a different epoch holding a live lease still blocks the worker: pending, lease and record untouched', async (t) => {
  const root = workspace(t);
  const owner = await startOwner(t);
  const job = legacyGateJob(root, 'foreign', 'foreign-epoch');
  initializeDurableManagedGateJob(job);
  assert.equal(recordDurableManagedGateProcess(job, owner.current), true);
  const before = lease(job);
  const service = new ManagedJobService(root, 4, undefined, API_EPOCH);

  const inspection = await service.inspectDescriptorOffLoop(job);
  assert.equal(inspection.state, 'pending', 'not adopted: the claim was refused before any identity read');
  assert.equal(inspection.record.state, 'running', 'only the record read before the claim comes back, unchanged');
  const cancellation = await service.cancelDescriptorOffLoop(job, {
    cancelledBy: 'operator:user1',
    reason: 'explicit_hold_cancel',
  });
  assert.equal(cancellation.state, 'pending');
  assert.equal(
    rawDurableGateRecord(job).state,
    'running',
    'no cancelling write and no signal under a foreign live lease',
  );
  assert.deepEqual(lease(job), before);
  assert.equal(owner.child.exitCode, null);
  assert.equal(owner.child.signalCode, null);
});

// ---------------------------------------------------------------------------------------------------------
// Concurrent Stop on one pre-SQLite full_gate. The old single-threaded cancel could not race itself; separate
// worker threads can, so the running -> cancelling transition has to be won through the persisted state.
// ---------------------------------------------------------------------------------------------------------
test('concurrent Stop on one pre-SQLite full_gate sends exactly one first SIGTERM and every request stays retryable', async (t) => {
  if (process.platform === 'win32') return t.skip('Unix process table only');
  const root = workspace(t);
  const owner = await startCountingOwner(t, root);
  const job = legacyGateJob(root, 'concurrent-stop', API_EPOCH);
  initializeDurableManagedGateJob(job);
  assert.equal(recordDurableManagedGateProcess(job, owner.current), true);
  const service = new ManagedJobService(root, 4, undefined, API_EPOCH);
  const stop = () =>
    service.cancelDescriptorOffLoop(job, { cancelledBy: 'operator:user1', reason: 'explicit_hold_cancel' });

  const outcomes = await Promise.all([stop(), stop(), stop(), stop()]);
  await sleep(600); // a duplicate signal would land within this window
  assert.deepEqual(
    outcomes.map((outcome) => outcome.state),
    ['pending', 'pending', 'pending', 'pending'],
    'every request is accepted and stays retryable',
  );
  assert.equal(owner.sigterms(), 1, 'only the request that won running -> cancelling sent the first SIGTERM');
  assert.equal(rawDurableGateRecord(job).state, 'cancelling');
  assert.equal(lease(job).supervisor_epoch, API_EPOCH);
  assert.equal(lease(job).fencing_token, 1);

  // Cleanup still converges: once the owner is gone, a retry proves it and settles the cancellation.
  owner.child.kill('SIGKILL');
  await owner.exited;
  assert.equal((await stop()).state, 'cancelled');
  assert.equal(owner.sigterms(), 1, 'the settling retry never signals a gone owner');
});

// ---------------------------------------------------------------------------------------------------------
// B1: previousSupervisorIsProvenDead on the API loop. Unverifiable means "not proven dead".
// ---------------------------------------------------------------------------------------------------------
test('B1 claim: a legacy-shaped previous supervisor is not proven dead on the API loop; absent PID is; a worker decides reuse', async (t) => {
  if (process.platform === 'win32') return t.skip('Unix process table only');
  if (!zhInstalled()) return t.skip('zh_CN locale is not installed on this host');
  const root = workspace(t);
  setLocale(t, ZH);
  const previous = await startOwner(t);

  const prepare = (name, columns) => {
    const job = legacyGateJob(root, name, 'previous-epoch');
    initializeDurableManagedGateJob(job);
    rewriteLease(job, columns);
    return { job, next: { ...job, supervisorEpoch: 'next-epoch' } };
  };

  // Live previous supervisor with a pre-fix recorded start: blocked everywhere (alive).
  const live = prepare('b1-live', {
    supervisor_pid: previous.legacy.pid,
    supervisor_ppid: previous.legacy.ppid,
    supervisor_pgid: previous.legacy.pgid,
    supervisor_started_at: previous.legacy.startedAt,
  });
  assert.equal(claimDurableGateSupervisor(live.next), null, 'outside the API loop the exact legacy compare says alive');
  markApiLoop(t);
  assert.equal(claimDurableGateSupervisor(live.next), null, 'on the API loop unverifiable counts as still alive');
  markApiMainThread(false);

  // Absent previous supervisor: a real difference on both, even on the API loop.
  const gone = await deadPid();
  const dead = prepare('b1-dead', {
    supervisor_pid: gone,
    supervisor_ppid: 1,
    supervisor_pgid: gone,
    supervisor_started_at: previous.legacy.startedAt,
  });
  markApiLoop(t);
  const claimed = claimDurableGateSupervisor(dead.next);
  assert.ok(claimed, 'an absent PID in a successful read is proven dead even on the API loop');
  assert.equal(claimed.supervisorEpoch, 'next-epoch');
  markApiMainThread(false);

  // PID reuse: same live PID but a start time that differs. The API loop cannot prove it and waits;
  // the exact legacy compare (a worker) proves the difference and proceeds.
  const reusedStart = previous.legacy.startedAt.replace(/\d{2}:\d{2}:\d{2}/u, '00:00:01');
  assert.notEqual(reusedStart, previous.legacy.startedAt);
  const reuse = prepare('b1-reuse', {
    supervisor_pid: previous.legacy.pid,
    supervisor_ppid: previous.legacy.ppid,
    supervisor_pgid: previous.legacy.pgid,
    supervisor_started_at: reusedStart,
  });
  markApiLoop(t);
  assert.equal(
    claimDurableGateSupervisor(reuse.next),
    null,
    'unverifiable on the API loop: not proven dead, lease waits',
  );
  markApiMainThread(false);
  assert.ok(
    claimDurableGateSupervisor(reuse.next),
    'the exact legacy compare proves the reused PID is a different process',
  );
});

// ---------------------------------------------------------------------------------------------------------
// B2: writeDurableGateRecordFenced owner check. Unverifiable never counts as a proven-different owner.
// ---------------------------------------------------------------------------------------------------------
async function sqliteJob(root, key) {
  const service = new ManagedJobService(root, 4);
  const job = await service.submit(principal, {
    command: 'echo owner-fence',
    cwd: root,
    originTaskId: `hold-ball-${key}`,
    originInvocationId: 'invocation-1',
    idempotencyKey: key,
    executionSlaMs: 5000,
    wakeTarget: principal,
  });
  const setOwner = (identity) => {
    const database = openSupervisorStore(job);
    try {
      const row = database.prepare('SELECT record_json FROM managed_jobs WHERE job_id = ?').get(job.jobId);
      const record = { ...JSON.parse(row.record_json), ownerIdentity: identity, state: 'queued' };
      database
        .prepare('UPDATE managed_jobs SET record_json = ? WHERE job_id = ?')
        .run(JSON.stringify(record), job.jobId);
    } finally {
      closeSupervisorStore(database);
    }
  };
  return { service, job, setOwner };
}

test('B2 fenced write: a legacy-shaped owner stays fenced on the API loop; dead owner writes; reuse proceeds only via an exact compare', async (t) => {
  if (process.platform === 'win32') return t.skip('Unix process table only');
  if (!zhInstalled()) return t.skip('zh_CN locale is not installed on this host');
  const root = workspace(t);
  setLocale(t, ZH);
  const owner = await startOwner(t);
  const write = (job) => writeDurableGateRecordFenced(job, { ...rawDurableGateRecord(job), updatedAt: Date.now() });
  const revision = (job) => {
    const database = openSupervisorStore(job);
    try {
      return database.prepare('SELECT revision FROM managed_jobs WHERE job_id = ?').get(job.jobId).revision;
    } finally {
      closeSupervisorStore(database);
    }
  };

  // Live owner recorded by a pre-fix build.
  const liveCase = await sqliteJob(root, 'b2-live');
  liveCase.setOwner(owner.legacy);
  assert.ok(claimDurableGateSupervisor(liveCase.job));
  markApiLoop(t);
  const before = revision(liveCase.job);
  assert.equal(write(liveCase.job), false, 'unverifiable on the API loop: the owner fence stays');
  assert.equal(revision(liveCase.job), before);
  markApiMainThread(false);
  assert.equal(
    write(liveCase.job),
    false,
    'outside the API loop the live legacy owner is exactly matched and still fences',
  );

  // Owner PID gone: a real difference, even on the API loop.
  const deadCase = await sqliteJob(root, 'b2-dead');
  deadCase.setOwner({ pid: await deadPid(), ppid: 1, pgid: 1, startedAt: owner.legacy.startedAt });
  assert.ok(claimDurableGateSupervisor(deadCase.job));
  markApiLoop(t);
  assert.equal(write(deadCase.job), true, 'an absent owner PID in a successful read is proven different');
  markApiMainThread(false);

  // PID reuse: the API loop must refuse (unverifiable); an exact compare proceeds.
  const reuseCase = await sqliteJob(root, 'b2-reuse');
  const reusedStart = owner.legacy.startedAt.replace(/\d{2}:\d{2}:\d{2}/u, '00:00:01');
  reuseCase.setOwner({ ...owner.legacy, startedAt: reusedStart });
  assert.ok(claimDurableGateSupervisor(reuseCase.job));
  markApiLoop(t);
  assert.equal(write(reuseCase.job), false, 'unverifiable is never treated as a proven-different owner');
  markApiMainThread(false);
  assert.equal(write(reuseCase.job), true, 'the exact legacy compare proves the reused PID is another process');
});

test('B2 through a real worker: a live legacy owner still fences; a reused or dead owner settles by the original rule', async (t) => {
  if (process.platform === 'win32') return t.skip('Unix process table only');
  if (!zhInstalled()) return t.skip('zh_CN locale is not installed on this host');
  const root = workspace(t);
  setLocale(t, ZH);
  const owner = await startOwner(t);
  const apiService = new ManagedJobService(root, 4);

  const live = await sqliteJob(root, 'b2w-live');
  live.setOwner(owner.legacy);
  const liveInspection = await apiService.inspectDescriptorOffLoop(live.job);
  assert.equal(liveInspection.state, 'adopted', 'a live pre-fix owner is matched exactly in the worker and left alone');
  assert.equal(owner.child.exitCode, null);

  const reuse = await sqliteJob(root, 'b2w-reuse');
  reuse.setOwner({ ...owner.legacy, startedAt: owner.legacy.startedAt.replace(/\d{2}:\d{2}:\d{2}/u, '00:00:01') });
  const reuseInspection = await apiService.inspectDescriptorOffLoop(reuse.job);
  assert.ok(
    ['lost', 'terminal'].includes(reuseInspection.state),
    `reused PID is settled, got ${reuseInspection.state}`,
  );
  assert.equal(rawDurableGateRecord(reuse.job).state, 'terminal');
  assert.equal(owner.child.exitCode, null, 'the unrelated live process that reused the PID is never signalled');

  const dead = await sqliteJob(root, 'b2w-dead');
  dead.setOwner({ pid: await deadPid(), ppid: 1, pgid: 1, startedAt: owner.legacy.startedAt });
  const deadInspection = await apiService.inspectDescriptorOffLoop(dead.job);
  assert.ok(['lost', 'terminal'].includes(deadInspection.state), `dead owner is settled, got ${deadInspection.state}`);
});

// ---------------------------------------------------------------------------------------------------------
// The real entry evaluates the mark before any other module in its graph can read a process snapshot.
// ---------------------------------------------------------------------------------------------------------
// The entry body starts the server, so it is not run. A load hook keeps only the entry's static imports (same
// order) and appends "was the mark set when I was evaluated" to every compiled module, which evaluates the
// real dependency graph without starting anything.
const ENTRY_HOOKS = `
const DIST = process.env.ENTRY_PROBE_DIST;
const LEGACY = DIST + 'utils/cli-process-legacy-start.js';
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!url.startsWith(DIST) || !url.endsWith('.js') || result.format !== 'module') return result;
  let source = String(result.source);
  if (url === DIST + 'index.js') {
    let specifiers = [...source.matchAll(/^import\\s+(?:[^'"]*?\\sfrom\\s+)?['"]([^'"]+)['"]/gmu)].map((m) => m[1]);
    if (process.env.ENTRY_PROBE_MARK_LAST)
      specifiers = [...specifiers.filter((s) => !/api-main-thread-mark/u.test(s)), ...specifiers.filter((s) => /api-main-thread-mark/u.test(s))];
    source = specifiers.map((specifier) => 'import ' + JSON.stringify(specifier) + ';').join('\\n') + '\\n';
  }
  const name = JSON.stringify(url.slice(DIST.length));
  const tail = url === LEGACY
    ? '\\n(globalThis.__evalOrder ??= []).push({ module: ' + name + ', marked: onApiMainThread() });\\n'
    : '\\nimport { isApiMainThreadMarked as __marked } from ' + JSON.stringify(LEGACY) + ';\\n(globalThis.__evalOrder ??= []).push({ module: ' + name + ', marked: __marked() });\\n';
  return { ...result, source: source + tail, shortCircuit: true };
}
`;
const ENTRY_REGISTER = "import { register } from 'node:module'; register('./hooks.mjs', import.meta.url);\n";
const ENTRY_RUN = `
import { writeFileSync } from 'node:fs';
await import(process.env.ENTRY_PROBE_DIST + 'index.js');
writeFileSync(process.env.ENTRY_PROBE_OUT, JSON.stringify(globalThis.__evalOrder));
process.exit(0);
`;

test('the real API entry graph evaluates the mark first: no module body runs unmarked after it', async (t) => {
  const sourceEntry = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(
    sourceEntry.match(/^import .*$/mu)[0],
    /api-main-thread-mark\.js/u,
    'the mark is the first import of the entry',
  );
  const compiledEntry = readFileSync(new URL('../dist/index.js', import.meta.url), 'utf8');
  assert.match(
    compiledEntry.match(/^import .*$/mu)[0],
    /api-main-thread-mark\.js/u,
    'and stays first after compilation',
  );

  const dir = mkdtempSync(join(tmpdir(), 'issue2025-entry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'hooks.mjs'), ENTRY_HOOKS);
  writeFileSync(join(dir, 'register.mjs'), ENTRY_REGISTER);
  writeFileSync(join(dir, 'run.mjs'), ENTRY_RUN);
  const data = join(dir, 'data');
  mkdirSync(data);
  const evaluate = (markLast) => {
    const out = join(dir, markLast ? 'control.json' : 'order.json');
    const result = cp.spawnSync(process.execPath, ['--import', join(dir, 'register.mjs'), join(dir, 'run.mjs')], {
      encoding: 'utf8',
      timeout: 150_000,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        CAT_CAFE_DATA_DIR: data,
        ENTRY_PROBE_DIST: new URL('../dist/', import.meta.url).href,
        ENTRY_PROBE_MARK_LAST: markLast ? '1' : '',
        ENTRY_PROBE_OUT: out,
      },
    });
    assert.equal(result.status, 0, result.stderr.slice(-2000));
    return JSON.parse(readFileSync(out, 'utf8'));
  };

  const order = evaluate(false);
  assert.ok(order.length > 500, `the real graph was evaluated (${order.length} modules)`);
  assert.deepEqual(
    order.slice(0, 2),
    [
      { module: 'utils/cli-process-legacy-start.js', marked: false },
      { module: 'utils/api-main-thread-mark.js', marked: true },
    ],
    'only the mark module and its own dependency run before the mark is set',
  );
  assert.deepEqual(
    order.slice(2).filter((entry) => !entry.marked),
    [],
    'every later module sees the mark already set',
  );

  // Control: with the mark imported last the same probe sees modules that ran before it.
  const disordered = evaluate(true);
  const markAt = disordered.findIndex((entry) => entry.module === 'utils/api-main-thread-mark.js');
  assert.ok(markAt > 2, 'the control really moved the mark later');
  assert.ok(
    disordered.slice(0, markAt).some((entry) => !entry.marked),
    'the probe detects modules evaluated before the mark',
  );
  assert.deepEqual(readdirSync(data), [], 'evaluating the graph wrote nothing to the data directory');
});

// ---------------------------------------------------------------------------------------------------------
// Real HTTP Stop (DELETE /api/callbacks/hold-ball/:taskId). The test process stands in for the marked API loop.
// ---------------------------------------------------------------------------------------------------------
function stubDeps(task, threadId) {
  const removed = [];
  const audits = [];
  const dynamicTaskStore = {
    insert() {},
    getById: (id) => (id === task.id && !removed.includes(id) ? task : null),
    getAll: () => (removed.includes(task.id) ? [] : [task]),
    remove(id) {
      removed.push(id);
      return true;
    },
    updateParamsIfCurrent(id, expected, next) {
      if (id !== task.id || task.params !== expected) return false;
      task.params = next;
      return true;
    },
    setEnabled(id, enabled) {
      if (id !== task.id) return false;
      task.enabled = enabled;
      return true;
    },
  };
  return {
    deps: {
      registry: undefined,
      ownerUserId: 'test-user',
      taskRunner: { registerDynamic() {}, unregister() {} },
      templateRegistry: { get: () => undefined },
      dynamicTaskStore,
      scheduleMutationAuditStore: {
        deleteTaskWithAudit(taskId, audit) {
          if (!dynamicTaskStore.remove(taskId)) return false;
          audits.push(audit);
          return true;
        },
        setTaskEnabledWithAudit() {
          return true;
        },
        updateTaskParamsAndEnabledWithAudit(taskId, currentParams, nextParams, enabled, audit) {
          if (taskId !== task.id || task.params !== currentParams) return false;
          task.params = nextParams;
          task.enabled = enabled;
          audits.push(audit);
          return true;
        },
      },
      messageStore: { append: async (message) => ({ id: 'msg', ...message }) },
      socketManager: { broadcastToRoom() {} },
      threadStore: {
        get: (id) => (id === threadId ? { id, createdBy: 'test-user', participants: [] } : null),
        list: () => [{ id: threadId, createdBy: 'test-user', participants: [] }],
      },
      cancelManagedWakeIfTaskMatches: () => true,
    },
    removed,
    audits,
  };
}

async function buildApp(deps) {
  const { InvocationRegistry } = await import('../dist/domains/cats/services/agents/invocation/InvocationRegistry.js');
  const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');
  const { callbacksRoutes } = await import('../dist/routes/callbacks.js');
  const app = Fastify();
  app.get('/__ping', async () => ({ ok: true }));
  await app.register(callbacksRoutes, {
    registry: new InvocationRegistry(),
    messageStore: { getMessagesForThread: async () => [] },
    socketManager: { broadcastAgentMessage() {}, getMessages: () => [] },
    threadStore: new ThreadStore(),
    evidenceStore: { store: async () => {}, search: async () => [] },
    markerQueue: { enqueue() {} },
    reflectionService: { run: async () => {} },
    holdBallDeps: { ...deps, registry: undefined },
  });
  return app;
}

/** A sqlite_v1 carrier holds only the job reference; a pre-SQLite one carries its descriptor in place. */
function holdTask(id, threadId, durableJob) {
  const reference = durableJob.recordStorage === 'sqlite_v1' ? { jobId: durableJob.jobId } : { durableJob };
  return {
    id,
    templateId: 'reminder',
    trigger: { type: 'once', fireAt: Date.now() + 60_000 },
    params: {
      message: '持球唤醒',
      targetCatId: 'codex',
      triggerUserId: durableJob.wakeTarget.userId,
      holdLifecycle: {
        mode: 'wake_when',
        status: 'active',
        wakeAt: Date.now() + 60_000,
        createdBy: 'hold-ball:codex',
        managedCommand: { state: 'command_running', command: 'pnpm gate', startedAt: Date.now() - 1_000, ...reference },
      },
    },
    display: { label: '持球唤醒 (codex)', category: 'system', description: '...' },
    deliveryThreadId: threadId,
    enabled: true,
    createdBy: 'hold-ball:codex',
    createdAt: new Date().toISOString(),
  };
}

/** Fires the DELETE, then an unrelated request while it is in flight; reports who finished first. */
async function stopWithAdjacentRequest(app, taskId) {
  const finished = [];
  const started = performance.now();
  const stamps = {};
  const stop = app
    .inject({
      method: 'DELETE',
      url: `/api/callbacks/hold-ball/${taskId}`,
      headers: { 'x-cat-cafe-user': 'test-user' },
    })
    .then((res) => {
      finished.push('stop');
      stamps.stop = Math.round(performance.now() - started);
      return res;
    });
  await sleep(5);
  stamps.pingSent = Math.round(performance.now() - started);
  const ping = app.inject({ method: 'GET', url: '/__ping' }).then((res) => {
    finished.push('ping');
    stamps.ping = Math.round(performance.now() - started);
    return res;
  });
  let ticks = 0;
  let maxGap = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    ticks += 1;
  }, 2);
  const [res, pong] = await Promise.all([stop, ping]);
  clearInterval(timer);
  assert.equal(pong.statusCode, 200);
  return { res, finished, ticks, maxGap, stamps };
}

test('HTTP Stop, sqlite_v1 job: the cancel runs off the API loop, no blocking spawn there, adjacent requests proceed', async (t) => {
  if (process.platform === 'win32') return t.skip('Unix process table only');
  const root = workspace(t);
  const threadId = 'thread-1';
  const service = new ManagedJobService(root, 4, 'test-user');
  const job = await service.submit(
    { userId: 'test-user', threadId, catId: 'codex' },
    {
      command: 'pnpm gate',
      cwd: root,
      originTaskId: 'hold-ball-http-sqlite',
      originInvocationId: 'invocation-1',
      idempotencyKey: 'http-sqlite',
      executionSlaMs: 5000,
      wakeTarget: { userId: 'test-user', threadId, catId: 'codex' },
    },
  );
  service.admit({ userId: 'test-user', threadId, catId: 'codex' }, job.jobId, 'visible-queued-message');
  const task = holdTask('hold-ball-http-sqlite', threadId, job);
  const { deps } = stubDeps(task, threadId);
  const app = await buildApp(deps);
  t.after(() => app.close());
  markApiLoop(t);
  const spawned = countMainThreadSyncSpawns(t);

  const { res, finished, ticks, maxGap, stamps } = await stopWithAdjacentRequest(app, task.id);
  const body = JSON.parse(res.body);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(body.cancelled, true, 'the worker settled the queued job exactly as the sync cancel did');
  assert.deepEqual(
    finished,
    ['ping', 'stop'],
    `the unrelated request was answered while Stop was still in the worker ${JSON.stringify(stamps)} maxGap=${maxGap}`,
  );
  assert.ok(ticks > 3, `the API loop kept ticking during Stop (${ticks} ticks)`);
  assert.deepEqual(
    spawned.filter((call) => call.file === '/bin/ps'),
    [],
    'no blocking process-table read ran on the API loop',
  );
  assert.equal(lease(job).supervisor_epoch, CURRENT_DURABLE_GATE_SUPERVISOR_EPOCH);
});

for (const [label, kind] of OWNER_KINDS) {
  test(`HTTP Stop, valid pre-SQLite full_gate with a live owner and a successful same-epoch claim (${label})`, async (t) => {
    if (process.platform === 'win32') return t.skip('Unix process table only');
    const root = workspace(t);
    const owner = await startOwner(t);
    const identity = ownerIdentity(owner, kind, t);
    if (!identity) return;
    const threadId = 'thread-1';
    // The route's service uses this API process's epoch: the descriptor was admitted under it, as in production.
    const job = legacyGateJob(root, `http-legacy-${kind}`, CURRENT_DURABLE_GATE_SUPERVISOR_EPOCH);
    initializeDurableManagedGateJob(job);
    assert.equal(recordDurableManagedGateProcess(job, identity), true);
    assert.equal(job.recordStorage, undefined, 'the descriptor stays a pre-SQLite one: not re-admitted, not rewritten');
    const task = holdTask(job.originTaskId, threadId, job);
    const { deps, removed } = stubDeps(task, threadId);
    const app = await buildApp(deps);
    t.after(() => app.close());
    markApiLoop(t);
    const spawned = countMainThreadSyncSpawns(t);

    const first = await stopWithAdjacentRequest(app, task.id);
    assert.equal(first.res.statusCode, 202, first.res.body);
    assert.equal(JSON.parse(first.res.body).status, 'pending');
    assert.deepEqual(
      first.finished,
      ['ping', 'stop'],
      'the adjacent request returned before the identity read finished',
    );
    assert.deepEqual(
      spawned.filter((call) => call.file === '/bin/ps'),
      [],
      'no blocking process-table read ran on the API loop',
    );
    const record = rawDurableGateRecord(job);
    assert.equal(record.state, 'cancelling', 'the supervisor was granted the claim and reached the identity read');
    assert.equal(record.cancel?.jobId, job.jobId);
    const [code, signal] = await Promise.race([owner.exited, sleep(10_000).then(() => ['timeout'])]);
    assert.equal(signal, 'SIGTERM', `the exact owner group was signalled after the claim (code=${code})`);
    assert.equal(lease(job).supervisor_epoch, CURRENT_DURABLE_GATE_SUPERVISOR_EPOCH);
    assert.equal(lease(job).fencing_token, 1);
    assert.deepEqual(removed, [], 'the hold task is retained until the durable terminal is proven');

    // The retry (a different real worker) proves the exit and settles under the same continuous fence.
    const second = await stopWithAdjacentRequest(app, task.id);
    assert.equal(second.res.statusCode, 200, second.res.body);
    assert.equal(JSON.parse(second.res.body).cancelled, true);
    assert.equal(rawDurableGateRecord(job).state, 'terminal');
    assert.equal(rawDurableGateRecord(job).terminalStatus, 'cancelled');
    assert.equal(lease(job).fencing_token, 1);
    assert.deepEqual(
      spawned.filter((call) => call.file === '/bin/ps'),
      [],
      'still no blocking process-table read on the API loop after the retry',
    );
  });
}

test('HTTP Stop: two DELETEs in flight together send one first SIGTERM', async (t) => {
  if (process.platform === 'win32') return t.skip('Unix process table only');
  const root = workspace(t);
  const owner = await startCountingOwner(t, root);
  const job = legacyGateJob(root, 'http-concurrent', CURRENT_DURABLE_GATE_SUPERVISOR_EPOCH);
  initializeDurableManagedGateJob(job);
  assert.equal(recordDurableManagedGateProcess(job, owner.current), true);
  const task = holdTask(job.originTaskId, 'thread-1', job);
  const { deps } = stubDeps(task, 'thread-1');
  const app = await buildApp(deps);
  t.after(() => app.close());
  const del = () =>
    app.inject({
      method: 'DELETE',
      url: `/api/callbacks/hold-ball/${task.id}`,
      headers: { 'x-cat-cafe-user': 'test-user' },
    });

  // Both requests enter their workers together: the window is the read of `running` before either writes.
  const [a, b] = await Promise.all([del(), del()]);
  await sleep(600);
  assert.deepEqual([a.statusCode, b.statusCode], [202, 202], `${a.body} / ${b.body}`);
  assert.equal(owner.sigterms(), 1, 'one first SIGTERM across both requests');
  assert.equal(rawDurableGateRecord(job).state, 'cancelling');
});

test('control: the pre-change shape (cancel on the API loop) does spawn blocking reads there, so the spy can see them', async (t) => {
  if (process.platform === 'win32') return t.skip('Unix process table only');
  const { cancelDurableManagedGateJob } = await import('../dist/domains/managed-job/durable-managed-gate-job.js');
  const root = workspace(t);
  const owner = await startOwner(t);
  const job = legacyGateJob(root, 'control', CURRENT_DURABLE_GATE_SUPERVISOR_EPOCH);
  initializeDurableManagedGateJob(job);
  assert.equal(recordDurableManagedGateProcess(job, owner.current), true);
  const spawned = countMainThreadSyncSpawns(t);
  const outcome = cancelDurableManagedGateJob(job, { cancelledBy: 'operator:user1', reason: 'explicit_hold_cancel' });
  assert.equal(outcome.state, 'pending');
  assert.ok(spawned.filter((call) => call.file === '/bin/ps').length >= 1, 'the old shape blocks the calling thread');
  await owner.exited;
});
