import { describe, expect, it } from 'vitest';
import { isChatPathCandidate, isExplicitChatPathReference } from '../chat-references.js';

describe('chat-references path candidate linear-time & compatibility (#1999)', () => {
  it('preserves valid relative, absolute, Unicode, line/column, and double-slash paths', () => {
    const valid = [
      'README',
      'foo-bar_1',
      '/etc/hosts',
      '~/notes/todo.md',
      './src/index.ts',
      '../docs/guide.md',
      'packages/shared/src/chat-references.ts',
      'packages/shared/src/chat-references.ts:86:1',
      'docs/中文/使用指南.md',
      'src/folder with space/file.ts',
      'a//b/c.md',
      'file.ts',
      'file.ts:42',
      'file.ts:42:7',
      `${'a/'.repeat(32)}file.md`,
    ];
    for (const sample of valid) {
      expect(isChatPathCandidate(sample), `Expected valid path candidate: ${sample}`).toBe(true);
    }
  });

  it('rejects non-path schemes, forbidden characters, and overlong strings', () => {
    const invalid = [
      'https://example.com/a/b',
      'http://localhost:3003/chat',
      '//network/share/file',
      '#heading',
      'foo bar/baz.ts',
      'C:/Users/dev/file.ts',
      'src/bad"quote.ts',
      'src/bad|pipe.ts',
      'src/bad<angle>.ts',
      'src/bad*glob.ts',
      'src/bad?query.ts',
      'a/b\nc',
      'a/'.repeat(1025),
    ];
    for (const sample of invalid) {
      expect(isChatPathCandidate(sample), `Expected rejected path candidate: ${sample}`).toBe(false);
    }
  });

  it('rejects adversarial slash-heavy and dot-heavy payloads in linear time without backtracking', () => {
    const adversarial = [
      `${'a/'.repeat(32)}"`,
      `${'a/'.repeat(64)}"`,
      `${'a/'.repeat(1000)}"`,
      `{"data":"${'abc/'.repeat(400)}==="}`,
      `${'a.'.repeat(500)}!`,
      `/${'a.'.repeat(500)}!`,
    ];

    for (const payload of adversarial) {
      const start = performance.now();
      const isCandidate = isChatPathCandidate(payload);
      const isExplicit = isExplicitChatPathReference(payload);
      const elapsedMs = performance.now() - start;

      expect(typeof isCandidate).toBe('boolean');
      expect(typeof isExplicit).toBe('boolean');
      expect(elapsedMs).toBeLessThan(50);
    }

    expect(isChatPathCandidate(`${'a/'.repeat(32)}"`)).toBe(false);
    expect(isChatPathCandidate(`${'a/'.repeat(1000)}"`)).toBe(false);
  });
});
