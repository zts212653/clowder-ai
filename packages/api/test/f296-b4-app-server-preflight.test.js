import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  continuityDispositionFromProviderEvidence,
  resolveContextContinuity,
  supportsProviderContinuityPreflight,
} from '../dist/domains/cats/services/agents/invocation/context-continuity.js';

const APP_SERVER_CAPABILITY = {
  provider: 'openai',
  carrier: 'app_server',
  reportsRuntimeWindow: false,
  authoritativeUsage: false,
  usageTelemetry: 'unavailable',
  nativeWindowControl: false,
  nativeCompressionControl: false,
  observesCompression: true,
  reason: 'test',
};

const COORDINATE = {
  providerCarrier: { provider: 'codex', carrier: 'app_server' },
  invocationOrigin: 'interactive',
  routeTopology: 'independent',
};

test('binding equality alone never produces resumed', () => {
  // The pre-provider handshake knows the id we intend to request. That is not
  // evidence, so it must stay unknown until the adapter speaks.
  const handshake = resolveContextContinuity({
    capability: APP_SERVER_CAPABILITY,
    invocationId: 'inv-1',
    requestedRuntimeSessionId: 'thread-known',
    invocationOrigin: 'interactive',
    routeTopology: 'independent',
    providerPreflightAvailable: true,
  });
  assert.equal(handshake.disposition.state, 'unknown');
  assert.equal(handshake.disposition.reason, 'signal_unavailable');
  assert.ok(supportsProviderContinuityPreflight(handshake));
});

test('an app-server carrier without an adapter seam stays carrier_unsupported', () => {
  const handshake = resolveContextContinuity({
    capability: APP_SERVER_CAPABILITY,
    invocationId: 'inv-1',
    requestedRuntimeSessionId: 'thread-known',
    invocationOrigin: 'interactive',
    routeTopology: 'independent',
  });
  assert.equal(handshake.disposition.state, 'unknown');
  assert.equal(
    handshake.disposition.reason,
    'carrier_unsupported',
    'declaring the seam elsewhere must not open the carrier by itself',
  );
});

test('every verdict maps to exactly one disposition row', () => {
  const rows = [
    [{ kind: 'started', runtimeSessionId: 't1' }, 'fresh', 'no_prior_session'],
    [{ kind: 'resumed', requestedRuntimeSessionId: 't1', runtimeSessionId: 't1' }, 'resumed', 'resume_confirmed'],
    [{ kind: 'replaced', requestedRuntimeSessionId: 't1', runtimeSessionId: 't2' }, 'replaced', 'runtime_replaced'],
    [{ kind: 'mismatched', requestedRuntimeSessionId: 't1', runtimeSessionId: 't2' }, 'unknown', 'binding_mismatch'],
  ];
  for (const [evidence, state, reason] of rows) {
    const disposition = continuityDispositionFromProviderEvidence({
      evidence,
      coordinate: COORDINATE,
      invocationId: 'inv-1',
    });
    assert.equal(disposition.state, state, `${evidence.kind} → ${state}`);
    assert.equal(disposition.reason, reason, `${evidence.kind} → ${reason}`);
  }
});
