import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveWindowsJobStopEvidence } from '../dist/domains/cats/services/agents/invocation/WindowsJobStopRecovery.js';
import {
  queryWindowsControllers,
  resolveWindowsJobDirectory,
  windowsControllerKey,
} from '../dist/utils/windows-job-owner.js';

test('startup recovery batches historical jobs and retains another session’s protection', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'clowder-windows-job-batch-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const directory = resolveWindowsJobDirectory(dataDir);
  mkdirSync(directory);
  const records = Array.from({ length: 130 }, (_, index) => {
    const jobName = `Local\\ClowderApiJob-${String(index).padStart(3, '0')}`;
    const sessionId = index === 129 ? 2 : 1;
    writeFileSync(
      join(directory, `${String(index).padStart(3, '0')}.json`),
      JSON.stringify({ v: 1, jobName, sessionId, apiPid: 10, helperPid: 11, createdAt: 1 }),
    );
    return jobName;
  });
  let queries = 0;
  const resolution = await resolveWindowsJobStopEvidence({
    dataDir,
    execute: async (_file, args) => {
      queries++;
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      const requested = records.filter((jobName) => script.includes(`'${jobName}'`));
      const rows = requested.map((jobName) => ({ jobName, sessionId: 1, state: 'absent', nativeError: 2 }));
      return { stdout: JSON.stringify(rows.length === 1 ? rows[0] : rows), stderr: '' };
    },
  });
  assert.ok(queries <= 3, `130 historical records took ${queries} PowerShell processes`);
  assert.equal(resolution.verifiedStopped.length, 129);
  assert.deepEqual(
    resolution.unresolved.map(({ jobName, verdict }) => [jobName, verdict]),
    [[records[129], 'unknown']],
  );
});

test('duplicate provider jobs only require one controller identity query', async () => {
  const controller = { pid: 4321, createdAt: '2026-11-27T04:00:00.0000000Z', sessionId: 1 };
  const sameIdentityInAnotherSession = { ...controller, pid: 4322, sessionId: 2 };
  const controllerKey = windowsControllerKey(controller);
  const otherKey = windowsControllerKey(sameIdentityInAnotherSession);
  const repeated = Array.from({ length: 1_300 }, () => controller);
  const verdicts = await queryWindowsControllers([...repeated, sameIdentityInAnotherSession], {
    execute: async (_file, args) => {
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      assert.equal(script.split('$Controllers += ,@(4321,').length - 1, 1);
      assert.equal(script.split('$Controllers += ,@(4322,').length - 1, 1);
      return { stdout: JSON.stringify({ sessionId: 1, verdicts: { [controllerKey]: 'gone', [otherKey]: 'gone' } }) };
    },
  });
  assert.deepEqual(
    [...verdicts],
    [
      [controllerKey, 'gone'],
      [otherKey, 'unknown'],
    ],
  );
});
