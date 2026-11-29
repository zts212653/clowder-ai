import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MEMBER, memberWorld } from './helpers/watcher-member-world.js';

async function observedMember(lastInput = 150000) {
  const f = await memberWorld();
  let fresh = 0;
  f.service.invoke = async function* (prompt, options) {
    f.invocations.push({ prompt, options });
    yield {
      type: 'session_init',
      catId: MEMBER,
      timestamp: Date.now(),
      sessionId: options.sessionId ?? `native-${++fresh}`,
    };
    yield {
      type: 'done',
      catId: MEMBER,
      timestamp: Date.now(),
      metadata: {
        provider: 'openai',
        model: 'fixture',
        usage: {
          inputTokens: 900000,
          lastTurnInputTokens: lastInput,
          outputTokens: 3,
        },
      },
    };
  };
  return f;
}
const treatment = () => ({
  studyId: 'sealing-study',
  controlRevision: 1,
  group: 'sealing',
  thresholdTokens: 150000,
  admittedAt: Date.now(),
  endsAt: Date.now() + 3600000,
});
const previous = (f, result) => ({
  cutoffAt: f.source.responseSettlement.settledAt,
  settledReplyIds: [],
  sessionId: result.sessionId,
  contextInputTokens: result.contextInputTokens,
});

test('watcher session retains actual last-input fullness separately from cumulative billed input', async () => {
  const f = await observedMember();
  const first = await f.run();
  const session = await f.sessions.get(first.sessionId);
  assert.equal(session.lastUsage?.lastTurnInputTokens, 150000);
  assert.notEqual(session.lastUsage?.lastTurnInputTokens, 900000);
});

test('a treated watcher at threshold seals before next provider and takes the real cold path', async () => {
  const f = await observedMember();
  const first = await f.run();
  const second = await f.run({ previous: previous(f, first), sealing: treatment() });
  assert.equal(second.status, 'quiet');
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal((await f.sessions.get(first.sessionId)).status, 'sealed');
  assert.equal(f.invocations[1].options.sessionId, undefined);
  assert.equal(second.context.mode, 'cold');
  assert.ok(second.context.messageCount >= 1);
  const execution = await f.executions.get(second.invocationId);
  assert.equal(execution.watcherUsage.inputTokens, 900000, 'the entire cold attempt stays billed');
  assert.equal(second.sealingReset.fromSessionId, first.sessionId);
  assert.equal(second.sealingReset.observedInputTokens, 150000);
});

test('default off and control arm keep the same native watcher history over threshold', async () => {
  for (const sealing of [undefined, { ...treatment(), group: 'control' }]) {
    const f = await observedMember(200000);
    const first = await f.run();
    const second = await f.run({ previous: previous(f, first), ...(sealing ? { sealing } : {}) });
    assert.equal(second.status, 'quiet');
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(f.invocations[1].options.sessionId, 'native-1');
    assert.equal(second.context.mode, 'hot');
  }
});

test('below threshold and unknown fullness never substitute cumulative input; home session stays active', async () => {
  for (const lastInput of [149999, undefined]) {
    const f = await observedMember(lastInput === undefined ? 150000 : lastInput);
    const first = await f.run();
    if (lastInput === undefined) await f.sessions.update(first.sessionId, { lastUsage: { inputTokens: 900000 } });
    const home = await f.sessions.getOrCreateActive({
      userId: 'watcher-owner',
      catId: MEMBER,
      threadId: f.thread.id,
    });
    const second = await f.run({
      previous: { ...previous(f, first), contextInputTokens: lastInput ?? null },
      sealing: treatment(),
    });
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.context.mode, 'hot');
    assert.equal((await f.sessions.get(home.id)).status, 'active');
  }
});

test('an unknown failed attempt clears stale fullness instead of sealing a later round from old usage', async () => {
  const f = await observedMember(200000);
  const first = await f.run();
  f.service.invoke = async function* () {
    yield { type: 'error', catId: MEMBER, error: 'provider interrupted before usage', timestamp: Date.now() };
  };
  const failed = await f.run({ previous: previous(f, first) });
  assert.equal(failed.status, 'failed');
  assert.equal((await f.sessions.get(first.sessionId)).lastUsage?.lastTurnInputTokens, undefined);
  assert.equal((await f.executions.get(failed.invocationId)).status, 'failed');
});

test('an expired admission cannot seal; an AGY pre-launch mismatch still uses the existing cold retry', async () => {
  const f = await observedMember(160000);
  const first = await f.run();
  const expired = { ...treatment(), admittedAt: 200, endsAt: 200 };
  let calls = 0;
  f.service.invoke = async function* (_prompt, options) {
    f.invocations.push({ options });
    calls++;
    if (options.sessionId) {
      yield {
        type: 'error',
        catId: MEMBER,
        errorCode: 'AGY_NATIVE_RESUME_MISMATCH',
        error: 'Native binding unavailable',
        metadata: { diagnostics: { agyNative: { resumeMismatchPhase: 'pre_launch' } } },
        timestamp: Date.now(),
      };
      return;
    }
    yield { type: 'session_init', catId: MEMBER, sessionId: 'retry-native', timestamp: Date.now() };
    yield {
      type: 'done',
      catId: MEMBER,
      timestamp: Date.now(),
      metadata: {
        provider: 'google',
        model: 'fixture',
        usage: { inputTokens: 33, lastTurnInputTokens: 33, outputTokens: 1 },
      },
    };
  };
  const second = await f.run({ previous: previous(f, first), sealing: expired });
  assert.equal(second.status, 'quiet');
  assert.equal(calls, 2, 'the expired policy leaves the old resume and its native recovery path intact');
  assert.equal(second.sealingReset, undefined);
  assert.equal(second.context.mode, 'cold');
  assert.equal(f.invocations[1].options.sessionId, 'native-1');
  assert.equal(f.invocations[2].options.sessionId, undefined);
  assert.equal((await f.sessions.get(second.sessionId)).lastUsage.lastTurnInputTokens, 33);
});

test('a failed optional cache write preserves success, records unknown, and cannot reuse stale fullness after recovery', async () => {
  const f = await observedMember(200000);
  const first = await f.run();
  const update = f.sessions.update.bind(f.sessions);
  f.sessions.update = async (id, patch) => {
    if (Object.hasOwn(patch, 'lastUsage')) throw new Error('optional cache unavailable');
    return update(id, patch);
  };
  const second = await f.run({ previous: previous(f, first) });
  assert.equal(second.status, 'quiet');
  assert.equal((await f.executions.get(second.invocationId)).status, 'succeeded');
  assert.equal((await f.executions.get(second.invocationId)).watcherUsage.inputTokens, 900000);
  assert.equal(second.contextInputTokens, null);
  assert.equal(second.contextInputError, 'watcher_context_usage_not_durable');
  assert.equal(
    (await f.sessions.get(first.sessionId)).lastUsage.lastTurnInputTokens,
    200000,
    'the stale optional cache remains deliberately present',
  );
  f.sessions.update = update;
  const third = await f.run({ previous: previous(f, second), sealing: treatment() });
  assert.equal(
    third.sessionId,
    first.sessionId,
    'the latest member evidence is unknown; the old cache is not policy authority',
  );
  assert.equal(third.contextInputTokens, 200000);
  const fourth = await f.run({ previous: previous(f, third), sealing: treatment() });
  assert.notEqual(fourth.sessionId, first.sessionId, 'a later proved input restores normal threshold behavior');
});
