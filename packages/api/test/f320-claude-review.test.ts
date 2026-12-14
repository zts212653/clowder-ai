import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountToRuntimeProfile, validateRuntimeProviderBinding } from '../src/config/account-resolver.js';

const token = 'sk-ant-oat01-fixture-selected-A';

test('managed Claude secrets are admitted only to the native anthropic client', () => {
  const profile = accountToRuntimeProfile(
    'fixture',
    {
      authType: 'oauth',
      clientId: 'anthropic',
      claude: { kind: 'long_lived_token' },
    },
    { accessToken: token },
  );
  assert.equal(validateRuntimeProviderBinding('anthropic', profile), null);
  for (const client of ['acp', 'catagent', 'openai', 'google', 'kimi', 'opencode'] as const)
    assert.ok(validateRuntimeProviderBinding(client, profile), `${client} must not receive the private token`);
});
