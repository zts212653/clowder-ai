import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import {
  CODEX_CAPACITY_RECOVERY_CONTEXT,
  createCodexAppServerObservation,
} from '../../../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-observation.js';

const threadId = 'owned-thread';
const originalPrompt = 'Original prompt is delivered once.';
const overload = {
  codexErrorInfo: 'serverOverloaded',
  message: 'Selected model is at capacity. Please try a different model.',
};
const params = {
  threadId,
  input: [{ type: 'text', text: originalPrompt, text_elements: [] }],
  collaborationMode: { mode: 'default', settings: { model: 'fixture', developer_instructions: 'Continue your role.' } },
};
const first = { id: 1, method: 'turn/start', params };
const next = {
  id: 2,
  method: 'turn/start',
  params: {
    ...params,
    input: [],
    additionalContext: {
      'cat-cafe.capacity-recovery': { kind: 'application', value: CODEX_CAPACITY_RECOVERY_CONTEXT },
    },
  },
};
const ack = { id: 1, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } };
const terminal = {
  method: 'turn/completed',
  params: { threadId, turn: { id: 'turn-1', status: 'failed', error: overload, items: [] } },
};
const toBytes = (value) => Buffer.from(JSON.stringify(value) + '\n');

function fixture(t, beforeWrite, authorized = true) {
  const controller = new AbortController();
  const stdout = new PassThrough();
  const writes = [];
  const observation = createCodexAppServerObservation();
  const wire = observation.wrap({
    stdout,
    async write(bytes) {
      writes.push(JSON.parse(bytes));
    },
    async terminate() {
      stdout.end();
    },
  });
  const reader = wire.stdout[Symbol.asyncIterator]();
  t.after(() => {
    stdout.destroy();
  });
  observation.begin(threadId, controller.signal, [], authorized ? { originalPrompt, record: beforeWrite } : undefined);
  return {
    writes,
    observation,
    controller,
    wire,
    failOutput() {
      const reading = reader.next();
      stdout.destroy(new Error('fixture stdout read failure'));
      return reading;
    },
    finishOutput() {
      stdout.end();
      return reader.next();
    },
    write: (frame) => wire.write(toBytes(frame)),
    async receive(frame) {
      stdout.write(toBytes(frame));
      await reader.next();
    },
  };
}

test('the owned wire records the single empty-input continuation before sending it', async (t) => {
  const recorderStarted = Promise.withResolvers();
  const recorded = Promise.withResolvers();
  const f = fixture(t, () => {
    recorderStarted.resolve();
    return recorded.promise;
  });
  await f.write(first);
  await f.receive(ack);
  await f.receive({
    method: 'item/completed',
    params: { threadId, turnId: 'turn-1', item: { id: 'user-1', type: 'userMessage' } },
  });
  await f.receive({ method: 'error', params: { threadId, turnId: 'turn-1', error: overload, willRetry: false } });
  await f.receive(terminal);
  const pending = f.write(next);
  await recorderStarted.promise;
  assert.deepEqual(f.writes, [first]);
  await assert.rejects(f.write({ ...next, id: 3 }), /does not match its owned turn/);
  recorded.resolve();
  await pending;
  assert.deepEqual(f.writes, [first, next]);
  await assert.rejects(f.write({ ...next, id: 3 }), /does not match its owned turn/);
});

test('the second accepted capacity turn starts a fresh upstream diagnostic episode', async (t) => {
  const f = fixture(t, async () => {});
  await f.write(first);
  await f.receive(ack);
  await f.receive(terminal);
  assert.equal(f.observation.snapshotFailure('fixture').reasonCode, 'server_overloaded');
  await f.write(next);
  await f.receive({ id: 2, result: { turn: { id: 'turn-2', status: 'inProgress', items: [] } } });
  await f.receive({ method: 'error', params: { threadId, turnId: 'turn-1', error: overload, willRetry: false } });
  await f.finishOutput();
  assert.equal(f.observation.snapshotFailure('fixture').reasonCode, 'stream_disconnected');
});

test('scope, exact ACK, terminal and pre-tool evidence gate the retry before F299', async (t) => {
  const command = {
    method: 'item/started',
    params: { threadId, turnId: 'turn-1', item: { id: 'command-1', type: 'commandExecution' } },
  };
  const anonymous = { method: 'item/started', params: { threadId, item: { type: 'userMessage' } } };
  const changedTerminal = (overrides) => ({
    ...terminal,
    params: { threadId, turn: { ...terminal.params.turn, ...overrides } },
  });
  const exactError = { ...overload, codexErrorInfo: 'other' };
  const cases = [
    ['absent Host grant', [ack, terminal], next, false],
    ['unaccepted terminal', [terminal], next, true],
    [
      'different accepted turn',
      [{ id: 1, result: { turn: { id: 'foreign', status: 'inProgress', items: [] } } }, terminal],
      next,
      true,
    ],
    ['near matching provider cause', [ack, changedTerminal({ error: exactError })], next, true],
    ['active command', [ack, command, terminal], next, true],
    [
      'command in acknowledgement',
      [{ id: 1, result: { turn: { ...ack.result.turn, items: [command.params.item] } } }, terminal],
      next,
      true,
    ],
    ['anonymous item', [ack, anonymous, terminal], next, true],
    ['unknown frame', [ack, {}, terminal], next, true],
    [
      'unrecognized method',
      [ack, { method: 'item/newEvent', params: { threadId, turnId: 'turn-1' } }, terminal],
      next,
      true,
    ],
    ['tool in terminal item list', [ack, changedTerminal({ items: [command.params.item] })], next, true],
    ['changed thread', [ack, terminal], { ...next, params: { ...next.params, threadId: 'foreign' } }, true],
    ['replayed input', [ack, terminal], { ...next, params: { ...next.params, input: params.input } }, true],
    ['changed policy', [ack, terminal], { ...next, params: { ...next.params, approvalPolicy: 'never' } }, true],
  ];
  for (const [name, frames, request, authorized] of cases) {
    await t.test(name, async (caseTest) => {
      const f = fixture(caseTest, () => assert.fail('F299 cannot record an unauthorized retry'), authorized);
      await f.write(first);
      for (const frame of frames) await f.receive(frame);
      await assert.rejects(f.write(request), /Codex capacity continuation/u);
      assert.deepEqual(f.writes, [first]);
    });
  }
});

test('abort, native uncertainty or recorder failure after authorization leave no second wire delivery', async (t) => {
  for (const state of [
    'abort',
    'cancel',
    'terminate',
    'stdout-error',
    'late-tool',
    'oversized-tool',
    'recorder-rejects',
  ]) {
    await t.test(state, async (caseTest) => {
      const recorderStarted = Promise.withResolvers();
      const recorded = Promise.withResolvers();
      const f = fixture(caseTest, () => {
        recorderStarted.resolve();
        return recorded.promise;
      });
      await f.write(first);
      await f.receive(ack);
      await f.receive(terminal);
      const pending = f.write(next);
      const rejection = assert.rejects(pending);
      await recorderStarted.promise;
      if (state === 'abort') f.controller.abort();
      if (state === 'cancel') f.observation.cancelCapacity();
      if (state === 'terminate') await f.wire.terminate();
      if (state === 'stdout-error') await assert.rejects(f.failOutput(), /fixture stdout read failure/);
      if (state === 'late-tool')
        await f.receive({
          method: 'item/tool/call',
          id: 'unexpected',
          params: { threadId, turnId: 'turn-1' },
        });
      if (state === 'oversized-tool')
        await f.receive({
          method: 'item/tool/call',
          id: 'unexpected',
          params: { threadId, detail: 'x'.repeat(4 * 1024 * 1024) },
        });
      if (state === 'recorder-rejects') recorded.reject(new Error('receipt denied'));
      else recorded.resolve();
      await rejection;
      assert.deepEqual(f.writes, [first]);
    });
  }
});
