import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transformAcpEvent } from '../dist/domains/cats/services/agents/providers/acp/acp-event-transformer.js';
import { projectAgyNativeTurn } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-turn.js';
import { AgyNativeRunOutput } from '../dist/domains/cats/services/agents/providers/agy-native/run/agy-native-run-output.js';
import { summarizeAgyStreamJsonTurn } from '../dist/domains/cats/services/agents/providers/agy-stream-json-parser.js';
import { extractTranscriptUsage } from '../dist/domains/cats/services/agents/providers/BgTranscriptEventConsumer.js';
import { transformClaudeEvent } from '../dist/domains/cats/services/agents/providers/claude-ndjson-parser.js';
import { MEMBER, memberWorld } from './helpers/watcher-member-world.js';

const usage = (input, cache = 0) => ({ input_tokens: input, cache_read_tokens: cache, output_tokens: 2 });
const step = (index, value, extra = {}) => ({
  event: 'step_update',
  step_update: {
    conversation_id: 'native-session',
    step_index: index,
    state: 'DONE',
    step_type: 'agent_response',
    text_delta: 'done',
    ...(value === undefined ? {} : { usage: value }),
    ...extra,
  },
});
const turn = (steps) =>
  summarizeAgyStreamJsonTurn(
    [
      ...steps,
      { event: 'result', result: { conversation_id: 'native-session', status: 'SUCCESS', response: 'done' } },
    ].map(JSON.stringify),
  );
const observe = (value) => ({ sessionId: 'native-session', turn: value, transportError: null });

async function nextSession(events) {
  const f = await memberWorld();
  f.service.invoke = async function* () {
    yield* events;
  };
  const first = await f.run();
  f.service.invoke = async function* (_prompt, options) {
    yield {
      type: 'session_init',
      catId: MEMBER,
      sessionId: options.sessionId ?? 'fresh-native',
      timestamp: Date.now(),
    };
    yield { type: 'done', catId: MEMBER, timestamp: Date.now() };
  };
  const second = await f.run({
    previous: {
      cutoffAt: f.source.responseSettlement.settledAt,
      settledReplyIds: [],
      sessionId: first.sessionId,
      contextInputTokens: first.contextInputTokens,
    },
    sealing: {
      studyId: 'test',
      controlRevision: 1,
      group: 'sealing',
      thresholdTokens: 150000,
      admittedAt: Date.now(),
      endsAt: Date.now() + 60000,
    },
  });
  return { first, second };
}

for (const [name, latest, expected] of [
  ['missing usage', undefined, null],
  ['missing cache component', { input_tokens: 30000, output_tokens: 2 }, null],
  ['invalid component', usage(30000, -1), null],
  ['complete low input', usage(30000, 20000), 50000],
  ['complete high input', usage(100000, 60000), 160000],
]) {
  test(`AGY actual model step ${name}: projection, member observation and next admission agree`, async () => {
    const parsed = turn([step(40, usage(100000, 60000)), step(42, latest)]);
    const metadata = { provider: 'google', model: 'synthetic' };
    const events = projectAgyNativeTurn(MEMBER, metadata, observe(parsed), false);
    const { first, second } = await nextSession(events);
    assert.equal(parsed.outcome, 'ok');
    assert.equal(first.contextInputTokens, expected);
    assert.equal(second.sessionId === first.sessionId, expected === null || expected < 150000);
    assert.ok(metadata.usage.inputTokens >= 160000, 'known billed input remains available independently');
    assert.equal(metadata.usage.outputTokens, latest === undefined ? 2 : 4);
  });
}

test('AGY fullness follows model identity, sparse updates and later verified recovery', () => {
  const complete = step(42, usage(30000, 20000));
  for (const missing of [undefined, {}, usage(NaN), usage(-1), usage(1.5), usage(1, Number.MAX_SAFE_INTEGER)]) {
    assert.equal(turn([step(40, usage(160000)), step(42, missing)]).lastTurnInputTokens, null);
    assert.equal(turn([step(40, usage(160000)), step(42, missing), step(44, usage(40000))]).lastTurnInputTokens, 40000);
  }
  assert.equal(
    turn([complete, step(42, undefined)]).lastTurnInputTokens,
    50000,
    'same-request sparse completion retains evidence',
  );
  assert.equal(
    turn([complete, step(42, usage(-1))]).lastTurnInputTokens,
    null,
    'explicit invalidation clears even on the same step',
  );
  assert.equal(turn([complete, step(42, {})]).lastTurnInputTokens, null);
  assert.equal(
    turn([complete, step(40, usage(160000))]).lastTurnInputTokens,
    50000,
    'late older-step usage cannot become latest',
  );
  assert.equal(
    turn([complete, step(43, undefined, { step_type: 'tool', tool_name: 'finish' })]).lastTurnInputTokens,
    50000,
  );
  assert.equal(turn([step(42, usage(0))]).lastTurnInputTokens, 0);
});

test('AGY a later turn with no telemetry clears fullness while keeping invocation known billing', () => {
  const output = new AgyNativeRunOutput(MEMBER, { provider: 'google', model: 'synthetic' }, []);
  output.result(observe(turn([step(40, usage(160000))])));
  const missing = observe(turn([step(42, undefined)]));
  output.result(missing);
  const done = output.finish(missing).at(-1);
  assert.equal(done.type, 'done');
  assert.equal(done.metadata.usage.lastTurnInputTokens, undefined);
  assert.equal(done.metadata.usage.inputTokens, 160000);
});

const claudeUsage = (input, read = 0, create = 0) => ({
  input_tokens: input,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: create,
});
const claudeState = () => ({
  currentMessageId: undefined,
  partialTextMessageIds: new Set(),
  lastTurnInputTokens: undefined,
  thinkingBuffer: '',
});
const claudeEvent = (state, type, value) =>
  transformClaudeEvent(
    {
      type: 'stream_event',
      event: type === 'message_start' ? { type, message: { id: 'model-step', usage: value } } : { type, usage: value },
    },
    MEMBER,
    state,
  );

test('Claude CLI/SDK shared parser requires all context components, replaces newer evidence and recovers', () => {
  for (const value of [
    undefined,
    { input_tokens: 30000 },
    claudeUsage(-1),
    claudeUsage(1.5),
    claudeUsage(1, Number.MAX_SAFE_INTEGER),
  ]) {
    const state = claudeState();
    claudeEvent(state, 'message_start', claudeUsage(100000, 60000));
    assert.equal(state.lastTurnInputTokens, 160000);
    claudeEvent(state, 'message_start', value);
    assert.equal(state.lastTurnInputTokens, undefined);
    claudeEvent(state, 'message_delta', claudeUsage(30000, 20000));
    assert.equal(state.lastTurnInputTokens, 50000);
    claudeEvent(state, 'message_delta', { output_tokens: 5 });
    assert.equal(state.lastTurnInputTokens, 50000, 'output-only delta does not assert a new input');
    claudeEvent(state, 'message_delta', { input_tokens: -1 });
    assert.equal(state.lastTurnInputTokens, undefined);
  }
  const state = claudeState();
  claudeEvent(state, 'message_start', claudeUsage(0));
  assert.equal(state.lastTurnInputTokens, 0);
});

test('Claude transcript context evidence follows the same complete-field contract without dropping billing', () => {
  const assistant = (value) => ({ type: 'assistant', message: { model: 'synthetic-fixture', usage: value } });
  for (const value of [undefined, { input_tokens: 30000 }, claudeUsage(30000, -1)]) {
    const result = extractTranscriptUsage([assistant(claudeUsage(100000, 60000)), assistant(value)]);
    assert.equal(result.lastTurnInputTokens, undefined);
    assert.ok(result.inputTokens >= 160000, 'known cumulative bill is independent of current context proof');
  }
  assert.equal(extractTranscriptUsage([assistant(claudeUsage(0))]).lastTurnInputTokens, 0);
});

test('ACP missing or invalid newer usage updates clear the member observation; later complete update recovers', async () => {
  const event = (used) =>
    transformAcpEvent(
      { sessionId: 'native', update: { sessionUpdate: 'usage_update', ...(used === undefined ? {} : { used }) } },
      MEMBER,
      { provider: 'deepseek', model: 'synthetic' },
    );
  for (const invalid of [undefined, -1, 1.5]) {
    const unknown = event(invalid);
    assert.ok(unknown, 'an unknown newer observation must still propagate');
    assert.equal(unknown.metadata.usage.lastTurnInputTokens, undefined);
    const { first, second } = await nextSession([
      event(160000),
      unknown,
      { type: 'done', catId: MEMBER, timestamp: Date.now() },
    ]);
    assert.equal(first.contextInputTokens, null);
    assert.equal(second.sessionId, first.sessionId);
  }
  const { first } = await nextSession([
    event(160000),
    event(undefined),
    event(50000),
    { type: 'done', catId: MEMBER, timestamp: Date.now() },
  ]);
  assert.equal(first.contextInputTokens, 50000);
  assert.equal(event(0).metadata.usage.lastTurnInputTokens, 0);
});
