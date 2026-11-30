import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MEMBER_TIMEOUT_REASON } from '../dist/domains/cats/services/agents/invocation/member-output-timeout.js';
import { TurnExecutionStartupReconciler } from '../dist/domains/cats/services/agents/invocation/TurnExecutionStartupReconciler.js';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';

let createScope;
globalThis.windowsProviderTerminalFixture = (options) => createScope(options);
const windowsHostUrl = new URL('../dist/utils/windows-provider-host.js', import.meta.url);
const hostFixtureSource = [
  'export { bindWindowsProviderHostScope, waitForWindowsProviderFinalization } from ' +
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
