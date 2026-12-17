import assert from 'node:assert/strict';
import test from 'node:test';
import { excerptSanitizedStderr } from '../../dist/utils/sanitize-cli-stderr.js';

test('diagnostic excerpts remain display-only and remove the supplied secret', () => {
  const detail = 'recent Pi CLI diagnostics: benign mcp capacity status; api_key=secret-diagnostic-token';
  const safe = excerptSanitizedStderr(detail, { edge: 'head', maxLength: 120 });
  assert.match(safe, /recent Pi CLI diagnostics/);
  assert.doesNotMatch(safe, /secret-diagnostic-token/);
});

test('新旧 ACP 错误码在真实消费者中均保持普通 error/failed，不成为路由恢复信号', async () => {
  const { projectInvocationTerminalEvidence } = await import(
    '../../dist/domains/cats/services/session/InvocationTrajectoryProjector.js'
  );
  const { resolveResponseTerminal } = await import(
    '../../dist/domains/cats/services/agents/routing/response-terminal.js'
  );
  const { classifyRoutingDispatchFailure } = await import(
    '../../dist/domains/routing-context/RoutingDispatchSignalContract.js'
  );
  const { projectSessionEvent } = await import(
    '../../dist/domains/cats/services/agents/session-contract/event-projection.js'
  );

  for (const code of ['prompt_failure', 'mcp_pollution', 'model_capacity', 'credential_missing']) {
    const event = { type: 'error', errorCode: code };
    assert.deepEqual(projectInvocationTerminalEvidence(event), { status: 'error', reason: code });
    assert.deepEqual(resolveResponseTerminal({ aborted: false, failed: true, errorCode: code }), {
      status: 'failed',
      reason: code,
    });
    assert.equal(classifyRoutingDispatchFailure({ providerErrorCode: code }), undefined);
    const [projected] = projectSessionEvent(
      { type: 'error', code, message: 'isolated ACP failure' },
      { catId: 'acp-cred-fixture', metadata: { provider: 'acp' } },
    );
    assert.equal(projected.type, 'error');
    assert.equal(projected.errorCode, code);
  }
});
