import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blindWatcherPanelRound } from '@cat-cafe/shared';
import { MemoryConciergeConfigStore } from '../dist/domains/concierge/ConciergeConfigStore.js';
import { watcherPanelPrevious } from '../dist/domains/concierge/watcher/panel/watcher-panel-facts.js';
import {
  InMemoryWatcherPanelLedger,
  watcherPanelRoundId,
} from '../dist/domains/concierge/watcher/panel/watcher-panel-ledger.js';
import { WatcherPanelRunner } from '../dist/domains/concierge/watcher/panel/watcher-panel-runner.js';
import { MemoryWatcherSealingStore } from '../dist/domains/concierge/watcher/sealing/watcher-sealing-store.js';
import { WatcherSealingStudy } from '../dist/domains/concierge/watcher/sealing/watcher-sealing-study.js';
import { MemoryWatcherShadowStore } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-store.js';
import { WatcherShadowStudy } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-study.js';
import { watcherDailyRows } from '../dist/domains/concierge/watcher/watcher-daily.js';
import { watcherWorld } from './helpers/watcher-world.js';

const owner = 'watcher-owner';
async function world(lastInput = 110000) {
  const w = await watcherWorld();
  const configs = new MemoryConciergeConfigStore();
  await configs.updateWatcherConfig(owner, 0, {
    enabled: true,
    scope: 'all',
    panel: { enabled: true, members: [{ catId: 'gpt52' }], maxConcurrentRuns: 1 },
  });
  const sealing = new WatcherSealingStudy(new MemoryWatcherSealingStore());
  await sealing.update(owner, 0, { enabled: true });
  const shadow = new WatcherShadowStudy(new MemoryWatcherShadowStore());
  await shadow.start(owner, [], { seed: 'shadow-seed', commandThreadIds: [], exemptions: [] });
  const ledger = new InMemoryWatcherPanelLedger();
  const reports = [];
  let calls = 0;
  let nativeId = 0;
  const service = {
    watcherMemberCapability: () => ({ supported: true, context: 'ordinary', readOnly: 'tools' }),
    supportsToolExecutionPolicy: (p) => p.mode === 'watcher_panel',
    async *invoke(_prompt, options) {
      calls++;
      yield {
        type: 'session_init',
        catId: 'gpt52',
        sessionId: options.sessionId ?? `test-native-${++nativeId}`,
        timestamp: Date.now(),
      };
      yield {
        type: 'done',
        catId: 'gpt52',
        timestamp: Date.now(),
        metadata: {
          provider: 'openai',
          model: 'fixture',
          usage: { inputTokens: 123, outputTokens: 7, lastTurnInputTokens: lastInput, costUsd: 0.4 },
        },
      };
    },
  };
  const runnerDeps = {
    ...w,
    userId: owner,
    configs,
    sealing,
    shadow,
    ledger,
    labels: { list: async () => [] },
    transcript: { appendDurableEvent: async () => {} },
    queue: { enqueue: () => assert.fail('quiet provider must not wake anyone') },
    apiUrl: 'http://127.0.0.1:3102',
    service: () => service,
    publish: () => assert.fail('quiet provider must not publish'),
    report: (error) => reports.push(error),
    loadGuidance: () => ({ text: 'fixture', digest: 'sha256:fixture' }),
  };
  let runner = new WatcherPanelRunner(runnerDeps);
  const run = async () => {
    const [source] = await w.work('a naturally settled worker turn');
    runner.offer(source, 0);
    await runner.idle();
    return ledger.get(watcherPanelRoundId(source.invocationId));
  };
  return {
    ...w,
    runner,
    ledger,
    service,
    restart: () => {
      runner = new WatcherPanelRunner(runnerDeps);
    },
    sealing,
    shadow,
    reports,
    run,
    get calls() {
      return calls;
    },
  };
}

test('actual runner joins group/cold round to automatic cost, records newly assigned shadow exposure, and keeps blind export blind', async () => {
  const f = await world();
  const round = await f.run();
  assert.equal(round.status, 'completed');
  assert.equal(f.calls, 1);
  const assignment = (await f.sealing.store.read(owner)).assignments[f.thread.id];
  assert.equal(round.sealing.group, assignment.group);
  assert.equal(round.sealing.thresholdTokens, 150000);
  assert.equal(round.sealing.shadowGroup, (await f.shadow.store.read(owner)).assignments[f.thread.id].group);
  assert.equal(round.members[0].context.mode, 'cold');
  const execution = await f.executions.get(round.members[0].invocationId);
  assert.equal(execution.causal.watcherPanelRoundId, round.roundId);
  const [row] = watcherDailyRows([execution]);
  assert.equal(row.inputTokens, 123);
  assert.equal(execution.watcherUsage.costUsd, 0.4);
  const blind = blindWatcherPanelRound({
    ...round,
    members: [
      {
        ...round.members[0],
        sealingReset: {
          fromSessionId: 'private-old-session',
          thresholdTokens: 150000,
          observedInputTokens: 160000,
          sealedAt: Date.now(),
        },
      },
    ],
  });
  assert.equal('sealing' in blind, false);
  assert.equal('sealingReset' in blind.members[0], false);
  assert.equal('contextInputTokens' in blind.members[0], false);
  assert.equal('contextInputError' in blind.members[0], false);
  assert.equal(JSON.stringify(blind).includes('private-old-session'), false);
  assert.deepEqual(f.reports, []);
});

test('an unreadable experiment records missing evidence and preserves ordinary watcher operation without claiming a control assignment', async () => {
  const f = await world();
  f.sealing.prepare = async () => {
    throw new Error('sealing store unavailable');
  };
  const round = await f.run();
  assert.equal(f.calls, 1);
  assert.equal(round.members[0].status, 'quiet');
  assert.equal(round.sealing, undefined);
  assert.equal(round.sealingError, 'sealing store unavailable');
  assert.equal(f.reports.length, 1);
});

test('latest unknown fullness survives a new runner and prevents stale-session-cache sealing', async () => {
  const f = await world(200000);
  const first = await f.run();
  const state = await f.sealing.store.read(owner);
  state.assignments[f.thread.id].group = 'sealing';
  const revision = state.revision++;
  await f.sealing.store.compareAndSwap(owner, revision, state);
  await f.sealing.update(owner, 1, { enabled: false });
  const update = f.sessions.update.bind(f.sessions);
  f.sessions.update = async (id, patch) => {
    if (Object.hasOwn(patch, 'lastUsage')) throw new Error('optional cache unavailable');
    return update(id, patch);
  };
  const unknown = await f.run();
  assert.equal(unknown.members[0].status, 'quiet');
  assert.equal(unknown.members[0].executionStatus, 'succeeded');
  assert.equal(unknown.members[0].contextInputTokens, null);
  assert.equal(unknown.members[0].contextInputError, 'watcher_context_usage_not_durable');
  assert.equal((await f.sessions.get(first.members[0].sessionId)).lastUsage.lastTurnInputTokens, 200000);
  f.sessions.update = update;
  await f.sealing.update(owner, 2, { enabled: true });
  f.restart();
  const next = await f.run();
  assert.equal(next.members[0].status, 'quiet', JSON.stringify(next));
  assert.equal(next.members[0].sessionId, first.members[0].sessionId);
  assert.equal(next.members[0].context.mode, 'hot');
  const later = await f.run();
  assert.notEqual(later.members[0].sessionId, first.members[0].sessionId);
  assert.equal(later.members[0].status, 'quiet', JSON.stringify(later));
  assert.equal(later.members[0].context.mode, 'cold');
});

test('a newer unfinished ledger entry cannot borrow an earlier successful fullness, even with tied timestamps', async () => {
  const f = await world(200000);
  const first = await f.run();
  const [newer] = await f.work('a later ordinary turn');
  await f.ledger.save({
    ...first,
    roundId: 'wpr:unfinished',
    sourceInvocationId: newer.invocationId,
    sourceSettledSequence: newer.settledSequence,
    status: 'running',
    members: [{ catId: 'gpt52', label: '甲', status: 'running' }],
  });
  const [next] = await f.work('next ordinary turn');
  const previous = await watcherPanelPrevious(
    { ledger: f.ledger, executions: f.executions },
    next,
    'gpt52',
    watcherPanelRoundId(next.invocationId),
  );
  assert.equal(previous.sessionId, first.members[0].sessionId);
  assert.equal(previous.contextInputTokens, null);
});
