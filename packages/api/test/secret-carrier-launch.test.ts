import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'smol-toml';
import { loadCodexEffectGuard } from './helpers/declared-codex-exec.js';

test('Codex native launch installs both content pre-checks and exposure post checks', async (t) => {
  const { buildCodexNativeEffectGuardArgs } = await loadCodexEffectGuard(t);
  const config = buildCodexNativeEffectGuardArgs().find((arg) => arg.startsWith('hooks=')) ?? '';
  assert.match(config, /secret-native-hook\.mjs/);
  assert.match(config, /PostToolUse/);
  assert.match(config, /PreToolUse/);
});

test('Codex secret hooks run for native shell, never for an MCP tool', async (t) => {
  const { buildCodexNativeEffectGuardArgs } = await loadCodexEffectGuard(t);
  const args = buildCodexNativeEffectGuardArgs();
  const expression = args.find((arg) => arg.startsWith('hooks='));
  assert.ok(expression);
  const config = parse(expression).hooks as Record<
    string,
    Array<{ matcher: string; hooks: Array<{ command: string }> }>
  >;
  for (const event of ['PreToolUse', 'PostToolUse']) {
    const group = config[event].find((group) =>
      group.hooks.some((hook) => hook.command.includes('secret-native-hook.mjs')),
    );
    assert.ok(group);
    assert.ok(new RegExp(group.matcher).test('Bash'));
    assert.equal(new RegExp(group.matcher).test('mcp__cat-cafe-memory__cat_cafe_read_file_slice'), false);
    assert.equal(new RegExp(group.matcher).test('mcp__browser__type'), false);
  }
});
