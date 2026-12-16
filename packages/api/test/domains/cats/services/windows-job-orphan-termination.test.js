import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const { createWindowsProviderHostScope } = await import('../../../../dist/utils/windows-provider-host.js');
const { terminateOrphanWindowsJobHosts } = await import(
  '../../../../dist/domains/cats/services/agents/invocation/WindowsJobStopRecovery.js'
);
const { recordWindowsJobExecutionLink, resolveWindowsJobLinksDirectory } = await import(
  '../../../../dist/utils/windows-job-execution-links.js'
);
const { resolveWindowsJobDirectory } = await import('../../../../dist/utils/windows-job-owner.js');

const SEP = String.fromCharCode(92);
const CONTROLLER_BIRTH = '2026-11-27T01:00:00.0000000Z';

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function forbidProcessKill(t) {
  const calls = [];
  const original = process.kill;
  process.kill = (...args) => {
    calls.push(args);
    throw new Error('process.kill is forbidden in orphan termination');
  };
  t.after(() => {
    process.kill = original;
  });
  return calls;
}

function ownerRecord(jobName, overrides = {}) {
  return {
    v: 1,
    jobName,
    apiPid: 4321,
    helperPid: 4322,
    sessionId: 1,
    createdAt: 1,
    controller: { pid: 200, createdAt: CONTROLLER_BIRTH },
    ...overrides,
  };
}

function fixture(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'orphan-provider-owner-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const jobName = options.jobName ?? `Local${SEP}ClowderProviderJob-${randomUUID()}`;
  const executionId = options.executionId ?? `exec-orphan-${randomUUID()}`;
  const invocationId = options.invocationId ?? `inv-orphan-${randomUUID()}`;
  const execution = {
    executionId,
    invocationId,
    threadId: 'thread-orphan',
    catId: 'cat-orphan',
    userId: 'default-user',
  };
  if (options.ownerRecord !== false) {
    mkdirSync(resolveWindowsJobDirectory(dataDir), { recursive: true });
    const record = typeof options.ownerRecord === 'function' ? options.ownerRecord(jobName) : options.ownerRecord;
    const value = record === '<broken>' ? '{"v":1,' : JSON.stringify(record ?? ownerRecord(jobName));
    writeFileSync(join(resolveWindowsJobDirectory(dataDir), options.ownerFileName ?? 'owner.json'), value);
  }
  if (options.extraOwnerRecord) {
    mkdirSync(resolveWindowsJobDirectory(dataDir), { recursive: true });
    writeFileSync(join(resolveWindowsJobDirectory(dataDir), 'owner-2.json'), JSON.stringify(options.extraOwnerRecord));
  }
  if (options.link === false) {
    mkdirSync(resolveWindowsJobLinksDirectory(dataDir), { recursive: true });
    writeFileSync(
      join(
        resolveWindowsJobLinksDirectory(dataDir),
        `${encodeURIComponent(jobName)}.${encodeURIComponent(invocationId)}.json`,
      ),
      options.tornLink ? '{"v":1,' : '{}',
    );
  } else {
    recordWindowsJobExecutionLink({
      dataDir,
      jobName,
      execution: options.linkExecutionId
        ? { ...execution, executionId: options.linkExecutionId }
        : (options.linkExecution ?? execution),
    });
  }
  return { dataDir, jobName, executionId, invocationId, execution };
}

test('an active or unconfirmed owner blocks before any native call', async (t) => {
  const killCalls = forbidProcessKill(t);
  for (const [name, isOwnerActive, reason] of [
    ['active', () => true, 'active_owner_present'],
    ['missing', undefined, 'active_owner_unverified'],
    ['unknown', () => Promise.reject(new Error('tracker unavailable')), 'active_owner_unknown'],
  ]) {
    const f = fixture(t);
    let nativeCalls = 0;
    const result = await terminateOrphanWindowsJobHosts({
      executionId: f.executionId,
      invocationIds: [f.invocationId],
      dataDir: f.dataDir,
      execute: async () => {
        nativeCalls++;
        throw new Error('native termination must not run');
      },
      ...(isOwnerActive === undefined ? {} : { isOwnerActive }),
    });
    assert.equal(result.stopped, false, name);
    assert.deepEqual(result.terminatedPids, [], name);
    assert.equal(result.remaining[0].reason, reason, name);
    assert.equal(nativeCalls, 0, name);
  }
  assert.deepEqual(killCalls, []);
});

test('different-execution, shared and unlisted-invocation links are refused', async (t) => {
  const killCalls = forbidProcessKill(t);
  const foreign = fixture(t, { linkExecutionId: 'foreign-execution' });
  const foreignLink = await terminateOrphanWindowsJobHosts({
    executionId: foreign.executionId,
    invocationIds: [foreign.invocationId],
    dataDir: foreign.dataDir,
    execute: async () => {
      throw new Error('foreign execution must not reach native termination');
    },
    isOwnerActive: () => false,
  });
  assert.equal(foreignLink.remaining[0].reason, 'link_foreign_execution');

  for (const extra of [
    { executionId: 'another-execution', invocationId: 'another-invocation' },
    { executionId: null, invocationId: 'unlisted-invocation' },
  ]) {
    const f = fixture(t);
    recordWindowsJobExecutionLink({
      dataDir: f.dataDir,
      jobName: f.jobName,
      execution: {
        ...f.execution,
        executionId: extra.executionId ?? f.executionId,
        invocationId: extra.invocationId,
      },
    });
    const result = await terminateOrphanWindowsJobHosts({
      executionId: f.executionId,
      invocationIds: [f.invocationId],
      dataDir: f.dataDir,
      execute: async () => {
        throw new Error('shared job must not reach native termination');
      },
      isOwnerActive: () => false,
    });
    assert.equal(result.stopped, false);
    assert.equal(result.remaining[0].reason, 'link_foreign_execution');
  }
  assert.deepEqual(killCalls, []);
});

test('legacy API jobs, wrong prefixes and incomplete evidence fail closed', async (t) => {
  const killCalls = forbidProcessKill(t);
  const noNative = async () => {
    throw new Error('unverified evidence must not reach native termination');
  };
  const run = async (f, execute = noNative) =>
    terminateOrphanWindowsJobHosts({
      executionId: f.executionId,
      invocationIds: [f.invocationId],
      dataDir: f.dataDir,
      execute,
      isOwnerActive: () => false,
    });

  const legacyJob = `Local${SEP}ClowderApiJob-${randomUUID()}`;
  const legacy = fixture(t, {
    jobName: legacyJob,
    ownerRecord: {
      v: 1,
      jobName: legacyJob,
      apiPid: 4321,
      helperPid: 4322,
      sessionId: 1,
      createdAt: 1,
    },
  });
  assert.equal((await run(legacy)).remaining[0].reason, 'job_not_provider_host');

  const emptySuffix = `Local${SEP}ClowderProviderJob-`;
  assert.equal(
    (await run(fixture(t, { jobName: emptySuffix, ownerRecord: ownerRecord(emptySuffix) }))).remaining[0].reason,
    'job_not_provider_host',
  );

  assert.equal((await run(fixture(t, { link: false, tornLink: true }))).remaining[0].reason, 'link_unreadable');
  assert.equal((await run(fixture(t, { ownerRecord: '<broken>' }))).remaining[0].reason, 'owner_records_unreadable');
  assert.equal((await run(fixture(t, { ownerRecord: false }))).remaining[0].reason, 'owner_record_missing');
  const f = fixture(t);
  const duplicate = fixture(t, {
    jobName: f.jobName,
    executionId: f.executionId,
    invocationId: f.invocationId,
    ownerRecord: ownerRecord(f.jobName),
    extraOwnerRecord: ownerRecord(f.jobName),
  });
  assert.equal((await run(duplicate)).remaining[0].reason, 'owner_record_ambiguous');
  assert.deepEqual(killCalls, []);
});

test('native refusals and incomplete native output are preserved without signalling', async (t) => {
  const killCalls = forbidProcessKill(t);
  for (const reason of [
    'host_not_in_job',
    'host_process_newer_than_owner_record',
    'helper_in_job',
    'controller_in_job',
    'session_mismatch',
    'job_query_failed:5',
  ]) {
    const f = fixture(t);
    const result = await terminateOrphanWindowsJobHosts({
      executionId: f.executionId,
      invocationIds: [f.invocationId],
      dataDir: f.dataDir,
      execute: async (_command, args) => {
        const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
        assert.match(script, /IsProcessInJob/);
        assert.match(script, /TerminateProcess/);
        return {
          stdout: `${JSON.stringify({
            jobName: f.jobName,
            action: 'refused',
            state: 'present',
            reason,
            activeProcesses: 2,
          })}\r\n`,
          stderr: '',
        };
      },
      isOwnerActive: () => false,
    });
    assert.equal(result.stopped, false, reason);
    assert.deepEqual(result.terminatedPids, [], reason);
    assert.equal(result.remaining[0].verdict, 'present', reason);
    assert.equal(result.remaining[0].reason, reason, reason);
  }

  for (const [name, execute] of [
    ['empty rows', async () => ({ stdout: '[]', stderr: '' })],
    ['malformed json', async () => ({ stdout: 'not-json', stderr: '' })],
    [
      'transport failure',
      async () => {
        throw new Error('powershell unavailable');
      },
    ],
  ]) {
    const f = fixture(t);
    const result = await terminateOrphanWindowsJobHosts({
      executionId: f.executionId,
      invocationIds: [f.invocationId],
      dataDir: f.dataDir,
      execute,
      isOwnerActive: () => false,
    });
    assert.equal(result.stopped, false, name);
    assert.deepEqual(result.terminatedPids, [], name);
    assert.equal(result.remaining[0].verdict, 'unknown', name);
    assert.match(result.remaining[0].reason, /native_(result_incomplete|termination_failed)/, name);
  }
  assert.deepEqual(killCalls, []);
});

test(
  'a cross-session record is never read as an absent job',
  { skip: process.platform !== 'win32', timeout: 30_000 },
  async (t) => {
    const f = fixture(t, {
      ownerRecord: (jobName) => ownerRecord(jobName, { sessionId: 999 }),
    });
    const result = await terminateOrphanWindowsJobHosts({
      executionId: f.executionId,
      invocationIds: [f.invocationId],
      dataDir: f.dataDir,
      isOwnerActive: () => false,
    });
    assert.equal(result.stopped, false);
    assert.deepEqual(result.terminatedPids, []);
    assert.equal(result.remaining[0].verdict, 'unknown');
    assert.equal(result.remaining[0].reason, 'session_mismatch');
  },
);

test(
  'verified orphan provider-host job is terminated and its provider tree is reaped',
  { skip: process.platform !== 'win32', timeout: 120_000 },
  async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'orphan-provider-job-'));
    const executionId = `exec-orphan-${randomUUID()}`;
    const invocationId = `inv-${randomUUID()}`;
    const providerPidFile = join(dataDir, 'provider.pid');
    let scope;
    t.after(async () => {
      await scope?.close().catch(() => {});
      rmSync(dataDir, { recursive: true, force: true });
    });
    scope = await createWindowsProviderHostScope({
      dataDir,
      execution: {
        executionId,
        invocationId,
        threadId: 'thread-orphan',
        catId: 'cat-orphan',
        userId: 'default-user',
      },
    });
    const host = await scope.take();
    const hostProcess = host.launch({
      command: process.execPath,
      args: [
        '-e',
        "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);",
        providerPidFile,
      ],
      stdin: 'ignore',
    });
    const hostPid = hostProcess.pid;
    assert.ok(hostPid, 'host pid');
    await waitUntil(() => existsSync(providerPidFile), 'provider pid file');
    const providerPid = Number(readFileSync(providerPidFile, 'utf8'));
    assert.ok(Number.isSafeInteger(providerPid) && providerPid > 0);
    assert.notEqual(providerPid, hostPid, 'provider is a distinct child inside the job');
    await waitUntil(() => alive(providerPid), 'provider alive');
    assert.equal(alive(hostPid), true, 'host alive before verified termination');

    const result = await terminateOrphanWindowsJobHosts({
      executionId,
      invocationIds: [invocationId],
      dataDir,
      isOwnerActive: async () => false,
    });
    assert.equal(result.attempted, true);
    assert.equal(result.stopped, true, JSON.stringify(result.remaining));
    assert.deepEqual(result.terminatedPids, [hostPid]);
    assert.ok(
      result.remaining.every((job) => job.verdict === 'absent'),
      JSON.stringify(result.remaining),
    );
    await waitUntil(() => !alive(hostPid), 'host exited');
    await waitUntil(() => !alive(providerPid), 'provider tree reaped');
  },
);

test(
  'a forged host pid outside the real provider job is refused and left alive',
  { skip: process.platform !== 'win32', timeout: 120_000 },
  async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'orphan-provider-forged-'));
    const executionId = `exec-forged-${randomUUID()}`;
    const invocationId = `inv-forged-${randomUUID()}`;
    const decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    let scope;
    t.after(async () => {
      await scope?.close().catch(() => {});
      if (decoy.exitCode === null && decoy.signalCode === null) {
        decoy.kill();
        await new Promise((resolve) => decoy.once('exit', resolve));
      }
      rmSync(dataDir, { recursive: true, force: true });
    });
    assert.ok(decoy.pid, 'isolated decoy pid');
    scope = await createWindowsProviderHostScope({
      dataDir,
      execution: {
        executionId,
        invocationId,
        threadId: 'thread-forged',
        catId: 'cat-orphan',
        userId: 'default-user',
      },
    });
    const host = await scope.take();
    const hostProcess = host.launch({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      stdin: 'ignore',
    });
    const hostPid = hostProcess.pid;
    assert.ok(hostPid, 'host pid');
    const ownerDirectory = resolveWindowsJobDirectory(dataDir);
    await waitUntil(() => readdirSync(ownerDirectory).some((name) => name.endsWith('.json')), 'owner record');
    const ownerPath = join(
      ownerDirectory,
      readdirSync(ownerDirectory).find((name) => name.endsWith('.json')),
    );
    const record = JSON.parse(readFileSync(ownerPath, 'utf8'));
    assert.equal(record.apiPid, hostPid);
    writeFileSync(ownerPath, JSON.stringify({ ...record, apiPid: decoy.pid }));

    const result = await terminateOrphanWindowsJobHosts({
      executionId,
      invocationIds: [invocationId],
      dataDir,
      isOwnerActive: () => false,
    });
    assert.equal(result.stopped, false);
    assert.deepEqual(result.terminatedPids, []);
    assert.equal(result.remaining[0].verdict, 'present');
    assert.equal(result.remaining[0].reason, 'host_not_in_job');
    assert.equal(alive(decoy.pid), true, 'forged pid must not be signalled');
    assert.equal(alive(hostPid), true, 'real host is untouched when ownership cannot be proven');
  },
);
