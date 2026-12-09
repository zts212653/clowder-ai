import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

describe('F276 Memory Operations system thread', () => {
  it('creates one reusable memory_ops thread and indexes it for the owner', async () => {
    const { ensureOwnerSystemThread, ownerSystemThreadId } = await import(
      '../dist/domains/plugin/host-surface/conversation/owner-system-thread.js'
    );
    const expectedThreadId = ownerSystemThreadId('owner-1', 'memory_ops');
    const calls = [];
    const threadStore = {
      async get() {
        return null;
      },
      async ensureThread(...args) {
        calls.push(['ensure', ...args]);
      },
      async updateSystemKind(...args) {
        calls.push(['kind', ...args]);
      },
      async indexForUser(...args) {
        calls.push(['index', ...args]);
      },
    };

    assert.equal(await ensureOwnerSystemThread(threadStore, 'owner-1', 'memory_ops', '记忆整理'), expectedThreadId);
    assert.deepEqual(calls, [
      ['ensure', expectedThreadId, '记忆整理'],
      ['kind', expectedThreadId, 'memory_ops'],
      ['index', expectedThreadId, 'owner-1'],
    ]);
    assert.notEqual(ownerSystemThreadId('owner-2', 'memory_ops'), expectedThreadId);
  });
});
