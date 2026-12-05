import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCatId } from '@cat-cafe/shared';
import { InMemoryTurnExecutionStore } from '../../src/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import type { AgentService, AgentServiceOptions } from '../../src/domains/cats/services/types.js';
import { lunaReadOnlyToolPolicy } from '../../src/domains/memory/curation/LunaNativeRun.js';
import { invokeLunaPlugin, type LunaPluginExecution } from '../../src/domains/memory/curation/LunaPluginExecution.js';
import { LunaThreadLibrarian } from '../../src/domains/memory/curation/LunaThreadLibrarian.js';
import { windowsProviderHostScopeFor } from '../../src/utils/windows-provider-host.js';

test('a delayed exit proof settles only the same pending Luna execution', async () => {
  await Promise.all(
    ['cancel', 'fail'].map(async (outcome) => {
      const catId = createCatId('fixture-curator');
      const executions = new InMemoryTurnExecutionStore();
      const cancel = new AbortController();
      const settled = Promise.withResolvers<void>();
      let physicalExit = false;
      let invocationId = '';
      const run = invokeLunaPlugin(
        {
          purpose: 'recall',
          ownerUserId: 'owner',
          sourceThreadId: 'source',
          executions,
          createJob: async ({ execution }) => ({
            execution,
            async take() {
              throw new Error('unused');
            },
            async close() {
              return physicalExit;
            },
            clearEvidence() {
              settled.resolve();
            },
          }),
        },
        catId,
        {
          async *invoke(_prompt, opts) {
            invocationId = opts!.invocationId!;
            if (outcome === 'cancel') cancel.abort();
            yield { type: 'done', errorCode: 'fixture_failure', catId, timestamp: Date.now() };
          },
        },
        'synthetic',
        {
          signal: cancel.signal,
          callbackEnv: { CAT_CAFE_USER_ID: 'owner' },
          toolExecutionPolicy: lunaReadOnlyToolPolicy,
        },
        async () => {},
      );
      await assert.rejects(Array.fromAsync(run), /curation_provider_teardown_unconfirmed/);
      assert.equal(executions.get(invocationId)?.status, 'running');
      assert.equal(executions.get(invocationId)?.providerTeardownAt, undefined);
      physicalExit = true;
      const timer = new AbortController();
      try {
        await Promise.race([
          settled.promise,
          delay(9000, undefined, { signal: timer.signal }).then(() => assert.fail('unsettled late proof')),
        ]);
      } finally {
        timer.abort();
      }
      assert.ok(executions.get(invocationId)?.providerTeardownAt);
      assert.deepEqual(executions.listResponsePending(), []);
      assert.equal(executions.get(invocationId)?.status, outcome === 'cancel' ? 'canceled' : 'failed');
    }),
  );
});

test('Luna uses the default Unix process scope and records provider exit before success', async () => {
  const catId = createCatId('fixture-unix-curator');
  const executions = new InMemoryTurnExecutionStore();
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(descriptor);
  let invocationId: string | undefined;
  try {
    if (process.platform === 'win32') Object.defineProperty(process, 'platform', { ...descriptor, value: 'linux' });
    await Array.fromAsync(
      invokeLunaPlugin(
        { purpose: 'recall', ownerUserId: 'owner', sourceThreadId: 'source', executions },
        catId,
        {
          async *invoke(_prompt, options) {
            invocationId = options?.invocationId;
            assert.ok(invocationId);
            assert.equal(windowsProviderHostScopeFor(invocationId)?.execution.catId, catId);
            assert.equal(windowsProviderHostScopeFor('different-invocation'), undefined);
            yield { type: 'done', catId, timestamp: Date.now() };
          },
        },
        'synthetic',
        { callbackEnv: { CAT_CAFE_USER_ID: 'owner' }, toolExecutionPolicy: lunaReadOnlyToolPolicy },
        async () => {},
      ),
    );
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
  assert.ok(invocationId);
  assert.ok(executions.get(invocationId)?.providerTeardownAt);
  assert.equal(executions.get(invocationId)?.status, 'succeeded');
});

test('a failed directory batch cancels its running sibling before the recall deadline', async () => {
  const catId = createCatId('fixture-curator');
  const sibling = Promise.withResolvers<void>();
  let siblingSignal: AbortSignal | undefined;
  const librarian = new LunaThreadLibrarian({
    workingDirectory: process.cwd(),
    repository: {
      directory: async () => ({
        entries: ['synthetic-first', 'synthetic-second'].map((id) => ({
          threadId: id,
          line: 'x'.repeat(200_000),
          revision: 'r',
          coverage: 'overview',
        })),
        coverage: { readable: 2, overview: 2, legacy: 0, missing: 0 },
      }),
      read: async () => assert.fail('a rejected directory never reaches a source lookup'),
    },
    resolveProvider: () => ({
      catId,
      model: 'fixture',
      service: {
        async *invoke(prompt, options) {
          const signal = options!.signal!;
          if (prompt.includes('synthetic-first')) await sibling.promise;
          else {
            siblingSignal = signal;
            sibling.resolve();
            await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
          }
          yield { type: 'text', content: 'invalid directory response', catId, timestamp: Date.now() };
          yield { type: 'done', catId, timestamp: Date.now() };
        },
      },
    }),
  });
  assert.deepEqual(
    await librarian.recall({ ownerUserId: 'owner', consumerCatId: catId, threadId: 'target', opening: 'query' }),
    [],
  );
  assert.equal(siblingSignal?.aborted, true);
});

test('each Luna purpose owns its Job and chain, closes it before terminal, and preserves provider failures', async () => {
  const catId = createCatId('fixture-curator');
  const executions = new InMemoryTurnExecutionStore();
  const closes: string[] = [];
  const chains: string[] = [];
  const invocations: string[] = [];
  const createJob: NonNullable<LunaPluginExecution['createJob']> = async ({ execution }) => ({
    execution,
    async take() {
      throw new Error('the synthetic provider never starts a native program');
    },
    async close() {
      closes.push(execution.invocationId);
      return true;
    },
    clearEvidence() {
      assert.ok(executions.get(execution.invocationId)?.providerTeardownAt);
    },
  });
  const options: AgentServiceOptions = {
    callbackEnv: { CAT_CAFE_USER_ID: 'owner' },
    toolExecutionPolicy: lunaReadOnlyToolPolicy,
  };
  const background: LunaPluginExecution = {
    purpose: 'summarize',
    sourceThreadId: 'source',
    ownerUserId: 'owner',
    executions,
    createJob,
  };
  let failAfterDone = false;
  const service: AgentService = {
    async *invoke(_prompt, opts) {
      const invocationId = opts?.invocationId!;
      invocations.push(invocationId);
      assert.equal(windowsProviderHostScopeFor(invocationId)?.execution.threadId, opts?.auditContext?.threadId);
      assert.ok(executions.get(invocationId)?.providerStartedAt);
      chains.push(opts!.hostSessionId!);
      yield { type: 'done', catId, timestamp: Date.now() };
      if (failAfterDone) throw new Error('release_failed');
    },
  };
  const run = (purpose: LunaPluginExecution['purpose']) =>
    Array.fromAsync(
      invokeLunaPlugin({ ...background, purpose }, catId, service, 'synthetic text', options, async () => {}),
    );
  await run('summarize');
  await run('recall');
  failAfterDone = true;
  await assert.rejects(run('summarize'), /release_failed/);
  assert.equal(chains[0], chains[2]);
  assert.notEqual(chains[0], chains[1]);
  assert.deepEqual(closes, invocations);
  assert.equal(new Set(invocations).size, 3);
  assert.deepEqual(
    invocations.map((id) => executions.get(id)?.status),
    ['succeeded', 'succeeded', 'failed'],
  );
  await assert.rejects(
    Array.fromAsync(
      invokeLunaPlugin(
        background,
        catId,
        service,
        '',
        { ...options, callbackEnv: { CAT_CAFE_USER_ID: 'other' } },
        async () => {},
      ),
    ),
    /curation_owner_or_policy_mismatch/,
  );
  await assert.rejects(
    Array.fromAsync(
      invokeLunaPlugin(background, catId, service, '', options, async () => {
        throw new Error('curation_member_binding_changed');
      }),
    ),
    /curation_member_binding_changed/,
  );
  assert.equal(invocations.length, 3);
  assert.deepEqual(executions.listResponsePending(), []);
});
