import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureWatcherShadowPanel } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-panel.js';
import { MemoryWatcherShadowStore } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-store.js';
import { WatcherShadowStudy } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-study.js';
import { watcherWorld } from './helpers/watcher-world.js';

async function fixture() {
  const w = await watcherWorld(),
    store = new MemoryWatcherShadowStore(),
    study = new WatcherShadowStudy(store);
  await study.start('watcher-owner', [{ threadId: w.thread.id, stratum: 'short', preWorkRounds: 0 }], {
    seed: 'first',
    exemptions: [],
    commandThreadIds: [],
  });
  const [source] = await w.work('original'),
    cutoff = await w.messages.getById(source.responseSettlement.messageId);
  const context = {
    round: {
      roundId: 'r',
      userId: 'watcher-owner',
      threadId: w.thread.id,
      status: 'running',
      guidanceDigest: 'digest',
    },
    source,
    cutoff,
    save: async () => {},
  };
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  let reads = 0;
  const originals = w.messages.getByThreadBefore.bind(w.messages);
  const messages = {
    getById: w.messages.getById.bind(w.messages),
    getByThreadBefore: async (...a) => {
      if (++reads === 1) {
        entered.resolve();
        await release.promise;
      }
      return originals(...a);
    },
  };
  const call = (name) =>
    captureWatcherShadowPanel({
      study,
      messages,
      context,
      auth: { userId: 'watcher-owner', threadId: w.thread.id, catId: name, invocationId: name },
      channel: 'remember',
      route: 'remember',
      payload: { name },
    });
  return { ...w, store, study, context, entered, release, call };
}
test('first qualified intent wins even when its material read is slower', async () => {
  const f = await fixture(),
    a = f.call('A');
  await f.entered.promise;
  const b = f.call('B');
  await new Promise((resolve) => setTimeout(resolve, 10));
  f.release.resolve();
  await Promise.all([a, b]);
  const state = await f.store.read('watcher-owner'),
    row = await f.store.readCase('watcher-owner', state.assignments[f.thread.id].first.caseId);
  assert.equal(row.invocationId, 'A');
});
test('a round ended while material was being read cannot create a case', async () => {
  const f = await fixture(),
    a = f.call('A');
  await f.entered.promise;
  f.context.round.status = 'completed';
  f.release.resolve();
  await assert.rejects(a, /watcher_round_inactive/);
  assert.equal((await f.store.read('watcher-owner')).assignments[f.thread.id].first, undefined);
});
test('closing during material reads prevents a new case and hold', async () => {
  const f = await fixture(),
    a = f.call('A');
  await f.entered.promise;
  const s = await f.store.read('watcher-owner');
  await f.study.toggle('watcher-owner', s.controlRevision, false);
  f.release.resolve();
  assert.equal((await a).sealed, false);
  assert.equal((await f.store.read('watcher-owner')).assignments[f.thread.id].first, undefined);
});
