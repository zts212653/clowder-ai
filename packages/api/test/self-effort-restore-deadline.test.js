import assert from 'node:assert/strict';
import { test } from 'node:test';

// The ordinary preflight budget is read when the module loads, so it is shortened for THIS test process only.
const BUDGET_MS = 200;
process.env.CAT_CAFE_PREFLIGHT_TIMEOUT_MS = String(BUDGET_MS);
await import('./helpers/setup-cat-registry.js');
process.env.CAT_SONNET_MODEL = 'claude-sonnet-5-5';
const { prepareInvocationExecutionBinding } = await import(
  '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js'
);
const { ThreadStore } = await import('../dist/domains/cats/services/stores/ports/ThreadStore.js');

const catId = 'sonnet';
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

// A claim succeeds, then the thread changes under the admission: it is rejected and its compensation (the restore) runs.
function harness() {
  const store = new ThreadStore();
  const thread = store.create('owner', 'F262 restore deadline');
  store.setMemberNextEffort(thread.id, catId, { effort: 'low', setAt: 1 });
  const realClaim = store.claimMemberNextEffort.bind(store);
  store.claimMemberNextEffort = async (...args) => {
    const claim = await realClaim(...args);
    store.updateProjectPath(thread.id, process.cwd());
    return claim;
  };
  const realRestore = store.restoreMemberNextEffort.bind(store);
  const entered = deferred();
  const release = deferred();
  store.restoreMemberNextEffort = async (...args) => {
    entered.resolve();
    await release.promise; // a store that does not answer
    return realRestore(...args);
  };
  const prepare = (signal) =>
    prepareInvocationExecutionBinding(
      { threadStore: store, selfEffortSettings: { isEnabled: async () => true }, apiUrl: 'http://127.0.0.1:13004' },
      { catId, threadId: thread.id, userId: 'owner', ...(signal ? { signal } : {}) },
    );
  return { store, thread, prepare, entered, release };
}

const settles = (promise, ms) =>
  Promise.race([
    promise.then(
      (value) => ({ value }),
      (error) => ({ error: error.constructor.name }),
    ),
    new Promise((done) => setTimeout(() => done('still-pending'), ms)),
  ]);

test('F262 Phase C: a hung restore cannot hold a failed admission, cancelled or not, past the preflight budget (R3 P1-2)', async () => {
  for (const cancelled of [false, true]) {
    const f = harness();
    const controller = new AbortController();
    const result = f.prepare(cancelled ? controller.signal : undefined);
    await f.entered.promise;
    if (cancelled) controller.abort();
    const observed = await settles(result, BUDGET_MS * 3);
    f.release.resolve();
    assert.deepEqual(
      observed,
      { error: 'ExecutionAdmissionConflict' },
      `${cancelled ? 'cancelled' : 'not cancelled'}: the original admission error comes out by the restore's own deadline`,
    );
  }
});

test('F262 Phase C: a restore that lands after its deadline is still fenced by the claim revision (R3 P1-2)', async () => {
  const f = harness();
  const result = f.prepare();
  await f.entered.promise;
  assert.deepEqual(await settles(result, BUDGET_MS * 3), { error: 'ExecutionAdmissionConflict' });
  // the admission has given up on the restore; the human clears the slot; THEN the old restore finally lands
  f.store.takeMemberNextEffort(f.thread.id, catId);
  f.release.resolve();
  await new Promise((done) => setTimeout(done, 50));
  assert.deepEqual(
    f.store.getMemberNextEfforts(f.thread.id),
    {},
    'the late restore found a moved-on slot and did nothing',
  );
});
