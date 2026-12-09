import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createModuleHostInvocation } from '../../../dist/domains/plugin/builtin-runtime/carriers/module-host-invocation.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { ModuleExecutionWorker } from '../../../dist/domains/plugin/execution-worker/client.js';
import { loadExecutionDefinition } from '../../../dist/domains/plugin/execution-worker/module-loader.js';

test('session opening gets the verified identity without access to Host storage', async () => {
  const identity = {
    userId: 'bound-owner',
    threadId: 'opening-thread',
    catId: 'member',
    invocationId: 'opening-thread',
  };
  const worker = new ModuleExecutionWorker('process');
  const entry = fileURLToPath(new URL('./fixtures/read-only-opening.mjs', import.meta.url));
  const { lease, definition } = await loadExecutionDefinition(worker, 'opening-fixture', entry, {});
  let writes = 0;
  try {
    const active = await definition.start(
      lease.retain({
        storage: {
          async write() {
            writes++;
          },
        },
      }),
    );
    const { invoke } = createModuleHostInvocation({ runtime: { actions: () => active.actions } });
    const call = (readOnlyOpening) =>
      withPluginCallContext(
        'opening-fixture',
        {
          ...identity,
          readOnlyOpening,
          async assertCurrent() {},
        },
        () => invoke('opening-fixture', 'opening', { userId: 'payload-identity-is-untrusted' }),
      );
    const opening = await call(true);
    assert.deepEqual(opening, {
      owner: 'bound-owner',
      thread: 'opening-thread',
      cat: 'member',
      blocked: 'Session opening cannot call the Host',
    });
    assert.equal(writes, 0);
    await call(undefined);
    assert.equal(writes, 1);
    await active.stop({ reason: 'isolated fixture done' });
  } finally {
    await lease.close();
  }
});
