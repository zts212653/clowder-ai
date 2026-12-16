import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const { createWindowsProviderHostScope } = await import('../../../../dist/utils/windows-provider-host.js');
const { terminateOrphanWindowsJobHosts } = await import(
  '../../../../dist/domains/cats/services/agents/invocation/WindowsJobStopRecovery.js'
);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test(
  'terminates an orphaned provider-host job through its recorded host pid',
  { skip: process.platform !== 'win32', timeout: 60_000 },
  async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'orphan-provider-job-'));
    const executionId = `exec-orphan-${Date.now()}`;
    const invocationId = `inv-${Date.now()}`;
    let scope;
    try {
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
      const child = host.launch({
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        stdin: 'ignore',
      });
      const providerPid = child.pid;
      assert.ok(providerPid, 'provider pid');
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      assert.equal(alive(providerPid), true, 'provider should be alive before termination');

      const result = await terminateOrphanWindowsJobHosts({ executionId, invocationIds: [invocationId], dataDir });
      assert.equal(result.attempted, true);
      assert.equal(result.stopped, true, JSON.stringify(result.remaining));
      assert.ok(result.terminatedPids.length >= 1, 'host pid terminated');
      assert.ok(
        result.remaining.every((job) => job.verdict === 'absent'),
        JSON.stringify(result.remaining),
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(alive(providerPid), false, 'provider tree should be reaped by job close');
    } finally {
      await scope?.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  },
);
