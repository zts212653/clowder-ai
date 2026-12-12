import { describe, expect, it } from 'vitest';
import {
  isChatPathCandidate,
  isExplicitChatPathReference,
  normalizeChatLocalFileUrl,
  parseChatLineFragment,
} from '../chat-references.js';

describe('chat-references file:// URL and #L range helpers (#2355)', () => {
  it('parses single-line and line-range #L fragments into 1-based start line numbers', () => {
    expect(parseChatLineFragment('L7')).toBe(7);
    expect(parseChatLineFragment('#L7')).toBe(7);
    expect(parseChatLineFragment('L7-L9')).toBe(7);
    expect(parseChatLineFragment('#L85-L89')).toBe(85);
    expect(parseChatLineFragment('L0')).toBeNull();
    expect(parseChatLineFragment('L7-L0')).toBeNull();
    expect(parseChatLineFragment('L7-foo')).toBeNull();
    expect(parseChatLineFragment('section-heading')).toBeNull();
    expect(parseChatLineFragment(undefined)).toBeNull();
  });

  it('normalizes safe local file:/// and file://localhost/ URLs with URI decoding, Windows drive paths, and #L ranges', () => {
    expect(normalizeChatLocalFileUrl('file:///path/to/external-project/docs/report%20notes.md#L7-L9')).toBe(
      '/path/to/external-project/docs/report notes.md:7',
    );
    expect(normalizeChatLocalFileUrl('file://localhost/Users/demo/%E6%8A%A5%E5%91%8A.md#L12')).toBe(
      '/Users/demo/报告.md:12',
    );
    expect(normalizeChatLocalFileUrl('FILE://LOCALHOST/Users/demo/notes.md#heading')).toBe('/Users/demo/notes.md');
    expect(normalizeChatLocalFileUrl('file:///C:/Users/demo/docs/plan.md#L7-L9')).toBe('C:/Users/demo/docs/plan.md:7');
    expect(normalizeChatLocalFileUrl('file:///C%3A/Users/demo/docs/plan.md')).toBe('C:/Users/demo/docs/plan.md');
    expect(normalizeChatLocalFileUrl('file://localhost/D:/work/README.md#L3')).toBe('D:/work/README.md:3');
    expect(isChatPathCandidate('C:/Users/demo/docs/plan.md:7')).toBe(true);
    expect(isExplicitChatPathReference('C:/Users/demo/docs/plan.md:7')).toBe(true);
  });

  it('rejects remote hosts, credentials, ports, query strings, control chars, backslashes, UNC paths, malformed escapes, and bare roots', () => {
    const rejected = [
      'file://remote.example/share/secret.txt',
      'file://127.0.0.1/Users/demo/secret.txt',
      'file://user:pass@localhost/Users/demo/secret.txt',
      'file://user@localhost/Users/demo/secret.txt',
      'file://@localhost/Users/demo/secret.txt',
      'file://localhost:8080/Users/demo/secret.txt',
      'file:///Users/demo/file.md?foo=bar',
      'file:///Users/demo/file.md?',
      'file:///Users/demo/file%00.md',
      'file:///Users/demo/file%0a.md',
      'file:///Users/demo/file\n.md',
      'file:///C:\\Users\\demo\\file.md',
      'file:///C:%5CUsers%5Cdemo%5Cfile.md',
      'file:////remote/share/file.md',
      'file:///%2Fremote/share/file.md',
      'file:///Users/demo/%ZZ.md',
      'file:///',
      'file:///C:/',
      'file:///C:',
      'file://localhost',
      'https://example.com/file.md',
    ];
    for (const url of rejected) {
      expect(normalizeChatLocalFileUrl(url), url).toBeNull();
    }
    expect(isChatPathCandidate('file:///Users/demo/file.md')).toBe(false);
  });
});
