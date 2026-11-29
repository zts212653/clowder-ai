import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watcherShadowSilences } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-policy.js';

test('turning off the experiment restores the held thread and leaves normal watching and records intact', () => {
  const first = {
    caseId: 'case1',
    occurredAt: 10,
    followupUntil: 610,
    roundId: 'r1',
    invocationId: 'i1',
    memberCatId: 'watcher',
    guidanceDigest: 'digest',
    channel: 'nudge',
    route: 'nudge',
    payload: { sentence: 'keep this original' },
    material: { cutoffMessageId: 'm1' },
  };
  const state = {
    v: 1,
    userId: 'owner',
    studyId: 'study',
    revision: 1,
    enabled: true,
    seed: 'locked-seed',
    startedAt: 0,
    enrollmentEndsAt: 600,
    assignments: {
      held: { threadId: 'held', assignedAt: 1, stratum: 'short', preWorkRounds: 0, group: 'shadow', first },
      normal: { threadId: 'normal', assignedAt: 1, stratum: 'short', preWorkRounds: 0, group: 'normal', first },
    },
    exemptions: [],
    controlEvents: [{ at: 0, enabled: true }],
  };
  const originalAssignments = structuredClone(state.assignments);
  assert.equal(watcherShadowSilences(state, 'held', 20), true);
  assert.equal(watcherShadowSilences(state, 'normal', 20), false);
  state.enabled = false;
  assert.equal(watcherShadowSilences(state, 'held', 21), false, 'experiment off restores original watching');
  assert.equal(watcherShadowSilences(state, 'normal', 21), false, 'normal group never changes');
  assert.deepEqual(
    state.assignments,
    originalAssignments,
    'seeded assignments and first-case evidence survive stopping',
  );
  state.enabled = true;
  assert.equal(
    watcherShadowSilences(state, 'held', 22),
    true,
    'restart uses the same assignment and existing followup',
  );
  assert.equal(watcherShadowSilences(state, 'held', 610), false, 'followup expiry restores normal watching');
});
