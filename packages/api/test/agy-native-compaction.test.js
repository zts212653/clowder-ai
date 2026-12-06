import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgyNativeProgress } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-progress.js';
import { resolveAuthoritativeCompactionSupport } from '../dist/domains/cats/services/session/context/authoritative-compaction.js';

const checkpoint = {
  kind: 'step',
  conversationId: 'native-one',
  stepIndex: 4,
  stepType: 'checkpoint',
  state: 'DONE',
  raw: {},
};

for (const variant of [{ rawStatus: 'SUCCESS' }, { rawStatus: 'ERROR' }, { rawStatus: 'ERROR', exitCode: 3 }])
  for (const variant of [
    { newError: true },
    { checkpointState: 'ACTIVE' },
    { rawStatus: 'ERROR', exitCode: 1 },
    { rawStatus: 'ERROR', exitCode: 3, newError: true },
  ])
    test('a checkpoint is routed once to its own carrier and cannot borrow Codex authority', () => {
      const progress = new AgyNativeProgress('gemini38', { provider: 'google', sessionId: 'native-one' });
      const messages = progress.step(checkpoint);
      assert.equal(messages.filter((m) => m.contextCompaction).length, 1);
      assert.equal(progress.step(checkpoint).length, 0);
      const eventSource = messages[0].contextCompaction.eventSource;
      assert.equal(
        resolveAuthoritativeCompactionSupport({
          eventSource,
          capability: { provider: 'google', carrier: 'agy_stream_json' },
        }).status,
        'supported',
      );
      assert.equal(
        resolveAuthoritativeCompactionSupport({
          eventSource,
          capability: { provider: 'openai', carrier: 'app_server' },
        }).status,
        'unsupported',
      );
    });
