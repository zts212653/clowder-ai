import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgyNativeAgentService } from '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';
import { AgyNativeRunInput } from '../dist/domains/cats/services/agents/providers/agy-native/run/agy-native-run-input.js';
import {
  AGY_NATIVE_STEER_PRE_INVOCATION,
  prepareAgyNativeSteerMailbox,
} from '../dist/domains/cats/services/agents/providers/agy-native/run/agy-native-steer-mailbox.js';
import { summarizeAgyStreamJsonTurn } from '../dist/domains/cats/services/agents/providers/agy-stream-json-parser.js';
import { appendRecoveryFixture } from './helpers/append-recovery-fixture.js';

const skip = process.platform === 'win32';

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-steer-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function claim(config) {
  return JSON.parse(
    execFileSync('/bin/sh', ['-c', AGY_NATIVE_STEER_PRE_INVOCATION], {
      cwd: config,
      encoding: 'utf8',
    }),
  ).injectSteps?.[0]?.userMessage;
}

test(
  'a delayed host observer keeps distinct claims and only writes unclaimed input after result verification',
  { skip },
  async (t) => {
    const config = scratch(t);
    const mailbox = prepareAgyNativeSteerMailbox(config);
    const reads = [];
    const completions = [];
    const stdin = [];
    let dispatcher;
    const input = new AgyNativeRunInput(
      {
        activeRunDispatch: {
          invocationId: 'turn',
          register(value) {
            dispatcher = value;
            return () => {};
          },
        },
      },
      () => {},
      undefined,
      undefined,
      undefined,
      mailbox,
    );
    input.onStdinReady((line) => stdin.push(JSON.parse(line).message.content[0].text));
    input.register('conversation');
    const send = (text) =>
      dispatcher.dispatch(
        {
          text,
          messageIds: [text],
          deliveryId: text,
          onInputRead: async () => {
            reads.push(text);
          },
          onInputCompleted: async (ok) => {
            completions.push([text, ok]);
          },
        },
        { force: false, expectedInvocationId: 'turn' },
      );
    const read = (stepIndex) => input.step({ kind: 'step', stepIndex, stepType: 'user_input', state: 'DONE' });
    try {
      await read(0);
      assert.equal((await send('B')).accepted, true);
      assert.equal(claim(config), 'B');
      assert.equal((await send('C')).accepted, true);
      assert.equal(claim(config), 'C');
      assert.equal((await send('D')).accepted, true);

      await read(1);
      assert.deepEqual(reads, ['B']);
      await read(2);
      assert.deepEqual(reads, ['B', 'C']);

      input.resultBoundary();
      assert.deepEqual(stdin, [], 'raw result cannot release next-turn stdin');
      assert.equal(claim(config), undefined);
      input.observeResult(true);
      assert.deepEqual(stdin, ['D']);
      await input.completeTurn(true);
      assert.deepEqual(completions, [
        ['B', true],
        ['C', true],
      ]);
      await read(3);
      input.resultBoundary();
      input.observeResult(true);
      await input.completeTurn(true);
      assert.deepEqual(completions, [
        ['B', true],
        ['C', true],
        ['D', true],
      ]);
    } finally {
      await input.dispose();
    }
  },
);

for (const scenario of [
  'unclaimed-exit',
  'invalid-result',
  'error-result',
  'unclaimed-stop',
  'claimed-no-read',
  'read-protocol-error',
  'read-stop',
]) {
  test(`the original Queue admission settles correctly after hook interruption (${scenario})`, { skip }, async (t) => {
    const root = scratch(t);
    const workspace = join(root, 'workspace');
    mkdirSync(workspace);
    let dispatch;
    const queue = await appendRecoveryFixture((input, control) => dispatch(input, control), {
      inputCompletionReceipt: true,
    });
    const controller = queue.invocationTracker.getController('thread', 'opus');
    const model = 'gemini-3.8-flash-high';
    const service = new AgyNativeAgentService({
      catId: 'gemini38',
      command: '/usr/bin/true',
      l0CompilerFn: async () => '# Test fixture',
      rawArchive: { append: async () => {} },
      profile: {
        enabled: true,
        profileId: 'gemini38',
        model,
        homeRoot: join(root, 'profiles'),
        trustedWorkspaces: [workspace],
      },
    });
    const claimed = scenario.startsWith('claimed') || scenario.startsWith('read');
    const read = scenario.startsWith('read');
    const step = (index, type) => ({
      event: 'step_update',
      step_update: { conversation_id: 'thread-a', step_index: index, step_type: type, state: 'DONE' },
    });
    const stdin = [];
    const output = [];
    for await (const event of service.invoke('A', {
      invocationId: 'turn',
      workingDirectory: workspace,
      signal: controller.signal,
      activeRunDispatch: {
        invocationId: 'turn',
        register(value) {
          dispatch = value.dispatch;
          return () => {};
        },
      },
      spawnCliOverride: async function* (launch) {
        launch.onStdinReady((line) => stdin.push(JSON.parse(line).message.content[0].text));
        yield {
          event: 'init',
          conversation_id: 'thread-a',
          init: {
            agent: launch.args[launch.args.indexOf('--agent') + 1],
            cwd: launch.cwd,
            model,
            permission_mode: 'request-review',
            tools: [],
          },
        };
        yield step(0, 'user_input');
        assert.equal((await queue.append()).outcome, 'appended');
        if (claimed) {
          const geminiDir = launch.args.find((a) => a.startsWith('--gemini_dir=')).slice('--gemini_dir='.length);
          assert.match(claim(join(geminiDir, 'config')), /one original input/);
        }
        if (read) yield step(1, 'user_input');
        if (scenario.endsWith('-stop')) controller.abort();
        if (scenario === 'invalid-result' || scenario === 'error-result' || (claimed && scenario !== 'read-stop')) {
          if (claimed) yield step(2, 'subagent');
          yield {
            event: 'result',
            result: {
              conversation_id: scenario === 'invalid-result' ? 'unexpected-session' : 'thread-a',
              status: scenario === 'error-result' ? 'ERROR' : 'SUCCESS',
              response: 'Reply.',
              num_turns: 1,
            },
          };
        }
      },
    }))
      output.push(event);
    assert.ok(output.some((event) => event.type === 'error'));
    assert.deepEqual(stdin, ['A']);
    const source = await queue.messageStore.getById(queue.admission.message.id);
    const lifecycle = source.lifecycle;
    assert.equal(lifecycle.appendFailures[0].acceptance, claimed ? 'incomplete' : 'not_accepted');
    assert.equal(queue.queue.list('thread', 'owner').length, claimed || scenario === 'unclaimed-stop' ? 0 : 1);
    if (claimed) assert.equal(lifecycle.dispatchRefs[0].inputRead.status === 'read', read);
  });
}

test('retained upstream errors can recover with an additional input proven by the live adapter', () => {
  const lines = readFileSync(new URL('./fixtures/agy-stream-json/recovered-retry-turn.ndjson', import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
  const finalIndex = lines.findIndex((line) => line.step_update?.step_index === 93);
  const conversation = lines[finalIndex].step_update.conversation_id;
  for (const line of lines.slice(finalIndex)) {
    if (line.step_update) line.step_update.step_index++;
  }
  lines.splice(finalIndex, 0, {
    event: 'step_update',
    step_update: { conversation_id: conversation, step_index: 93, step_type: 'user_input', state: 'DONE' },
  });
  const wire = lines.map(JSON.stringify);
  assert.equal(summarizeAgyStreamJsonTurn(wire).completedResponseStep, null);
  assert.equal(summarizeAgyStreamJsonTurn(wire, (index) => index === 93).completedResponseStep, 94);
});
