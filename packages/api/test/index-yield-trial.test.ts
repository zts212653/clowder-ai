import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { blockMs, IndexYieldControl, pairedStates } from '../src/domains/memory/index-yield-control.js';
import {
  dispatchIndexEmbedding,
  installIndexYieldControl,
  observeIndexCommit,
  observeMemberHttp,
  withIndexProducer,
  withMemberSearch,
} from '../src/domains/memory/index-yield-workload.js';

function fixture() {
  const db = new Database(':memory:');
  const rows: Record<string, unknown>[] = [];
  let now = Date.UTC(2026, 10, 25, 8, 8);
  const open = () =>
    new IndexYieldControl(
      db,
      'test-boot',
      (record) => rows.push(record),
      () => now,
    );
  const control = open();
  return {
    control,
    db,
    rows,
    open,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test('two distinct automatic producers count before admission in either arm; manual work bypasses the gate', async () => {
  for (const enabled of [false, true]) {
    const { control, db } = fixture();
    control.set(enabled, 0, 'owner', 'manual');
    const first = latch();
    const next = latch();
    const calls: string[] = [];
    const one = control.submit('local', 'documents', new AbortController().signal, async () => {
      calls.push('doc');
      await first.promise;
    });
    const two = control.submit('local', 'passages', new AbortController().signal, async () => {
      calls.push('passage');
      await next.promise;
    });
    await turn();
    assert.equal(control.producers('local'), 2);
    assert.equal(control.producers('elsewhere'), 0);
    assert.deepEqual(calls, enabled ? ['doc'] : ['doc', 'passage']);
    first.release();
    await one;
    await turn();
    assert.deepEqual(calls, ['doc', 'passage']);
    next.release();
    await two;
    assert.equal(control.producers('local'), 0);
    control.close();
    db.close();
  }
});

test('turning OFF drains waiting work, an aborted request never dispatches, stale writes cannot switch the state', async () => {
  const { control, db } = fixture();
  control.set(true, 0, 'owner', 'manual');
  const hold = latch();
  const seen: string[] = [];
  const run = (label: string, signal = new AbortController().signal) =>
    control.submit('a', 'documents', signal, async () => {
      seen.push(label);
      await hold.promise;
    });
  const a = run('a');
  const b = run('b');
  const cancel = new AbortController();
  const c = run('c', cancel.signal);
  await turn();
  assert.equal(control.producers('a'), 1);
  cancel.abort();
  await assert.rejects(c);
  assert.throws(() => control.set(false, 0, 'owner', 'manual'), /revision/i);
  control.set(false, 1, 'owner', 'manual');
  await turn();
  assert.deepEqual(seen, ['a', 'b']);
  hold.release();
  await Promise.all([a, b]);
  control.close();
  db.close();
});

test('the durable control records real transition times, idempotent writes, restart, and bounded switchbacks', () => {
  const { control, db, open, advance } = fixture();
  const base = control.get();
  assert.equal(base.enabled, false);
  control.startTrial(base.revision, 'owner');
  const started = control.get();
  for (let i = 0; i < 8; i++) {
    if (i) advance(blockMs);
    const s = control.get();
    assert.equal(s.block, i);
    assert.equal(s.enabled, pairedStates[i]);
    assert.equal(s.trialId, started.trialId);
  }
  advance(blockMs);
  assert.equal(control.get().enabled, false);
  assert.equal(control.get().trialId, null);
  const state = control.get();
  const history = control.history();
  assert.equal(control.set(false, state.revision, 'owner', 'manual').revision, state.revision);
  assert.equal(control.history().length, history.length);
  assert.equal(history.filter((x) => x.event === 'switch').length, 6);
  assert.ok(history.every((x) => x.bootId === 'test-boot' && x.effectiveAt >= x.requestedAt));
  control.set(true, state.revision, 'owner', 'manual');
  control.close();
  const fresh = open();
  assert.equal(fresh.get().enabled, true);
  fresh.close();
  db.close();
});

test('an ON-arm failure immediately cancels the rest of the trial; restart of an unfinished trial also fails closed', () => {
  const { control, db, open, advance } = fixture();
  control.startTrial(0, 'owner');
  advance(blockMs);
  assert.equal(control.get().enabled, true);
  control.failure('encoder-error');
  assert.equal(control.get().enabled, false);
  assert.equal(control.get().trialId, null);
  control.startTrial(control.get().revision, 'owner');
  advance(blockMs);
  assert.equal(control.get().enabled, true);
  control.close();
  const fresh = open();
  assert.equal(fresh.get().enabled, false);
  assert.equal(fresh.get().trialId, null);
  assert.ok(fresh.history().some((x) => x.reason === 'restart-during-trial'));
  fresh.close();
  db.close();
});

test('audit failure releases waiting work and an earlier API instance cannot reactivate the policy', async () => {
  const { control, db, open } = fixture();
  control.set(true, 0, 'owner', 'settings');
  const first = latch();
  const firstJob = control.submit('local', 'documents', new AbortController().signal, () => first.promise);
  const waiting = latch();
  const secondJob = control.submit('local', 'passages', new AbortController().signal, async () => waiting.release());
  const next = open();
  assert.equal(control.get().available, false);
  await waiting.promise;
  assert.equal(next.get().enabled, true);
  first.release();
  await Promise.all([firstJob, secondJob]);
  assert.throws(() => control.set(true, 1, 'owner', 'settings'), /unavailable/);
  next.close();
  control.close();
  db.close();
});

test('a failed audit during an ON trial withdraws the gate without failing protected work', () => {
  let now = 100,
    broken = false;
  const db = new Database(':memory:');
  const control = new IndexYieldControl(
    db,
    'boot',
    () => {
      if (broken) throw Error('log unavailable');
    },
    () => now,
  );
  control.startTrial(0, 'owner');
  now += blockMs;
  assert.equal(control.get().enabled, true);
  broken = true;
  control.sample({ event: 'member-http' });
  assert.equal(control.get().enabled, false);
  assert.equal(control.get().trialId, null);
  assert.equal(control.history()[0].reason, 'workload-audit-unavailable');
  control.close();
  db.close();
});

test('the independent API log dates a local OFF even when SQLite refuses the transition', () => {
  const { control, db, advance, rows } = fixture();
  control.startTrial(0, 'owner');
  advance(blockMs);
  const on = control.get();
  assert.equal(on.enabled, true);
  db.pragma('query_only = ON');
  advance(40);
  control.set(false, on.revision, 'owner', 'withdraw');
  const local = control.get();
  assert.equal(local.available, false);
  assert.equal(local.enabled, false);
  const losses = rows.filter((r) => r.event === 'admission-unavailable');
  assert.equal(losses.length, 1);
  const [loss] = losses;
  assert.equal(loss.reason, 'ledger-write-failed');
  assert.equal(loss.previous, true);
  assert.equal(loss.enabled, false);
  assert.equal(loss.previousTrialId, on.trialId);
  assert.equal(loss.lastConfirmedRevision, on.revision);
  assert.equal(loss.effectiveAt, on.effectiveAt + 40);
  assert.equal(loss.instance, control.instance);
  // The last committed event is still true. The local receipt must never masquerade as a DB transition.
  assert.equal(control.history()[0].enabled, true);
  control.close();
  db.close();
});

test('only a member encoding consumes the first-query marker, including when indexing inherits its async context', async () => {
  const { control, db, rows } = fixture();
  const uninstall = installIndexYieldControl(control);
  try {
    control.startTrial(0, 'owner');
    const encode = () =>
      dispatchIndexEmbedding(
        'private',
        new AbortController().signal,
        async () => {
          const time = Number(process.hrtime.bigint()) / 1_000_000;
          return { queued_ms: time, admitted_ms: time, chars: 8, instance: 'a'.repeat(32) };
        },
        (r) => r,
      );
    for (const issueQuery of [false, true]) {
      await withMemberSearch(true, () =>
        observeMemberHttp(
          `request-${issueQuery}`,
          async () => {
            await withIndexProducer('documents', () =>
              observeIndexCommit(
                1,
                async () => {
                  await encode();
                  return 1;
                },
                () => ({
                  model: 'private',
                  sources: [{ key: String(issueQuery), sourceHash: 'a', revisionHash: 'b' }],
                }),
              ),
            );
            if (issueQuery) await encode();
          },
          () => ({ failed: false, effectiveMode: 'hybrid' }),
        ),
      );
    }
    assert.deepEqual(
      rows.filter((r) => r.event === 'encoder-intent').map((r) => [r.kind, r.first]),
      [
        ['background', false],
        ['background', false],
        ['member', true],
      ],
    );
    assert.deepEqual(
      rows.filter((r) => r.event === 'member-http').map((r) => r.encoded),
      [false, true],
    );
  } finally {
    uninstall();
    db.close();
  }
});

test('the last ON batch can prove a real commit after close without sharing source proofs with the next trial', async () => {
  const { control, db, advance, rows } = fixture();
  const uninstall = installIndexYieldControl(control);
  try {
    const trial = control.startTrial(0, 'owner').trialId;
    for (let i = 1; i < 8; i++) {
      advance(blockMs);
      control.get();
    }
    const pending = latch();
    const commit = (key: string, work: () => Promise<number>) =>
      withIndexProducer('passages', () =>
        observeIndexCommit(1, work, () => ({
          model: 'private',
          sources: [{ key, revisionHash: 'r1', sourceHash: 's1' }],
        })),
      );
    await commit('same', async () => 1);
    const final = commit('same', async () => {
      await pending.promise;
      return 1;
    });
    const unique = commit('last', async () => {
      await pending.promise;
      return 1;
    });
    advance(blockMs);
    assert.equal(control.get().trialId, null);
    const next = control.startTrial(control.get().revision, 'owner').trialId;
    await commit('same', async () => 1);
    pending.release();
    await Promise.all([final, unique]);
    const finished = rows.filter((r) => r.event === 'batch-commit');
    assert.deepEqual(
      finished.map((r) => [r.trialId, r.verified, r.duplicates]),
      [
        [trial, 1, 0],
        [next, 1, 0],
        [trial, 1, 1],
        [trial, 1, 0],
      ],
    );
    assert.equal(control.get().trialId, next);
  } finally {
    uninstall();
    db.close();
  }
});
