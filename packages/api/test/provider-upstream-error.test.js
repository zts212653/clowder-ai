import assert from 'node:assert/strict';
import { test } from 'node:test';

const { parseProviderUpstreamError } = await import(
  '../dist/domains/cats/services/agents/invocation/provider-upstream-error.js'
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
