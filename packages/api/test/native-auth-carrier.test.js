import '../../../scripts/native-auth-boundary.test.mjs';
import '../../../scripts/native-auth-providers.test.mjs';
import { test } from 'node:test';
import { withClaudeSecretHooks } from '../dist/domains/cats/services/agents/providers/claude-secret-hook-settings.js';
import { assertNativeAuthHookContract } from './helpers/native-auth-hook-contract.js';

test('Claude native settings enforce auth policy despite operator hook disable settings', () => {
  const settings = withClaudeSecretHooks('{"disableAllHooks":true,"hooks":{"PreToolUse":[]}}');
  assertNativeAuthHookContract(settings);
});
