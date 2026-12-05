import assert from 'node:assert/strict';
import test from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { registerQueueRoutingRecovery } from '../dist/routes/queue-routing-recovery.js';

test('the original delivery details expose the required adapter and distinguish exact AGY and scoped account failures', async (t) => {
  const target = 'delivery-kimi-probe';
  catRegistry.register(target, { id: target, clientId: 'kimi', carrier: 'cli', configurationSource: 'native_tool' });
  t.after(() => catRegistry.reset());
  const source = {
    id: 's',
    userId: 'owner',
    threadId: 't',
    lifecycle: { dispatchRefs: [{ targetId: target, statusMessageId: 'r' }] },
  };
  const failure = {
    id: 'r',
    threadId: 't',
    type: 'system',
    lifecycle: {
      kind: 'delivery_failure',
      inputMessageId: 's',
      requestedTargets: [target],
      reason: 'execution_binding_conflict',
    },
  };
  const app = Fastify();
  t.after(() => app.close());
  registerQueueRoutingRecovery(
    app,
    {
      messageStore: { getById: async (id) => (id === 's' ? source : failure) },
      invocationQueue: { getDurableEntry: async () => null },
    },
    async () => ({ userId: 'owner' }),
  );
  const read = async () => (await app.inject('/api/threads/t/messages/s/routing-targets/' + target)).json();
  assert.deepEqual((await read()).remediation, { kind: 'check_session_plugin', pluginId: 'official.agent-kimi' });
  failure.lifecycle.inputMessageId = 'other';
  assert.equal((await read()).remediation, undefined);
  failure.lifecycle = {
    kind: 'response',
    status: 'failed',
    reason: 'PROVIDER_EXECUTION_FAILED',
    targetId: target,
    inputMessageIds: ['s'],
  };
  failure.content = 'init_failure: Another native turn still owns this conversation or preparation';
  assert.deepEqual((await read()).remediation, { kind: 'agy_profile_busy' });
  failure.content = 'kimi_scoped_account_required';
  assert.deepEqual((await read()).remediation, { kind: 'scoped_account_required' });
  failure.content = 'unrelated error with private data';
  assert.equal((await read()).remediation, undefined);
});
