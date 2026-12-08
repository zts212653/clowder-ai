import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildClaudeEnvOverrides } from '../src/config/claude-cli-launch.js';

const callbackEnv = {
  CAT_CAFE_ANTHROPIC_PROFILE_MODE: 'api_key',
  CAT_CAFE_ANTHROPIC_API_KEY: 'fixture-not-a-real-key',
  CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE: 'glm-5.3-flash',
};

test('only valid native token counts and plain custom model IDs receive the window override', () => {
  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) {
    assert.equal(
      buildClaudeEnvOverrides(callbackEnv, {
        contextNativeWindowTokens: value,
      }).CLAUDE_CODE_MAX_CONTEXT_TOKENS,
      undefined,
      String(value),
    );
  }
  for (const model of [
    'claude-sonnet-4-6',
    'CLAUDE-SONNET-4-6',
    'sonnet',
    'opus',
    'anthropic/claude-opus-4-8',
    'glm-5[1m]',
  ]) {
    assert.equal(
      buildClaudeEnvOverrides(
        { ...callbackEnv, CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE: model },
        {
          contextNativeWindowTokens: 1_000_000,
        },
      ).CLAUDE_CODE_MAX_CONTEXT_TOKENS,
      undefined,
      model,
    );
  }
  assert.equal(
    buildClaudeEnvOverrides(callbackEnv, {
      contextNativeWindowTokens: 1_000_000,
    }).CLAUDE_CODE_MAX_CONTEXT_TOKENS,
    '1000000',
  );
  assert.equal(
    buildClaudeEnvOverrides(
      { ...callbackEnv, CAT_CAFE_ANTHROPIC_PROFILE_MODE: 'subscription' },
      {
        contextNativeWindowTokens: 1_000_000,
      },
    ).CLAUDE_CODE_MAX_CONTEXT_TOKENS,
    undefined,
  );
});
