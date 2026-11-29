import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import {
  invokeSingleCat,
  prepareInvocationExecutionBinding,
} from '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { ContextEpochOwner } from '../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { InMemoryContextEpochStore } from '../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { threadMemberEffortRoutes } from '../dist/routes/thread-member-effort.js';

// The test template ships `sonnet` on 4.6; the real deployment overrides it. Same override mechanism here.
process.env.CAT_SONNET_MODEL = 'claude-sonnet-5-5';
const catId = 'sonnet';

function harness({ enabled = true } = {}) {
  const threadStore = new ThreadStore();
  const thread = threadStore.create('owner', 'F262 Phase C invocation');
  const optionsSeen = [];
  const service = {
    supportsToolExecutionPolicy: () => true,
    async *invoke(_prompt, options) {
      optionsSeen.push(options);
      yield { type: 'done', catId, timestamp: Date.now() };
    },
  };
  const deps = {
    registry: {
      create: () => ({ invocationId: 'self-effort-invocation', callbackToken: 'fixture-only' }),
      verify: async () => ({ ok: false }),
    },
    sessionManager: {
      get: async () => undefined,
      getOrCreate: async () => ({}),
      store: async () => {},
      delete: async () => {},
      resolveWorkingDirectory: () => undefined,
    },
    threadStore,
    selfEffortSettings: { isEnabled: async () => enabled },
    apiUrl: 'http://127.0.0.1:13004',
    contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
  };
  const start = async () => {
    const executionBinding = await prepareInvocationExecutionBinding(deps, {
      catId,
      threadId: thread.id,
      userId: 'owner',
      service,
    });
    const messages = await Array.fromAsync(
      invokeSingleCat(deps, {
        catId,
        service,
        executionBinding,
        threadId: thread.id,
        userId: 'owner',
        prompt: 'isolated task',
        isLastCat: true,
        toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: [] },
      }),
    );
    assert.deepEqual(
      messages.filter((message) => message.type === 'error'),
      [],
    );
    return optionsSeen.at(-1);
  };
  const prepare = (extra = {}) =>
    prepareInvocationExecutionBinding(deps, { catId, threadId: thread.id, userId: 'owner', service, ...extra });
  return { threadStore, thread, start, optionsSeen, deps, prepare };
}

test('F262 Phase C: the cat one-shot reaches the provider on its next start only', async () => {
  const f = harness();
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'xhigh', setAt: 1 });

  assert.equal((await f.start()).reasoningEffortOverride, 'xhigh', 'next start uses the cat-chosen level');
  assert.equal((await f.start()).reasoningEffortOverride, undefined, 'the start after that is back on the default');
  assert.deepEqual(f.threadStore.getMemberNextEfforts(f.thread.id), {});
  assert.equal(f.threadStore.getMemberEffort(f.thread.id, catId, 'owner'), undefined, 'no human override was written');
});

test('F262 Phase C: a newer cat choice replaces the pending one and applies to the following start', async () => {
  const f = harness();
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'low', setAt: 1 });
  assert.equal((await f.start()).reasoningEffortOverride, 'low');
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'high', setAt: 2 });
  assert.equal((await f.start()).reasoningEffortOverride, 'high', 'a newer choice applies to the following start');
});

test('F262 Phase C: a human override on the thread wins, and the cat one-shot is spent without leaking into later starts', async () => {
  const f = harness();
  f.threadStore.updateMemberEffort(f.thread.id, catId, 'max');
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'low', setAt: 1 });

  assert.equal((await f.start()).reasoningEffortOverride, 'max');
  f.threadStore.updateMemberEffort(f.thread.id, catId, null);
  assert.equal((await f.start()).reasoningEffortOverride, undefined, 'the dropped one-shot does not resurface');
});

test('F262 Phase C: with the owner switch off the cat one-shot is dropped and the default stays', async () => {
  const f = harness({ enabled: false });
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'xhigh', setAt: 1 });
  assert.equal((await f.start()).reasoningEffortOverride, undefined);
  assert.deepEqual(f.threadStore.getMemberNextEfforts(f.thread.id), {});
});

test('F262 Phase C: admission for a cat the registry does not know never throws because of the self-effort lookup', async () => {
  const f = harness();
  const binding = await prepareInvocationExecutionBinding(
    {
      registry: {
        create: () => ({ invocationId: 'unknown-cat', callbackToken: 'fixture-only' }),
        verify: async () => ({ ok: false }),
      },
      sessionManager: {
        get: async () => undefined,
        getOrCreate: async () => ({}),
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => undefined,
      },
      threadStore: f.threadStore,
      selfEffortSettings: { isEnabled: async () => true },
      apiUrl: 'http://127.0.0.1:13004',
    },
    { catId: 'cat-the-registry-never-heard-of', threadId: f.thread.id, userId: 'owner' },
  );
  assert.equal(binding.threadPreferences.reasoningEffortOverride, undefined);
});

test('F262 Phase C: a non-Claude cat never reaches the model lookup or the one-shot store', async () => {
  const f = harness();
  f.threadStore.setMemberNextEffort(f.thread.id, 'codex-sol', { effort: 'high', setAt: 1 });
  const binding = await prepareInvocationExecutionBinding(
    {
      registry: {
        create: () => ({ invocationId: 'codex-cat', callbackToken: 'fixture-only' }),
        verify: async () => ({ ok: false }),
      },
      sessionManager: {
        get: async () => undefined,
        getOrCreate: async () => ({}),
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => undefined,
      },
      threadStore: f.threadStore,
      selfEffortSettings: { isEnabled: async () => true },
      apiUrl: 'http://127.0.0.1:13004',
    },
    { catId: 'codex-sol', threadId: f.thread.id, userId: 'owner' },
  );
  assert.equal(binding.threadPreferences.reasoningEffortOverride, undefined);
  assert.deepEqual(
    f.threadStore.getMemberNextEfforts(f.thread.id),
    { 'codex-sol': { effort: 'high', setAt: 1 } },
    'untouched',
  );
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('F262 Phase C: an unreadable owner switch never fails admission, and the pending one-shot is not lost', async () => {
  const f = harness();
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'low', setAt: 1 });
  f.deps.selfEffortSettings = {
    isEnabled: async () => {
      throw new Error('self-effort preference Redis GET failed');
    },
  };
  const binding = await f.prepare();
  assert.equal(binding.threadPreferences.reasoningEffortOverride, undefined);
  assert.deepEqual(
    f.threadStore.getMemberNextEfforts(f.thread.id),
    { [catId]: { effort: 'low', setAt: 1 } },
    'still there for the next start',
  );
});

test('F262 Phase C: cancellation settles admission while the switch read is pending, and loses nothing', async () => {
  const f = harness();
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'low', setAt: 1 });
  const entered = deferred();
  const release = deferred();
  f.deps.selfEffortSettings = {
    isEnabled: async () => {
      entered.resolve();
      return release.promise;
    },
  };
  const controller = new AbortController();
  const result = f.prepare({ signal: controller.signal }).then(
    () => 'resolved',
    (err) => (err.name === 'AbortError' ? 'aborted' : `other:${err.message}`),
  );
  await entered.promise;
  controller.abort();
  const observed = await Promise.race([result, new Promise((done) => setTimeout(() => done('still-pending'), 500))]);
  release.resolve(true);
  await result;
  assert.equal(observed, 'aborted');
  assert.deepEqual(f.threadStore.getMemberNextEfforts(f.thread.id), { [catId]: { effort: 'low', setAt: 1 } });
});

test('F262 Phase C: a human change made while the switch is being read is caught by the admission checks (retry, not a stale cat choice)', async () => {
  const f = harness();
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'low', setAt: 1 });
  const entered = deferred();
  const release = deferred();
  f.deps.selfEffortSettings = {
    isEnabled: async () => {
      entered.resolve();
      return release.promise;
    },
  };
  const pending = f.prepare().then(
    (binding) => ({ ok: binding.threadPreferences.reasoningEffortOverride }),
    (err) => ({ error: err.constructor.name, message: err.message }),
  );
  await entered.promise;
  f.threadStore.updateMemberEffort(f.thread.id, catId, 'max'); // what the panel PATCH does
  f.threadStore.setMemberNextEffort(f.thread.id, catId, null);
  release.resolve(true);
  const outcome = await pending;
  assert.equal(outcome.error, 'ExecutionAdmissionConflict', JSON.stringify(outcome));
  assert.match(outcome.message, /Thread execution configuration changed/);
  assert.equal((await f.prepare()).threadPreferences.reasoningEffortOverride, 'max', 'the retry honours the human');
});

test('F262 Phase C: a human change in the last I/O window (the atomic claim) is also a retry, never a silent overwrite', async () => {
  const f = harness();
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'low', setAt: 1 });
  const entered = deferred();
  const release = deferred();
  const realClaim = f.threadStore.claimMemberNextEffort.bind(f.threadStore);
  f.threadStore.claimMemberNextEffort = async (...args) => {
    entered.resolve();
    await release.promise;
    return realClaim(...args);
  };
  const pending = f.prepare().then(
    (binding) => ({ ok: binding.threadPreferences.reasoningEffortOverride }),
    (err) => ({ error: err.constructor.name }),
  );
  await entered.promise;
  f.threadStore.updateMemberEffort(f.thread.id, catId, 'max');
  release.resolve();
  assert.deepEqual(await pending, { error: 'ExecutionAdmissionConflict' });
  assert.equal((await f.prepare()).threadPreferences.reasoningEffortOverride, 'max');
});

test('F262 Phase C: an admission that is rejected for retry for another reason does not spend the cat one-shot', async () => {
  const f = harness();
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'high', setAt: 1 });
  const entered = deferred();
  const release = deferred();
  f.deps.selfEffortSettings = {
    isEnabled: async () => {
      entered.resolve();
      await release.promise;
      return true;
    },
  };
  const pending = f.prepare().then(
    () => 'resolved',
    (err) => err.constructor.name,
  );
  await entered.promise;
  f.threadStore.updateProjectPath(f.thread.id, process.cwd()); // the workspace changed while admission was reading
  release.resolve();
  assert.equal(await pending, 'ExecutionAdmissionConflict');
  assert.deepEqual(
    f.threadStore.getMemberNextEfforts(f.thread.id),
    { [catId]: { effort: 'high', setAt: 1 } },
    'not consumed by the rejected attempt',
  );
  f.deps.selfEffortSettings = { isEnabled: async () => true };
  assert.equal((await f.prepare()).threadPreferences.reasoningEffortOverride, 'high', 'the retry still gets it');
});

function blockFirstClaim(f) {
  const entered = deferred();
  const release = deferred();
  const realClaim = f.threadStore.claimMemberNextEffort.bind(f.threadStore);
  let first = true;
  f.threadStore.claimMemberNextEffort = async (...args) => {
    if (first) {
      first = false;
      entered.resolve();
      await release.promise;
    }
    return realClaim(...args);
  };
  return { entered, release };
}

test('F262 Phase C: a rejected claim never destroys a newer cat choice (human max -> inherit, cat sets low, old admission retries)', async () => {
  const f = harness();
  f.threadStore.updateMemberEffort(f.thread.id, catId, 'max'); // validated by the admission below
  const gate = blockFirstClaim(f);
  const pending = f.prepare().then(
    (binding) => ({ ok: binding.threadPreferences.reasoningEffortOverride }),
    (err) => ({ error: err.constructor.name }),
  );
  await gate.entered.promise;
  f.threadStore.updateMemberEffort(f.thread.id, catId, null); // the human goes back to inherit (the panel PATCH)
  f.threadStore.takeMemberNextEffort(f.thread.id, catId);
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'low', setAt: 50 }); // legitimate now: no human override
  gate.release.resolve();

  assert.deepEqual(await pending, { error: 'ExecutionAdmissionConflict' });
  assert.deepEqual(
    f.threadStore.getMemberNextEfforts(f.thread.id),
    { [catId]: { effort: 'low', setAt: 50 } },
    'the newer choice survived the rejected attempt',
  );
  assert.equal((await f.prepare()).threadPreferences.reasoningEffortOverride, 'low', 'the retry gets it');
});

test('F262 Phase C: a thread change during the final claim rejects the admission, and the consumed one-shot is put back for the retry', async () => {
  const f = harness();
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'high', setAt: 1 });
  const gate = blockFirstClaim(f);
  const pending = f.prepare().then(
    (binding) => ({ ok: binding.workspace.threadProjectPath }),
    (err) => ({ error: err.constructor.name }),
  );
  await gate.entered.promise;
  f.threadStore.updateProjectPath(f.thread.id, process.cwd()); // the workspace changes while the claim is in flight
  gate.release.resolve();

  assert.deepEqual(
    await pending,
    { error: 'ExecutionAdmissionConflict' },
    'no stale workspace may come back as a ready binding',
  );
  assert.deepEqual(
    f.threadStore.getMemberNextEfforts(f.thread.id),
    { [catId]: { effort: 'high', setAt: 1 } },
    'put back by the conditional restore',
  );
  const retry = await f.prepare();
  assert.equal(retry.threadPreferences.reasoningEffortOverride, 'high', 'the retry still gets the one-shot');
  assert.equal(retry.workspace.threadProjectPath, process.cwd(), 'and sees the new workspace');
  assert.deepEqual(f.threadStore.getMemberNextEfforts(f.thread.id), {}, 'spent exactly once, by the successful start');
});

test('F262 Phase C: a restore never overwrites a newer cat choice written while the failed admission was unwinding', async () => {
  const f = harness();
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'high', setAt: 1 });
  const gate = blockFirstClaim(f);
  const pending = f.prepare().then(
    () => 'resolved',
    (err) => err.constructor.name,
  );
  await gate.entered.promise;
  f.threadStore.updateProjectPath(f.thread.id, process.cwd());
  // the claim will take { high, setAt: 1 }; a newer choice arrives right after, before the admission unwinds
  const realRestore = f.threadStore.restoreMemberNextEffort.bind(f.threadStore);
  f.threadStore.restoreMemberNextEffort = (...args) => {
    f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'low', setAt: 99 });
    return realRestore(...args);
  };
  gate.release.resolve();
  assert.equal(await pending, 'ExecutionAdmissionConflict');
  assert.deepEqual(
    f.threadStore.getMemberNextEfforts(f.thread.id),
    { [catId]: { effort: 'low', setAt: 99 } },
    'the newer choice wins',
  );
});

test('F262 Phase C: a human inherit PATCH that succeeded while a failed admission unwinds is not undone by the restore (R3 P1-1)', async (t) => {
  const f = harness();
  const app = Fastify();
  t.after(() => app.close());
  await app.register(threadMemberEffortRoutes, { threadStore: f.threadStore });
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'low', setAt: 1 });
  const realClaim = f.threadStore.claimMemberNextEffort.bind(f.threadStore);
  f.threadStore.claimMemberNextEffort = async (...args) => {
    const claim = await realClaim(...args);
    f.threadStore.updateProjectPath(f.thread.id, process.cwd()); // the thread changed under the admission: it is rejected
    return claim;
  };
  const realRestore = f.threadStore.restoreMemberNextEffort.bind(f.threadStore);
  f.threadStore.restoreMemberNextEffort = async (...args) => {
    // the panel's "inherit" (effort: null) lands between the claim and its restore, and the human got a 200
    const cleared = await app.inject({
      method: 'PATCH',
      url: `/api/threads/${f.thread.id}/members/${catId}/effort`,
      headers: { 'x-cat-cafe-user': 'owner' },
      payload: { effort: null },
    });
    assert.equal(cleared.statusCode, 200, cleared.body);
    return realRestore(...args);
  };

  assert.equal(
    await f.prepare().then(
      () => 'resolved',
      (err) => err.constructor.name,
    ),
    'ExecutionAdmissionConflict',
  );
  assert.deepEqual(f.threadStore.getMemberNextEfforts(f.thread.id), {}, 'the successful human clear is final');
});

test('F262 Phase C: a newer choice that was written AND already used while the admission unwinds is not displaced by the old one (R3 P1-1)', async () => {
  const f = harness();
  f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'low', setAt: 1 });
  const realClaim = f.threadStore.claimMemberNextEffort.bind(f.threadStore);
  let first = true;
  f.threadStore.claimMemberNextEffort = async (...args) => {
    const claim = await realClaim(...args);
    if (first) {
      first = false;
      f.threadStore.updateProjectPath(f.thread.id, process.cwd());
    }
    return claim;
  };
  const realRestore = f.threadStore.restoreMemberNextEffort.bind(f.threadStore);
  f.threadStore.restoreMemberNextEffort = async (...args) => {
    // a newer choice arrives and another start consumes it: the slot is empty again, exactly as if untouched
    f.threadStore.setMemberNextEffort(f.thread.id, catId, { effort: 'high', setAt: 2 });
    assert.equal((await realClaim(f.thread.id, catId, undefined)).next.effort, 'high');
    return realRestore(...args);
  };

  assert.equal(
    await f.prepare().then(
      () => 'resolved',
      (err) => err.constructor.name,
    ),
    'ExecutionAdmissionConflict',
  );
  assert.deepEqual(f.threadStore.getMemberNextEfforts(f.thread.id), {}, 'the old low must not come back');
});
