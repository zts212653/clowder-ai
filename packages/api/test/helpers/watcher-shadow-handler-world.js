import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { MemoryConciergeConfigStore } from '../../dist/domains/concierge/ConciergeConfigStore.js';
import {
  InMemoryWatcherPanelLedger,
  watcherPanelRoundId,
} from '../../dist/domains/concierge/watcher/panel/watcher-panel-ledger.js';
import { watcherPanelToolPolicy } from '../../dist/domains/concierge/watcher/panel/watcher-panel-policy.js';
import { WatcherPanelRunner } from '../../dist/domains/concierge/watcher/panel/watcher-panel-runner.js';
import { MemoryWatcherShadowStore } from '../../dist/domains/concierge/watcher/shadow/watcher-shadow-store.js';
import { WatcherShadowStudy } from '../../dist/domains/concierge/watcher/shadow/watcher-shadow-study.js';
import { MatterMemoryService } from '../../dist/domains/memory/matters/MatterMemoryService.js';
import { SqliteEvidenceStore } from '../../dist/domains/memory/SqliteEvidenceStore.js';
import { createSuggestionIntegration } from '../../dist/domains/suggestions/composition.js';
import { registerCallbackAuthHook } from '../../dist/routes/callback-auth-prehandler.js';
import { registerCallbackRememberRoutes } from '../../dist/routes/callback-remember-routes.js';
import { registerCallbackMatterMemoryRoutes } from '../../dist/routes/memory-matter-routes.js';
import { registerSuggestionRoutes } from '../../dist/routes/suggestion-routes.js';
import { watcherCallbackRoutes } from '../../dist/routes/watcher-callbacks.js';
import { registerWatcherShadowBoundary } from '../../dist/routes/watcher-shadow-boundary.js';
import { watcherWorld } from './watcher-world.js';

export const USER = 'watcher-owner';
export async function scenario(t, group, paused, exercise, afterRound, duringRound) {
  const w = await watcherWorld(),
    shadow = new WatcherShadowStudy(new MemoryWatcherShadowStore());
  if (paused) await w.threads.updateWatcherControl(w.thread.id, 0, { pausedUntil: Date.now() + 3600000 });
  let seed = 0;
  while (
    (createHash('sha256').update(`${seed}\nshort\n${w.thread.id}`).digest().readUInt32BE(0) / 0x100000000 < 0.2
      ? 'shadow'
      : 'normal') !== group
  )
    seed++;
  await shadow.start(USER, [{ threadId: w.thread.id, stratum: 'short', preWorkRounds: 0 }], {
    seed: String(seed),
    exemptions: [],
    commandThreadIds: [],
  });
  const app = Fastify(),
    configs = new MemoryConciergeConfigStore(),
    ledger = new InMemoryWatcherPanelLedger();
  await configs.updateWatcherConfig(USER, 0, {
    enabled: true,
    scope: 'all',
    panel: { enabled: true, members: [{ catId: 'gpt52' }], maxConcurrentRuns: 6 },
  });
  let beforeWrite = async () => {};
  const db = new SqliteEvidenceStore(':memory:');
  await db.initialize();
  const matters = new MatterMemoryService({
    db: db.getDb(),
    messageStore: w.messages,
    threadStore: w.threads,
    runWrite: async (fn) => {
      await beforeWrite();
      return db.runExclusive(fn);
    },
  });
  const memberReturned = Promise.withResolvers();
  let runner, assertion;
  registerWatcherShadowBoundary(app, {
    capture: (...args) => runner.captureExternalIntent(...args),
    stop: (id) => runner.stopSealedInvocation(id),
  });
  const suggestions = createSuggestionIntegration({
    messageStore: w.messages,
    invocationTracker: { getLifecycleResponseMessageId: () => undefined },
  });
  suggestions.registry.register({
    kind: 'test',
    kindLabel: 'test',
    prepare: async (_c, p) => ({ ok: true, value: p }),
    apply: async () => ({ ok: true, value: {} }),
    undo: async () => ({ ok: true, value: undefined }),
  });
  await app.register(watcherCallbackRoutes, {
    registry: w.registry,
    executions: w.executions,
    sessions: w.sessions,
    messages: w.messages,
    queue: {},
    maySpeak: async () => true,
    panelNudge: (input) => runner.acceptNudge(input),
    publish() {},
  });
  await app.register(async (scope) =>
    registerSuggestionRoutes(scope, {
      service: suggestions.service,
      desk: suggestions.desk,
      callbackRegistry: w.registry,
      resolveByline: () => 'watcher',
      authorizeActor: (a) => runner.maySpeak(a.invocationId),
    }),
  );
  await app.register(async (scope) => {
    registerCallbackAuthHook(scope, w.registry);
    registerCallbackRememberRoutes(scope, {
      registry: w.registry,
      messageStore: w.messages,
      turnExecutionStore: w.executions,
      socketManager: { broadcastToRoom() {}, emitToUser() {} },
    });
    registerCallbackMatterMemoryRoutes(scope, matters);
  });
  t.after(async () => {
    await runner.stop();
    await app.close();
    await db.close();
  });
  runner = new WatcherPanelRunner({
    ...w,
    userId: USER,
    configs,
    shadow,
    ledger,
    labels: { list: async () => [] },
    queue: { enqueueExistingMessageDurable: async () => {} },
    publish() {},
    report: (e) => {
      throw e;
    },
    loadGuidance: () => ({ text: 'same', digest: 'same' }),
    runMember: async (_deps, input) => {
      const token = await w.registry.create(
        USER,
        'gpt52',
        w.thread.id,
        'parent',
        undefined,
        watcherPanelToolPolicy(),
        input.cutoff.id,
      );
      input.onAdmitted(token.invocationId);
      const request = (url, payload) =>
        app.inject({
          method: 'POST',
          url: '/api/callbacks/' + url,
          headers: { 'x-invocation-id': token.invocationId, 'x-callback-token': token.callbackToken },
          payload,
        });
      try {
        await exercise({
          app,
          ledger,
          request,
          roundId: input.round.roundId,
          cutoff: input.cutoff,
          shadow,
          threadId: w.thread.id,
          matters,
          suggestions,
          delayWrite: (wait) => {
            beforeWrite = wait;
          },
        });
      } catch (error) {
        assertion = error;
        throw error;
      }
      memberReturned.resolve();
      return { status: 'quiet', executionStatus: 'succeeded', invocationId: token.invocationId };
    },
  });
  const [source] = await w.work('original');
  runner.offer(source, 0);
  if (duringRound) {
    await memberReturned.promise;
    await duringRound({ runner, shadow, threadId: w.thread.id, matters, ledger });
  }
  await runner.idle();
  if (assertion) throw assertion;
  await afterRound?.({ shadow, threadId: w.thread.id, matters, runner, ledger, work: w.work });
  return { shadow, round: await ledger.get(watcherPanelRoundId(source.invocationId)), threadId: w.thread.id };
}
