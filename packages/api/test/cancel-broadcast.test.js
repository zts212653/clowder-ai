/**
 * Cancel broadcast integration test
 * Verifies that cancel_invocation produces correct catId-aware broadcasts.
 *
 * Tests the REAL production buildCancelMessages function (not a copy).
 * - Per-cat pending status without clearing an execution before it stops
 * - No duplicate system row: the durable response bubble owns the terminal label
 */

import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const { InvocationTracker } = await import('../dist/domains/cats/services/agents/invocation/InvocationTracker.js');
const { buildCancelMessages } = await import('../dist/infrastructure/websocket/SocketManager.js');

describe('buildCancelMessages (production function)', () => {
  test('single cat cancel: only 1 pending status with correct catId', () => {
    const tracker = new InvocationTracker();
    // start(threadId, catId, userId, catIds)
    tracker.start('t1', 'gemini', 'user1', ['gemini']);
    const result = tracker.cancel('t1', 'gemini', 'user1');
    const messages = buildCancelMessages(result);

    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'status');
    assert.equal(messages[0].catId, 'gemini');
    assert.notEqual(messages[0].isFinal, true);
  });

  test('multi-cat cancel: only N pending statuses (no duplicate system row)', () => {
    const tracker = new InvocationTracker();
    // start(threadId, catId, userId, catIds) — primary cat is opus
    tracker.start('t1', 'opus', 'user1', ['opus', 'codex', 'gemini']);
    const result = tracker.cancel('t1', 'opus', 'user1');
    const messages = buildCancelMessages(result);

    assert.equal(messages.length, 3);
    const systemInfos = messages.filter((m) => m.type === 'system_info');
    assert.equal(systemInfos.length, 0);

    // One request status per exact target, never a terminal.
    const dones = messages.filter((m) => m.type === 'status');
    assert.equal(dones.length, 3);
    assert.deepEqual(
      dones.map((d) => d.catId),
      ['opus', 'codex', 'gemini'],
    );
    assert.ok(dones.every((d) => d.isFinal !== true));
  });

  // F-parallel-cancel: when SocketManager / queue.ts scope the broadcast to the requested cat,
  // a single-cat Stop on a multi-cat batch must clear ONLY that cat — not its siblings. This is
  // the most direct cause of "取消一只两只一起取消" from the real Stop button.
  test('scoped single-cat cancel from multi-cat batch: only the requested cat gets a pending status', () => {
    const tracker = new InvocationTracker();
    tracker.startAll('t1', ['opus', 'codex', 'gemini'], 'user1');
    const result = tracker.cancel('t1', 'codex', 'user1');
    // result.catIds carries the whole batch [opus,codex,gemini]; SocketManager scopes to [codex].
    const scopedResult = { ...result, catIds: ['codex'] };
    const messages = buildCancelMessages(scopedResult);
    const dones = messages.filter((m) => m.type === 'status');
    assert.equal(dones.length, 1, 'only the requested cat gets a pending status');
    assert.equal(dones[0].catId, 'codex');
  });

  test('an empty tracker batch does not invent a default broadcast target', () => {
    const tracker = new InvocationTracker();
    // start(threadId, catId, userId) — no catIds
    tracker.start('t1', 'opus', 'user1');
    const result = tracker.cancel('t1', 'opus', 'user1');
    const messages = buildCancelMessages(result);

    assert.deepEqual(result.catIds, []);
    assert.deepEqual(messages, []);
  });

  test('failed cancel: no messages', () => {
    const result = { cancelled: false, catIds: [] };
    const messages = buildCancelMessages(result);
    assert.equal(messages.length, 0);
  });

  test('cancelled with unknown catId still produces messages (F32-a: any string is valid catId)', () => {
    // F32-a: createCatId accepts any non-empty string, so unknown catId no longer throws
    const result = { cancelled: true, catIds: ['unknown-cat'] };
    const messages = buildCancelMessages(result);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'status');
    assert.equal(messages[0].catId, 'unknown-cat');
  });

  test('attaches exact executionId as invocationId when tracker slot owns a bound execution, and never invents one otherwise', () => {
    const tracker = new InvocationTracker();
    tracker.start('t1', 'opus', 'user1', ['opus'], 'exec-bound-1');
    const exactResult = tracker.cancel('t1', 'opus', 'user1');
    const exactMessages = buildCancelMessages(exactResult);
    assert.equal(exactMessages.length, 1);
    assert.equal(exactMessages[0].catId, 'opus');
    assert.equal(exactMessages[0].invocationId, 'exec-bound-1');

    tracker.start('t2', 'opus', 'user1', ['opus'], 'exec-all-1');
    tracker.start('t2', 'codex', 'user1', ['codex']);
    const allResult = tracker.cancelAll('t2', 'user1', 'cancel_all');
    const allMessages = buildCancelMessages({
      cancelled: true,
      catIds: [...allResult.catIds, 'recovered-lock-cat'],
      executionIdByCatId: allResult.executionIdByCatId,
    });
    const byCat = Object.fromEntries(allMessages.map((m) => [m.catId, m.invocationId]));
    assert.equal(byCat.opus, 'exec-all-1');
    assert.equal(byCat.codex, undefined);
    assert.equal(byCat['recovered-lock-cat'], undefined);
  });
});
