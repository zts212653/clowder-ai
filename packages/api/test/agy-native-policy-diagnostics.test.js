import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isConfirmedNativeAuthFailure } from '../dist/domains/cats/services/agents/invocation/native-auth-continuation.js';
import { projectAgyNativeTurn } from '../dist/domains/cats/services/agents/providers/agy-native/agy-native-turn.js';
import { summarizeAgyStreamJsonTurn } from '../dist/domains/cats/services/agents/providers/agy-stream-json-parser.js';
import { buildCliDiagnostics } from '../dist/utils/cli-diagnostics.js';

// Exact provider wording from human3195's two AGY failures; no model or private reasoning needed.
const policyError =
  'Your previous response was blocked by content safety filters\nOutput retries exhausted after 4 attempts';
const summary = '上游内容安全策略拦截了本次调用';

test('AGY policy rejection is classified, humanized, bounded and sanitized', () => {
  const diagnostics = buildCliDiagnostics({
    rawText: `${policyError}\nAuthorization: Bearer fixture-secret-do-not-expose\nconfig=/srv/private/session.json`,
    debugRef: { command: 'agy', exitCode: 3, signal: null, invocationId: 'policy-fixture' },
  });
  assert.equal(diagnostics.reasonCode, 'upstream_policy_reject');
  assert.equal(diagnostics.publicSummary, summary);
  assert.match(diagnostics.safeExcerpt, /Output retries exhausted after 4 attempts/);
  assert.doesNotMatch(diagnostics.safeExcerpt, /fixture-secret-do-not-expose|\/srv\/private/);
  assert.doesNotMatch(diagnostics.publicHint, /换.*provider|重试 prompt|Google|Anthropic/);
});

for (const cancelled of [false, true]) {
  test(`classified transport cannot override permission/cancellation: cancelled=${cancelled}`, () => {
    const transportError = 'CLI 异常退出 (code: 3, signal: none)';
    const turn = summarizeAgyStreamJsonTurn([
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'policy-session',
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'run_command' }],
        },
      }),
    ]);
    const failure = projectAgyNativeTurn(
      'gemini38',
      { provider: 'google', model: 'fixture' },
      {
        sessionId: 'policy-session',
        turn,
        transportError,
        cliDiagnostics: buildCliDiagnostics({
          rawText: '401 UNAUTHENTICATED',
          debugRef: { command: 'agy', exitCode: 3, signal: null },
        }),
      },
      cancelled,
    ).find((message) => message.type === 'error');
    assert.ok(failure);
    assert.equal(failure.errorCode, cancelled ? 'AGY_CANCELLED' : 'AGY_PERMISSION_DENIED');
    assert.equal(
      failure.error,
      cancelled ? 'AGY native turn was cancelled before its terminal result' : transportError,
    );
    assert.equal(isConfirmedNativeAuthFailure(failure), false);
  });
}
