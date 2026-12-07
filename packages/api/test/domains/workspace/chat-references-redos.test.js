import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isChatPathCandidate, isExplicitChatPathReference } from '@cat-cafe/shared';

describe('chat-references linear-time path candidate guard (#1999)', () => {
  it('preserves valid paths and rejects adversarial backtracking payloads within budget', () => {
    for (const sample of [
      'README',
      './src/index.ts',
      'packages/shared/src/chat-references.ts:86:1',
      'docs/中文/使用指南.md',
      'src/folder with space/file.ts',
      'a//b/c.md',
    ]) {
      assert.equal(isChatPathCandidate(sample), true, `Expected valid: ${sample}`);
    }

    for (const sample of ['https://example.com/a/b', '//network/share/file', 'foo bar/baz.ts', 'src/bad"quote.ts']) {
      assert.equal(isChatPathCandidate(sample), false, `Expected invalid: ${sample}`);
    }

    for (const payload of [
      `${'a/'.repeat(32)}"`,
      `${'a/'.repeat(1000)}"`,
      `{"data":"${'abc/'.repeat(400)}==="}`,
      `${'a.'.repeat(500)}!`,
    ]) {
      const start = performance.now();
      const isCandidate = isChatPathCandidate(payload);
      const isExplicit = isExplicitChatPathReference(payload);
      const elapsedMs = performance.now() - start;

      assert.equal(typeof isCandidate, 'boolean');
      assert.equal(typeof isExplicit, 'boolean');
      assert.ok(elapsedMs < 50, `Expected <50ms for ${payload.length}-char payload, got ${elapsedMs.toFixed(2)}ms`);
    }
    assert.equal(isChatPathCandidate(`${'a/'.repeat(1000)}"`), false);
  });
});
