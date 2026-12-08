import assert from 'node:assert/strict';
import { test } from 'node:test';
import { probeCliVersion } from '../src/domains/plugin/declared/agent-adapter-native/agent-adapter-platform-process.js';
import {
  parseClaudeStableVersion,
  resolveClaudeExecutable,
} from '../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-executable.js';

test('Claude version detection needs a stable version and its complete product banner', () => {
  for (const version of ['2.1.334', '2.1.335', '2.1.337', '2.10.0', '3.0.0']) {
    assert.equal(parseClaudeStableVersion(`${version} (Claude Code)\r\n`), version);
  }
  for (const text of [
    'v24.16.0',
    'codex-cli 3.0.0',
    '9.9.9',
    '2.1.337-beta.1 (Claude Code)',
    '2.1.337+local (Claude Code)',
    '2.01.337 (Claude Code)',
    'trace 2.1.337 (Claude Code)',
    '2.1.337 (Claude Code) unexpected',
  ]) {
    assert.equal(parseClaudeStableVersion(text), undefined, text);
  }
});

test('managed Claude admits 2.1.334 and native profiles start at 2.1.335', () => {
  assert.equal(parseClaudeStableVersion('2.1.333 (Claude Code)'), undefined);
  assert.equal(parseClaudeStableVersion('2.1.334 (Claude Code)'), '2.1.334');
  assert.equal(parseClaudeStableVersion('2.1.334 (Claude Code)', 'native-profile'), undefined);
  assert.equal(parseClaudeStableVersion('2.1.335 (Claude Code)', 'native-profile'), '2.1.335');
  assert.equal(parseClaudeStableVersion('2.2.0 (Claude Code)', 'native-profile'), '2.2.0');
});

test('a different higher-version executable cannot be admitted as Claude', async () => {
  const signal = new AbortController().signal;
  await assert.rejects(resolveClaudeExecutable(signal, process.execPath), /requires a stable Claude Code version/);
  await assert.rejects(resolveClaudeExecutable(signal, 'claude.exe'), /not an absolute path/);
});

test('the opt-in version probe uses the selected parser and excludes ambient runtime options', async (t) => {
  const saved = process.env.NODE_OPTIONS;
  t.after(() => {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
  });
  process.env.NODE_OPTIONS = '--clowder-synthetic-invalid-node-option';
  const signal = new AbortController().signal;
  assert.equal(await probeCliVersion(process.execPath, signal), undefined);
  assert.equal(
    await probeCliVersion(process.execPath, signal, (banner) => banner.trim(), { isolatedEnv: true }),
    process.version,
  );
});
