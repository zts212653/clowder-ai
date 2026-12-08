import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transformOpenCodeEvent } from '../dist/domains/cats/services/agents/providers/opencode-event-transform.js';

test('v2 error messages survive mapping, while secrets and response bodies never surface', () => {
  const secret = ['sk', '-FixturePrivateToken01234567890123456789'].join('');
  for (const error of [
    { type: 'provider.auth', message: `401 Unauthorized ${secret}`, status: 401, response: { body: 'PRIVATE_BODY' } },
    { name: 'APIError', data: { message: `401 Unauthorized ${secret}`, statusCode: 401 }, response: 'PRIVATE_BODY' },
  ]) {
    const result = transformOpenCodeEvent({ type: 'error', error }, 'opencode');
    assert.match(result?.error ?? '', /401 Unauthorized/);
    assert.doesNotMatch(JSON.stringify(result), /FixturePrivateToken|PRIVATE_BODY/);
  }
  assert.equal(
    transformOpenCodeEvent({ type: 'error', error: { message: { private: 'PRIVATE_BODY' } } }, 'opencode')?.error,
    'opencode error',
  );
});
