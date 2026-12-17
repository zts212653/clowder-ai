import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { type TestContext, test } from 'node:test';
import { promisify } from 'node:util';
import { createCatId } from '@cat-cafe/shared';
import { MessageStore } from '../../../src/domains/cats/services/stores/ports/MessageStore.js';
import { createLiveCompanionWorkerPort } from '../../../src/domains/concierge/live/companion/live-companion-worker-port.js';
import { LiveCompanionCall } from '../../../src/domains/concierge/live/LiveCompanionCall.js';
import { projectAgentAdapterPorts } from '../../../src/domains/plugin/builtin-runtime/carriers/project-agent-adapter-ports.js';
import { executionFixture } from '../../helpers/module-execution-fixture.js';
import { officialAgentArchiveFixture } from '../../helpers/official-agent-archive-fixture.js';

const stopScenarios = ['normal stop', 'stop before native dispatch', 'natural completion during stop'] as const;

for (const scenario of stopScenarios)
  test(`bundled Codex Worker owns the admitted Live thread: ${scenario}`, { timeout: 120_000 }, (t) =>
    verifyBundledLiveStop(t, scenario),
  );

async function verifyBundledLiveStop(t: TestContext, scenario: (typeof stopScenarios)[number]) {
  const { declaration, admission } = officialAgentArchiveFixture('official.agent-codex', 'codex-app-server');
  assert.equal(declaration.id, 'codex');
  assert.deepEqual([...declaration.carriers].sort(), ['app_server', 'cli']);
  assert.ok(declaration.legacyRefs?.includes('plugin:official.agent-codex/codex-app-server'));
  const f = await executionFixture(t, '// placeholder', { manifest: admission.packageRecord.manifest });
  const archive = join(
    import.meta.dirname,
    '../../../src/domains/plugin/bundled-packages/official.agent-codex',
    admission.packageRecord.version,
    'package.tgz',
  );
  const contentDigest = createHash('sha512')
    .update(await readFile(archive))
    .digest('base64');
  assert.equal('sha512-' + contentDigest, admission.instance.packageDigest);
  await promisify(execFile)('tar', ['-xf', archive, '-C', f.root, '--strip-components', '1'], { windowsHide: true });
  const { packageDigest, provenance } = admission.packageRecord;
  await f.runtime.start('instance', { ...f.record, packageDigest, provenance });

  const cwd = join(f.root, 'workspace');
  const sessionId = 'live-host';
  const nativeId = 'e91ef225-2806-4243-a769-000000000001';
  const output = new PassThrough();
  const stderr = new PassThrough();
  const exit = new PassThrough({ objectMode: true });
  const methods: string[] = [];
  const inventoryRequested = Promise.withResolvers<void>();
  const releaseInventory = Promise.withResolvers<void>();
  const naturalTerminal = Promise.withResolvers<void>();
  const send = (value: unknown) => output.write(JSON.stringify(value) + '\n');
  function notify(method: string, params: Record<string, unknown>) {
    send({ method, params: { ...params, threadId: nativeId } });
  }
  let closed = false;
  async function stopProcess() {
    if (closed) return;
    closed = true;
    output.end();
    stderr.end();
    exit.end({ code: 0, signal: null });
  }
  t.after(stopProcess);

  const signal = new AbortController().signal;
  const openPorts = projectAgentAdapterPorts(declaration, 'openSession', signal, {
    async openProcess(request) {
      assert.deepEqual(request, { hostSessionId: sessionId, planId: 'codex-app-server', args: [] });
      return {
        stdout: output[Symbol.asyncIterator](),
        stderr: stderr[Symbol.asyncIterator](),
        exit: exit[Symbol.asyncIterator](),
        endInput: stopProcess,
        terminate: stopProcess,
        async write(bytes) {
          const request = JSON.parse(Buffer.from(bytes).toString());
          methods.push(request.method);
          const reply = (result: unknown) => send({ id: request.id, result });
          switch (request.method) {
            case 'initialize':
              reply({ userAgent: 'clowder-ai/0.173.0 (Windows; x86_64)' });
              break;
            case 'account/read':
              reply({
                userId: 'fixture',
                account: { type: 'chatgpt' },
                workspaceRouting: { chatgptAccountId: 'fixture' },
              });
              break;
            case 'thread/start':
              reply({ thread: { id: nativeId, cwd, modelProvider: 'openai' } });
              break;
            case 'mcpServerStatus/list':
              if (scenario === 'stop before native dispatch') {
                inventoryRequested.resolve();
                await releaseInventory.promise;
              }
              reply({ data: [], nextCursor: null });
              break;
            case 'turn/start':
              reply({ turn: { id: 'live-turn', status: 'inProgress' } });
              break;
            case 'turn/steer':
              assert.equal(request.params.expectedTurnId, 'live-turn');
              reply({ turnId: 'live-turn' });
              break;
            case 'thread/realtime/start':
              reply({ accepted: true });
              notify('thread/realtime/started', { realtimeSessionId: 'live-rtc' });
              notify('thread/realtime/sdp', { sdp: 'bundled-answer' });
              break;
            case 'thread/realtime/appendText':
              reply({});
              break;
            case 'thread/realtime/stop':
              if (scenario === 'natural completion during stop') {
                notify('turn/completed', { turn: { id: 'live-turn', status: 'completed' } });
                await naturalTerminal.promise;
              }
              reply({});
              notify('thread/realtime/closed', {});
              break;
            case 'turn/interrupt':
              assert.equal(request.params.turnId, 'live-turn');
              reply({});
              notify('turn/completed', { turn: { id: 'live-turn', status: 'interrupted' } });
              break;
          }
        },
      };
    },
    async authorizeAccount(proof) {
      return /^([0-9a-f]{64})$/u.test(proof);
    },
  });
  const open = await f.runtime.invoke(
    'instance',
    'codex.openSession',
    {
      sessionId,
      cwd,
      carrier: 'app_server',
      nativePolicy: { sandbox: 'read-only', approvalPolicy: 'never' },
      liveMcpServers: [],
    },
    { signal, nativeRuntime: openPorts },
  );
  assert.deepEqual(open, { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } });

  const messages = new MessageStore();
  let persistedId: string | undefined;
  const call = await LiveCompanionCall.create({
    binding: { callId: 'bundled-live', userId: 'owner', threadId: 'thread', catId: createCatId('codex') },
    messageStore: messages,
    mcpDistDir: 'unused',
    allowedDirectories: [],
    verifyNativeBinding: async (id) => persistedId === id,
    publish() {},
  });
  if (scenario === 'natural completion during stop') {
    const observe = call.observe.bind(call);
    call.observe = async (notice) => {
      await observe(notice);
      if (notice.method === 'turn/completed') naturalTerminal.resolve();
    };
  }
  const audited = [];
  const nativeRuntime = projectAgentAdapterPorts(declaration, 'startTurn', signal, {
    live: createLiveCompanionWorkerPort(call, { hostSessionId: sessionId, nativeSessionId: nativeId }, signal, {
      async prepare() {
        return { requestGenerationId: 'prepared-typed', sessionId, generationOrdinal: 2 };
      },
      async outcome(receipt) {
        audited.push(receipt);
      },
      runtime: { carrier: 'app_server', provider: 'openai', protocol: 'json_rpc' },
      tools: { finalSurface: 'declared_only', declaredServerNames: [] },
    }),
  });
  const stream = await f.runtime.invoke(
    'instance',
    'codex.startTurn',
    { sessionId, invocationId: sessionId, prompt: 'initial call', carrier: 'app_server' },
    { signal, nativeRuntime },
  );
  const iterator = stream[Symbol.asyncIterator]();
  const pendingBinding = iterator.next();
  if (scenario === 'stop before native dispatch') {
    await inventoryRequested.promise;
    await call.stop();
    releaseInventory.resolve();
  }
  const binding = (await pendingBinding).value;
  assert.deepEqual(binding, { type: 'native_bound', nativeSessionId: nativeId });
  persistedId = binding.nativeSessionId;
  if (scenario === 'stop before native dispatch') {
    const events = await Array.fromAsync(iterator);
    assert.equal(call.status().state, 'closed');
    assert.equal(closed, true);
    assert.ok(!methods.includes('turn/start'), JSON.stringify(methods));
    assert.deepEqual(events, [{ type: 'done', outcome: 'cancelled' }]);
    return;
  }
  const terminal = iterator.next();
  assert.equal(await call.start('offer'), 'bundled-answer');
  const typed = await call.sendText('typed into bundled Worker', '620a7494-aacc-46c9-be76-540bc3054cf7');
  assert.equal((await messages.getById(typed.messageId))?.content, 'typed into bundled Worker');
  assert.equal(audited.length, 1);
  assert.equal(audited[0]?.nativeTurnId, 'live-turn');

  await call.stop();
  assert.equal(call.status().state, 'closed');
  assert.deepEqual((await terminal).value, { type: 'done', outcome: 'completed' });
  assert.equal((await iterator.next()).done, true);
  assert.equal(closed, true);
  const nativeOperations = [
    'mcpServerStatus/list',
    'turn/start',
    'turn/steer',
    'thread/realtime/stop',
    'turn/interrupt',
  ];
  assert.deepEqual(
    methods.filter((method) => nativeOperations.includes(method)),
    scenario === 'normal stop' ? nativeOperations : nativeOperations.slice(0, -1),
  );
}
