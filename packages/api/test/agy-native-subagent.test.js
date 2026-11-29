import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AgyNativeProgress } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-progress.js';
import { AGY_NATIVE_READ_TOOLS } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-tools.js';
import {
  observeAgyNativeTurn,
  projectAgyNativeTurn,
} from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-turn.js';
import {
  parseAgyStreamJsonLine,
  summarizeAgyStreamJsonTurn,
} from '../dist/domains/cats/services/agents/providers/agy-stream-json-parser.js';
import { toStoredToolEvent } from '../dist/domains/cats/services/agents/routing/route-helpers.js';

const fixture = (name = 'subagent-launch-turn') =>
  readFileSync(new URL(`./fixtures/agy-stream-json/${name}.ndjson`, import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
const subagent = (events, state) =>
  events.find((event) => event.step_update?.step_type === 'subagent' && event.step_update.state === state);
const results = (messages) => messages.filter((message) => message.type === 'tool_result');

async function replay(events, declaredNativeTools) {
  const init = events[0];
  const expected = {
    agentName: init.init.agent,
    spawnCwd: init.init.cwd,
    model: init.init.model,
    permissionMode: init.init.permission_mode,
  };
  const metadata = { provider: 'google', model: init.init.model };
  const progress = new AgyNativeProgress('gemini-carbon', metadata);
  const messages = [];
  let terminalMessages;
  let turn;
  async function* stream() {
    yield* events;
  }
  for await (const observation of observeAgyNativeTurn(stream(), expected)) {
    if (observation.kind === 'init') metadata.sessionId = observation.sessionId;
    if (observation.kind === 'step') messages.push(...progress.step(observation.event));
    if (observation.kind === 'complete') {
      turn = observation.observed.turn;
      terminalMessages = projectAgyNativeTurn(
        'gemini-carbon',
        metadata,
        observation.observed,
        false,
        declaredNativeTools,
      );
      messages.push(...progress.final(terminalMessages));
    }
  }
  return { messages, terminalMessages, metadata, turn };
}

const refusal = 'JSON hook "jsonhook__cat-cafe-native-effect_PreToolUse_fixture" denied the subagent launch';

test('request-only subagent refusal preserves the failed receipt and parent reply under read-only policy', async () => {
  const events = fixture('subagent-launch-error-turn');
  subagent(events, 'ERROR').step_update.tool_info = { error: { message: refusal } };
  const { messages, terminalMessages, turn } = await replay(events, AGY_NATIVE_READ_TOOLS);
  assert.equal(messages.at(-1).errorCode, undefined);
  assert.equal(turn.toolCalls[0].output, '');
  for (const projected of [messages, terminalMessages]) {
    assert.equal(results(projected).length, 1);
    assert.equal(results(projected)[0].toolResultStatus, 'error');
    assert.equal(results(projected)[0].content, refusal);
    assert.deepEqual(projected.find((message) => message.type === 'tool_use').toolInput, {
      subagents: subagent(events, 'ACTIVE').step_update.subagent_info.subagents,
    });
    assert.equal(projected.at(-1).errorCode, undefined);
    assert.match(projected.find((message) => message.type === 'text').content, /F325-MISSING-CHILD-EXPLAINED/);
  }
});

test('sparse DONE retains ACTIVE request input without inventing launch output in either projection', async () => {
  const events = fixture();
  delete subagent(events, 'DONE').step_update.subagent_info;
  const { messages, terminalMessages, turn } = await replay(events);
  const call = turn.toolCalls.find((tool) => tool.toolName === 'invoke_subagent');
  assert.equal(call.output, '');
  assert.equal(parseAgyStreamJsonLine(JSON.stringify(subagent(events, 'ACTIVE'))).toolOutput, null);
  for (const projected of [messages, terminalMessages]) {
    const completed = results(projected).filter((message) => message.toolName === 'invoke_subagent');
    assert.equal(completed.length, 1);
    assert.equal(completed[0].content, '');
    assert.equal(completed[0].toolResultStatus, 'ok');
    const use = projected.find((message) => message.type === 'tool_use' && message.toolName === 'invoke_subagent');
    assert.deepEqual(use.toolInput, call.parameters);
    assert.equal(use.toolUseId, completed[0].toolUseId);
    assert.equal(projected.at(-1).errorCode, undefined);
  }
});

for (const partialLaunch of [false, true]) {
  test(`refusal text does not erase ${partialLaunch ? 'a partial child launch' : 'ordinary tool_info output'}`, async () => {
    const events = fixture('subagent-launch-error-turn');
    const error = subagent(events, 'ERROR').step_update;
    error.tool_info = { error: { message: refusal } };
    if (partialLaunch) {
      error.subagent_info.subagents[0].conversation_id = 'actually-started-child';
      error.tool_info.output = '';
    } else error.tool_info.output = 'actual tool output';
    const { messages, terminalMessages, turn } = await replay(events, AGY_NATIVE_READ_TOOLS);
    const expectedOutput = partialLaunch
      ? JSON.stringify({ subagents: [{ conversation_id: 'actually-started-child' }] })
      : error.tool_info.output;
    assert.equal(turn.toolCalls[0].output, expectedOutput);
    for (const projected of [messages, terminalMessages]) {
      assert.equal(results(projected)[0].content, `${expectedOutput}\n\n${refusal}`);
      assert.equal(results(projected)[0].toolResultStatus, 'error');
      assert.equal(projected.at(-1).errorCode, 'AGY_UNEXPECTED_TOOL');
    }
  });
}

test('recorded subagent launch uses ordinary tool receipts without rejecting the parent reply', async () => {
  const events = fixture();
  const { messages, metadata, turn } = await replay(events);
  assert.equal(turn.outcome, 'ok');
  assert.deepEqual(turn.anomalies, []);
  assert.equal(messages.at(-1).errorCode, undefined);
  const uses = messages.filter((message) => message.type === 'tool_use' && message.toolName === 'invoke_subagent');
  const completed = results(messages).filter((message) => message.toolName === 'invoke_subagent');
  assert.equal(uses.length, 1);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].toolUseId, uses[0].toolUseId);
  assert.equal(completed[0].toolResultStatus, 'ok');
  assert.equal(uses[0].toolInput.subagents[0].type_name, 'fixture_read_only');
  assert.equal(JSON.parse(completed[0].content).subagents[0].conversation_id, 'fixture-child-1');
  assert.equal(metadata.diagnostics.agyNative.toolResultsConfirmed, true, 'only observed tool launch completion');
  assert.equal(
    messages
      .filter((message) => message.type === 'text')
      .map((message) => message.content)
      .join(''),
    events.at(-1).result.response,
  );
});

test('subagent launch completion does not become a child-task completion or duplicate receipt', async () => {
  const events = fixture();
  const done = subagent(events, 'DONE');
  events.splice(events.indexOf(done) + 1, 0, structuredClone(done));
  const { messages } = await replay(events);
  const completed = results(messages).filter((message) => message.toolName === 'invoke_subagent');
  assert.equal(completed.length, 1);
  assert.equal(
    messages.some((message) => message.type === 'text' && message.content.includes('F325-CHILD-COMPLETED')),
    false,
  );
  assert.equal(messages.at(-1).errorCode, undefined);
});

test('recorded unsuccessful subagent launch stays a failed tool while its parent explanation is delivered', async () => {
  const { messages, metadata, turn } = await replay(fixture('subagent-launch-error-turn'));
  assert.equal(turn.outcome, 'ok');
  assert.equal(results(messages)[0].toolResultStatus, 'error');
  assert.equal(results(messages)[0].toolName, 'invoke_subagent');
  assert.equal(metadata.diagnostics.agyNative.toolResultsConfirmed, false);
  assert.equal(messages.at(-1).errorCode, undefined);
  assert.match(messages.find((message) => message.type === 'text').content, /F325-MISSING-CHILD-EXPLAINED/);
});

test('terminal SUCCESS does not confirm a subagent launch missing its DONE', async () => {
  const events = fixture().filter(
    (event) => !(event.step_update?.step_type === 'subagent' && event.step_update.state === 'DONE'),
  );
  const { messages, metadata } = await replay(events);
  assert.equal(metadata.diagnostics.agyNative.toolResultsConfirmed, false);
  assert.equal(results(messages).find((message) => message.toolName === 'invoke_subagent').toolResultStatus, 'error');
  assert.ok(messages.some((message) => message.semanticEvent?.message.includes('unconfirmed')));
});

for (const [label, patch] of [
  ['unknown subtype', { step_type: 'future_subagent' }],
  ['missing native name', { tool_name: undefined }],
  ['different native name', { tool_name: 'run_command' }],
  ['unreadable subagent info', { subagent_info: 'not an object' }],
  ['unreadable child list', { subagent_info: { subagents: 'not a list' } }],
  ['unreadable child', { subagent_info: { subagents: [null] } }],
  ['malformed error evidence', { tool_info: { error: { code: 'DENIED' } } }],
]) {
  test(`subagent compatibility does not erase ${label}`, async () => {
    const events = fixture();
    Object.assign(subagent(events, 'ACTIVE').step_update, patch);
    const { messages, metadata, turn } = await replay(events);
    assert.equal(turn.outcome, 'protocol_error');
    assert.equal(metadata.diagnostics.agyNative.toolResultsConfirmed, false);
    assert.equal(messages.at(-1).errorCode, 'AGY_NATIVE_FAILED');
    assert.equal(
      results(messages).filter((message) => message.toolName === 'invoke_subagent' && message.toolResultStatus === 'ok')
        .length,
      0,
    );
  });
}

test('a subagent launch with a matching completed parent response still qualifies retained-error recovery', async () => {
  const events = fixture();
  Object.assign(events.at(-1).result, { status: 'ERROR', error: 'prior session failure', num_turns: 2 });
  const { messages, turn } = await replay(events);
  assert.equal(turn.completedResponseStep, 8);
  assert.equal(messages.at(-1).errorCode, undefined);
});

test('subagent decoding does not override a current transport or authentication failure', async () => {
  const events = fixture();
  Object.assign(events.at(-1).result, { status: 'ERROR', error: '401 UNAUTHENTICATED', num_turns: 1 });
  const { messages } = await replay(events);
  assert.equal(messages.at(-1).errorCode, 'AGY_NATIVE_FAILED');
});

test('batch and incremental decoders retain the subagent payload as launch evidence', () => {
  const events = fixture();
  const event = parseAgyStreamJsonLine(JSON.stringify(subagent(events, 'DONE')));
  const turn = summarizeAgyStreamJsonTurn(events.map(JSON.stringify));
  assert.equal(event.stepType, 'tool');
  assert.equal(event.toolName, 'invoke_subagent');
  const child = subagent(events, 'DONE').step_update.subagent_info.subagents[0];
  assert.deepEqual(JSON.parse(event.toolOutput), {
    subagents: [
      { conversation_id: child.conversation_id, log_uri: child.log_uri, workspace_uris: child.workspace_uris },
    ],
  });
  assert.equal(turn.toolCalls.find((call) => call.toolName === 'invoke_subagent').state, 'DONE');
});

test('a long launch request does not crowd the child receipt out of persisted tool history', async () => {
  const events = fixture();
  const prompt = 'Read the repository and report the evidence. '.repeat(45);
  for (const state of ['ACTIVE', 'DONE']) {
    subagent(events, state).step_update.subagent_info.subagents[0].initial_prompt = prompt;
  }
  const { messages, terminalMessages } = await replay(events);
  for (const projected of [messages, terminalMessages]) {
    const use = projected.find((message) => message.type === 'tool_use' && message.toolName === 'invoke_subagent');
    assert.equal(use.toolInput.subagents[0].initial_prompt, prompt, 'the full request remains input');
    const result = results(projected).find((message) => message.toolName === 'invoke_subagent');
    const stored = toStoredToolEvent(result, 'fixture-parent-invocation');
    assert.match(stored.detail, /fixture-child-1/);
    const child = JSON.parse(stored.detail).subagents[0];
    assert.deepEqual(Object.keys(child).sort(), ['conversation_id', 'log_uri', 'workspace_uris']);
    assert.equal(child.conversation_id, 'fixture-child-1');
    assert.equal(stored.toolUseId, use.toolUseId);
    assert.equal(stored.status, 'ok');
    assert.equal(projected.at(-1).errorCode, undefined);
  }
});

test('Carbon shared source837 slice no longer treats the observed subagent spelling as protocol drift', async () => {
  const { messages, turn } = await replay(fixture('subagent-source837'));
  assert.equal(turn.upstreamStatus, 'SUCCESS');
  assert.deepEqual(turn.anomalies, []);
  assert.equal(turn.toolCalls.find((call) => call.stepIndex === 608).toolName, 'invoke_subagent');
  assert.equal(results(messages)[0].toolUseId, '<REDACTED_PARENT_CONVERSATION_UUID>:608');
  assert.equal(messages.at(-1).errorCode, undefined);
});
