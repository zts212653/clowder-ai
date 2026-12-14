import assert from 'node:assert/strict';
import { test } from 'node:test';

test('the current Live Worker only attaches to the exact Host and native session', async () => {
  const { createLiveCompanionWorkerPort } = await import(
    '../../../dist/domains/concierge/live/companion/live-companion-worker-port.js'
  );
  const binding = { hostSessionId: 'host-one', nativeSessionId: 'native-one' };
  const controller = new AbortController();
  const ready = [];
  let finished;
  const call = {
    finished: new Promise((resolve) => {
      finished = resolve;
    }),
    async ready(id) {
      ready.push(id);
    },
    async observe() {},
  };
  const port = createLiveCompanionWorkerPort(call, binding, controller.signal, { runtime: {}, tools: {} });
  const client = {};
  await assert.rejects(port.authorizeStart({ ...binding, hostSessionId: 'other-host' }), /binding unavailable/);
  await assert.rejects(port.attachAndHold(binding, client), /binding unavailable/);
  assert.equal(await port.authorizeStart(binding), true);
  await assert.rejects(
    port.attachAndHold({ ...binding, nativeSessionId: 'other-native' }, client),
    /binding unavailable/,
  );
  const holding = port.attachAndHold(binding, client);
  await assert.rejects(port.attachAndHold(binding, client), /binding unavailable/);
  assert.deepEqual(ready, ['native-one']);
  finished();
  await holding;
  await assert.rejects(port.observe({}), /binding unavailable/);
});
