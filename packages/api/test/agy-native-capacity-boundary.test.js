import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgyNativeCapacityObserver } from '../dist/domains/cats/services/agents/providers/agy-native/run/agy-native-capacity-observer.js';

test('only a completed owned automatic checkpoint from a successful turn supplies evidence', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-capacity-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scope = {
    model: 'gemini-4-carbon-high',
    cliVersion: '1.5.9',
    scopeId: 'a'.repeat(64),
    directory: join(root, 'samples'),
  };
  const observer = new AgyNativeCapacityObserver(scope, 'native-id');
  const valid = {
    stepType: 'checkpoint',
    conversationId: 'native-id',
    stepIndex: 3,
    state: 'DONE',
    anomalies: [],
    usage: { inputTokens: 10_000, cacheReadTokens: 490_000 },
  };
  observer.step(valid, true);
  assert.equal(observer.commit(false), undefined, 'failed turn does not publish capacity');
  observer.step(valid, true);
  observer.step({ ...valid, state: 'ERROR' }, true);
  assert.equal(observer.commit(true), undefined, 'new evidence for the same step invalidates stale DONE');
  observer.step(valid, false);
  observer.step({ ...valid, conversationId: 'foreign-native-id' }, true);
  observer.step({ ...valid, anomalies: ['ambiguous-counter'] }, true);
  assert.equal(observer.commit(true), undefined);
  observer.step(valid, true);
  assert.equal(observer.commit(true)?.windowTokens, 500_000);
  assert.equal(new AgyNativeCapacityObserver(scope, 'native-id').current?.windowTokens, 500_000);
});
