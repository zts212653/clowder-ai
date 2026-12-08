import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClaudeSdkTransport } from '../../../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-sdk-transport.js';
import { bindWindowsProviderHostScope } from '../../../dist/utils/windows-provider-host.js';
import { officialAgentArchiveFixture } from '../../helpers/official-agent-archive-fixture.js';

const { admission, declaration } = officialAgentArchiveFixture('official.agent-claude-code', 'claude-sdk');
const invocationId = 'a-test-claude-turn';
const catId = 'fixture-role';
const model = 'claude-sonnet-4-5';
const cwd = process.cwd();
const body = '  exact SDK user input\r\n\r\nunicode \u{1F408}\n';
const deliveryId = 'exact-initial-input';
const request = { requestGenerationId: 'exact-generation', generationOrdinal: 2, sessionId: 'durable-session' };
const nativeBound = { type: 'native_bound', nativeSessionId: 'native-session' };
const unmatched = { type: 'input_read', deliveryId: 'another-input' };
const matching = { type: 'input_read', deliveryId };
const done = { type: 'done', outcome: 'completed' };

async function fixture(workerFrames, options = {}) {
  const seen = { outbound: [], prepared: [], deliveries: [] };
  const controller = new AbortController();
  const { signal } = controller;
  const enabled = createClaudeSdkTransport();
  const transport = enabled(admission, declaration, async (action, params, transportSignal, native) => {
    if (action === 'openSession') return { ok: true, binding: { state: 'pending_first_input' } };
    assert.equal(action, 'startTurn');
    assert.equal(transportSignal, signal);
    assert.equal(typeof native.openProcess, 'function');
    seen.outbound.push(params);
    if (options.rejectStart) throw new Error('worker did not start');
    return workerFrames(controller);
  });
  const context = {
    action: 'openSession',
    invocationId,
    cwd,
    executionAccount: { accountRef: 'fixture', accountRevision: 'fixture-revision', authType: 'api_key' },
    nativeLaunch: {
      catId,
      durableSessionId: request.sessionId,
      projectRoot: cwd,
      workingDirectory: cwd,
      executionPreferences: { clientId: 'anthropic', model, effort: 'medium' },
      async beforeProviderLaunch(prepared) {
        seen.prepared.push(prepared);
        if (options.rejectPrepare) throw new Error('prepared prompt rejected');
        return request;
      },
      async onProviderInputDelivered(witness) {
        seen.deliveries.push(witness);
      },
    },
  };
  const session = { sessionId: invocationId, cwd, instructions: 'Separate native instructions', model };
  await transport('openSession', session, signal, context);
  const nativeScope = {
    execution: { invocationId, catId },
    async take() {
      assert.fail('fixture must never spawn a provider');
    },
  };
  const output = bindWindowsProviderHostScope(async function* () {
    const input = { sessionId: invocationId, invocationId, prompt: body };
    if (!options.omitDeliveryId) input.initialDeliveryId = deliveryId;
    const stream = await transport('startTurn', input, signal, { ...context, action: 'startTurn' });
    yield* stream;
  }, nativeScope);
  return { output, seen };
}

test('Claude SDK reports the exact sent bytes and the prepared generation only on its matching native input read', async () => {
  const { output, seen } = await fixture(async function* () {
    yield nativeBound;
    yield unmatched;
    yield matching;
    yield matching;
    yield done;
  });
  assert.deepEqual(seen.deliveries, []);
  assert.deepEqual((await output.next()).value, nativeBound);
  assert.equal(seen.outbound[0].prompt, body);
  assert.equal(seen.outbound[0].initialDeliveryId, deliveryId);
  assert.equal(Object.hasOwn(seen.outbound[0], 'onProviderInputDelivered'), false);
  assert.equal(seen.prepared[0].message.body, seen.outbound[0].prompt);
  assert.deepEqual(seen.prepared[0].nativeInstructions, [{ body: 'Separate native instructions' }]);
  assert.deepEqual((await output.next()).value, unmatched);
  assert.deepEqual(seen.deliveries, []);
  assert.deepEqual((await output.next()).value, matching);
  assert.deepEqual(seen.deliveries, [{ request, body: seen.outbound[0].prompt, deliveryId }]);
  assert.deepEqual((await output.next()).value, matching);
  assert.deepEqual((await output.next()).value, done);
  assert.equal((await output.next()).done, true);
  assert.equal(seen.deliveries.length, 1);
});

test('Claude SDK never confirms an unnegotiated, stopped or post-terminal input', async (t) => {
  await t.test('no matching model acknowledgement', async () => {
    const { output, seen } = await fixture(async function* () {
      yield nativeBound;
      yield unmatched;
      yield { type: 'text', text: 'substantive output alone' };
      yield done;
      yield matching;
    });
    while (!(await output.next()).done) {}
    assert.deepEqual(seen.deliveries, []);
  });
  await t.test('no negotiated initial delivery ID', async () => {
    const { output, seen } = await fixture(
      async function* () {
        yield matching;
      },
      { omitDeliveryId: true },
    );
    assert.deepEqual((await output.next()).value, matching);
    assert.deepEqual(seen.deliveries, []);
    assert.equal((await output.next()).done, true);
  });
  await t.test('stop accepted before a late matching acknowledgement', async () => {
    const { output, seen } = await fixture(async function* (controller) {
      yield nativeBound;
      controller.abort();
      yield matching;
    });
    assert.deepEqual((await output.next()).value, nativeBound);
    assert.deepEqual((await output.next()).value, matching);
    assert.deepEqual(seen.deliveries, []);
    assert.equal((await output.next()).done, true);
  });
});

test('Claude SDK leaves rejected preparation and a rejected Worker start without any delivery receipt', async () => {
  const noFrames = () => {
    assert.fail('a rejected launch cannot yield a receipt');
  };
  const prepare = await fixture(noFrames, { rejectPrepare: true });
  await assert.rejects(prepare.output.next(), /prepared prompt rejected/);
  assert.deepEqual(prepare.seen.outbound, []);
  assert.deepEqual(prepare.seen.deliveries, []);
  const start = await fixture(noFrames, { rejectStart: true });
  await assert.rejects(start.output.next(), /worker did not start/);
  assert.equal(start.seen.outbound[0].prompt, body);
  assert.deepEqual(start.seen.deliveries, []);
});
