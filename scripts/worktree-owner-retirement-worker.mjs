/** Private Host worker, not a standalone cancellation CLI or a new authority source. */
import { existsSync, realpathSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { finishWorktree, ownedWorktreeFacts } from './worktree-finish.mjs';
import { mainRepoFrom } from './worktree-reaper.mjs';

if (!parentPort || !workerData) throw new Error('authenticated Host worker required');
const { operation, root, input, owner, cancelAdmission, signal } = workerData;
const repo = mainRepoFrom(root);
const opts = {
  repo,
  path: existsSync(input.path) ? realpathSync(input.path) : input.path,
  owner,
  sourceRef: input.sourceRef,
};
try {
  if (operation === 'inspect') {
    const result = existsSync(opts.path)
      ? { kind: 'entry', entry: ownedWorktreeFacts(opts) }
      : { kind: 'receipt', receipt: finishWorktree({ ...opts, mode: 'check' }) };
    parentPort.postMessage({ kind: 'result', result });
  } else if (operation === 'retire' && cancelAdmission) {
    const control = new Int32Array(signal);
    const releaseGuard = (entry) => {
      Atomics.store(control, 0, 0);
      parentPort.postMessage({ kind: 'guard', entry });
      if (Atomics.wait(control, 0, 0, 120_000) === 'timed-out' || Atomics.load(control, 0) !== 1)
        throw new Error('owner cancellation authority changed or evidence unavailable');
    };
    const result = finishWorktree({ ...opts, expectedHead: input.expectedHead, cancelAdmission, releaseGuard });
    parentPort.postMessage({ kind: 'result', result });
  } else throw new Error('unknown Host retirement operation');
} catch (error) {
  parentPort.postMessage({
    kind: 'error',
    error: error.message,
    ...(error.recovery ? { recovery: error.recovery } : {}),
  });
}
