import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { MessageStore } from '../../../src/domains/cats/services/stores/ports/MessageStore.js';
import type { LiveProviderInputOutcome, PreparedProviderRequestV1 } from '../../../src/domains/cats/services/types.js';
import { createLiveCompanionWorkerPort } from '../../../src/domains/concierge/live/companion/live-companion-worker-port.js';
import { LiveCompanionCall } from '../../../src/domains/concierge/live/LiveCompanionCall.js';
import { projectAgentAdapterPorts } from '../../../src/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import { executionFixture } from '../../helpers/module-execution-fixture.js';

const moduleSource = [
  "import { isMainThread } from 'node:worker_threads';",
  'export default { create: () => ({ start: async () => ({',
  '  stop() {}, actions: { async *live({ scope }, { nativeRuntime: { live: port } }) {',
  "    if (isMainThread) throw Error('Expected the isolated execution Worker');",
  "    yield { type: 'native_bound', nativeSessionId: scope.nativeSessionId };",
  "    if (!(await port.authorizeStart(scope))) throw Error('Live startup unavailable');",
  '    const attach = port.attachAndHold(scope, {',
  '      async request(method, params) {',
  "        if (params.threadId !== scope.nativeSessionId) throw Error('Wrong native thread');",
  "        if (method === 'thread/realtime/start') {",
  "          await port.observe({ method: 'thread/realtime/started', params: { threadId: params.threadId, realtimeSessionId: 'rtc' } });",
  "          await port.observe({ method: 'thread/realtime/sdp', params: { threadId: params.threadId, sdp: 'worker-answer' } });",
  '        }',
  "        if (method === 'thread/realtime/stop') {",
  "          await port.observe({ method: 'thread/realtime/closed', params: { threadId: params.threadId } });",
  '        }',
  '        return {};',
  '      },',
  '      async submitText(text, source) {',
  "        const prepared = await port.prepareInput({ kind: 'text', text, sourceRef: source });",
  "        if (prepared.message !== text) throw Error('Live message changed');",
  "        await port.settleInput({ requestId: prepared.requestId, outcome: 'accepted', nativeTurnId: 'worker-turn' });",
  "        return 'worker-turn';",
  '      },',
  '    });',
  '    await attach;',
  "    yield { type: 'done', outcome: 'completed' };",
  '  } }',
  '}) }) };',
].join('\n');

test('keeps the Worker control callback scoped until the Host has stopped the same Live call', async (t) => {
  const f = await executionFixture(t, moduleSource);
  await f.runtime.start('instance', f.record);
  const scope = { hostSessionId: 'host-session', nativeSessionId: 'native-session' };
  let persistedNativeId: string | undefined;
  const messageStore = new MessageStore();
  const call = await LiveCompanionCall.create({
    binding: { callId: 'worker-call', userId: 'owner', threadId: 'thread', catId: createCatId('codex') },
    messageStore,
    mcpDistDir: 'unused',
    allowedDirectories: [],
    verifyNativeBinding: async (nativeId) => persistedNativeId === nativeId,
    publish() {},
  });
  t.after(() => call.stop());
  const workerSignal = new AbortController().signal;
  const prepared: PreparedProviderRequestV1[] = [];
  const outcomes: LiveProviderInputOutcome[] = [];
  const port = createLiveCompanionWorkerPort(call, scope, workerSignal, {
    prepare: async (input) => {
      prepared.push(input);
      return { requestGenerationId: 'typed-r1', generationOrdinal: 2, sessionId: 'durable-host-session' };
    },
    outcome: async (input) => {
      outcomes.push(input);
    },
    runtime: { provider: 'openai', carrier: 'app_server', protocol: 'json_rpc' },
    tools: { finalSurface: 'declared_only', declaredServerNames: ['test-live-tools'] },
  });
  await assert.rejects(
    port.observe({ method: 'thread/realtime/closed', params: { threadId: scope.nativeSessionId } }),
    /binding unavailable/,
  );
  await assert.rejects(port.authorizeStart({ ...scope, nativeSessionId: 'foreign' }), /binding unavailable/);
  await assert.rejects(
    port.attachAndHold(
      { ...scope, nativeSessionId: 'foreign' },
      {
        request: async () => ({}),
        submitText: async () => '',
      },
    ),
    /binding unavailable/,
  );

  const entry = {
    id: 'fixture-live',
    clientId: 'openai',
    carriers: ['app_server'],
    operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release'],
  } as const;
  assert.equal(projectAgentAdapterPorts(entry, 'startTurn', workerSignal, { live: port }), undefined);
  const declared = { ...entry, capabilities: { liveCompanion: true } };
  assert.equal(projectAgentAdapterPorts(declared, 'openSession', workerSignal, { live: port }), undefined);
  const nativeRuntime = projectAgentAdapterPorts(declared, 'startTurn', workerSignal, { live: port });
  const stream = await f.runtime.invoke('instance', 'live', { scope }, { signal: workerSignal, nativeRuntime });
  const iterator = stream[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.deepEqual(first.value, { type: 'native_bound', nativeSessionId: scope.nativeSessionId });
  assert.equal(call.status().state, 'preparing');
  // The normal invocation owns durable session publication before the adapter attaches.
  persistedNativeId = first.value.nativeSessionId;
  const terminal = iterator.next();
  await call.initialized.promise;
  await assert.rejects(port.authorizeStart(scope), /binding unavailable/);
  assert.equal(await call.start('offer'), 'worker-answer');
  assert.deepEqual(call.transcriptScope(), { callId: 'worker-call', realtimeSessionId: 'rtc' });
  const sent = await call.sendText('typed after Worker attach', '620a7494-aacc-46c9-be76-540bc3054cf7');
  assert.equal((await messageStore.getById(sent.messageId))?.content, 'typed after Worker attach');
  assert.deepEqual(prepared[0]?.message, {
    body: 'typed after Worker attach',
    sourceRefs: [{ owner: 'message', ref: sent.messageId }],
    injectionDecision: 'app_server_live_typed_input',
  });
  assert.equal(outcomes[0]?.request.requestGenerationId, 'typed-r1');
  assert.equal(outcomes[0]?.nativeTurnId, 'worker-turn');
  await assert.rejects(
    port.settleInput({ requestId: 'typed-r1', outcome: 'accepted', nativeTurnId: 'foreign' }),
    /receipt unavailable/,
  );
  await call.stop();
  assert.equal(call.status().state, 'closed');
  assert.deepEqual((await terminal).value, { type: 'done', outcome: 'completed' });
  assert.equal((await iterator.next()).done, true);
  await port.observe({ method: 'thread/realtime/closed', params: { threadId: scope.nativeSessionId } });
  await assert.rejects(
    port.observe({ method: 'thread/realtime/closed', params: { threadId: 'foreign' } }),
    /binding unavailable/,
  );
  await assert.rejects(
    port.observe({ method: 'thread/realtime/error', params: { threadId: scope.nativeSessionId } }),
    /binding unavailable/,
  );
  await assert.rejects(port.observe({ method: 'thread/realtime/closed' }), /binding unavailable/);
});
