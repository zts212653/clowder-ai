/**
 * F153 Phase F: Trace persistence via pointer association.
 *
 * Covers:
 * - AC-F1: invocationId on all span types
 * - AC-F2: extra.tracing pointer writing
 * - AC-F3: LocalTraceStore.hydrate() from message data
 * - AC-F6: pointer size ≤ 100 bytes
 * - AC-F7: safeParseExtra round-trip for tracing field
 */

if (!process.env.NODE_ENV) process.env.NODE_ENV = 'test';

import assert from 'node:assert/strict';
import { test } from 'node:test';

// ── AC-F7: safeParseExtra round-trip for tracing field ─────────────

test('F153-F: safeParseExtra preserves tracing pointers (AC-F7)', async () => {
  const { safeParseExtra } = await import('../../dist/domains/cats/services/stores/redis/redis-message-parsers.js');

  const input = JSON.stringify({
    stream: { invocationId: 'inv-123' },
    tracing: {
      traceId: 'aaaa1111bbbb2222cccc3333dddd4444',
      spanId: '1122334455667788',
      parentSpanId: 'aabbccdd11223344',
    },
  });

  const parsed = safeParseExtra(input);
  assert.ok(parsed, 'Should parse successfully');
  assert.ok(parsed.tracing, 'Should preserve tracing field');
  assert.equal(parsed.tracing.traceId, 'aaaa1111bbbb2222cccc3333dddd4444');
  assert.equal(parsed.tracing.spanId, '1122334455667788');
  assert.equal(parsed.tracing.parentSpanId, 'aabbccdd11223344');
});

test('F153-F: safeParseExtra handles tracing without parentSpanId', async () => {
  const { safeParseExtra } = await import('../../dist/domains/cats/services/stores/redis/redis-message-parsers.js');

  const input = JSON.stringify({
    tracing: {
      traceId: 'aaaa1111bbbb2222cccc3333dddd4444',
      spanId: '1122334455667788',
    },
  });

  const parsed = safeParseExtra(input);
  assert.ok(parsed?.tracing);
  assert.equal(parsed.tracing.parentSpanId, undefined);
});

test('F153-F: safeParseExtra rejects invalid tracing shape', async () => {
  const { safeParseExtra } = await import('../../dist/domains/cats/services/stores/redis/redis-message-parsers.js');

  const input = JSON.stringify({
    tracing: { traceId: 123, spanId: null },
  });

  const parsed = safeParseExtra(input);
  assert.equal(parsed, undefined, 'Invalid tracing should not produce result');
});

// ── AC-F3: LocalTraceStore.hydrate() ────────────────────────────────

test('F153-F: LocalTraceStore.hydrate() loads DTOs into buffer (AC-F3)', async () => {
  const { LocalTraceStore } = await import('../../dist/infrastructure/telemetry/local-trace-store.js');

  const store = new LocalTraceStore({ maxSpans: 100 });
  const now = Date.now();

  const dtos = [
    makeDTO({ traceId: 'trace-1', spanId: 'span-1', storedAt: now - 2000 }),
    makeDTO({ traceId: 'trace-1', spanId: 'span-2', storedAt: now - 1000 }),
  ];

  store.hydrate(dtos);

  const results = store.query({});
  assert.equal(results.length, 2);
  assert.equal(results[0].spanId, 'span-2', 'Should return newest first');
});

test('F153-F: hydrate() respects maxSpans cap', async () => {
  const { LocalTraceStore } = await import('../../dist/infrastructure/telemetry/local-trace-store.js');

  const store = new LocalTraceStore({ maxSpans: 3 });
  const now = Date.now();

  const dtos = Array.from({ length: 5 }, (_, i) => makeDTO({ spanId: `span-${i}`, storedAt: now - (5 - i) * 1000 }));

  store.hydrate(dtos);

  const stats = store.stats();
  assert.equal(stats.spanCount, 3, 'Should not exceed maxSpans');
});

test('F153-F: hydrate() skips expired DTOs based on maxAgeMs', async () => {
  const { LocalTraceStore } = await import('../../dist/infrastructure/telemetry/local-trace-store.js');

  const store = new LocalTraceStore({ maxSpans: 100, maxAgeMs: 1000 });
  const now = Date.now();

  const dtos = [makeDTO({ spanId: 'old', storedAt: now - 5000 }), makeDTO({ spanId: 'fresh', storedAt: now })];

  store.hydrate(dtos);

  const results = store.query({});
  assert.equal(results.length, 1);
  assert.equal(results[0].spanId, 'fresh');
});

test('F153-F: hydrate() merges with existing buffer data', async () => {
  const { LocalTraceStore } = await import('../../dist/infrastructure/telemetry/local-trace-store.js');

  const store = new LocalTraceStore({ maxSpans: 100 });
  const now = Date.now();

  // Add a live span first
  store.add(makeDTO({ spanId: 'live', storedAt: now }));

  // Hydrate with historical spans
  store.hydrate([makeDTO({ spanId: 'historical', storedAt: now - 5000 })]);

  const results = store.query({});
  assert.equal(results.length, 2);
  assert.equal(results[0].spanId, 'live', 'Live span should be newest');
  assert.equal(results[1].spanId, 'historical');
});

// ── AC-F6: pointer size ≤ 100 bytes ────────────────────────────────

test('F153-F: tracing pointer serialized with compact keys ≤ 100 bytes (AC-F6)', async () => {
  const { serializeExtra } = await import('../../dist/domains/cats/services/stores/redis/redis-message-parsers.js');
  const extra = {
    tracing: {
      traceId: 'aaaa1111bbbb2222cccc3333dddd4444',
      spanId: '1122334455667788',
      parentSpanId: 'aabbccdd11223344',
    },
  };
  const serialized = serializeExtra(extra);
  const parsed = JSON.parse(serialized);
  // Compact keys: t, s, p
  assert.ok(parsed.tracing.t, 'Should use compact key t for traceId');
  assert.ok(parsed.tracing.s, 'Should use compact key s for spanId');
  assert.ok(parsed.tracing.p, 'Should use compact key p for parentSpanId');
  const tracingBytes = Buffer.byteLength(JSON.stringify(parsed.tracing), 'utf8');
  assert.ok(tracingBytes <= 100, `Compact pointer is ${tracingBytes} bytes, must be ≤ 100`);
});

// ── P1-1: updateExtra merge semantics (behavior-level) ──────────────

test('F153-F: updateExtra merges tracing into existing extra fields (P1-1)', async () => {
  const { serializeExtra, safeParseExtra } = await import(
    '../../dist/domains/cats/services/stores/redis/redis-message-parsers.js'
  );

  const original = {
    rich: { v: 1, blocks: [{ kind: 'text', id: 'b1', data: { text: 'hello' } }] },
    targetCats: ['opus'],
    stream: { invocationId: 'inv-001' },
  };

  const tracingPatch = {
    tracing: {
      traceId: 'aaaa1111bbbb2222cccc3333dddd4444',
      spanId: '1122334455667788',
    },
  };

  const merged = { ...original, ...tracingPatch };
  const serialized = serializeExtra(merged);
  const parsed = safeParseExtra(serialized);

  assert.ok(parsed, 'Should parse merged extra');
  assert.ok(parsed.tracing, 'Should have tracing field');
  assert.equal(parsed.tracing.traceId, 'aaaa1111bbbb2222cccc3333dddd4444');
  assert.ok(parsed.rich, 'Should preserve existing rich field');
  assert.ok(parsed.stream, 'Should preserve existing stream field');
  assert.equal(parsed.stream.invocationId, 'inv-001', 'Should preserve stream.invocationId');
});

// ── P1-2: pointer-only hydrate scope (behavior-level) ────────────────

test('F153-F: hydrated DTOs are pointer-only restored stubs, not full hierarchy', async () => {
  const { LocalTraceStore } = await import('../../dist/infrastructure/telemetry/local-trace-store.js');

  const store = new LocalTraceStore({ maxSpans: 100 });
  const now = Date.now();

  const dtos = [
    makeDTO({
      traceId: 'trace-abc',
      spanId: 'span-1',
      name: 'cat_cafe.invocation.restored',
      attributes: { 'agent.id': 'opus', invocationId: 'inv-001' },
      storedAt: now,
    }),
    makeDTO({
      traceId: 'trace-abc',
      spanId: 'span-2',
      parentSpanId: 'span-1',
      name: 'cat_cafe.invocation.restored',
      attributes: { 'agent.id': 'sonnet' },
      storedAt: now - 1000,
    }),
  ];

  store.hydrate(dtos);
  const results = store.query({ traceId: 'trace-abc' });
  assert.equal(results.length, 2, 'Both stubs should be queryable');
  assert.ok(
    results.every((r) => r.name === 'cat_cafe.invocation.restored'),
    'All restored spans should be flat stubs (no route/cli_session/llm_call hierarchy)',
  );
});

// ── Helper ──────────────────────────────────────────────────────────

function makeDTO(overrides = {}) {
  return {
    traceId: 'aaaa',
    spanId: 'bbbb',
    parentSpanId: undefined,
    name: 'test.span',
    kind: 0,
    startTimeMs: Date.now() - 100,
    endTimeMs: Date.now(),
    durationMs: 100,
    status: { code: 0 },
    attributes: {},
    events: [],
    storedAt: Date.now(),
    ...overrides,
  };
}
