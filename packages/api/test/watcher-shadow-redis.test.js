import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RedisWatcherShadowStore } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-store.js';
import { WatcherShadowStudy } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-study.js';
import { createSuggestionIntegration } from '../dist/domains/suggestions/composition.js';
import { RedisSuggestionStore } from '../dist/domains/suggestions/RedisSuggestionStore.js';
import { ownedRedisFixture } from './helpers/owned-redis-fixture.js';

const fixture = ownedRedisFixture('f335-shadow');
test('Redis captures state and first material together, survives a new client and retains TTL0 archives', async () => {
  const client = fixture.client('study:');
  await client.connect();
  const store = new RedisWatcherShadowStore(client),
    study = new WatcherShadowStudy(store, () => 100);
  const rows = Array.from({ length: 30 }, (_, i) => ({ threadId: `t${i}`, stratum: 'short', preWorkRounds: 0 }));
  const state = await study.start('owner', rows, { seed: 'frozen', commandThreadIds: [], exemptions: [] });
  const held = Object.values(state.assignments).find((x) => x.group === 'shadow');
  assert.ok(held);
  const secondClient = fixture.client('study:');
  await secondClient.connect();
  const restarted = new WatcherShadowStudy(new RedisWatcherShadowStore(secondClient), () => 101);
  const results = await Promise.all(
    [study, restarted].map((s) =>
      s.capture('owner', held.threadId, {
        roundId: 'r',
        invocationId: 'i',
        memberCatId: 'c',
        guidanceDigest: 'sha256:real',
        channel: 'remember',
        route: 'remember',
        payload: { original: 'kept' },
        material: { cutoff: 'original' },
      }),
    ),
  );
  assert.equal(results[0].caseId, results[1].caseId);
  assert.equal((await restarted.store.readCase('owner', results[0].caseId)).payload.original, 'kept');
  const current = await restarted.store.read('owner');
  assert.equal(current.revision, 2);
  await restarted.toggle('owner', current.controlRevision, false);
  assert.equal(await restarted.silences('owner', held.threadId), false);
  assert.equal(await client.ttl('watcher:shadow:owner'), -1);
  assert.equal(await client.ttl(`watcher:shadow:owner:case:${results[0].caseId}`), -1);
  assert.equal(await restarted.store.read('another-owner'), null);
});

test('the existing Redis suggestion message index supplies read-only admission', async () => {
  const client = fixture.client('suggestions:');
  await client.connect();
  const integration = createSuggestionIntegration({
    redis: client,
    messageStore: { getById: () => ({ userId: 'owner', threadId: 'thread' }) },
  });
  integration.registry.register({
    kind: 'probe',
    kindLabel: 'probe',
    prepare: async (_c, p) => ({ ok: true, value: p }),
    apply: async () => ({ ok: true, value: {} }),
    undo: async () => ({ ok: true, value: undefined }),
  });
  const index = new RedisSuggestionStore(client);
  assert.equal(await index.getForMessage('anchor'), null);
  const result = await integration.service.offer(
    { userId: 'owner', threadId: 'thread', catId: 'gpt52', invocationId: 'fixture', byline: 'cat' },
    { messageId: 'anchor', label: 'existing', action: { kind: 'probe', params: {} } },
  );
  assert.equal(result.ok, true);
  assert.equal((await index.getForMessage('anchor')).id, result.value.id);
  assert.equal(await index.getForMessage('missing'), null);
});

test('Redis retains rejected first evidence and a later accepted first across clients and control changes', async () => {
  const client = fixture.client('receipts:');
  await client.connect();
  const study = new WatcherShadowStudy(new RedisWatcherShadowStore(client), () => 100);
  const state = await study.start(
    'owner',
    Array.from({ length: 20 }, (_, i) => ({ threadId: `n${i}`, stratum: 'short', preWorkRounds: 0 })),
    { seed: 'normal', commandThreadIds: [], exemptions: [] },
  );
  const thread = Object.values(state.assignments).find((x) => x.group === 'normal').threadId;
  const intent = {
    roundId: 'r',
    invocationId: 'i',
    memberCatId: 'c',
    guidanceDigest: 'same',
    channel: 'remember',
    route: 'remember',
    payload: { original: 'kept' },
    material: { cutoff: 'frozen' },
  };
  const rejected = await study.beginWriter('owner', thread, (capture) => capture(intent));
  await rejected.finish(409);
  const second = fixture.client('receipts:');
  await second.connect();
  const restarted = new WatcherShadowStudy(new RedisWatcherShadowStore(second), () => 101);
  const afterReject = await restarted.store.read('owner');
  assert.equal(afterReject.assignments[thread].first, undefined);
  assert.equal(afterReject.assignments[thread].rejectedIntents[0].caseId, rejected.caseId);
  assert.equal((await restarted.store.readCase('owner', rejected.caseId)).receipt.status, 'not_accepted');
  const accepted = await restarted.beginWriter('owner', thread, (capture) =>
    capture({ ...intent, invocationId: 'retry' }),
  );
  const control = await study.store.read('owner');
  await study.toggle('owner', control.controlRevision, false);
  await accepted.finish(201);
  const final = await study.store.read('owner');
  assert.equal(final.enabled, false);
  assert.notEqual(final.assignments[thread].first.caseId, rejected.caseId);
  assert.equal((await study.store.readCase('owner', accepted.caseId)).receipt.status, 'accepted');
  assert.equal((await study.store.readCase('owner', rejected.caseId)).material.cutoff, 'frozen');
  for (const id of [rejected.caseId, accepted.caseId])
    assert.equal(await client.ttl(`watcher:shadow:owner:case:${id}`), -1);
});
