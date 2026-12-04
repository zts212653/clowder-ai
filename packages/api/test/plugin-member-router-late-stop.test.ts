import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { pendingProviderStops } from '../src/domains/cats/services/agents/invocation/pending-provider-stops.js';
import type { WindowsProviderHostScope } from '../src/utils/windows-provider-host.js';
import { fixture } from './helpers/plugin-member-router-fixture.js';

let createWindowsScope: typeof import('../src/utils/windows-provider-host.js').createWindowsProviderHostScope;
Object.assign(globalThis, {
  controlledMemberWindowsScope: (options: Parameters<typeof createWindowsScope>[0]) => createWindowsScope(options),
});
const windowsHostUrl = new URL('../src/utils/windows-provider-host.ts', import.meta.url).href;
const fixtureUrl = `data:text/javascript,${encodeURIComponent(
  `export * from ${JSON.stringify(windowsHostUrl)}; export const createWindowsProviderHostScope = globalThis.controlledMemberWindowsScope;`,
)}`;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.endsWith('/invocation/invoke-single-cat.ts') &&
      specifier.endsWith('/windows-provider-host.js')
    ) {
      return { url: fixtureUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!url.endsWith('/invocation/invoke-single-cat.ts')) return loaded;
    const source = loaded.source!.toString();
    const guard = /process\.platform\s*===\s*['"]win32['"]\s*&&\s*service\.windowsProviderHosts/;
    assert.match(source, guard);
    return { ...loaded, source: source.replace(guard, 'service.windowsProviderHosts') };
  },
});
await import('../src/domains/plugin/member-sessions/router.js');
hooks.deregister();

test('a controlled member forwards its original Windows Job proof and completes its own receipt', async (t) => {
  let checks = 0;
  createWindowsScope = async ({ execution }) =>
    ({ execution, close: async () => ++checks > 1, clearEvidence: () => {} }) as WindowsProviderHostScope;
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
  assert.equal(turn?.status, 'succeeded');
  assert.equal(checks, 2);
  const running = (await f.store.get(f.row.sessionId))!.value.executions['event-1']!;
  assert.equal(running.phase, 'running');
  await f.messages.commitLifecycleResponseTerminal(running.responseMessageId!, {
    invocationId: stop.invocationId,
    status: 'completed',
    completedAt: turn.endedAt!,
    content: 'the original response',
    mentions: [],
  });
  const readReceipt = () => f.store.journal.execution(f.row, 'event-1');
  await stop.settleMemberReceipt?.('unrelated-response');
  assert.notEqual((await readReceipt())?.phase, 'succeeded');
  await stop.settleMemberReceipt?.(running.responseMessageId!);
  const receipt = await readReceipt();
  assert.equal(receipt?.phase, 'succeeded');
  assert.equal(receipt.invocationId, stop.invocationId);
  await stop.settleMemberReceipt?.(running.responseMessageId!);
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
