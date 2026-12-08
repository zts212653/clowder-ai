import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'smol-toml';
import { buildCodexNativeEffectGuardArgs } from '../src/domains/cats/services/agents/providers/CodexNativeEffectGuard.js';
import { withClaudeSecretHooks } from '../src/domains/cats/services/agents/providers/claude-secret-hook-settings.js';

test('Codex native launch installs both content pre-checks and exposure post checks', () => {
  const config = buildCodexNativeEffectGuardArgs().find((arg) => arg.startsWith('hooks=')) ?? '';
  assert.match(config, /secret-native-hook\.mjs/);
  assert.match(config, /PostToolUse/);
  assert.match(config, /PreToolUse/);
});

test('Claude managed settings retain native content checks when a project supplies settings', () => {
  const settings = withClaudeSecretHooks('{"hooks":{"PreToolUse":[],"PostToolUse":[]}}');
  assert.match(settings, /secret-native-hook\.mjs/);
  assert.match(settings, /PostToolUse/);
});

test('Codex secret hooks run for native shell, never for an MCP tool', () => {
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
