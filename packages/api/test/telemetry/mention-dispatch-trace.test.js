/**
 * F153: Cross-cat trace propagation via mention_dispatch spans.
 *
 * Covers:
 * - Callback A2A path: wrapWithDispatchSpan inserts mention_dispatch between caller and dispatched route
 * - invocationSpanRef: caller can capture invocation span reference
 */

if (!process.env.NODE_ENV) process.env.NODE_ENV = 'test';

import assert from 'node:assert/strict';
import { test } from 'node:test';

// ── Behavioral: OTel span parent-child wiring (real tracer) ───────

const { context: ctxApi, trace: traceApi } = await import('@opentelemetry/api');
const { InMemorySpanExporter, SimpleSpanProcessor, NodeTracerProvider } = await import('@opentelemetry/sdk-trace-node');

const otelExporter = new InMemorySpanExporter();
const otelProvider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(otelExporter)],
});
otelProvider.register();
const otelTracer = otelProvider.getTracer('test-mention-dispatch');

test('F153 behavioral: mention_dispatch span is child of mentioner invocation', async () => {
  otelExporter.reset();

  // Simulate: route → invocation(A) → mention_dispatch → invocation(B)
  const routeSpan = otelTracer.startSpan('cat_cafe.route');
  const routeCtx = traceApi.setSpan(ctxApi.active(), routeSpan);

  const invocationA = otelTracer.startSpan('cat_cafe.invocation', { attributes: { 'agent.id': 'opus' } }, routeCtx);
  invocationA.end();

  // mention_dispatch as child of invocation A (even though A already ended)
  const invACtx = traceApi.setSpan(ctxApi.active(), invocationA);
  const dispatchSpan = otelTracer.startSpan(
    'cat_cafe.mention_dispatch',
    {
      attributes: { 'mention.targets': 'sonnet,codex' },
    },
    invACtx,
  );

  // invocation B as child of mention_dispatch
  const dispatchCtx = traceApi.setSpan(ctxApi.active(), dispatchSpan);
  const invocationB = otelTracer.startSpan(
    'cat_cafe.invocation',
    { attributes: { 'agent.id': 'sonnet' } },
    dispatchCtx,
  );
  invocationB.end();

  dispatchSpan.end();
  routeSpan.end();

  // Verify hierarchy via exported spans
  const spans = otelExporter.getFinishedSpans();
  assert.equal(spans.length, 4);

  const route = spans.find((s) => s.name === 'cat_cafe.route');
  const invA = spans.find((s) => s.name === 'cat_cafe.invocation' && s.attributes['agent.id'] === 'opus');
  const dispatch = spans.find((s) => s.name === 'cat_cafe.mention_dispatch');
  const invB = spans.find((s) => s.name === 'cat_cafe.invocation' && s.attributes['agent.id'] === 'sonnet');

  assert.ok(route && invA && dispatch && invB, 'All 4 spans should be present');

  // Same trace
  const traceId = route.spanContext().traceId;
  assert.equal(invA.spanContext().traceId, traceId, 'invocation A same trace');
  assert.equal(dispatch.spanContext().traceId, traceId, 'dispatch same trace');
  assert.equal(invB.spanContext().traceId, traceId, 'invocation B same trace');

  // Parent-child: route → invA → dispatch → invB
  assert.equal(invA.parentSpanContext.spanId, route.spanContext().spanId, 'invocation A is child of route');
  assert.equal(
    dispatch.parentSpanContext.spanId,
    invA.spanContext().spanId,
    'mention_dispatch is child of invocation A',
  );
  assert.equal(
    invB.parentSpanContext.spanId,
    dispatch.spanContext().spanId,
    'invocation B is child of mention_dispatch',
  );
});

test('F153 behavioral: multiple mentioned cats share same dispatch parent', async () => {
  otelExporter.reset();

  const routeSpan = otelTracer.startSpan('cat_cafe.route');
  const routeCtx = traceApi.setSpan(ctxApi.active(), routeSpan);

  const invA = otelTracer.startSpan('cat_cafe.invocation', { attributes: { 'agent.id': 'opus' } }, routeCtx);
  invA.end();

  const invACtx = traceApi.setSpan(ctxApi.active(), invA);
  const dispatch = otelTracer.startSpan(
    'cat_cafe.mention_dispatch',
    {
      attributes: { 'mention.targets': 'sonnet,codex' },
    },
    invACtx,
  );
  const dispatchCtx = traceApi.setSpan(ctxApi.active(), dispatch);

  const invB = otelTracer.startSpan('cat_cafe.invocation', { attributes: { 'agent.id': 'sonnet' } }, dispatchCtx);
  invB.end();
  const invC = otelTracer.startSpan('cat_cafe.invocation', { attributes: { 'agent.id': 'codex' } }, dispatchCtx);
  invC.end();

  dispatch.end();
  routeSpan.end();

  const spans = otelExporter.getFinishedSpans();
  const dispatchSpan = spans.find((s) => s.name === 'cat_cafe.mention_dispatch');
  const sonnet = spans.find((s) => s.attributes['agent.id'] === 'sonnet');
  const codex = spans.find((s) => s.attributes['agent.id'] === 'codex');

  assert.equal(sonnet.parentSpanContext.spanId, dispatchSpan.spanContext().spanId, 'sonnet under dispatch');
  assert.equal(codex.parentSpanContext.spanId, dispatchSpan.spanContext().spanId, 'codex under dispatch');
});

test('F153 behavioral: child spans survive after parent span ends (OTel contract)', async () => {
  otelExporter.reset();

  const parent = otelTracer.startSpan('parent');
  parent.end();

  const parentCtx = traceApi.setSpan(ctxApi.active(), parent);
  const child = otelTracer.startSpan('child', {}, parentCtx);
  child.end();

  const spans = otelExporter.getFinishedSpans();
  assert.equal(spans.length, 2);
  assert.equal(
    spans.find((s) => s.name === 'child').parentSpanContext.spanId,
    spans.find((s) => s.name === 'parent').spanContext().spanId,
    'Child created after parent.end() still has correct parentSpanId',
  );
});

// ── Behavioral: high-cardinality metric allowlist guard ──────────

test('F153 P1: ALLOWED_METRIC_ATTRIBUTES excludes high-cardinality thread.id', async () => {
  const { ALLOWED_METRIC_ATTRIBUTES } = await import('../../dist/infrastructure/telemetry/metric-allowlist.js');
  const { THREAD_ID } = await import('../../dist/infrastructure/telemetry/genai-semconv.js');
  assert.equal(
    ALLOWED_METRIC_ATTRIBUTES.has(THREAD_ID),
    false,
    'ALLOWED_METRIC_ATTRIBUTES must NOT include THREAD_ID — use route span aggregates for per-thread token queries',
  );
});

// ── Behavioral: cross-route span parenting via remote context ────

test('F153 behavioral: remote parent context links child route span to caller trace', async () => {
  otelExporter.reset();

  // Simulate: route1 → invocation(A) → [callback post_message] → route2(child of A)
  const route1Span = otelTracer.startSpan('cat_cafe.route');
  const route1Ctx = traceApi.setSpan(ctxApi.active(), route1Span);

  const invA = otelTracer.startSpan('cat_cafe.invocation', { attributes: { 'agent.id': 'opus' } }, route1Ctx);

  // Capture trace context (simulating what invoke-single-cat stores in InvocationRecord)
  const callerCtx = invA.spanContext();
  invA.end();
  route1Span.end();

  // Reconstruct remote parent (simulating what AgentRouter.routeExecution does)
  const { context: ctxApiLocal, trace: traceApiLocal, TraceFlags: TF } = await import('@opentelemetry/api');
  const remoteParentCtx = traceApiLocal.setSpanContext(ctxApiLocal.active(), {
    traceId: callerCtx.traceId,
    spanId: callerCtx.spanId,
    traceFlags: TF.SAMPLED,
    isRemote: true,
  });
  const route2Span = otelTracer.startSpan('cat_cafe.route', {}, remoteParentCtx);
  const route2Ctx = traceApiLocal.setSpan(ctxApiLocal.active(), route2Span);
  const invB = otelTracer.startSpan('cat_cafe.invocation', { attributes: { 'agent.id': 'sonnet' } }, route2Ctx);
  invB.end();
  route2Span.end();

  const spans = otelExporter.getFinishedSpans();
  assert.equal(spans.length, 4);

  const route1 = spans.find((s) => s.name === 'cat_cafe.route' && !s.parentSpanContext);
  const invASpan = spans.find((s) => s.attributes['agent.id'] === 'opus');
  const route2 = spans.find((s) => s.name === 'cat_cafe.route' && s.parentSpanContext);
  const invBSpan = spans.find((s) => s.attributes['agent.id'] === 'sonnet');

  assert.ok(route1 && invASpan && route2 && invBSpan, 'All 4 spans should be present');

  // Same traceId across both routes
  const traceId = route1.spanContext().traceId;
  assert.equal(route2.spanContext().traceId, traceId, 'route2 shares same traceId as route1');
  assert.equal(invBSpan.spanContext().traceId, traceId, 'invocation B shares same traceId');

  // route2 is child of invocation A (cross-route link)
  assert.equal(
    route2.parentSpanContext.spanId,
    invASpan.spanContext().spanId,
    'route2 is child of invocation A (cross-route A2A trace link)',
  );
  // invocation B is child of route2
  assert.equal(invBSpan.parentSpanContext.spanId, route2.spanContext().spanId, 'invocation B is child of route2');
});

// ── Callback A2A: mention_dispatch span via wrapWithDispatchSpan ──

test('F153 behavioral: wrapWithDispatchSpan creates mention_dispatch as child of caller', async () => {
  otelExporter.reset();

  const callerSpan = otelTracer.startSpan('cat_cafe.invocation', { attributes: { 'agent.id': 'opus' } });
  const callerSc = callerSpan.spanContext();
  callerSpan.end();

  const { wrapWithDispatchSpan } = await import('../../dist/infrastructure/telemetry/dispatch-span.js');
  const dispatchCtx = wrapWithDispatchSpan(
    { traceId: callerSc.traceId, spanId: callerSc.spanId, traceFlags: callerSc.traceFlags },
    2,
  );

  assert.equal(dispatchCtx.traceId, callerSc.traceId, 'dispatch span shares caller traceId');
  assert.notEqual(dispatchCtx.spanId, callerSc.spanId, 'dispatch span has its own spanId');

  const spans = otelExporter.getFinishedSpans();
  const dispatch = spans.find((s) => s.name === 'cat_cafe.mention_dispatch');
  assert.ok(dispatch, 'mention_dispatch span should be created');
  assert.equal(dispatch.attributes['dispatch.target_count'], 2, 'Should record target count');
  assert.equal(dispatch.attributes['dispatch.source'], 'callback', 'Should mark source as callback');
  assert.equal(dispatch.parentSpanContext.spanId, callerSc.spanId, 'dispatch is child of caller');
});
