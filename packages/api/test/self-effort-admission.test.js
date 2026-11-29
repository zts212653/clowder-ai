import assert from 'node:assert/strict';
import { test } from 'node:test';

const { readSelfEffortGate, claimSelfEffortAtAdmission, restoreSelfEffortClaim } = await import(
  '../dist/domains/cats/services/self-effort/resolve-self-effort-at-admission.js'
);

function fixture({
  pending,
  human,
  enabled = true,
  settingsThrows = false,
  claimThrows = false,
  restoreResult = true,
  restoreThrows = false,
  restoreHangs = false,
  signal,
} = {}) {
  const logs = [];
  let revision = 10;
  const claims = [];
  const restores = [];
  const log = {
    info: (o, m) => logs.push({ level: 'info', ...o, m }),
    warn: (o, m) => logs.push({ level: 'warn', ...o, m }),
  };
  const threadStore = {
    // The real stores do this in one atomic step: compare the human value first, consume only on a match.
    claimMemberNextEffort: async (threadId, catId, expectedHuman) => {
      claims.push([threadId, catId, expectedHuman]);
      if (claimThrows) throw new Error('redis down');
      const seen = human ? { humanOverride: human } : {};
      if ((human ?? undefined) !== expectedHuman) return { ...seen, conflict: true };
      const next = pending;
      pending = undefined;
      return { ...seen, ...(next ? { next, revision: ++revision } : {}) };
    },
    restoreMemberNextEffort: async (threadId, catId, next, expectedHuman, claimRevision) => {
      restores.push([threadId, catId, next, expectedHuman, claimRevision]);
      if (restoreThrows) throw new Error('redis down');
      if (restoreHangs) await new Promise(() => {});
      return restoreResult;
    },
  };
  const settings = {
    isEnabled: async () => {
      if (settingsThrows) throw new Error('settings redis down');
      return enabled;
    },
  };
  const input = (extra = {}) => ({
    threadStore,
    settings,
    userId: 'owner',
    threadId: 't1',
    catId: 'sonnet',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    humanOverride: human,
    guard: (work) => work,
    compensate: (work) => work,
    log,
    ...(signal ? { signal } : {}),
    ...extra,
  });
  // Both phases the way admission runs them: gate first, claim last.
  const run = async (extra = {}) => {
    const i = input(extra);
    const gate = await readSelfEffortGate(i);
    return claimSelfEffortAtAdmission(i, gate);
  };
  return { run, input, logs, claims, restores };
}

// `consumed` is given as the pending one-shot plus the slot revision the fixture's claim left behind.
const resolved = (effort, source, consumed, revision = 11) => ({
  kind: 'resolved',
  admission: { effort, source },
  ...(consumed ? { consumed: { next: consumed, revision } } : {}),
});

test('F262 Phase C: the cat one-shot applies once, then the next start falls back to the member default', async () => {
  const f = fixture({ pending: { effort: 'xhigh', setAt: 7 } });
  assert.deepEqual(await f.run(), resolved('xhigh', 'cat_self', { effort: 'xhigh', setAt: 7 }));
  assert.deepEqual(await f.run(), resolved(undefined, 'member_default'));
  assert.deepEqual(
    f.logs.map((l) => l.outcome),
    ['applied', 'none_pending'],
  );
  assert.equal(f.logs[0].requested, 'xhigh');
  assert.equal(f.logs[0].source, 'cat_self');
});

test('F262 Phase C: the human override wins, and the cat one-shot is consumed and logged as dropped', async () => {
  const f = fixture({ pending: { effort: 'low', setAt: 1 }, human: 'max' });
  assert.deepEqual(await f.run(), resolved('max', 'thread_override', { effort: 'low', setAt: 1 }));
  assert.equal(f.logs[0].outcome, 'dropped');
  assert.equal(f.logs[0].dropped, 'human_override');
  assert.equal(f.logs[0].requested, 'low');
  assert.deepEqual(await f.run(), resolved('max', 'thread_override'), 'it does not resurface');
});

test('F262 Phase C: a switched-off member drops the pending one-shot', async () => {
  const f = fixture({ pending: { effort: 'high', setAt: 1 }, enabled: false });
  assert.deepEqual(await f.run(), resolved(undefined, 'member_default', { effort: 'high', setAt: 1 }));
  assert.equal(f.logs[0].dropped, 'switch_off');
});

test('F262 Phase C: a level the model no longer offers is dropped, not passed to the CLI', async () => {
  const f = fixture({ pending: { effort: 'max', setAt: 1 } }); // a corrupted/legacy value that slipped past storage
  assert.deepEqual(await f.run(), resolved(undefined, 'member_default', { effort: 'max', setAt: 1 }));
  assert.equal(f.logs[0].dropped, 'not_offered_for_model');
});

test('F262 Phase C: models off the trial list never touch the store and keep the human override', async () => {
  const f = fixture({ pending: { effort: 'high', setAt: 1 } });
  for (const extra of [
    { model: 'claude-opus-5' },
    { model: 'claude-opus-4-6' },
    { provider: 'openai', model: 'gpt-6-sol' },
    { provider: undefined },
  ]) {
    assert.deepEqual(await f.run(extra), resolved(undefined, 'member_default'));
  }
  assert.deepEqual(await f.run({ model: 'claude-opus-5', humanOverride: 'low' }), resolved('low', 'thread_override'));
  assert.deepEqual(f.claims, [], 'the one-shot was never read, so it cannot be consumed for an unsupported model');
  assert.deepEqual(f.logs, []);
});

test('F262 Phase C: an unreadable switch leaves the pending one-shot untouched and the start proceeds on the default', async () => {
  const f = fixture({ pending: { effort: 'high', setAt: 1 }, settingsThrows: true });
  assert.deepEqual(await f.run({ humanOverride: 'low' }), resolved('low', 'thread_override'));
  assert.deepEqual(f.claims, [], 'nothing was consumed, so the choice is not lost silently');
  assert.equal(f.logs[0].level, 'warn');
  assert.equal(f.logs[0].outcome, 'switch_unreadable');
});

test('F262 Phase C: a failing claim falls back and says the pending MAY have been consumed (outcome unknown)', async () => {
  const f = fixture({ claimThrows: true, human: 'high' });
  assert.deepEqual(await f.run(), resolved('high', 'thread_override'));
  assert.equal(f.logs[0].level, 'warn');
  assert.equal(f.logs[0].outcome, 'read_failed');
  assert.equal(f.logs[0].pendingState, 'unknown');
});

test('F262 Phase C: cancellation propagates out of both phases instead of being swallowed as a read failure', async () => {
  const controller = new AbortController();
  const f = fixture({ pending: { effort: 'high', setAt: 1 }, signal: controller.signal });
  const abortError = new DOMException('aborted', 'AbortError');
  controller.abort(abortError);
  const aborting = () => Promise.reject(abortError);
  await assert.rejects(readSelfEffortGate(f.input({ guard: aborting })), (e) => e === abortError);
  await assert.rejects(
    claimSelfEffortAtAdmission(f.input({ guard: aborting }), {
      kind: 'ready',
      enabled: true,
      options: ['low', 'high'],
    }),
    (e) => e === abortError,
  );
  assert.deepEqual(f.logs, [], 'cancellation is not a "read failed" event');
});

test('F262 Phase C: a human value different from the validated one is a conflict and consumes NOTHING, in both directions', async () => {
  const appeared = fixture({ pending: { effort: 'low', setAt: 1 }, human: 'max' });
  assert.deepEqual(await appeared.run({ humanOverride: undefined }), { kind: 'conflict' });
  assert.equal(appeared.logs[0].outcome, 'conflict');
  assert.deepEqual(appeared.claims, [['t1', 'sonnet', undefined]], 'the validated value is the claim condition');

  // validated max, the human went back to inherit, the cat wrote a NEW choice: the new choice must survive
  const removed = fixture({ pending: { effort: 'low', setAt: 9 } });
  assert.deepEqual(await removed.run({ humanOverride: 'max' }), { kind: 'conflict' });
  assert.deepEqual(
    await removed.run({ humanOverride: undefined }),
    resolved('low', 'cat_self', { effort: 'low', setAt: 9 }),
    'the retry still gets the new choice',
  );

  const changed = fixture({ human: 'high' });
  assert.deepEqual(await changed.run({ humanOverride: 'low' }), { kind: 'conflict' });
});

test('F262 Phase C: restore hands the consumed one-shot back with the validated human value AND the claim revision as its conditions; it never throws', async () => {
  const consumed = { next: { effort: 'high', setAt: 4 }, revision: 41 };
  const ok = fixture();
  await restoreSelfEffortClaim(ok.input({ humanOverride: 'low' }), consumed);
  assert.deepEqual(ok.restores, [['t1', 'sonnet', consumed.next, 'low', 41]]);
  assert.equal(ok.logs[0].outcome, 'restored');

  const skipped = fixture({ restoreResult: false });
  await restoreSelfEffortClaim(skipped.input(), consumed);
  assert.equal(skipped.logs[0].outcome, 'restore_skipped');

  const broken = fixture({ restoreThrows: true });
  await restoreSelfEffortClaim(broken.input(), consumed);
  assert.equal(broken.logs[0].level, 'warn');
  assert.equal(broken.logs[0].outcome, 'restore_failed');
  assert.equal(broken.logs[0].pendingState, 'unknown');

  const nothing = fixture();
  await restoreSelfEffortClaim(nothing.input(), undefined);
  assert.deepEqual(nothing.restores, [], 'nothing was consumed, nothing to restore');
});

test('F262 Phase C: the claim revision is what the resolver hands to restore, and a claim that took nothing has none (R3 P1-1)', async () => {
  const f = fixture({ pending: { effort: 'high', setAt: 1 } });
  const first = await f.run();
  assert.equal(first.consumed.revision, 11);
  await restoreSelfEffortClaim(f.input(), first.consumed);
  assert.equal(f.restores[0][4], 11, 'restored against the revision this very claim left behind');
  const empty = await f.run();
  assert.equal(empty.consumed, undefined, 'nothing consumed = nothing to restore');
});

test('F262 Phase C: restore is bounded and independent of the admission signal: a hung store neither hangs the failing admission nor reads a cancelled signal (R3 P1-2)', async () => {
  const consumed = { next: { effort: 'high', setAt: 4 }, revision: 41 };
  const controller = new AbortController();
  controller.abort(new DOMException('aborted', 'AbortError'));
  const f = fixture({ restoreHangs: true, signal: controller.signal });
  const budget = (work, label) =>
    Promise.race([
      work,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`preflight_timeout: ${label}`)), 30)),
    ]);
  const neverSignal = () => Promise.reject(new Error('the abortable guard must not be used for compensation'));

  const started = Date.now();
  await restoreSelfEffortClaim(f.input({ compensate: budget, guard: neverSignal }), consumed);
  assert.ok(Date.now() - started < 1000, 'settled by its own deadline although the store never answered');
  assert.equal(f.restores.length, 1, 'the restore was attempted despite the cancelled signal');
  assert.equal(f.logs[0].level, 'warn');
  assert.equal(f.logs[0].outcome, 'restore_failed');
  assert.equal(
    f.logs[0].pendingState,
    'unknown',
    'a timeout says the outcome is unknown, it does not claim a failure to write',
  );
  assert.match(String(f.logs[0].err?.message), /preflight_timeout/);
});

test('F262 Phase C: with no store or settings wired the feature is simply off', async () => {
  const f = fixture({ pending: { effort: 'high', setAt: 1 } });
  assert.deepEqual(await f.run({ threadStore: undefined }), resolved(undefined, 'member_default'));
  assert.deepEqual(
    await f.run({ settings: undefined }),
    resolved(undefined, 'member_default', { effort: 'high', setAt: 1 }),
    'no settings service = switch treated as off: the pending is consumed and dropped, never applied',
  );
});
