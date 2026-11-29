import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { decideNativeHookPayload } from '../../../../scripts/native-effect-target-guard.mjs';
import { nativeSecretDenial } from '../../../../scripts/native-secret-policy.mjs';

const testHostGuard = `--import=${fileURLToPath(new URL('../../scripts/public-test-external-resource-guard.mjs', import.meta.url))}`;

/** A simulated command does not inherit the Node test host's isolation loader.
 * Remove only that exact injected prefix for this synchronous pure decision.
 * The already installed network/process guard and real hook children stay intact;
 * every other loader remains evidence for the production secret policy. */
export function decideNativeHookFixture(payload, options) {
  const inherited = process.env.NODE_OPTIONS;
  const stripped =
    inherited === testHostGuard
      ? ''
      : inherited?.startsWith(`${testHostGuard} `)
        ? inherited.slice(testHostGuard.length + 1)
        : undefined;
  if (process.env.CAT_CAFE_PUBLIC_TEST_RESOURCE_SCOPE !== 'distributable' || stripped === undefined)
    return decideNativeHookPayload(payload, options);
  try {
    if (stripped) process.env.NODE_OPTIONS = stripped;
    else delete process.env.NODE_OPTIONS;
    return decideNativeHookPayload(payload, options);
  } finally {
    process.env.NODE_OPTIONS = inherited;
  }
}

/** Real hook children retain public isolation. Assert both the modeled command
 * and the full entry's composition with the independent secret policy. Under
 * the injected loader that earlier policy must still refuse outgoing senders;
 * this does not turn that refusal into an effect-parser failure. */
export function assertNativeHookFixtureResult(result, payload, expected = 'allow') {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(decideNativeHookFixture(payload, { selfHost: () => ({ confidence: 'none' }) }).decision, expected);
  const inherited = process.env.NODE_OPTIONS;
  const hostInstrumented =
    process.env.CAT_CAFE_PUBLIC_TEST_RESOURCE_SCOPE === 'distributable' &&
    (inherited === testHostGuard || inherited?.startsWith(`${testHostGuard} `));
  const secret = hostInstrumented ? nativeSecretDenial(payload) : null;
  const body = JSON.parse(result.stdout || '{}');
  const actual = body.hookSpecificOutput?.permissionDecision ?? body.decision ?? 'allow';
  assert.equal(actual, secret ? 'deny' : expected, result.stdout);
  if (secret) assert.ok(JSON.stringify(body).includes(secret), 'the real hook must retain the secret refusal reason');
}
