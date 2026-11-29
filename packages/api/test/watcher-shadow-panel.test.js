import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { InvocationQueue } from '../dist/domains/cats/services/agents/invocation/InvocationQueue.js';
import { InMemoryQueueLedgerStore } from '../dist/domains/cats/services/agents/invocation/queue-ledger/InMemoryQueueLedgerStore.js';
import { MemoryConciergeConfigStore } from '../dist/domains/concierge/ConciergeConfigStore.js';
import {
  InMemoryWatcherPanelLedger,
  watcherPanelRoundId,
} from '../dist/domains/concierge/watcher/panel/watcher-panel-ledger.js';
import { watcherPanelToolPolicy } from '../dist/domains/concierge/watcher/panel/watcher-panel-policy.js';
import { WatcherPanelRunner } from '../dist/domains/concierge/watcher/panel/watcher-panel-runner.js';
import { WATCHER_SHADOW_WINDOW_MS as WEEK } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-policy.js';
import { MemoryWatcherShadowStore } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-store.js';
import { WatcherShadowStudy } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-study.js';
import { watcherWorld } from './helpers/watcher-world.js';

const USER = 'watcher-owner';
async function fixture(group, { paused = false, channel = 'nudge' } = {}) {
  const w = await watcherWorld();
  if (paused) await w.threads.updateWatcherControl(w.thread.id, 0, { pausedUntil: Date.now() + 3_600_000 });
  let now = Date.now(),
    calls = 0;
  const store = new MemoryWatcherShadowStore(),
    shadow = new WatcherShadowStudy(store, () => now);
  // Deliberately choose the fixture group before starting; production never exposes group overrides.
  let seed = 0;
  while (
    (createHash('sha256').update(`${seed}\nshort\n${w.thread.id}`).digest().readUInt32BE(0) / 0x100000000 < 0.2
      ? 'shadow'
      : 'normal') !== group
  )
    seed++;
  await shadow.start(USER, [{ threadId: w.thread.id, stratum: 'short', preWorkRounds: 0 }], {
    seed: String(seed),
    commandThreadIds: [],
    exemptions: [],
  });
  const configs = new MemoryConciergeConfigStore();
  await configs.updateWatcherConfig(USER, 0, {
    enabled: true,
    scope: 'all',
    panel: { enabled: true, members: [{ catId: 'gpt52' }], maxConcurrentRuns: 6 },
  });
  const ledger = new InMemoryWatcherPanelLedger(),
    published = [];
  const queue = new InvocationQueue(new InMemoryQueueLedgerStore(), { resolveTargets: async (x) => x });
  const runner = new WatcherPanelRunner({
    ...w,
    userId: USER,
    configs,
    shadow,
    ledger,
    labels: { list: async () => [] },
    queue,
    publish: (m) => published.push(m),
    report: (e) => {
      throw e;
    },
    loadGuidance: () => ({ text: 'same frozen instruction', digest: 'sha256:same' }),
    runMember: async (_deps, input) => {
      calls++;
      assert.equal(input.round.shadowCaseId, undefined, 'first model input has no group');
      const token = await w.registry.create(
        USER,
        'gpt52',
        input.round.threadId,
        'panel-parent',
        undefined,
        watcherPanelToolPolicy(),
      );
      input.onAdmitted(token.invocationId);
      const auth = await w.registry.peekRecord(token.invocationId);
      const receipt = await runner.captureExternalIntent(
        auth,
        channel,
        channel === 'remember' ? '/api/callbacks/remember' : '/api/callbacks/watcher-nudge',
        {
          sentence: 'look at original',
          sourceMessageId: input.cutoff.id,
        },
      );
      try {
        if (receipt.sealed) {
          runner.stopSealedInvocation(token.invocationId);
          return { status: 'interrupted', executionStatus: 'canceled', invocationId: token.invocationId };
        }
        const accepted = await runner.acceptNudge({
          invocationId: token.invocationId,
          userId: USER,
          threadId: input.round.threadId,
          sentence: 'look at original',
          sourceMessageId: input.cutoff.id,
        });
        assert.equal(accepted.accepted, true);
        return { status: 'quiet', executionStatus: 'succeeded', invocationId: token.invocationId };
      } finally {
        await receipt.finish?.(200);
      }
    },
  });
  async function work() {
    const [source] = await w.work(`work ${crypto.randomUUID()}`);
    runner.offer(source, 0);
    await runner.idle();
    return ledger.get(watcherPanelRoundId(source.invocationId));
  }
  return {
    ...w,
    shadow,
    store,
    configs,
    published,
    runner,
    work,
    calls: () => calls,
    advance: () => {
      now += WEEK;
    },
  };
}

test('held first intent has no message or wake; off resumes original watching and keeps seed/case/master settings', async () => {
  const f = await fixture('shadow');
  const prefs = await f.configs.get(USER);
  const first = await f.work();
  assert.equal(first.delivery.skipped, 'shadow_held');
  assert.equal(first.status, 'interrupted');
  assert.equal(f.published.length, 0);
  assert.equal(f.calls(), 1);
  const before = await f.store.read(USER);
  assert.ok(before.assignments[f.thread.id].first);
  const held = await f.work();
  assert.equal(held.delivery.skipped, 'shadow_held');
  assert.equal(held.members.length, 0);
  assert.equal(f.calls(), 1);
  await f.shadow.toggle(USER, before.controlRevision, false);
  const resumed = await f.work();
  assert.ok(resumed.delivery.messageId);
  assert.equal(f.calls(), 2);
  assert.equal(f.published.length, 1);
  const after = await f.store.read(USER);
  assert.deepEqual(after.assignments, before.assignments);
  assert.equal(after.seed, before.seed);
  assert.deepEqual(await f.configs.get(USER), prefs);
  await f.runner.stop();
});

test('normal group continues through later work; held group resumes after168h without changing household config', async () => {
  const normal = await fixture('normal');
  await normal.work();
  await normal.work();
  assert.equal(normal.calls(), 2);
  assert.equal(normal.published.length, 2);
  assert.equal(Object.values((await normal.store.read(USER)).assignments).filter((x) => x.first).length, 1);
  await normal.runner.stop();
  const held = await fixture('shadow');
  await held.work();
  held.advance();
  const resumed = await held.work();
  assert.ok(resumed.delivery.messageId);
  assert.equal(held.calls(), 2);
  await held.runner.stop();
});

test('a paused look can still intend a memory write, so its first remember intent must also be sealed', async () => {
  const f = await fixture('shadow', { paused: true, channel: 'remember' });
  const round = await f.work();
  assert.equal(round.delivery.skipped, 'shadow_held');
  assert.equal((await f.store.read(USER)).assignments[f.thread.id].first.channel, 'remember');
  assert.equal(f.published.length, 0);
  await f.runner.stop();
});

test('a late prior intent between the round read and admission still produces a held receipt without invoking a model', async () => {
  const f = await fixture('shadow');
  const prepare = f.shadow.prepare.bind(f.shadow);
  f.shadow.prepare = async (...args) => {
    await f.shadow.capture(USER, f.thread.id, {
      roundId: 'prior-round',
      invocationId: 'late-prior',
      memberCatId: 'gpt52',
      guidanceDigest: 'sha256:same',
      channel: 'remember',
      route: 'remember',
      payload: { original: 'late' },
      material: {},
    });
    return prepare(...args);
  };
  const round = await f.work();
  assert.equal(round?.delivery.skipped, 'shadow_held');
  assert.ok(round.shadowCaseId);
  assert.equal(f.calls(), 0);
  await f.runner.stop();
});

test('a held first arriving AFTER prepare returned false still prevents member launch', async () => {
  const f = await fixture('shadow'),
    prepare = f.shadow.prepare.bind(f.shadow);
  f.shadow.prepare = async (...args) => {
    const result = await prepare(...args);
    await f.shadow.capture(USER, f.thread.id, {
      roundId: 'prior',
      invocationId: 'late',
      memberCatId: 'gpt52',
      guidanceDigest: 'same',
      channel: 'remember',
      route: 'remember',
      payload: {},
      material: {},
    });
    return result;
  };
  const round = await f.work();
  assert.equal(f.calls(), 0);
  assert.equal(round.delivery.skipped, 'shadow_held');
  assert.equal(round.members.length, 0);
  await f.runner.stop();
});
