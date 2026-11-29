import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WATCHER_INSTRUCTIONS } from '../../src/infrastructure/harness-eval/watcher-offline/instructions.js';
import { offlineWatcherInstructions } from '../../src/infrastructure/harness-eval/watcher-offline/native-call.js';

test('existing offline calls retain their exact role text', () => {
  assert.equal(
    offlineWatcherInstructions('test-cat', 'test-model'),
    `Identity: @test-cat; model=test-model. Role: isolated offline watcher.\n${WATCHER_INSTRUCTIONS}`,
  );
});

test('an explicit replay role replaces the old role while preserving the selected identity', () => {
  const role = '同一份材料，只比较当前说明加范围判断。';
  assert.equal(
    offlineWatcherInstructions('test-cat', 'test-model', role),
    `Identity: @test-cat; model=test-model. Role: isolated offline watcher.\n${role}`,
  );
});
