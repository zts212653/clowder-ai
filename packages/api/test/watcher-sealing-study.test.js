import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { WATCHER_SEALING_WINDOW_MS } from '@cat-cafe/shared';
import { MemoryWatcherSealingStore } from '../dist/domains/concierge/watcher/sealing/watcher-sealing-store.js';
import {
  WatcherSealingConflict,
  WatcherSealingStudy,
} from '../dist/domains/concierge/watcher/sealing/watcher-sealing-study.js';
import { MemoryWatcherShadowStore } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-store.js';
import { WatcherShadowStudy } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-study.js';

const q = (threadId, stratum = 'short') => ({ threadId, stratum, preWorkRounds: 2 });

test('default off, a settings draft, and a stopped study never enroll a thread', async () => {
  const store = new MemoryWatcherSealingStore();
  const study = new WatcherSealingStudy(
    store,
    () => 100,
    () => 'fixed-seed',
  );
  assert.equal(await store.read('u'), null);
  assert.equal(await study.prepare('u', 't', () => assert.fail('must not qualify while off')), undefined);
  const draft = await study.update('u', 0, { enabled: false, thresholdTokens: 100000 });
  assert.equal(draft.startedAt, undefined);
  assert.equal(draft.endsAt, undefined);
  assert.deepEqual(draft.assignments, {});
  assert.equal(await study.prepare('u', 't', () => assert.fail('draft must stay off')), undefined);
});

test('thread draw preserves the old shadow contract and survives new owners without redrawing', async () => {
  const rows = Array.from({ length: 60 }, (_, i) => q(`thread${i}`, ['short', 'other_long', 'command_long'][i % 3]));
  const seed = 'prelocked-seed';
  const shadow = new WatcherShadowStudy(new MemoryWatcherShadowStore(), () => 100);
  const old = await shadow.start('u', rows, { seed, commandThreadIds: [], exemptions: [] });
  const store = new MemoryWatcherSealingStore();
  const study = new WatcherSealingStudy(
    store,
    () => 100,
    () => seed,
  );
  await study.update('u', 0, { enabled: true });
  const groups = [];
  for (const row of rows) {
    const decision = await study.prepare('u', row.threadId, async () => row);
    const original =
      createHash('sha256').update(`${seed}\n${row.stratum}\n${row.threadId}`).digest().readUInt32BE(0) / 0x100000000 <
      0.2;
    assert.equal(decision.group, original ? 'sealing' : 'control');
    assert.equal(old.assignments[row.threadId].group, original ? 'shadow' : 'normal');
    groups.push(decision.group);
  }
  assert.ok(groups.includes('control') && groups.includes('sealing'));
  const restarted = new WatcherSealingStudy(
    store,
    () => 101,
    () => 'must-not-redraw',
  );
  const first = await restarted.prepare('u', rows[0].threadId, () => assert.fail('assignment is immutable'));
  assert.equal(first.group, groups[0]);
  const state = await store.read('u');
  assert.equal(state.controlRevision, 1);
  assert.equal(state.revision, 61, 'background enrollment is separate from the control revision');
  assert.equal(await store.read('another-owner'), null);
});

test('off/on retains the seed, cohort and deadline; one week expiry stops only this policy', async () => {
  let now = 100;
  const store = new MemoryWatcherSealingStore();
  const study = new WatcherSealingStudy(
    store,
    () => now,
    () => 'frozen',
  );
  const start = await study.update('u', 0, { enabled: true });
  await study.prepare('u', 't', async () => q('t'));
  const before = await store.read('u');
  now++;
  await study.update('u', 1, { enabled: false });
  assert.equal(await study.prepare('u', 'new', () => assert.fail('off')), undefined);
  await assert.rejects(study.update('u', 1, { enabled: true }), WatcherSealingConflict);
  const restored = await study.update('u', 2, { enabled: true });
  assert.deepEqual(restored.assignments, before.assignments);
  assert.equal(restored.seed, start.seed);
  assert.equal(restored.endsAt, 100 + WATCHER_SEALING_WINDOW_MS);
  now = restored.endsAt;
  assert.equal(await study.prepare('u', 'new', () => assert.fail('expired')), undefined);
  assert.equal(study.view(await store.read('u')).effectiveEnabled, false);
  assert.equal(study.view(await store.read('u')).expired, true);
  assert.deepEqual((await store.read('u')).assignments, before.assignments);
});

test('a slow qualification cannot commit or return an assignment after off wins', async () => {
  const store = new MemoryWatcherSealingStore();
  const study = new WatcherSealingStudy(
    store,
    () => 100,
    () => 'frozen',
  );
  await study.update('u', 0, { enabled: true });
  let ready, release;
  const entered = new Promise((r) => {
    ready = r;
  });
  const blocked = new Promise((r) => {
    release = r;
  });
  const pending = study.prepare('u', 't', async () => {
    ready();
    await blocked;
    return q('t');
  });
  await entered;
  await study.update('u', 1, { enabled: false });
  release();
  assert.equal(await pending, undefined);
  assert.deepEqual((await store.read('u')).assignments, {});
});
