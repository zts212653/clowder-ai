import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveIsolatedTextAccount } from '../../../dist/domains/plugin/declared/agent-adapter/isolated-text-account.js';

const role = { id: 'text-role', clientId: 'openai', accountRef: 'text-account', defaultModel: 'text-alias' };
const account = {
  id: 'text-account',
  authType: 'api_key',
  protocol: 'openai',
  client: 'openai',
  apiKey: 'local-test-key',
  baseUrl: 'http://127.0.0.1:3154/gateway',
  models: ['text-model'],
  modelAliases: { 'text-alias': 'text-model' },
  envVars: { PRIVATE_UNRELATED_SETTING: 'must-not-cross' },
};

test('an isolated adapter receives only the selected API account and allowed model', () => {
  const selected = resolveIsolatedTextAccount('test-root', role, 'openai', (root, ref) => {
    assert.equal(root, 'test-root');
    assert.equal(ref, role.accountRef);
    return account;
  });
  assert.deepEqual(selected, {
    apiKey: 'local-test-key',
    baseUrl: 'http://127.0.0.1:3154/gateway',
    model: 'text-model',
  });
  assert.equal(Object.isFrozen(selected), true);
});

test('isolated text declines implicit, OAuth, mismatched, and insecure account selections', () => {
  assert.equal(
    resolveIsolatedTextAccount('test-root', { ...role, accountRef: undefined }, 'openai', () => {
      assert.fail('An unbound role must not resolve an account');
    }),
    undefined,
  );
  const disallowed = [
    { authType: 'oauth' },
    { syntheticNative: true },
    { apiKey: '' },
    { protocol: 'different' },
    { models: ['different-model'] },
    { baseUrl: 'http://gateway.example.test/messages' },
    { baseUrl: 'https://user:pass@gateway.example.test/messages' },
    { baseUrl: 'https://gateway.example.test/messages?unexpected=route' },
    { baseUrl: 'https://gateway.example.test/messages#fragment' },
  ];
  for (const override of disallowed) {
    assert.equal(
      resolveIsolatedTextAccount('test-root', role, 'openai', () => ({ ...account, ...override })),
      undefined,
    );
  }
});
