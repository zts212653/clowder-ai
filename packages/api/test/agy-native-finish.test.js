import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgyNativeProgress } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-progress.js';
import {
  parseAgyStreamJsonLine,
  summarizeAgyStreamJsonTurn,
} from '../dist/domains/cats/services/agents/providers/agy-stream-json-parser.js';

const step = (index, fields) => ({
  event: 'step_update',
  step_update: { conversation_id: 'finish-session', step_index: index, ...fields },
});
const active = () =>
  step(1, { state: 'ACTIVE', step_type: 'tool', tool_name: 'finish', tool_info: { name: 'finish' } });
// Recorded Argon archive e7a1ff5d..., lines 203–204, 2026-10-17:
// tool/finish/ACTIVE becomes finish/DONE at the SAME index, without tool_name.
const completed = () => step(1, { state: 'DONE', step_type: 'finish', duration_seconds: 0.346756 });

function replay(steps, terminal = {}) {
  const sessionId = 'finish-session';
  const progress = new AgyNativeProgress('gemini-argon', {
    provider: 'google',
    model: 'gemini-4-argon-high',
    sessionId,
  });
  const lines = [
    step(0, { state: 'DONE', step_type: 'user_input' }),
    ...steps,
    step(3, { state: 'DONE', step_type: 'agent_response', text_delta: 'Review delivered.' }),
    {
      event: 'result',
      result: { conversation_id: sessionId, status: 'SUCCESS', response: 'Review delivered.', ...terminal },
    },
  ].map(JSON.stringify);
  const messages = lines.flatMap((line) => {
    const event = parseAgyStreamJsonLine(line);
    return event?.kind === 'step' ? progress.step(event) : [];
  });
  return { messages, turn: summarizeAgyStreamJsonTurn(lines) };
}

const results = (messages) => messages.filter((message) => message.type === 'tool_result');

test('recorded finish completion closes the same historical tool once and leaves a successful parsed turn', () => {
  const { messages, turn } = replay([active(), completed(), completed()]);
  assert.equal(turn.outcome, 'ok');
  assert.deepEqual(turn.anomalies, []);
  assert.equal(turn.toolCalls[0].state, 'DONE');
  assert.equal(turn.toolCalls[0].toolName, 'finish');
  assert.equal(turn.toolCalls[0].durationSeconds, 0.346756);
  assert.equal(messages.filter((message) => message.type === 'tool_use').length, 1);
  assert.equal(results(messages).length, 1, 'repeated finish events must not duplicate the result');
  assert.equal(results(messages)[0].toolUseId, 'finish-session:1');
  assert.equal(results(messages)[0].toolResultStatus, 'ok');
  assert.equal(messages.filter((message) => message.type === 'text').length, 1);
});

test('finish completion at another index cannot complete the original tool', () => {
  const done = completed();
  done.step_update.step_index = 2;
  const { turn } = replay([active(), done]);
  assert.equal(turn.toolCalls.find((call) => call.stepIndex === 1).state, 'ACTIVE');
});

for (const toolName of ['run_command', 'view_file', 'call_mcp_tool']) {
  test(`finish completion cannot publish success for live ${toolName}`, () => {
    const start = active();
    start.step_update.tool_name = toolName;
    start.step_update.tool_info.parameters = {
      ServerName: 'cat-cafe-memory',
      ToolName: 'cat_cafe_search_evidence',
      Arguments: {},
    };
    const { messages, turn } = replay([start, completed()]);
    const use = messages.find((message) => message.type === 'tool_use');
    assert.equal(turn.outcome, 'protocol_error');
    assert.equal(results(messages).filter((message) => message.toolResultStatus === 'ok').length, 0);
    assert.equal(results(messages).length, 1);
    assert.equal(results(messages)[0].toolUseId, use.toolUseId);
    assert.equal(results(messages)[0].toolName, use.toolName);
    assert.equal(results(messages)[0].toolSource, use.toolSource);
  });
}

test('an unresolved MCP start still owns its identity before a tool card can be emitted', () => {
  const start = active();
  start.step_update.tool_name = 'call_mcp_tool';
  const { messages, turn } = replay([start, completed()]);
  assert.equal(turn.outcome, 'protocol_error');
  assert.equal(results(messages).filter((message) => message.toolResultStatus === 'ok').length, 0);
  assert.equal(results(messages)[0].toolName, 'call_mcp_tool');
});

test('ordinary tool renaming cannot publish a successful result either', () => {
  const start = active();
  start.step_update.tool_name = 'run_command';
  const renamed = step(1, { state: 'DONE', step_type: 'tool', tool_name: 'view_file' });
  const { messages } = replay([start, renamed]);
  assert.equal(results(messages).length, 1);
  assert.equal(results(messages)[0].toolName, 'run_command');
  assert.equal(results(messages)[0].toolResultStatus, 'error');
});

test('restoring the original tool name cannot erase an earlier live identity conflict or error', () => {
  const start = active();
  start.step_update.tool_name = 'run_command';
  start.step_update.tool_info.error = { message: 'original tool error' };
  const conflicting = step(1, { state: 'ACTIVE', step_type: 'tool', tool_name: 'finish' });
  const restored = step(1, { state: 'DONE', step_type: 'tool', tool_name: 'run_command' });
  const { messages } = replay([start, conflicting, restored]);
  assert.equal(results(messages).length, 1);
  assert.equal(results(messages)[0].toolName, 'run_command');
  assert.equal(results(messages)[0].toolResultStatus, 'error');
  assert.match(results(messages)[0].content, /original tool error/);
  assert.match(results(messages)[0].content, /identity/);
});

test('a later conflict cannot close an already completed original tool a second time', () => {
  const start = active();
  start.step_update.tool_name = 'run_command';
  const done = step(1, {
    state: 'DONE',
    step_type: 'tool',
    tool_name: 'run_command',
    tool_info: { output: 'real result' },
  });
  const { messages, turn } = replay([start, done, completed()]);
  assert.equal(turn.outcome, 'protocol_error');
  assert.equal(results(messages).length, 1);
  assert.equal(results(messages)[0].toolName, 'run_command');
  assert.equal(results(messages)[0].toolResultStatus, 'ok');
  assert.equal(results(messages)[0].content, 'real result');
});

for (const [label, change] of [
  ['unknown type', { step_type: 'future_finish' }],
  ['active finish marker', { state: 'ACTIVE' }],
  ['error finish marker', { state: 'ERROR' }],
  ['conflicting tool name', { tool_name: 'run_command' }],
  ['malformed error', { tool_info: { error: { code: 'DENIED' } } }],
]) {
  test(`finish normalization preserves rejection of ${label}`, () => {
    const done = completed();
    Object.assign(done.step_update, change);
    const { turn } = replay([active(), done]);
    assert.equal(turn.outcome, 'protocol_error');
  });
}

test('finish completion preserves a previously reported tool error', () => {
  const start = active();
  start.step_update.tool_info.error = { message: 'fixture control refused' };
  const { messages, turn } = replay([start, completed()]);
  assert.equal(turn.toolCalls[0].errorMessage, 'fixture control refused');
  assert.equal(results(messages)[0].toolResultStatus, 'error');
});
