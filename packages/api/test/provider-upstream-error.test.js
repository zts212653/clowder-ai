import assert from 'node:assert/strict';
import { test } from 'node:test';

const { parseProviderUpstreamError, providerModelDiagnostics } = await import(
  '../dist/domains/cats/services/agents/invocation/provider-diagnostics/provider-upstream-error.js'
);

test('extracts gateway code, HTTP status and trace id from an upstream error', () => {
  assert.deepEqual(
    parseProviderUpstreamError(
      'API Error: Invalid Argument【InferHub.invalid_argument.400】【9571ff63-b9c1-47ae-b890-c90878ac1d3b】',
    ),
    {
      providerErrorCode: 'InferHub.invalid_argument.400',
      upstreamCode: 'invalid_argument',
      httpStatus: 400,
      traceId: '9571ff63-b9c1-47ae-b890-c90878ac1d3b',
    },
  );
});

test('uses a fallback error code while keeping parsed HTTP status and trace id', () => {
  assert.deepEqual(parseProviderUpstreamError('HTTP 429 too many requests', 'PROVIDER_RATE_LIMITED'), {
    providerErrorCode: 'PROVIDER_RATE_LIMITED',
    httpStatus: 429,
  });
});

test('returns no parsed fields for an opaque provider error', () => {
  assert.deepEqual(parseProviderUpstreamError('provider exited unexpectedly'), {});
});

test('diagnostics separate a native default from unresolved or overridden model metadata', () => {
  assert.deepEqual(providerModelDiagnostics('unknown', '', 'original'), {
    providerModelSource: 'native_default',
    configuredModel: 'original',
  });
  assert.deepEqual(providerModelDiagnostics('unknown', ' unknown '), { providerModelSource: 'unresolved' });
  assert.deepEqual(providerModelDiagnostics(undefined, undefined, 'base'), {
    providerModelSource: 'member',
    providerModel: 'base',
    requestedModel: 'base',
    configuredModel: 'base',
  });
  assert.deepEqual(providerModelDiagnostics('unknown', 'selected', 'base'), {
    providerModelSource: 'execution_preference',
    providerModel: 'selected',
    requestedModel: 'selected',
    configuredModel: 'base',
  });
  assert.deepEqual(providerModelDiagnostics('reported', 'selected', 'base'), {
    providerModelSource: 'metadata',
    providerModel: 'reported',
    requestedModel: 'selected',
    configuredModel: 'base',
  });
});
