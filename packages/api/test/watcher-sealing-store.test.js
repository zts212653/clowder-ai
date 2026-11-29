import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watcherPanelSessionChainKey } from '../dist/domains/cats/services/session/session-scope.js';
import { RedisSessionChainStore } from '../dist/domains/cats/services/stores/redis/RedisSessionChainStore.js';
import { RedisWatcherPanelLedger } from '../dist/domains/concierge/watcher/panel/watcher-panel-ledger.js';
import {
  persistWatcherLastInput,
  prepareWatcherSessionSealing,
} from '../dist/domains/concierge/watcher/panel/watcher-panel-sealing.js';
import { RedisWatcherSealingStore } from '../dist/domains/concierge/watcher/sealing/watcher-sealing-store.js';
import { WatcherSealingStudy } from '../dist/domains/concierge/watcher/sealing/watcher-sealing-study.js';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';

const owned = ownedRedisFixture('f335-sealing');

test('persistent settings and cohort survive a new reader, have no expiry, and reject stale writes', async () => {
  const redis = owned.client('owned:');
  const store = new RedisWatcherSealingStore(redis);
  const study = new WatcherSealingStudy(
    store,
    () => 100,
    () => 'locked-seed',
  );
  await study.update('owner/one', 0, { enabled: true });
  const decision = await study.prepare('owner/one', 't', async () => ({
    threadId: 't',
    stratum: 'short',
    preWorkRounds: 1,
  }));
  const before = await store.read('owner/one');
  assert.equal(await redis.ttl('watcher:sealing:owner%2Fone'), -1);
  const reader = new RedisWatcherSealingStore(owned.client('owned:'));
  assert.deepEqual(await reader.read('owner/one'), before);
  assert.equal(await reader.read('other-owner'), null);
  assert.equal(await reader.compareAndSwap('owner/one', 0, { ...before, revision: 1 }), false);
  await study.update('owner/one', 1, { enabled: false });
  const off = await reader.read('owner/one');
  assert.deepEqual(off.assignments, before.assignments);
  assert.equal(off.assignments.t.group, decision.group);
  assert.equal(off.seed, before.seed);
});

test('corrupt active boundaries are surfaced and never silently replaced with a new draw', async () => {
  const redis = owned.client('corrupt:');
  const store = new RedisWatcherSealingStore(redis);
  const study = new WatcherSealingStudy(
    store,
    () => 100,
    () => 'locked-seed',
  );
  const state = await study.update('u', 0, { enabled: true });
  const malformed = { ...state, endsAt: state.endsAt + 1 };
  await redis.set('watcher:sealing:u', JSON.stringify(malformed));
  await assert.rejects(store.read('u'), /one-week boundary/);
  await assert.rejects(study.update('u', 1, { enabled: false }));
  assert.equal(await redis.get('watcher:sealing:u'), JSON.stringify(malformed));
});

test('fullness and threshold rollover survive the real session-store serialization without affecting home', async () => {
  const redis = owned.client('sessions:');
  const sessions = new RedisSessionChainStore(redis);
  const scope = { userId: 'owner', catId: 'gpt52', threadId: 'thread' };
  const home = await sessions.getOrCreateActive(scope);
  let watcher = await sessions.getOrCreateActive({
    ...scope,
    sessionPurpose: 'watcher',
    chainKey: watcherPanelSessionChainKey(scope.userId, scope.catId, scope.threadId),
  });
  watcher = await sessions.bindCliSessionIdIfUnbound(watcher.id, 'old-native');
  await persistWatcherLastInput(sessions, watcher, 150000);
  const restarted = new RedisSessionChainStore(owned.client('sessions:'));
  const read = await restarted.get(watcher.id);
  assert.equal(read.lastUsage.lastTurnInputTokens, 150000);
  const ledger = new RedisWatcherPanelLedger(owned.client('sessions:'));
  const row = {
    v: 1,
    roundId: 'wpr:fixture',
    userId: scope.userId,
    threadId: scope.threadId,
    sourceInvocationId: 'source',
    sourceSettledSequence: 1,
    workerCatId: 'codex',
    cutoffMessageId: 'cut',
    createdAt: 100,
    updatedAt: 100,
    status: 'completed',
    guidanceDigest: 'sha256:fixture',
    members: [
      {
        catId: scope.catId,
        label: '甲',
        status: 'quiet',
        invocationId: 'attempt',
        sessionId: read.id,
        contextInputTokens: 150000,
      },
    ],
  };
  await ledger.save(row);
  const current = await new RedisWatcherPanelLedger(owned.client('sessions:')).get(row.roundId);
  assert.equal(current.members[0].contextInputTokens, 150000);
  const decision = {
    studyId: 'study',
    controlRevision: 1,
    group: 'sealing',
    thresholdTokens: 150000,
    admittedAt: 100,
    endsAt: 1000,
  };
  const [result, concurrent] = await Promise.all([
    prepareWatcherSessionSealing(restarted, read, decision, current.members[0].contextInputTokens),
    prepareWatcherSessionSealing(restarted, read, decision, current.members[0].contextInputTokens),
  ]);
  assert.equal(result.session.id, concurrent.session.id, 'concurrent repair reuses one fresh active watcher');
  assert.notEqual(result.session.id, watcher.id);
  assert.equal(result.session.cliSessionId, undefined);
  assert.equal((await restarted.get(watcher.id)).status, 'sealed');
  assert.equal((await restarted.get(watcher.id)).cliSessionId, 'old-native');
  assert.equal((await restarted.get(home.id)).status, 'active');
  assert.equal((await restarted.getOrCreateActive(scope)).id, home.id);
  await persistWatcherLastInput(restarted, result.session, 200000);
  await ledger.save({
    ...row,
    members: [
      {
        ...row.members[0],
        sessionId: result.session.id,
        contextInputTokens: null,
        contextInputError: 'watcher_context_usage_not_durable',
      },
    ],
  });
  const unknown = await new RedisWatcherPanelLedger(owned.client('sessions:')).get(row.roundId);
  const kept = await prepareWatcherSessionSealing(
    restarted,
    await restarted.get(result.session.id),
    decision,
    unknown.members[0].contextInputTokens,
  );
  assert.equal(kept.session.id, result.session.id, 'persisted unknown does not fall back to the old session cache');
});
