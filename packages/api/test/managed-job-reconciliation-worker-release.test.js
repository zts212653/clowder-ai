/**
 * A published reconciliation result is not a release receipt: the module worker closes its own
 * parent port after posting, so the thread exits (and its native resources, e.g. SQLite handles,
 * tear down normally) on its own. Forcing terminate() from the message callback kills the thread
 * the moment the result lands and cuts that teardown short; the deadline stays armed either way.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { reconcileManagedJobsOffLoop } from '../dist/domains/managed-job/managed-job-reconciliation.js';

test('a published reconciliation result must not force-terminate the worker', async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'managed-job-reconcile-release-'));
  const originalTerminate = Worker.prototype.terminate;
  let terminateCalls = 0;
  Worker.prototype.terminate = function terminateSpy(...args) {
    terminateCalls += 1;
    return originalTerminate.apply(this, args);
  };
  try {
    // A jobId outside the managed-job namespace fails fast inside the worker, so the round trip
    // still exercises the full publish/exit lifecycle without touching any store.
    const input = {
      kind: 'status',
      dataRoot,
      maxConcurrent: 1,
      supervisorEpoch: 'test-epoch',
      principal: { userId: 'user-1' },
      jobId: 'not-a-managed-job-id',
    };
    await assert.rejects(reconcileManagedJobsOffLoop(input), { message: 'managed_job_not_found' });
    assert.equal(terminateCalls, 0, 'the worker must exit on its own after publishing the result');
  } finally {
    Worker.prototype.terminate = originalTerminate;
    await rm(dataRoot, { recursive: true, force: true });
  }
});
