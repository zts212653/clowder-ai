import '../../../scripts/native-auth-boundary.test.mjs';
import '../../../scripts/native-auth-providers.test.mjs';
import { test } from 'node:test';
import { assertNativeAuthHookContract, claudeSecretHookFixture } from './helpers/native-auth-hook-contract.js';

test('the real Claude Bash effect guard preserves the native account mutation policy', () => {
  assertNativeAuthHookContract(claudeSecretHookFixture());
});
