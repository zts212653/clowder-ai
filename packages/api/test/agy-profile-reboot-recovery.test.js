import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import {
  evaluateWin32NativeTurnRetirement,
  isWin32NativeTurnRetired,
} from '../dist/domains/cats/services/agents/providers/agy-native/profile-turn/win32-process-identity.js';

const home = 'C:\\isolated\\profiles\\qa';
const born = '2026-11-30T03:06:18.4522560Z';
const boot = '2026-12-01T11:06:49.5000000Z';
const owner = { identity: { pid: 34572, ppid: 91, pgid: 0, startedAt: born } };
const noJob = { status: 'none' };

test('a verified later kernel boot retires a legacy AGY carrier without a Windows job link', () => {
  assert.equal(evaluateWin32NativeTurnRetirement(owner, home, [], noJob, boot).retired, true);
});

test('same boot, missing boot, and live ownership evidence keep the legacy carrier protected', () => {
  for (const value of [undefined, 'unknown', '2026-11-28T00:00:00.0000000Z', born]) {
    assert.equal(evaluateWin32NativeTurnRetirement(owner, home, [], noJob, value).retired, false);
  }
  const activeOwner = { pid: 34572, ppid: 91, startedAt: born, commandLine: null };
  const activeChild = { pid: 91, ppid: 34572, startedAt: boot, commandLine: null };
  const marker = { pid: 92, ppid: 1, startedAt: boot, commandLine: 'agy HOME=' + home };
  for (const rows of [null, [activeOwner], [activeChild], [marker]]) {
    assert.equal(evaluateWin32NativeTurnRetirement(owner, home, rows, noJob, boot).retired, false);
  }
  const unverified = { status: 'unverified', reason: 'job_still_owns_members' };
  assert.equal(evaluateWin32NativeTurnRetirement(owner, home, [], unverified, boot).retired, false);
});

test('same-boot recovery requires exact absence of every Job registered on the profile lease', async (t) => {
  const jobs = [1, 2].map((id) => ({
    jobName: `Local\\ClowderProviderJob-00000000-0000-4000-8000-00000000000${id}`,
    sessionId: 1,
  }));
  const caseRows = [{ pid: 0, ppid: 0, startedAt: null, commandLine: null }];
  let remainingJob = jobs[1];
  t.mock.method(childProcess, 'execFile', (_command, args, _options, done) => {
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    if (script.includes('Win32_Process -ErrorAction Stop')) {
      done(null, JSON.stringify({ rows: caseRows, bootedAt: '2026-11-28T00:00:00.0000000Z' }));
      return;
    }
    const job = jobs.find((target) => script.includes(target.jobName));
    assert.ok(job, 'query must name a Job registered on the lease');
    const state = job === remainingJob ? { state: 'present', activeProcesses: 1 } : { state: 'absent', nativeError: 2 };
    done(null, JSON.stringify({ ...job, ...state }));
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await isWin32NativeTurnRetired({ ...owner, windowsCarrierJobs: jobs }, home), false);
    remainingJob = undefined;
    assert.equal(await isWin32NativeTurnRetired({ ...owner, windowsCarrierJobs: jobs }, home), true);
    assert.equal(await isWin32NativeTurnRetired({ ...owner, windowsCarrierJobs: [] }, home), true);
    assert.equal(await isWin32NativeTurnRetired(owner, home), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
