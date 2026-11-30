import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MEMBER_TIMEOUT_REASON } from '../dist/domains/cats/services/agents/invocation/member-output-timeout.js';
import { TurnExecutionStartupReconciler } from '../dist/domains/cats/services/agents/invocation/TurnExecutionStartupReconciler.js';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { DraftStore } from '../dist/domains/cats/services/stores/ports/DraftStore.js';
import { createWindowsProviderHostScope } from '../dist/utils/windows-provider-host.js';
import { harness, waitFor } from './helpers/issue1371-queue-harness.js';
import { canonicalTestMessageInput, canonicalTestQueueInput } from './helpers/message-from-fixtures.js';

let createScope;
globalThis.windowsProviderTerminalFixture = (options) => createScope(options);
const windowsHostUrl = new URL('../dist/utils/windows-provider-host.js', import.meta.url);
const hostFixtureSource = [
  'export { bindWindowsProviderHostScope, pendingWindowsProviderStops, waitForWindowsProviderFinalization } from ' +
    JSON.stringify(windowsHostUrl.href) +
    ';',
  'export const createWindowsProviderHostScope = (options) => globalThis.windowsProviderTerminalFixture(options);',
].join('\n');
const hostFixtureUrl = 'data:text/javascript,' + encodeURIComponent(hostFixtureSource);
// Exercise the Windows branch on any CI host while replacing only the native Job scope.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (context.parentURL?.endsWith('/invocation/invoke-single-cat.js') && resolved.url === windowsHostUrl.href) {
      return { url: hostFixtureUrl, shortCircuit: true };
    }
    return resolved;
  },
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url.endsWith('/invocation/invoke-single-cat.js')) {
      const source = loaded.source?.toString();
      const guard = /process\.platform === 'win32' &&(\s+)service\.windowsProviderHosts/;
      assert.match(source, guard);
      return { ...loaded, source: source.replace(guard, 'true &&$1service.windowsProviderHosts') };
    }
    return loaded;
  },
});
const { invokeSingleCat } = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
hooks.deregister();

function startTurn(invocationId, reason) {
  const store = new InMemoryTurnExecutionStore();
  const stop = new AbortController();
  const close = Promise.withResolvers();
  const closing = Promise.withResolvers();
  let cleared = 0;
  createScope = ({ execution }) => ({
    execution,
    async close() {
      closing.resolve();
      return close.promise;
    },
    clearEvidence() {
      cleared++;
    },
  });
  const messages = [];
  const invocation = (async () => {
    for await (const message of invokeSingleCat(
      {
        registry: {
          create: async () => ({ invocationId, callbackToken: 'fixture-token' }),
          verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
        },
        sessionManager: {
          get: async () => undefined,
          getOrCreate: async () => ({}),
          store: async () => {},
          delete: async () => {},
          resolveWorkingDirectory: tmpdir,
        },
        threadStore: null,
        apiUrl: 'http://127.0.0.1:0',
        turnExecutionStore: store,
      },
      {
        catId: 'codex',
        prompt: 'fixture',
        userId: 'fixture-user',
        threadId: 'windows-provider-terminal-' + invocationId,
        isLastCat: true,
        signal: stop.signal,
        service: {
          windowsProviderHosts: true,
          async *invoke() {
            yield { type: 'text', catId: 'codex', content: 'original body', timestamp: Date.now() };
            if (reason) {
              stop.abort(reason);
              return;
            }
            yield { type: 'done', catId: 'codex', timestamp: Date.now() };
          },
        },
      },
    ))
      messages.push(message);
  })();
  return { store, stop, close, closing, invocation, messages, cleared: () => cleared };
}

for (const [name, reason, status, terminalReason] of [
  ['Stop', 'user_cancel', 'canceled', 'user_cancel'],
  ['member timeout', MEMBER_TIMEOUT_REASON, 'failed', MEMBER_TIMEOUT_REASON],
]) {
  test(`Windows ${name} stays terminal across startup while Job proof is pending`, { timeout: 15_000 }, async () => {
    const turn = startTurn(name, reason);
    try {
      await turn.closing.promise;
      const before = turn.store.get(name);
      assert.equal(before?.status, status);
      assert.equal(before.terminalReason, terminalReason);
      assert.equal(before.providerTeardownAt, undefined);
      const restart = await new TurnExecutionStartupReconciler({ store: turn.store }).reconcile({
        processStartedAt: Date.now(),
      });
      assert.deepEqual(restart.invocationIds, []);
      assert.deepEqual(turn.store.listOwedContinuations(), []);
    } finally {
      turn.close.resolve(true);
      await turn.invocation;
    }
    assert.equal(turn.store.get(name).status, status);
    assert.equal(turn.store.get(name).terminalReason, terminalReason);
    assert.ok(turn.store.get(name).providerTeardownAt);
    assert.equal(turn.cleared(), 1);
  });
}

test(
  'reset releases the finalization waiter while an exact Job close remains unconfirmed',
  { timeout: 15_000 },
  async () => {
    const turn = startTurn('reset');
    try {
      await turn.closing.promise;
      turn.stop.abort('force_reset');
      const settled = await Promise.race([turn.invocation.then(() => true), delay(100, false)]);
      assert.equal(settled, true);
      assert.ok(turn.messages.some((message) => message.providerTeardown === 'unconfirmed'));
      assert.equal(turn.store.get('reset').status, 'canceled');
      assert.equal(turn.store.get('reset').providerTeardownAt, undefined);
    } finally {
      turn.close.resolve(true);
      await turn.invocation;
    }
    await delay(0);
    assert.equal(turn.store.get('reset').providerTeardownAt, undefined);
    assert.equal(turn.cleared(), 0);
  },
);

test('successful Windows turns commit only after their own Job proof', { timeout: 15_000 }, async () => {
  const turn = startTurn('success');
  try {
    await turn.closing.promise;
    assert.equal(turn.store.get('success').status, 'running');
    assert.equal(turn.cleared(), 0);
  } finally {
    turn.close.resolve(true);
    await turn.invocation;
  }
  assert.equal(turn.store.get('success').status, 'succeeded');
  assert.ok(turn.store.get('success').providerTeardownAt);
  assert.equal(turn.cleared(), 1);
});

for (const kind of [
  'native',
  'native-between',
  'replacement',
  'store-retry',
  'replacement-store-retry',
  'foreground-store-retry',
  'foreground-replacement-store-retry',
]) {
  const native = kind.startsWith('native');
  const betweenChecks = kind === 'native-between';
  const foregroundProof = kind.startsWith('foreground');
  const replacesOwner = kind.includes('replacement');
  const failsFirstWrite = kind.endsWith('store-retry');
  test(
    `late Windows Job proof settles the original Queue turn (${kind})`,
    { timeout: 85_000, skip: native && process.platform !== 'win32' },
    async (t) => {
      const h = await harness();
      const turns = new InMemoryTurnExecutionStore();
      const drafts = new DraftStore();
      const releaseProof = Promise.withResolvers();
      const proofObserved = Promise.withResolvers();
      const firstWriteFailure = Promise.withResolvers();
      const allowRetry = Promise.withResolvers();
      const status = Promise.withResolvers();
      const entered = Promise.withResolvers();
      let calls = 0;
      let responseId;
      let nextResponseId;
      let providerPid;
      let verificationStartedAt;
      let proofMayReturn = false;
      let negativeChecks = 0;
      let positiveChecks = 0;
      let teardownWrites = 0;
      let scope;
      const childId = 'late-job-child';
      const threadId = 'thread-1';
      const userId = 'user-1';
      const catId = 'opus';
      const ownership = { threadId, userId, catId, invocationId: childId };
      if (failsFirstWrite) {
        const recordTeardown = turns.recordProviderTeardown.bind(turns);
        turns.recordProviderTeardown = (id, at) => {
          if (id === childId && ++teardownWrites === 1) {
            firstWriteFailure.resolve();
            throw new Error('temporary teardown store failure');
          }
          if (foregroundProof && id === childId && teardownWrites === 2) {
            return allowRetry.promise.then(() => recordTeardown(id, at));
          }
          return recordTeardown(id, at);
        };
      }
      h.processor.deps.turnExecutionStore = turns;
      h.processor.deps.draftStore = drafts;
      const cacheDir = native ? mkdtempSync(join(tmpdir(), 'late-windows-job-')) : undefined;
      const previousCache = process.env.PSModuleAnalysisCachePath;
      if (cacheDir) process.env.PSModuleAnalysisCachePath = join(cacheDir, 'ModuleAnalysisCache');
      const fallback = async function* (u, _c, th, msg, _targets, _intent, opt) {
        const replacementId = 'next-job-child';
        const next = await opt.onLifecycleInvocationStarted({
          userId: u,
          threadId: th,
          catId,
          invocationId: replacementId,
          parentInvocationId: opt.parentInvocationId,
          startedAt: Date.now(),
        });
        await opt.onPromptMessagesExposed({
          userId: u,
          threadId: th,
          catId,
          invocationId: replacementId,
          messageIds: [msg],
          seenAt: Date.now(),
        });
        nextResponseId = next.responseMessageId;
        await h.store.commitLifecycleResponseTerminal(nextResponseId, {
          invocationId: replacementId,
          status: 'completed',
          completedAt: Date.now(),
          content: 'only queued successor',
          mentions: [],
        });
        yield { type: 'done', catId, invocationId: replacementId, timestamp: Date.now() };
      };
      createScope = async (options) => {
        if (native) scope = await createWindowsProviderHostScope(options);
        return {
          execution: options.execution,
          async close() {
            verificationStartedAt ??= performance.now();
            if (betweenChecks && !proofMayReturn) {
              negativeChecks++;
              return false;
            }
            await releaseProof.promise;
            const confirmed = scope ? await scope.close() : true;
            if (confirmed) {
              positiveChecks++;
              proofObserved.resolve(true);
            }
            return confirmed;
          },
          clearEvidence() {
            scope?.clearEvidence();
          },
        };
      };
      t.after(async () => {
        releaseProof.resolve();
        allowRetry.resolve();
        if (scope && (await scope.close())) scope.clearEvidence();
        if (cacheDir) {
          if (previousCache === undefined) delete process.env.PSModuleAnalysisCachePath;
          else process.env.PSModuleAnalysisCachePath = previousCache;
          rmSync(cacheDir, { recursive: true, force: true });
        }
        await h.app.close();
      });
      h.routeExecution.mock.mockImplementation(async function* (u, c, th, msg, targets, intent, opt) {
        if (++calls > 1) return yield* fallback(u, c, th, msg, targets, intent, opt);
        const secondCat = 'codex';
        turns.createRunning({
          invocationId: 'completed-sibling',
          parentInvocationId: opt.parentInvocationId,
          threadId,
          userId,
          catId: secondCat,
          executionKind: 'ordinary',
          startedAt: Date.now(),
          outputFence: 'open',
        });
        const second = await opt.onLifecycleInvocationStarted({
          userId,
          threadId,
          catId: secondCat,
          invocationId: 'completed-sibling',
          parentInvocationId: opt.parentInvocationId,
          startedAt: Date.now(),
        });
        await opt.onPromptMessagesExposed({
          userId,
          threadId,
          catId: secondCat,
          invocationId: 'completed-sibling',
          messageIds: [msg],
          seenAt: Date.now(),
        });
        await h.store.commitLifecycleResponseTerminal(second.responseMessageId, {
          invocationId: 'completed-sibling',
          status: 'completed',
          completedAt: Date.now(),
          content: 'ordinary sibling',
          mentions: [],
        });
        turns.transitionTerminal('completed-sibling', { status: 'succeeded', endedAt: Date.now() });
        yield { type: 'done', catId: secondCat, invocationId: 'completed-sibling', timestamp: Date.now() };
        const stop = new AbortController();
        for await (const event of invokeSingleCat(
          {
            registry: {
              create: async () => ({ invocationId: childId, callbackToken: 'fixture-token' }),
              verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
            },
            sessionManager: {
              get: async () => undefined,
              getOrCreate: async () => ({}),
              store: async () => {},
              delete: async () => {},
              resolveWorkingDirectory: tmpdir,
            },
            threadStore: null,
            apiUrl: 'http://127.0.0.1:0',
            turnExecutionStore: turns,
          },
          {
            ...ownership,
            parentInvocationId: opt.parentInvocationId,
            prompt: 'fixture',
            isLastCat: true,
            signal: stop.signal,
            onLifecycleInvocationStarted: async (input) => {
              const admitted = await opt.onLifecycleInvocationStarted(input);
              responseId = admitted.responseMessageId;
              return admitted;
            },
            service: {
              windowsProviderHosts: true,
              async *invoke() {
                if (scope) {
                  const host = await scope.take();
                  const writer = host.launch({
                    command: process.execPath,
                    args: ['-e', 'console.log(process.pid); setInterval(() => {}, 1000);'],
                  });
                  const [chunk] = await once(writer.stdout, 'data');
                  providerPid = Number(String(chunk).trim());
                  assert.equal(process.kill(providerPid, 0), true);
                }
                entered.resolve();
                await opt.onPromptMessagesExposed({ ...ownership, messageIds: [msg], seenAt: Date.now() });
                drafts.upsert({
                  ...ownership,
                  content: 'the original reply from the exact child',
                  updatedAt: Date.now(),
                });
                yield {
                  type: 'text',
                  catId,
                  content: 'the original reply from the exact child',
                  timestamp: Date.now(),
                };
                yield { type: 'done', catId, timestamp: Date.now() };
              },
            },
          },
        )) {
          if (event.providerTeardown === 'unconfirmed') status.resolve();
          if (event.type !== 'done') yield event;
        }
      });
      h.releaseCreate();
      await h.processor.requestDrain(threadId);
      assert.equal(
        await Promise.race([entered.promise.then(() => true), delay(12_000, false, { ref: false })]),
        true,
        JSON.stringify(
          h.processor.deps.log.error.mock.calls.map(({ arguments: args }) => args),
          (_key, value) => (value instanceof Error ? String(value) : value),
        ),
      );
      const queued = canonicalTestQueueInput({
        threadId,
        userId,
        kind: 'conversation_input',
        sourceId: 'queued-after-job',
        content: 'run next once',
        targetCats: [catId],
        intent: 'execute',
      });
      await h.queue.send(
        h.store,
        canonicalTestMessageInput({
          threadId,
          userId,
          from: queued.from,
          catId: null,
          mentions: queued.targetCats,
          content: queued.content,
          timestamp: Date.now(),
          deliveryStatus: 'queued',
        }),
        queued,
      );
      if (foregroundProof) releaseProof.resolve();
      await status.promise;
      const elapsed = performance.now() - verificationStartedAt;
      assert.ok(foregroundProof ? elapsed < 29_900 : elapsed >= 29_900);
      await waitFor(() => h.processor.listAbandonedProviderTeardowns(threadId, userId).includes('inv-1'));
      assert.equal(h.store.getById(responseId).lifecycle.status, 'processing');
      assert.equal(turns.get(childId).providerTeardownAt, undefined);
      assert.equal(calls, 1);
      let replacement;
      const replaceOwner = () => {
        h.tracker.completeAll(threadId, [catId]);
        replacement = h.tracker.start(threadId, catId, userId, [catId], 'inv-1');
        assert.ok(
          h.tracker.bindLifecycleActiveRun(
            {
              threadId,
              targetId: catId,
              invocationId: 'replacement-child',
              responseMessageId: 'replacement-r',
              inputEntryIds: [],
              inputMessageIds: [],
              privateInputEntryIds: [],
              startedAt: Date.now(),
            },
            'inv-1',
          ),
        );
      };
      if (replacesOwner && !failsFirstWrite) replaceOwner();
      else {
        assert.equal(turns.get(childId).status, 'running');
        if (native) assert.equal(process.kill(providerPid, 0), true);
      }
      if (betweenChecks) assert.ok(negativeChecks > 1, 'foreground checks already returned negative');
      proofMayReturn = true;
      releaseProof.resolve();
      assert.equal(await Promise.race([proofObserved.promise, delay(20_000, false, { ref: false })]), true);
      if (failsFirstWrite) {
        await firstWriteFailure.promise;
        assert.equal(turns.get(childId).providerTeardownAt, undefined);
        assert.equal(h.store.getById(responseId).lifecycle.status, 'processing');
        assert.equal(calls, 1);
        if (replacesOwner) replaceOwner();
        allowRetry.resolve();
      }
      await waitFor(() => turns.get(childId).providerTeardownAt !== undefined);
      if (failsFirstWrite) {
        assert.equal(teardownWrites, 2);
        assert.equal(positiveChecks, 1);
      }
      await waitFor(() => h.store.getById(responseId).lifecycle.status !== 'processing');
      assert.equal(h.store.getById(responseId).content, 'the original reply from the exact child');
      if (replacement) {
        assert.equal(h.store.getById(responseId).lifecycle.status, 'completed');
        assert.equal(h.tracker.getController(threadId, catId), replacement);
        assert.equal(replacement.signal.aborted, false);
        assert.equal((await h.records.get('inv-1')).status, 'running');
        assert.equal(calls, 1);
      } else {
        assert.equal(h.store.getById(responseId).lifecycle.status, 'completed');
        assert.equal(turns.get(childId).status, 'succeeded');
        await waitFor(() => nextResponseId && h.store.getById(nextResponseId)?.lifecycle.status === 'completed');
        assert.equal(calls, 2);
        assert.equal((await h.records.get('inv-1')).status, 'succeeded');
        assert.equal(h.processor.hasProcessingSlotReservation(threadId, catId, 'inv-1'), false);
      }
    },
  );
}
