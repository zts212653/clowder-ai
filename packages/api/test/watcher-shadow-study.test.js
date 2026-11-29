import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WATCHER_SHADOW_WINDOW_MS as WEEK } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-policy.js';
import { MemoryWatcherShadowStore } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-store.js';
import {
  ShadowRevisionConflict,
  WatcherShadowStudy,
} from '../dist/domains/concierge/watcher/shadow/watcher-shadow-study.js';

const intent = (channel = 'nudge') => ({
  roundId: 'r1',
  invocationId: 'i1',
  memberCatId: 'watcher',
  guidanceDigest: 'actual-digest',
  channel,
  route: channel,
  payload: { original: 'frozen' },
  material: { cutoffMessageId: 'm1' },
});
const qualifications = Array.from({ length: 150 }, (_, i) => ({
  threadId: `thread-${i}`,
  stratum: i < 50 ? 'command_long' : i < 100 ? 'other_long' : 'short',
  preWorkRounds: 6,
}));

test('concurrent four-outlet intents capture once; restart, stop and expiry preserve the study and restore watching', async () => {
  let now = 1000;
  const store = new MemoryWatcherShadowStore(),
    study = new WatcherShadowStudy(store, () => now);
  const start = await study.start('owner', qualifications, {
    seed: 'prelocked-seed',
    commandThreadIds: [],
    exemptions: [],
  });
  const held = Object.values(start.assignments).find((x) => x.group === 'shadow'),
    normal = Object.values(start.assignments).find((x) => x.group === 'normal');
  assert.ok(held);
  assert.ok(normal);
  const captures = await Promise.all(
    ['nudge', 'remember', 'suggestion', 'desk'].map((channel) =>
      study.capture('owner', held.threadId, intent(channel)),
    ),
  );
  assert.ok(captures.every((x) => x.sealed));
  assert.equal(new Set(captures.map((x) => x.caseId)).size, 1);
  const state = await store.read('owner'),
    first = state.assignments[held.threadId].first;
  assert.equal((await store.readCase('owner', first.caseId)).payload.original, 'frozen');
  const restarted = new WatcherShadowStudy(store, () => now);
  assert.equal(
    await restarted.prepare('owner', held.threadId, async () => {
      throw Error('must not redraw');
    }),
    true,
  );
  assert.equal((await restarted.capture('owner', normal.threadId, intent('remember'))).sealed, false);
  const before = await store.read('owner');
  const off = await restarted.toggle('owner', before.controlRevision, false);
  assert.equal(await restarted.silences('owner', held.threadId), false);
  assert.equal(await restarted.silences('owner', normal.threadId), false);
  assert.deepEqual(off.assignments, before.assignments);
  assert.equal(off.seed, start.seed);
  assert.equal(off.enrollmentEndsAt, start.enrollmentEndsAt);
  await assert.rejects(restarted.toggle('owner', before.controlRevision, true), ShadowRevisionConflict);
  const on = await restarted.toggle('owner', off.controlRevision, true);
  assert.equal(await restarted.silences('owner', held.threadId), true);
  now = first.followupUntil;
  assert.equal(await restarted.silences('owner', held.threadId), false);
  const untouched = Object.values(on.assignments).find((x) => !x.first);
  assert.deepEqual(await restarted.capture('owner', untouched.threadId, intent()), { sealed: false });
  assert.equal(await store.readCase('foreign', first.caseId), null);
});

test('at most30 held first cases close enrollment, without shortening a case followup', async () => {
  const store = new MemoryWatcherShadowStore(),
    study = new WatcherShadowStudy(store, () => 20);
  const all = Array.from({ length: 500 }, (_, i) => ({ threadId: `t${i}`, stratum: 'short', preWorkRounds: 0 }));
  const state = await study.start('o', all, { seed: 'fixed-before-drawing', commandThreadIds: [], exemptions: [] });
  const shadow = Object.values(state.assignments).filter((x) => x.group === 'shadow');
  assert.ok(shadow.length > 30);
  await Promise.all(shadow.map((x) => study.capture('o', x.threadId, intent())));
  const end = await store.read('o');
  const firsts = Object.values(end.assignments).filter((x) => x.first);
  assert.equal(firsts.length, 30);
  assert.equal(end.enrollmentClosedAt, 20);
  assert.ok(firsts.every((x) => x.first.followupUntil === 20 + WEEK));
});
