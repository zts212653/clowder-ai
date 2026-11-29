import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type RuntimeProviderProfile, validateRuntimeProviderBinding } from '../src/config/account-resolver.js';

test('a gateway template cannot hide an incompatible explicit official destination', () => {
  const account = {
    id: 'fixture-anthropic-account',
    client: 'anthropic',
    persistedClientId: 'anthropic',
    authType: 'api_key',
    apiKey: 'fixture-only-key',
    baseUrl: 'https://api.openai.com',
    envVars: { ANTHROPIC_BASE_URL: `https://gateway.example.test/\${base_model}` },
  } satisfies RuntimeProviderProfile;

  assert.match(
    validateRuntimeProviderBinding('anthropic', account, 'claude-sonnet-4-6') ?? '',
    /identity is incompatible with anthropic at official openai endpoint/,
  );
});
