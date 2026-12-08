import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isConfirmedNativeAuthFailure } from '../dist/domains/cats/services/agents/invocation/native-auth-continuation.js';

const base = {
  type: 'error',
  errorCode: 'AGY_NATIVE_FAILED',
  metadata: {
    cliDiagnostics: { reasonCode: 'auth_failed', debugRef: { exitCode: 3, signal: null } },
    diagnostics: {
      agyNative: {
        upstreamStatus: 'ERROR',
        outcome: 'error',
        toolResultsConfirmed: true,
        upstreamUnauthenticated: true,
        deniedActions: [],
        unknownEvents: [],
      },
    },
  },
};

test('exact terminal authentication failure requires owned, completed effect evidence', () => {
  assert.equal(isConfirmedNativeAuthFailure(base), true);
  for (const changed of [
    { upstreamStatus: 'SUCCESS' },
    { outcome: 'canceled' },
    { toolResultsConfirmed: false },
    { upstreamUnauthenticated: false },
    { deniedActions: ['write_file'] },
    { deniedActions: null },
    { unknownEvents: ['unrecognized-record'] },
    { unknownEvents: null },
  ]) {
    const message = structuredClone(base);
    Object.assign(message.metadata.diagnostics.agyNative, changed);
    assert.equal(isConfirmedNativeAuthFailure(message), false, JSON.stringify(changed));
  }
});

test('an error label, cancellation, or unverifiable transport cannot authorize a continuation', () => {
  for (const changed of [
    { type: 'tool_result' },
    { errorCode: 'AGY_CANCELLED' },
    { errorCode: 'AGY_PERMISSION_DENIED' },
    { metadata: undefined },
    { metadata: { cliDiagnostics: base.metadata.cliDiagnostics } },
  ]) {
    assert.equal(isConfirmedNativeAuthFailure({ ...base, ...changed }), false);
  }
  for (const debugRef of [
    { exitCode: null, signal: 'SIGTERM' },
    { exitCode: 1, signal: null },
  ]) {
    const message = structuredClone(base);
    message.metadata.cliDiagnostics.debugRef = debugRef;
    assert.equal(isConfirmedNativeAuthFailure(message), false);
  }
});
