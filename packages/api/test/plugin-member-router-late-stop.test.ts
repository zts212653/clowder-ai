import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { pendingProviderStops } from '../src/domains/cats/services/agents/invocation/pending-provider-stops.js';
import type { WindowsProviderHostScope } from '../src/utils/windows-provider-host.js';
import { fixture } from './helpers/plugin-member-router-fixture.js';

test('a controlled member forwards the original provider stop proof and completes its own receipt', async (t) => {
  let checks = 0;
  // Keep platform selection intact. Control only the host factory used by this invocation.
  function scope({ execution }: { execution: WindowsProviderHostScope['execution'] }): WindowsProviderHostScope {
    return {
      execution,
      async take() {
        throw new Error('The fixture never starts a native process');
      },
      close: async () => ++checks > 1,
      clearEvidence() {},
    };
  }
  Object.assign(globalThis, { controlledMemberScope: scope });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (!context.parentURL?.endsWith('/invocation/invoke-single-cat.ts')) return resolved;
      const factory = specifier.endsWith('/windows-provider-host.js')
        ? 'createWindowsProviderHostScope'
        : specifier.endsWith('/agent-adapter-platform-process.js')
          ? 'createUnixProviderHostScope'
          : undefined;
      if (!factory) return resolved;
      const source = `export * from ${JSON.stringify(resolved.url)}; export const ${factory} = globalThis.controlledMemberScope;`;
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    },
  });
  try {
    await import('../src/domains/plugin/member-sessions/router.js');
  } finally {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, 'controlledMemberScope');
  }
  const f = await fixture(t, true);
  const events = await f.collect();
  const pending = events.find((event) => event.providerTeardown === 'unconfirmed');
  assert.ok(pending);
  const stop = pendingProviderStops.get(pending);
  assert.ok(stop, 'the Queue must receive the non-wire proof on the forwarded event');
  assert.equal(checks, 1);
  const keepAlive = setTimeout(() => {}, 7_000);
  t.after(() => clearTimeout(keepAlive));
  const confirmedAt = await stop.confirmation();
  assert.ok(confirmedAt);
  const turn = await stop.settle(confirmedAt);
  assert.ok(turn);
  assert.equal(turn.status, 'succeeded');
  assert.equal(checks, 2);
  const running = (await f.store.get(f.row.sessionId))?.value.executions['event-1'];
  assert.ok(running?.responseMessageId);
  assert.ok(turn.endedAt);
  assert.equal(running.phase, 'running');
  await f.messages.commitLifecycleResponseTerminal(running.responseMessageId, {
    invocationId: stop.invocationId,
    status: 'completed',
    completedAt: turn.endedAt,
    content: 'the original response',
    mentions: [],
  });
  const readReceipt = () => f.store.journal.execution(f.row, 'event-1');
  assert.ok(stop.settleMemberReceipt);
  await stop.settleMemberReceipt('unrelated-response');
  assert.notEqual((await readReceipt())?.phase, 'succeeded');
  await stop.settleMemberReceipt(running.responseMessageId);
  const receipt = await readReceipt();
  assert.ok(receipt);
  assert.equal(receipt.phase, 'succeeded');
  assert.equal(receipt.invocationId, stop.invocationId);
  await stop.settleMemberReceipt(running.responseMessageId);
  assert.deepEqual(await readReceipt(), receipt);
  const settled = await f.port.execute({
    sessionId: f.row.sessionId,
    generation: 1,
    executionId: 'event-1',
    semanticCursor: 7,
    content: 'LOCAL_EVENT',
  });
  assert.equal(settled.phase, 'succeeded');
  assert.equal(settled.responseMessageId, running.responseMessageId);
});
