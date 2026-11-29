import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runNativeAuthContinuation as run } from './helpers/native-auth-continuation-fixture.js';

test('Native multi-turn result-only 401 continues once in the same session without repeating completed work', async () => {
  const f = await run('confirmed', { multiTurn: true });
  assert.equal(f.calls, 2, JSON.stringify(f.messages.filter((message) => message.type === 'error')));
  assert.equal(f.launches.length, 2);
  assert.equal(f.factoryCalls, 1);
  assert.equal(f.effects, 'A\nB\n');
  assert.match(f.writes[0], /ORIGINAL_WORK/);
  assert.doesNotMatch(f.writes[1], /ORIGINAL_WORK/);
  assert.match(f.writes[1], /continu|继续/i);
  assert.equal(f.chain.length, 1);
  assert.equal(f.current.cliSessionId, 'same-native');
  assert.equal(
    f.messages.some((message) => message.type === 'error'),
    false,
  );
  assert.deepEqual(
    f.events.filter((event) => event.type === 'request_generation_terminal').map((event) => event.outcome),
    ['error', 'accepted'],
  );
});

test('Native multi-turn second 401 exhausts the one-continuation budget', async () => {
  const f = await run('auth-again', { multiTurn: true });
  assert.equal(f.calls, 2);
  assert.equal(f.writes.length, 2);
  assert.equal(f.effects, 'A\n');
  assert.ok(f.messages.some((message) => message.type === 'error'));
  assert.deepEqual(
    f.events.filter((event) => event.type === 'request_generation_terminal').map((event) => event.outcome),
    ['error', 'error'],
  );
});

for (const mode of ['unknown-result', 'cancelled', 'permission-auth', 'foreign-terminal-owner']) {
  test(`Native multi-turn auth continuation rejects unsafe evidence: ${mode}`, async () => {
    const f = await run(mode, { multiTurn: true });
    assert.equal(f.calls, 1);
    assert.equal(f.writes.length, 1);
    assert.equal(f.effects, 'A\n');
    assert.equal(f.events.filter((event) => event.type === 'request_generation_assembled').length, 1);
  });
}

test('Native multi-turn auth failure must be durable before any continuation launch', async () => {
  const f = await run('failure-record-unavailable', { multiTurn: true });
  assert.equal(f.calls, 1);
  assert.equal(f.writes.length, 1);
  assert.equal(f.effects, 'A\n');
  assert.ok(
    f.messages.some((message) => message.type === 'error' && message.error?.includes('fixture_transcript_unavailable')),
  );
});

for (const transportExit of [{ exitCode: 1 }, { signal: 'SIGTERM' }]) {
  test(`explicit conflicting transport evidence still refuses auth continuation: ${JSON.stringify(transportExit)}`, async () => {
    const f = await run('confirmed', { transportExit });
    assert.equal(f.calls, 1);
    assert.equal(f.writes.length, 1);
    assert.equal(f.effects, 'A\n');
    assert.ok(f.messages.some((message) => message.type === 'error'));
  });
}
