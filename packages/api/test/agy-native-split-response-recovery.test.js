import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isConfirmedNativeAuthFailure } from '../dist/domains/cats/services/agents/invocation/native-auth-continuation.js';
import { projectAgyNativeTurn } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-turn.js';
import { summarizeAgyStreamJsonTurn } from '../dist/domains/cats/services/agents/providers/agy-stream-json-parser.js';

// Source100's ordered shape, synthetic public fixture text, no private transcript dependency.
const fixture = () =>
  readFileSync(new URL('./fixtures/agy-stream-json/recovered-split-response.ndjson', import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
const session = 'split-response-session';
const model = 'gemini-3.8-flash-high';
const extraStep = (step_index, step_type, fields = {}) => ({
  event: 'step_update',
  step_update: { conversation_id: session, step_index, step_type, state: 'DONE', ...fields },
});
function project(events, { transportError = null, cancelled = false } = {}) {
  const turn = summarizeAgyStreamJsonTurn(events.map(JSON.stringify));
  const metadata = { provider: 'google', model };
  const messages = projectAgyNativeTurn('gemini38', metadata, { sessionId: session, turn, transportError }, cancelled);
  return { turn, metadata, messages };
}

test('a recovered error qualifies the entire ordered, completed split response', () => {
  const events = fixture();
  const { turn, metadata, messages } = project(events);
  assert.equal(turn.completedResponseStep, 4);
  assert.deepEqual(turn.recoveredErrorSteps, [1]);
  assert.equal(metadata.diagnostics.agyNative.upstreamStatus, 'ERROR');
  assert.equal(metadata.diagnostics.agyNative.outcome, 'ok');
  assert.equal(messages.at(-1).errorCode, undefined);
  assert.equal(messages.find((m) => m.type === 'text').content, events.at(-1).result.response);
});

function revisitedResponse(higherState = 'DONE') {
  const events = fixture();
  events.splice(4, 1); // Only one response identity remains, before the higher tool index.
  events[3].step_update.state = higherState;
  events.at(-1).result.response = events[2].step_update.text_delta;
  events.splice(-1, 0, extraStep(2, 'agent_response'));
  return events;
}

for (const state of ['DONE', 'ACTIVE']) {
  test(`a revisited single response cannot recover an error after a higher ${state} step`, () => {
    const { turn, messages } = project(revisitedResponse(state));
    assert.equal(turn.lastStepIndex, 2, 'retain actual observation order for diagnosis');
    assert.equal(turn.completedResponseStep, null);
    assert.deepEqual(turn.recoveredErrorSteps, []);
    assert.equal(messages.at(-1).errorCode, 'AGY_NATIVE_FAILED');
  });
}

test('a revisited checkpoint cannot recover an error after a higher tool index', () => {
  const events = revisitedResponse();
  events[2] = extraStep(2, 'checkpoint');
  events[4] = extraStep(2, 'checkpoint');
  events.at(-1).result.response = '';
  const turn = summarizeAgyStreamJsonTurn(events.map(JSON.stringify));
  assert.equal(turn.completedCompactionStep, null);
  assert.deepEqual(turn.recoveredErrorSteps, []);
  const messages = projectAgyNativeTurn(
    'gemini38',
    { provider: 'google', model },
    { sessionId: session, turn, transportError: null },
    false,
    undefined,
    true,
  );
  assert.equal(messages.at(-1).errorCode, 'AGY_NATIVE_FAILED');
});

test('an orphan marker cannot prove reply completion after the response index rolls back', () => {
  const events = revisitedResponse();
  events[1] = extraStep(1, 'unknown', { duration_seconds: 0.1 });
  Object.assign(events.at(-1).result, { status: 'SUCCESS', error: undefined });
  const { turn, metadata, messages } = project(events);
  assert.equal(turn.outcome, 'protocol_error');
  assert.equal(turn.completedResponseStep, null);
  assert.equal(metadata.diagnostics.agyNative.toolResultsConfirmed, false);
  assert.equal(messages.at(-1).errorCode, 'AGY_NATIVE_FAILED');
});

test('a duplicate DONE at the actual highest response index still proves recovery', () => {
  const events = fixture();
  events.splice(-1, 0, extraStep(4, 'agent_response'));
  const { turn, messages } = project(events);
  assert.equal(turn.completedResponseStep, 4);
  assert.deepEqual(turn.recoveredErrorSteps, [1]);
  assert.equal(messages.at(-1).errorCode, undefined);
});

for (const [label, mutate] of [
  [
    'unfinished final',
    (e) => {
      e[4].step_update.state = 'ACTIVE';
    },
  ],
  [
    'unfinished prefix',
    (e) => {
      e[2].step_update.state = 'ACTIVE';
    },
  ],
  [
    'response mismatch',
    (e) => {
      e.at(-1).result.response += 'unobserved';
    },
  ],
  [
    'late error',
    (e) => {
      e.splice(-1, 0, extraStep(5, 'error_message'));
    },
  ],
  [
    'failed current response',
    (e) => {
      e[4].step_update.state = 'ERROR';
    },
  ],
  [
    'unknown identity',
    (e) => {
      e[3].step_update.step_type = 'future_unknown_step';
    },
  ],
  [
    'prefix before input',
    (e) => {
      e[0].step_update.step_index = 2;
      e[2].step_update.step_index = 0;
    },
  ],
  [
    'response revisited out of order',
    (e) => {
      e.splice(-1, 0, extraStep(2, 'agent_response'));
    },
  ],
  [
    'current authentication failure',
    (e) => {
      e.splice(1, 1);
      e.at(-1).result.error = '401 UNAUTHENTICATED';
    },
  ],
]) {
  test(`split-response recovery preserves failure: ${label}`, () => {
    const events = fixture();
    mutate(events);
    const { messages } = project(events);
    assert.ok(messages.at(-1).errorCode);
    assert.equal(isConfirmedNativeAuthFailure(messages.find((m) => m.type === 'error')), false);
  });
}

for (const [label, options, expected] of [
  ['transport failed', { transportError: 'fixture CLI exited nonzero' }, 'AGY_NATIVE_FAILED'],
  ['cancelled', { cancelled: true }, 'AGY_CANCELLED'],
]) {
  test(`a complete split response cannot clear ${label}`, () => {
    assert.equal(project(fixture(), options).messages.at(-1).errorCode, expected);
  });
}

test('a denied action with no final response remains denied', () => {
  const events = fixture();
  Object.assign(events.at(-1).result, {
    status: 'SUCCESS',
    response: '',
    error: undefined,
    denied_actions: [{ action: 'run_command' }],
  });
  assert.equal(project(events).messages.at(-1).errorCode, 'AGY_PERMISSION_DENIED');
});
