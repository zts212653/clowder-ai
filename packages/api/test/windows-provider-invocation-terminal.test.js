import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MEMBER_TIMEOUT_REASON } from '../dist/domains/cats/services/agents/invocation/member-output-timeout.js';
import { TurnExecutionStartupReconciler } from '../dist/domains/cats/services/agents/invocation/TurnExecutionStartupReconciler.js';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { registerWorktrees } from '../dist/domains/workspace/workspace-security.js';
import { windowsProviderHostScopeFor } from '../dist/utils/windows-provider-host.js';
import { invokeSingleCat, setWindowsJobScope } from './helpers/windows-provider-invocation-fixture.js';

function startTurn(
  invocationId,
  reason,
  tmuxGateway,
  workspace,
  usesOwnProcessTransport = false,
  contractFailure = false,
) {
  const threadStore = workspace ? new ThreadStore() : null;
  const thread = threadStore?.create('fixture-user', 'Owned provider scope fixture');
  if (thread) threadStore.updateProjectPath(thread.id, workspace);
  const store = new InMemoryTurnExecutionStore();
  const stop = new AbortController();
  const close = Promise.withResolvers();
  const closing = Promise.withResolvers();
  let cleared = 0;
  setWindowsJobScope(({ execution }) => ({
    execution,
    async close() {
      closing.resolve();
      return close.promise;
    },
    clearEvidence() {
      cleared++;
    },
  }));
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
        threadStore,
        apiUrl: 'http://127.0.0.1:0',
        turnExecutionStore: store,
        tmuxGateway,
      },
      {
        catId: 'codex',
        prompt: 'fixture',
        userId: 'fixture-user',
        threadId: thread?.id ?? 'windows-provider-terminal-' + invocationId,
        isLastCat: true,
        signal: stop.signal,
        service: {
          ...(usesOwnProcessTransport ? { usesOwnProcessTransport: true } : { windowsProviderHosts: true }),
          async *invoke(_prompt, options) {
            if (tmuxGateway) {
              assert.equal(options.workingDirectory, workspace);
              assert.equal(options.spawnCliOverride, undefined);
              assert.equal(options.agentCarrierSessionFactory, undefined);
              assert.equal(
                windowsProviderHostScopeFor(invocationId)?.execution.invocationId,
                usesOwnProcessTransport ? undefined : invocationId,
              );
            }
            yield { type: 'text', catId: 'codex', content: 'original body', timestamp: Date.now() };
            if (reason) {
              stop.abort(reason);
              return;
            }
            if (contractFailure) {
              yield {
                type: 'error',
                catId: 'codex',
                error: 'ACP stream failed',
                errorCode: 'session_contract_failed',
                timestamp: Date.now(),
              };
              yield {
                type: 'done',
                catId: 'codex',
                errorCode: 'session_contract_failed',
                providerTeardown: 'unconfirmed',
                timestamp: Date.now(),
              };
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

test('a failed session contract settles only after its own Windows Job stops', async () => {
  const id = 'session-contract-failure';
  const turn = startTurn(id, undefined, undefined, undefined, false, true);
  try {
    const askedToVerify = await Promise.race([
      turn.closing.promise.then(() => true),
      turn.invocation.then(() => false),
    ]);
    assert.equal(askedToVerify, true, 'a closed provider iterator should trigger verification of its exact Job');
    assert.equal(turn.store.get(id).status, 'failed');
    assert.equal(turn.store.get(id).providerTeardownAt, undefined);
    assert.equal(turn.cleared(), 0);
  } finally {
    turn.close.resolve(true);
    await turn.invocation;
  }
  assert.equal(turn.store.get(id).status, 'failed');
  assert.ok(turn.store.get(id).providerTeardownAt);
  assert.equal(turn.messages.find((message) => message.type === 'done')?.errorCode, 'session_contract_failed');
  assert.equal(
    turn.messages.some((message) => message.providerTeardown === 'unconfirmed'),
    false,
  );
  assert.equal(turn.cleared(), 1);
});

test('a recorded Stop winning a verified Windows Job reports that the reply is settling', async () => {
  const turn = startTurn('recorded-stop');
  try {
    await turn.closing.promise;
    assert.equal(turn.store.recordUserStopRequested('recorded-stop', Date.now()), true);
  } finally {
    turn.close.resolve(true);
    await turn.invocation;
  }
  assert.equal(turn.store.get('recorded-stop').status, 'canceled');
  assert.equal(
    turn.messages.find((event) => event.providerTeardown === 'unconfirmed')?.content,
    '正在收尾，等待结算本轮回复',
  );
});

test('a provider that declares process ownership keeps its exact scope even with tmux configured', async (t) => {
  const workspace = tmpdir();
  const old = process.env.CAT_CAFE_WORKSPACE_ROOT;
  process.env.CAT_CAFE_WORKSPACE_ROOT = workspace;
  t.after(() => {
    if (old === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    else process.env.CAT_CAFE_WORKSPACE_ROOT = old;
  });
  registerWorktrees([{ id: 'scoped-tmux-fixture', root: workspace, branch: 'fixture', head: 'fixture' }]);
  const turn = startTurn('owned-with-tmux', undefined, {}, workspace);
  try {
    const usedManagedScope = await Promise.race([
      turn.closing.promise.then(() => true),
      turn.invocation.then(() => false),
    ]);
    assert.equal(usedManagedScope, true);
  } finally {
    turn.close.resolve(true);
    await turn.invocation;
  }
  assert.equal(turn.store.get('owned-with-tmux').status, 'succeeded');
  assert.ok(turn.store.get('owned-with-tmux').providerTeardownAt);

  const native = startTurn('native-owns-transport', undefined, {}, workspace, true);
  await native.invocation;
  assert.equal(native.store.get('native-owns-transport').status, 'succeeded');
});
