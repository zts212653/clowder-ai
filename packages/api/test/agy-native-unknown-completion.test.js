import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgyNativeProgress } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-progress.js';
import {
  parseAgyStreamJsonLine,
  summarizeAgyStreamJsonTurn,
} from '../dist/domains/cats/services/agents/providers/agy-stream-json-parser.js';

const step = (index, fields) => ({
  event: 'step_update',
  step_update: { conversation_id: 'unknown-session', step_index: index, ...fields },
});
const active = (name = 'wait', index = 1) => step(index, { step_type: 'tool', state: 'ACTIVE', tool_name: name });
// Recorded Yinyin step27 and official 1.4.5 synthetic wait: no type/name/info remains.
const completed = (index = 1) => step(index, { step_type: 'unknown', state: 'DONE', duration_seconds: 0.136533 });

function replay(steps, { terminal = {}, final = true } = {}) {
  const sessionId = 'unknown-session';
  const progress = new AgyNativeProgress('gemini-argon', {
    provider: 'google',
    model: 'gemini-4-argon-high',
    sessionId,
  });
  const lines = [
    step(0, { step_type: 'user_input', state: 'DONE' }),
    ...steps,
    ...(final ? [step(9, { step_type: 'agent_response', state: 'DONE', text_delta: 'Reply retained.' })] : []),
    {
      event: 'result',
      result: { conversation_id: sessionId, status: 'SUCCESS', response: 'Reply retained.', ...terminal },
    },
  ].map(JSON.stringify);
  const messages = lines.flatMap((line) => {
    const event = parseAgyStreamJsonLine(line);
    return event?.kind === 'step' ? progress.step(event) : [];
  });
  return { messages, turn: summarizeAgyStreamJsonTurn(lines) };
}

const results = (messages) => messages.filter((m) => m.type === 'tool_result');

test('paired sparse wait completion finishes the same historical tool once without duplicating text', () => {
  const { messages, turn } = replay([active(), completed(), completed()]);
  assert.equal(turn.outcome, 'ok');
  assert.deepEqual(turn.anomalies, []);
  assert.equal(results(messages).length, 1);
  assert.equal(results(messages)[0].toolName, 'wait');
  assert.equal(results(messages)[0].toolUseId, 'unknown-session:1');
  assert.equal(results(messages)[0].toolResultStatus, 'ok');
  assert.equal(
    messages
      .filter((m) => m.type === 'text')
      .map((m) => m.content)
      .join(''),
    'Reply retained.',
  );
});

test('orphan marker preserves unknown identity and completed reply without claiming tool confirmation', () => {
  const { messages, turn } = replay([completed()]);
  assert.equal(turn.outcome, 'unconfirmed');
  assert.deepEqual(turn.unconfirmedStepIndices, [1]);
  assert.equal(turn.stepsComplete, false);
  assert.equal(turn.completedResponseStep, null, 'not reliable recovery evidence');
  assert.equal(turn.toolCalls.length, 0, 'never invent a wait tool identity');
  assert.equal(results(messages).length, 0);
});

for (const name of ['run_command', 'view_file', 'call_mcp_tool']) {
  test(`anonymous completion cannot publish success or rename an existing ${name}`, () => {
    const { turn, messages } = replay([active(name), completed()]);
    assert.equal(turn.outcome, 'protocol_error');
    assert.equal(results(messages).filter((m) => m.toolResultStatus === 'ok').length, 0);
  });
}

for (const [label, change] of [
  ['future type', { step_type: 'future_native_effect' }],
  ['ACTIVE', { state: 'ACTIVE' }],
  ['ERROR', { state: 'ERROR' }],
  ['explicit tool', { tool_name: 'wait' }],
  ['tool output', { tool_info: { output: 'not a sparse marker' } }],
  ['hidden error', { error: 'denied' }],
  ['missing duration', { duration_seconds: undefined }],
  ['negative duration', { duration_seconds: -1 }],
  ['fractional index', { step_index: 1.5 }],
]) {
  test(`recorded marker compatibility does not accept ${label}`, () => {
    const done = completed();
    Object.assign(done.step_update, change);
    const { turn } = replay([done]);
    assert.equal(turn.outcome, 'protocol_error');
  });
}

test('wrong index cannot close an existing wait', () => {
  const { turn, messages } = replay([active(), completed(2)]);
  assert.equal(turn.toolCalls[0].state, 'ACTIVE');
  assert.equal(results(messages).length, 0);
});

test('an orphan marker needs a matching later final response, not merely SUCCESS', () => {
  const { turn } = replay([completed()], { final: false });
  assert.equal(turn.outcome, 'protocol_error');
});

test('an orphan marker cannot repair a mismatched response snapshot', () => {
  const { turn } = replay([completed()], { terminal: { response: 'Different snapshot.' } });
  assert.equal(turn.outcome, 'protocol_error');
});

test('orphan compatibility compares the whole visible reply, including pre-tool commentary', () => {
  const earlier = step(1, { step_type: 'agent_response', state: 'DONE', text_delta: 'Earlier commentary. ' });
  const { turn, messages } = replay([earlier, completed(2)], {
    terminal: { response: 'Earlier commentary. Reply retained.' },
  });
  assert.equal(turn.outcome, 'unconfirmed');
  assert.equal(
    messages
      .filter((m) => m.type === 'text')
      .map((m) => m.content)
      .join(''),
    'Earlier commentary. Reply retained.',
  );
});

for (const [label, observations] of [
  ['unknown state', [step(1, { step_type: 'tool', tool_name: 'wait', state: 'CANCELLED' }), completed()]],
  ['fractional identity', [active('wait', 1.5), completed(1.5)]],
  ['prior non-tool identity', [step(1, { step_type: 'system_message', state: 'DONE' }), active(), completed()]],
  [
    'intervening unknown type',
    [active(), step(1, { step_type: 'future_native_effect', state: 'ACTIVE' }), completed()],
  ],
]) {
  test(`later sparse wait cannot publish live success after ${label}`, () => {
    const { messages, turn } = replay(observations);
    assert.equal(turn.outcome, 'protocol_error');
    assert.equal(results(messages).filter((m) => m.toolResultStatus === 'ok').length, 0);
  });
}

test('sparse wait completion preserves a prior tool error', () => {
  const start = active();
  start.step_update.tool_info = { error: { message: 'wait refused' } };
  const { messages } = replay([start, completed()]);
  assert.equal(results(messages)[0].toolResultStatus, 'error');
  assert.match(results(messages)[0].content, /wait refused/);
});
