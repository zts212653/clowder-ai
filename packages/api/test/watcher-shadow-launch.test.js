import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { watcherPanelSessionChainKey } from '../dist/domains/cats/services/session/session-scope.js';
import { MemoryConciergeConfigStore } from '../dist/domains/concierge/ConciergeConfigStore.js';
import { InMemoryWatcherPanelLedger } from '../dist/domains/concierge/watcher/panel/watcher-panel-ledger.js';
import { WatcherPanelRunner } from '../dist/domains/concierge/watcher/panel/watcher-panel-runner.js';
import { MemoryWatcherShadowStore } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-store.js';
import { WatcherShadowStudy } from '../dist/domains/concierge/watcher/shadow/watcher-shadow-study.js';
import { MEMBER, memberWorld, OWNER } from './helpers/watcher-member-world.js';

async function world(t, recovery, callbackInStream = false) {
  const f = await memberWorld(),
    store = new MemoryWatcherShadowStore(),
    shadow = new WatcherShadowStudy(store);
  let seed = 0;
  while (createHash('sha256').update(`${seed}\nshort\n${f.thread.id}`).digest().readUInt32BE(0) / 0x100000000 >= 0.2)
    seed++;
  await shadow.start(OWNER, [{ threadId: f.thread.id, stratum: 'short', preWorkRounds: 0 }], {
    seed: String(seed),
    exemptions: [],
    commandThreadIds: [],
  });
  const configs = new MemoryConciergeConfigStore();
  await configs.updateWatcherConfig(OWNER, 0, {
    enabled: true,
    scope: 'all',
    panel: { enabled: true, members: [{ catId: MEMBER }], maxConcurrentRuns: 6 },
  });
  if (recovery) {
    const session = await f.sessions.getOrCreateActive({
      userId: OWNER,
      catId: MEMBER,
      threadId: f.thread.id,
      sessionPurpose: 'watcher',
      chainKey: watcherPanelSessionChainKey(OWNER, MEMBER, f.thread.id),
    });
    await f.sessions.bindCliSessionIdIfUnbound(session.id, 'stale-first');
  }
  let sealed = false,
    recovering = false;
  const cas = store.compareAndSwap.bind(store);
  store.compareAndSwap = async (...args) => {
    const done = await cas(...args);
    if (done && args[3]?.group === 'shadow') sealed = true;
    return done;
  };
  const intent = () =>
    shadow.capture(OWNER, f.thread.id, {
      roundId: 'r',
      invocationId: 'other-current',
      memberCatId: MEMBER,
      guidanceDigest: 'test',
      channel: 'remember',
      route: 'remember',
      payload: {},
      material: {},
    });
  const advances = [];
  f.service.invoke = async function* (_prompt, options) {
    advances.push(sealed); // Body execution: this is the first advance, not iterator construction.
    if (options.sessionId === 'stale-first') {
      recovering = true;
      yield {
        type: 'error',
        catId: MEMBER,
        timestamp: Date.now(),
        errorCode: 'AGY_NATIVE_RESUME_MISMATCH',
        error: 'pre-launch replacement',
        metadata: { diagnostics: { agyNative: { resumeMismatchPhase: 'pre_launch' } } },
      };
      return;
    }
    if (callbackInStream) await intent();
    yield { type: 'session_init', catId: MEMBER, sessionId: 'fresh-stream', timestamp: Date.now() };
    yield { type: 'done', catId: MEMBER, timestamp: Date.now() };
  };
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  if (!callbackInStream) {
    if (recovery) {
      const read = store.read.bind(store);
      store.read = async (...args) => {
        const value = await read(...args);
        if (recovering) {
          recovering = false;
          entered.resolve();
          await release.promise;
        }
        return value;
      };
    } else {
      const mark = f.executions.markProviderStarted.bind(f.executions);
      f.executions.markProviderStarted = async (...args) => {
        entered.resolve();
        await release.promise;
        return mark(...args);
      };
    }
  }
  const runner = new WatcherPanelRunner({
    ...f,
    shadow,
    configs,
    ledger: new InMemoryWatcherPanelLedger(),
    userId: OWNER,
    apiUrl: 'http://127.0.0.1:3102',
    transcript: { appendDurableEvent: async () => {} },
    service: () => f.service,
    labels: { list: async () => [] },
    queue: { enqueueExistingMessageDurable: async () => {} },
    publish() {},
    report(e) {
      throw e;
    },
    loadGuidance: () => ({ text: 'same', digest: 'test' }),
  });
  t.after(async () => {
    release.resolve();
    await runner.stop();
  });
  runner.offer(f.source, 0);
  return { runner, advances, entered, release, intent };
}
for (const recovery of [false, true]) {
  test(`${recovery ? 'cold recovery' : 'first call'} coordinates pending startup through generator first advance`, async (t) => {
    const f = await world(t, recovery);
    await f.entered.promise;
    let captured = false;
    const result = f.intent().then((value) => {
      captured = true;
      return value;
    });
    await new Promise(setImmediate);
    const committedBeforeRelease = captured;
    f.release.resolve();
    await result;
    await f.runner.idle();
    assert.equal(committedBeforeRelease, false, 'another first intent cannot commit in the startup gap');
    assert.ok(f.advances.length >= 1);
    assert.ok(
      f.advances.every((held) => !held),
      'no generator may first advance after the held case commits',
    );
  });
  test(`${recovery ? 'cold recovery' : 'first call'} releases the startup lock before a stream awaits its callback`, async (t) => {
    const f = await world(t, recovery, true);
    await f.runner.idle();
    assert.equal(f.advances.length, recovery ? 2 : 1);
    assert.ok(f.advances.every((held) => !held));
  });
}

for (const kind of ['provider', 'writer'])
  test(`reenabling retained holds waits for the ${kind} operation already admitted while off`, async () => {
    const store = new MemoryWatcherShadowStore(),
      study = new WatcherShadowStudy(store, () => 100);
    const initial = await study.start(
      OWNER,
      Array.from({ length: 20 }, (_, i) => ({ threadId: `held${i}`, stratum: 'short', preWorkRounds: 0 })),
      { seed: 'retained', commandThreadIds: [], exemptions: [] },
    );
    const thread = Object.values(initial.assignments).find((x) => x.group === 'shadow').threadId;
    const intent = {
      roundId: 'r',
      invocationId: 'i',
      memberCatId: MEMBER,
      guidanceDigest: 'test',
      channel: 'remember',
      route: 'remember',
      payload: {},
      material: {},
    };
    await study.capture(OWNER, thread, intent);
    await study.toggle(OWNER, initial.controlRevision, false);
    const off = await store.read(OWNER);
    let holdAtAdvance;
    const advances = [];
    const cas = store.compareAndSwap.bind(store);
    store.compareAndSwap = async (...args) => {
      const ok = await cas(...args);
      if (ok) holdAtAdvance = args[2].enabled;
      return ok;
    };
    holdAtAdvance = false;
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    let startup, writer;
    if (kind === 'provider') {
      startup = study.startProvider(OWNER, thread, async () => {
        entered.resolve();
        await release.promise;
        const stream = async function* () {
          advances.push(holdAtAdvance);
          yield 1;
        };
        return {
          run: (async () => {
            for await (const _ of stream()) {
              /* drain the synthetic stream */
            }
          })(),
        };
      });
      await entered.promise;
    } else {
      writer = await study.beginWriter(OWNER, thread, (capture) => capture(intent));
    }
    const on = study.toggle(OWNER, off.controlRevision, true);
    await new Promise(setImmediate);
    const enabledBeforeFinish = (await store.read(OWNER)).enabled;
    release.resolve();
    if (startup) await (await startup).run;
    if (writer) await writer.finish(201);
    await on;
    assert.equal(enabledBeforeFinish, false, 'restoring an old hold cannot overtake an admitted short operation');
    if (kind === 'provider') assert.deepEqual(advances, [false]);
    assert.equal(await study.silences(OWNER, thread), true);
  });
