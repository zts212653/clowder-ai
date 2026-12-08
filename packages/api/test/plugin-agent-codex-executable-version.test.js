import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCompatibleCodexVersion } from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-process.js';

test('Codex accepts the minimum stable version and later native releases', () => {
  assert.equal(parseCompatibleCodexVersion('codex-cli 0.173.0\r\n'), '0.173.0');
  assert.equal(parseCompatibleCodexVersion('codex-cli 0.174.1\n'), '0.174.1');
  assert.equal(parseCompatibleCodexVersion('codex-cli 1.0.0\n'), '1.0.0');
});

test('Codex rejects older, preview, unrelated and malformed version output', () => {
  for (const output of [
    'codex-cli 0.172.99',
    'codex-cli 0.173.0-alpha.1',
    'v24.20.0',
    'launcher 9.8.7',
    'codex-cli 2.3.4 x',
  ]) {
    assert.equal(parseCompatibleCodexVersion(output), undefined, output);
  }
});
