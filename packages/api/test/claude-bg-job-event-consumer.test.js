import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JobEventConsumer } from '../dist/domains/cats/services/agents/providers/JobEventConsumer.js';

function fixture(t, stateJson, timeline) {
  const jobsDir = mkdtempSync(join(tmpdir(), 'cat-cafe-bg-job-consumer-'));
  t.after(() => rmSync(jobsDir, { recursive: true, force: true }));
  const shortId = 'beef1234';
  const jobDir = join(jobsDir, shortId);
  mkdirSync(jobDir);
  writeFileSync(join(jobDir, 'state.json'), stateJson);
  if (timeline) writeFileSync(join(jobDir, 'timeline.jsonl'), `${timeline.join('\n')}\n`);
  return new JobEventConsumer(shortId, { jobsDir });
}

test('the background job timeline skips malformed JSON lines without losing valid events', async (t) => {
  const consumer = fixture(t, '{"state":"done"}', [
    '{"at":"2026-05-14T00:00:00Z","state":"working","text":"first"}',
    'NOT_JSON_LINE_SHOULD_BE_SKIPPED',
    '{"at":"2026-05-14T00:00:01Z","state":"done","text":"second"}',
    '{"truncated":',
    '{"at":"2026-05-14T00:00:02Z","state":"done","text":"third"}',
  ]);
  const events = await consumer.readTimeline();
  assert.deepEqual(
    events.map((event) => event.text),
    ['first', 'second', 'third'],
  );
});

test('reading partially written background job state returns null', async (t) => {
  const consumer = fixture(t, '{"state":"working","detail":"');
  assert.equal(await consumer.readState(), null);
});

test('the default background job poll returns immediately once it finds terminal state', async (t) => {
  const consumer = fixture(t, '{"state":"done","output":{"result":"ok"}}');
  const startedAt = Date.now();
  const state = await consumer.waitForTerminal({ pollMs: 50 });
  assert.equal(state.state, 'done');
  assert.ok(Date.now() - startedAt < 2_000, 'an existing terminal state should resolve without waiting for timeout');
});

test('the background job poll honors AbortSignal promptly', async (t) => {
  const consumer = fixture(t, '{"state":"working","output":{"result":null}}');
  const startedAt = Date.now();
  await assert.rejects(() => consumer.waitForTerminal({ signal: AbortSignal.timeout(100), pollMs: 50 }), /aborted/);
  assert.ok(Date.now() - startedAt < 1_000, 'a cancelled poll should not wait for terminal job state');
});
