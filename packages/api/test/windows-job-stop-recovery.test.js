/**
 * #1838: how Windows job stop evidence reaches the TurnExecution owner.
 *
 * Portable: the native query is injected, so every platform checks which verdicts may release an
 * execution and which must keep it protected. The real kernel job and a real restart are covered by
 * windows-job-owner.test.js and windows-job-restart-recovery.test.js.
 */

import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const { InMemoryTurnExecutionStore } = await import(
  '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js'
);
const { TurnExecutionStartupReconciler } = await import(
  '../dist/domains/cats/services/agents/invocation/TurnExecutionStartupReconciler.js'
);
const { hasUnconfirmedProviderTeardown } = await import(
  '../dist/domains/cats/services/stores/ports/TurnExecutionStore.js'
);
const { clearSettledWindowsJobEvidence, recordVerifiedWindowsJobTeardowns, stopWithWindowsJobProof } = await import(
  '../dist/domains/cats/services/agents/invocation/WindowsJobStopRecovery.js'
);
const { recordWindowsJobExecutionLink, resolveWindowsJobLinksDirectory } = await import(
  '../dist/utils/windows-job-execution-links.js'
);
const { queryWindowsJobStopEvidence, resolveWindowsJobDirectory } = await import('../dist/utils/windows-job-owner.js');

const SEP = String.fromCharCode(92);
const JOB = `Local${SEP}ClowderApiJob-recovery-test`;
const answer = (observed) => async () => ({ stdout: `${JSON.stringify(observed)}\r\n`, stderr: '' });
const ABSENT = answer({ state: 'absent', nativeError: 2, sessionId: 1 });

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'issue1838-recovery-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  mkdirSync(resolveWindowsJobDirectory(dataDir), { recursive: true });
  writeFileSync(
    join(resolveWindowsJobDirectory(dataDir), 'owner.json'),
    JSON.stringify({ v: 1, jobName: JOB, apiPid: 4321, helperPid: 4322, sessionId: 1, createdAt: 1 }),
  );
  const store = new InMemoryTurnExecutionStore();
  const start = (id, { providerStarted = true } = {}) => {
    const execution = {
      executionId: `parent-${id}`,
      invocationId: id,
      threadId: 'thread-1',
      catId: 'codex',
      userId: 'user-1',
    };
    store.createRunning({
      invocationId: id,
      parentInvocationId: execution.executionId,
      threadId: execution.threadId,
      userId: execution.userId,
      catId: execution.catId,
      executionKind: 'ordinary',
      startedAt: 1,
      providerLifecycleTracked: true,
    });
    if (providerStarted) assert.equal(store.markProviderStarted(id, 2), true);
    return execution;
  };
  const link = (execution) => recordWindowsJobExecutionLink({ dataDir, jobName: JOB, execution });
  const reconcile = () =>
    new TurnExecutionStartupReconciler({
      store,
      settleEndedTurnResponse: async (turn) => store.clearResponsePending(turn.invocationId),
    }).reconcile({ processStartedAt: Date.now() + 1 });
  return { dataDir, store, start, link, reconcile };
}

test('only same-session ERROR_FILE_NOT_FOUND is a stop verdict', { timeout: 20_000 }, async () => {
  const record = { jobName: JOB, sessionId: 1 };
  const answer = (observed) => ({ execute: async () => ({ stdout: `${JSON.stringify(observed)}\r\n`, stderr: '' }) });

  const failed = await queryWindowsJobStopEvidence(record, {
    execute: async () => {
      throw new Error('powershell unavailable');
    },
  });
  assert.equal(failed.verdict, 'unknown');
  assert.equal(failed.activeProcesses, 0);
  const unparseable = await queryWindowsJobStopEvidence(record, {
    execute: async () => ({ stdout: 'not json at all', stderr: '' }),
  });
  assert.equal(unparseable.verdict, 'unknown');

  assert.equal(
    (await queryWindowsJobStopEvidence(record, answer({ state: 'absent', nativeError: 2, sessionId: 1 }))).verdict,
    'absent',
  );
  // A `Local\` name does not resolve from another session, so a live job looks absent from there.
  const otherSession = await queryWindowsJobStopEvidence(
    record,
    answer({ state: 'absent', nativeError: 2, sessionId: 2 }),
  );
  assert.equal(otherSession.verdict, 'unknown');
  assert.match(otherSession.reason, /other_session/);
  assert.equal(
    (await queryWindowsJobStopEvidence(record, answer({ state: 'absent', nativeError: 2 }))).verdict,
    'unknown',
  );
  // A bare label or another native code is never proof the owner is gone.
  assert.equal(
    (await queryWindowsJobStopEvidence(record, answer({ state: 'absent', sessionId: 1 }))).verdict,
    'unknown',
  );
  assert.equal(
    (await queryWindowsJobStopEvidence(record, answer({ state: 'absent', nativeError: 5, sessionId: 1 }))).verdict,
    'unknown',
  );
  const present = await queryWindowsJobStopEvidence(
    record,
    answer({ state: 'present', activeProcesses: 2, sessionId: 1 }),
  );
  assert.deepEqual([present.verdict, present.activeProcesses], ['present', 2]);
});

test('a verifiably closed job releases exactly its linked executions, and they settle', async (t) => {
  const { dataDir, store, start, link, reconcile } = fixture(t);
  link(start('child-1'));
  // Started under some other owner with no link: no proof covers it. Since #1849 it still settles
  // through the ordinary Host interruption, but its physical exit stays unknown.
  start('unlinked');

  const pass = await recordVerifiedWindowsJobTeardowns({ store, dataDir, execute: ABSENT });
  assert.deepEqual(pass.released, ['child-1'], 'only the linked execution gets a teardown');
  assert.deepEqual(pass.preserved, []);

  const recovery = await reconcile();
  assert.deepEqual([...recovery.invocationIds].sort(), ['child-1', 'unlinked']);
  assert.equal(store.get('child-1').status, 'interrupted');
  assert.equal(store.get('child-1').terminalReason, 'process_restart');
  assert.equal(hasUnconfirmedProviderTeardown(store.get('child-1')), false);
  assert.equal(store.get('unlinked').status, 'interrupted');
  assert.equal(store.get('unlinked').providerTeardownAt, undefined, 'no proof, so no teardown is written');

  assert.deepEqual(await clearSettledWindowsJobEvidence({ store, pass }), { clearedLinks: 1, clearedJobs: 1 });
  assert.deepEqual(readdirSync(resolveWindowsJobDirectory(dataDir)), []);
  assert.deepEqual(readdirSync(resolveWindowsJobLinksDirectory(dataDir)), []);
  // Repeating recovery finds nothing left to prove and changes nothing.
  const again = await recordVerifiedWindowsJobTeardowns({ store, dataDir, execute: ABSENT });
  assert.deepEqual([again.released, again.resolution.verifiedStopped], [[], []]);
});

test('startup batches closed jobs and reads links once after checking their controllers', async (t) => {
  const { dataDir, store, start } = fixture(t);
  const providerJob = JOB.replace('ClowderApiJob-', 'ClowderProviderJob-');
  const secondJob = `${JOB}-other`;
  const ownerDir = resolveWindowsJobDirectory(dataDir);
  const linkDir = resolveWindowsJobLinksDirectory(dataDir);
  const owner = { v: 1, apiPid: 4321, helperPid: 4322, sessionId: 1, createdAt: 1 };
  const controller = { pid: 200, createdAt: '2026-11-27T01:00:00.0000000Z' };
  writeFileSync(join(ownerDir, 'owner.json'), JSON.stringify({ ...owner, jobName: providerJob, controller }));
  writeFileSync(join(ownerDir, 'other.json'), JSON.stringify({ ...owner, jobName: secondJob }));
  recordWindowsJobExecutionLink({ dataDir, jobName: providerJob, execution: start('released') });
  const late = start('late.link');
  recordWindowsJobExecutionLink({ dataDir, jobName: providerJob, execution: late });
  recordWindowsJobExecutionLink({ dataDir, jobName: secondJob, execution: start('second') });
  const syncRead = t.mock.method(fs, 'readdirSync');
  const asyncRead = t.mock.method(fs.promises, 'readdir');
  const syncFileRead = t.mock.method(fs, 'readFileSync');
  const asyncFileRead = t.mock.method(fs.promises, 'readFile');
  syncBuiltinESMExports();
  t.after(() => {
    syncRead.mock.restore();
    asyncRead.mock.restore();
    syncFileRead.mock.restore();
    asyncFileRead.mock.restore();
    syncBuiltinESMExports();
  });
  let probes = 0;
  const execute = async (_command, args) => {
    probes++;
    const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    if (script.includes('Get-CimInstance')) {
      recordWindowsJobExecutionLink({ dataDir, jobName: `${JOB}-unobserved`, execution: late });
      return answer({ sessionId: 1, verdicts: { [`${controller.pid}:${controller.createdAt}`]: 'gone' } })();
    }
    const hits = [providerJob, secondJob].filter((job) => script.includes(`'${job}'`));
    const rows = hits.map((jobName) => ({ jobName, state: 'absent', nativeError: 2, sessionId: 1 }));
    return answer(rows.length === 1 ? rows[0] : rows)();
  };
  const pass = await recordVerifiedWindowsJobTeardowns({ store, dataDir, execute });
  assert.equal(probes, 2, 'one job batch plus one controller batch');
  assert.equal(syncRead.mock.calls.filter(({ arguments: [path] }) => path === linkDir || path === ownerDir).length, 0);
  assert.equal(asyncRead.mock.calls.filter(({ arguments: [path] }) => path === linkDir).length, 1);
  const isEvidenceRead = ({ arguments: [path] }) =>
    typeof path === 'string' && (path.startsWith(linkDir) || path.startsWith(ownerDir));
  assert.equal(syncFileRead.mock.calls.filter(isEvidenceRead).length, 0);
  assert.equal(asyncFileRead.mock.calls.filter(isEvidenceRead).length, 5, 'each known owner or link is read once');
  assert.deepEqual(pass.released.sort(), ['released', 'second']);
  assert.deepEqual(pass.preserved, [{ invocationId: 'late.link', reason: 'linked_job_not_closed' }]);
});

test('a live, other-session or unknown job releases nothing and names what it protects', async (t) => {
  const verdicts = {
    present: answer({ state: 'present', activeProcesses: 2, sessionId: 1 }),
    otherSession: answer({ state: 'absent', nativeError: 2, sessionId: 2 }),
    otherNativeError: answer({ state: 'absent', nativeError: 5, sessionId: 1 }),
    queryFailed: async () => {
      throw new Error('powershell unavailable');
    },
  };
  for (const [name, execute] of Object.entries(verdicts)) {
    const { dataDir, store, start, link } = fixture(t);
    link(start('child-1'));
    const pass = await recordVerifiedWindowsJobTeardowns({ store, dataDir, execute });
    assert.deepEqual(pass.released, [], name);
    assert.equal(pass.preserved[0]?.invocationId, 'child-1', name);
    assert.match(pass.preserved[0].reason, /^job_(present|unknown):/, name);
    assert.equal(hasUnconfirmedProviderTeardown(store.get('child-1')), true, name);
    assert.deepEqual(await clearSettledWindowsJobEvidence({ store, pass }), { clearedLinks: 0, clearedJobs: 0 }, name);
  }
});

test('a link that disagrees with the ledger, or cannot be read, keeps the evidence', async (t) => {
  const { dataDir, store, start, link } = fixture(t);
  const execution = start('child-1');
  link({ ...execution, threadId: 'thread-other' });
  writeFileSync(join(resolveWindowsJobLinksDirectory(dataDir), `${encodeURIComponent(JOB)}.torn.json`), '{"v":1,');

  const pass = await recordVerifiedWindowsJobTeardowns({ store, dataDir, execute: ABSENT });
  assert.deepEqual(pass.released, []);
  assert.deepEqual(pass.preserved.map((entry) => entry.reason).sort(), ['link_identity_mismatch', 'link_unreadable']);
  assert.equal(hasUnconfirmedProviderTeardown(store.get('child-1')), true);
  const cleared = await clearSettledWindowsJobEvidence({ store, pass });
  assert.equal(cleared.clearedJobs, 0, 'the owner record stays while any covered link is unsettled');
  assert.equal(readdirSync(resolveWindowsJobDirectory(dataDir)).length, 1);
});

test('this process s own job is never judged', async (t) => {
  const { dataDir, store, start, link } = fixture(t);
  link(start('child-1'));
  const pass = await recordVerifiedWindowsJobTeardowns({ store, dataDir, currentJobName: JOB, execute: ABSENT });
  assert.deepEqual([pass.resolution.verifiedStopped, pass.resolution.unresolved, pass.released], [[], [], []]);
});

test('an execution that crashed before its provider started settles without the proof', async (t) => {
  const { dataDir, store, start, link, reconcile } = fixture(t);
  link(start('child-1', { providerStarted: false }));
  const pass = await recordVerifiedWindowsJobTeardowns({ store, dataDir, execute: ABSENT });
  assert.deepEqual(pass.released, [], 'no teardown proof is needed when no provider started');
  assert.deepEqual((await reconcile()).invocationIds, ['child-1']);
  assert.deepEqual(await clearSettledWindowsJobEvidence({ store, pass }), { clearedLinks: 1, clearedJobs: 1 });
});

test('Stop ends a dead API s execution only with its exact job proof, and names every refusal', async (t) => {
  // Verifiably closed and linked to exactly this execution: canceled with the proof, link removed.
  const closed = fixture(t);
  closed.link(closed.start('child-1'));
  const stopped = await stopWithWindowsJobProof({
    store: closed.store,
    record: closed.store.get('child-1'),
    dataDir: closed.dataDir,
    execute: ABSENT,
  });
  // The caller settles the ended turn's response next, so the successful stop carries that record.
  assert.equal(stopped.stopped, true);
  assert.deepEqual(stopped.record, closed.store.get('child-1'));
  const record = closed.store.get('child-1');
  assert.deepEqual([record.status, record.terminalReason], ['canceled', 'user_cancel']);
  assert.equal(hasUnconfirmedProviderTeardown(record), false);
  assert.deepEqual(readdirSync(resolveWindowsJobLinksDirectory(closed.dataDir)), []);

  const refusals = {
    present: [answer({ state: 'present', activeProcesses: 2, sessionId: 1 }), /^job_present:/],
    unknown: [
      async () => {
        throw new Error('powershell unavailable');
      },
      /^job_unknown:/,
    ],
    unlinked: [ABSENT, /^no_windows_job_link$/],
    mismatched: [ABSENT, /^link_identity_mismatch$/],
  };
  for (const [name, [execute, reason]] of Object.entries(refusals)) {
    const { dataDir, store, start, link } = fixture(t);
    const execution = start('child-1');
    if (name === 'mismatched') link({ ...execution, threadId: 'another-thread' });
    else if (name !== 'unlinked') link(execution);
    const result = await stopWithWindowsJobProof({ store, record: store.get('child-1'), dataDir, execute });
    assert.equal(result.stopped, false, name);
    assert.match(result.reason, reason, name);
    assert.equal(store.get('child-1').status, 'running', `${name}: the execution keeps its occupancy`);
    assert.equal(hasUnconfirmedProviderTeardown(store.get('child-1')), true, name);
  }
});

for (const status of ['canceled', 'failed', 'interrupted']) {
  test(`Stop keeps ${status} outcome and records physical proof across a terminal race`, async (t) => {
    const f = fixture(t);
    f.link(f.start('race-child'));
    const before = f.store.get('race-child');
    const execute = async () => {
      f.store.transitionTerminal('race-child', { status, endedAt: 4, terminalReason: 'original-ending' });
      return ABSENT();
    };
    const result = await stopWithWindowsJobProof({ store: f.store, record: before, dataDir: f.dataDir, execute });
    assert.equal(result.stopped, true);
    const current = f.store.get('race-child');
    assert.equal(current.status, status);
    assert.equal(current.terminalReason, 'original-ending');
    assert.ok(current.providerTeardownAt >= current.startedAt, 'proof is durable before the last link is removed');
    assert.deepEqual(readdirSync(resolveWindowsJobLinksDirectory(f.dataDir)), []);
  });

  test(`startup records physical stop separately from an already ${status} child`, async (t) => {
    const f = fixture(t);
    f.link(f.start('ended-child'));
    f.store.transitionTerminal('ended-child', { status, endedAt: 4, terminalReason: 'original-ending' });
    const pass = await recordVerifiedWindowsJobTeardowns({ store: f.store, dataDir: f.dataDir, execute: ABSENT });
    assert.deepEqual(pass.released, ['ended-child']);
    assert.equal(f.store.get('ended-child').status, status);
    assert.ok(f.store.get('ended-child').providerTeardownAt >= 1);
    assert.deepEqual(await clearSettledWindowsJobEvidence({ store: f.store, pass }), {
      clearedLinks: 1,
      clearedJobs: 1,
    });
  });
}

for (const path of ['Stop', 'startup']) {
  for (const failure of ['throw', 'not-committed']) {
    test(`${path} retains the exact evidence after a ${failure} teardown write and retries it`, async (t) => {
      const f = fixture(t);
      f.link(f.start('pending-child'));
      f.store.transitionTerminal('pending-child', { status: 'canceled', endedAt: 4, terminalReason: 'user_cancel' });
      const realWrite = f.store.recordProviderTeardown.bind(f.store);
      f.store.recordProviderTeardown = () => {
        if (failure === 'throw') throw new Error('teardown store unavailable');
      };
      const run = () =>
        path === 'Stop'
          ? stopWithWindowsJobProof({
              store: f.store,
              record: f.store.get('pending-child'),
              dataDir: f.dataDir,
              execute: ABSENT,
            })
          : recordVerifiedWindowsJobTeardowns({ store: f.store, dataDir: f.dataDir, execute: ABSENT });
      if (path === 'Stop' && failure === 'throw') await assert.rejects(run, /teardown store unavailable/);
      else {
        const result = await run();
        if (path === 'Stop') assert.deepEqual(result, { stopped: false, reason: 'teardown_not_committed' });
        else {
          assert.deepEqual(result.released, []);
          assert.deepEqual(await clearSettledWindowsJobEvidence({ store: f.store, pass: result }), {
            clearedLinks: 0,
            clearedJobs: 0,
          });
        }
      }
      assert.equal(readdirSync(resolveWindowsJobLinksDirectory(f.dataDir)).length, 1);
      assert.equal(readdirSync(resolveWindowsJobDirectory(f.dataDir)).length, 1);
      assert.equal(f.store.get('pending-child').providerTeardownAt, undefined);
      f.store.recordProviderTeardown = realWrite;
      const retried = await run();
      if (path === 'Stop') assert.equal(retried.stopped, true);
      else {
        assert.deepEqual(retried.released, ['pending-child']);
        assert.deepEqual(await clearSettledWindowsJobEvidence({ store: f.store, pass: retried }), {
          clearedLinks: 1,
          clearedJobs: 1,
        });
      }
      assert.ok(f.store.get('pending-child').providerTeardownAt >= 1);
      assert.equal(f.store.get('pending-child').status, 'canceled');
      assert.deepEqual(readdirSync(resolveWindowsJobLinksDirectory(f.dataDir)), []);
    });
  }
}

test('cleanup keeps an ended child link when its exact identity mismatches', async (t) => {
  const f = fixture(t);
  f.link({ ...f.start('foreign-child'), threadId: 'another-thread' });
  f.store.transitionTerminal('foreign-child', { status: 'canceled', endedAt: 4, terminalReason: 'user_cancel' });
  const pass = await recordVerifiedWindowsJobTeardowns({ store: f.store, dataDir: f.dataDir, execute: ABSENT });
  assert.deepEqual(pass.released, []);
  assert.deepEqual(await clearSettledWindowsJobEvidence({ store: f.store, pass }), { clearedLinks: 0, clearedJobs: 0 });
  assert.equal(f.store.get('foreign-child').providerTeardownAt, undefined);
});

test('an ended child keeps every link until all its job owners have closed', async (t) => {
  const f = fixture(t);
  const execution = f.start('two-jobs');
  f.link(execution);
  recordWindowsJobExecutionLink({ dataDir: f.dataDir, jobName: `${JOB}-missing-owner`, execution });
  f.store.transitionTerminal('two-jobs', { status: 'canceled', endedAt: 4, terminalReason: 'user_cancel' });
  const pass = await recordVerifiedWindowsJobTeardowns({ store: f.store, dataDir: f.dataDir, execute: ABSENT });
  assert.deepEqual(pass.released, []);
  assert.deepEqual(await clearSettledWindowsJobEvidence({ store: f.store, pass }), { clearedLinks: 0, clearedJobs: 0 });
  assert.equal(readdirSync(resolveWindowsJobLinksDirectory(f.dataDir)).length, 2);
  assert.equal(f.store.get('two-jobs').providerTeardownAt, undefined);
});

test('Stop checks the canonical identity before writing proof from a stale caller record', async (t) => {
  const f = fixture(t);
  const execution = f.start('canonical-child');
  f.link({ ...execution, threadId: 'stale-thread' });
  const caller = { ...f.store.get('canonical-child'), threadId: 'stale-thread' };
  const result = await stopWithWindowsJobProof({ store: f.store, record: caller, dataDir: f.dataDir, execute: ABSENT });
  assert.deepEqual(result, { stopped: false, reason: 'link_identity_mismatch' });
  assert.equal(f.store.get('canonical-child').providerTeardownAt, undefined, 'no foreign proof written to this child');
  assert.equal(readdirSync(resolveWindowsJobLinksDirectory(f.dataDir)).length, 1);
});
