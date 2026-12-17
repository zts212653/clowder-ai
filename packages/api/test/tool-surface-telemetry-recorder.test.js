import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { toolSurfaceTelemetryEventSchema, toolSurfaceTelemetryV1Schema } from '@cat-cafe/shared';
import { createToolSurfaceDigest } from '@cat-cafe/shared/tool-surface-digest';

let createRequestGenerationRecorder;
let toToolSurfaceUsage;
let isProviderEvidenceMessage;

before(async () => {
  ({ createRequestGenerationRecorder } = await import(
    '../dist/domains/cats/services/agents/invocation/request-generation-recorder.js'
  ));
  ({ toToolSurfaceUsage, isProviderEvidenceMessage } = await import(
    '../dist/domains/cats/services/agents/invocation/tool-surface-telemetry.js'
  ));
});

function fixture(overrides = {}) {
  const appended = [];
  const active = {
    id: 'session-1',
    threadId: 'thread-1',
    catId: 'codex-sol',
    userId: 'user-1',
    seq: 0,
    status: 'active',
    cliSessionId: 'raw-provider-session-id',
  };
  const recorder = createRequestGenerationRecorder({
    invocationId: 'inv-1',
    threadId: 'thread-1',
    userId: 'user-1',
    catId: 'codex-sol',
    transcriptWriter: {
      keyedContentDigest: async () => `hmac-sha256:${'a'.repeat(64)}`,
      appendDurableEvent: async (session, event, invocationId) => {
        appended.push({ session, event, invocationId });
      },
    },
    sessionChainStore: { getActive: async () => active },
    snapshot: () => ({
      continuity: { capability: 'unknown', compactionRefs: [] },
      messageSourceRefs: [],
      nativeInstructionSourceRefs: [],
      presentations: [],
    }),
    now: () => 123,
    createId: () => '00000000-0000-4000-8000-000000000001',
    ...overrides,
  });
  return { active, appended, recorder };
}

function prepared(overrides = {}) {
  return {
    v: 1,
    message: { body: 'message' },
    nativeInstructions: [],
    runtime: { provider: 'openai', carrier: 'app_server' },
    tools: {
      finalSurface: 'unknown',
      declaredServerNames: ['cat-cafe'],
      catCafeSchemas: [
        { name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
        { name: 'list_files', input_schema: { type: 'object' } },
      ],
    },
    providerNativeVisibility: 'unsupported',
    ...overrides,
  };
}

function telemetryEvents(appended) {
  return appended.filter(({ event }) => event.type === 'tool_surface_telemetry');
}

test('recordPrepared persists a validated declared tool-surface telemetry durable event', async () => {
  const { appended, recorder } = fixture();
  await recorder.recordPrepared(prepared(), { attempt: 1 });

  const events = telemetryEvents(appended);
  assert.equal(events.length, 1);
  const parsed = toolSurfaceTelemetryEventSchema.parse(events[0].event);
  assert.equal(parsed.type, 'tool_surface_telemetry');
  assert.equal(parsed.requestGenerationId, '00000000-0000-4000-8000-000000000001');
  assert.equal(parsed.recordedAt, 123);
  const telemetry = parsed.telemetry;
  assert.equal(telemetry.surfaceStage, 'declared');
  assert.equal(telemetry.client.provider, 'openai');
  assert.equal(telemetry.client.carrier, 'app_server');
  assert.equal(telemetry.toolCount, 2);
  assert.equal(telemetry.bySource.length, 1);
  assert.equal(telemetry.bySource[0]?.source, 'cat-cafe');
  assert.equal(telemetry.bySource[0]?.measured, true);
  assert.deepEqual(telemetry.bySource[0]?.toolNames, ['list_files', 'read_file']);
  assert.equal(telemetry.coverage, 'measured');
  assert.equal(telemetry.totalSchemaBytes > 0, true);
  assert.equal(telemetry.surfaceDigest, createToolSurfaceDigest(telemetry.bySource));
  assert.equal(telemetry.routeKind, 'ordinary');
});

test('declared telemetry records ACP server declarations without inventing counts', async () => {
  const { appended, recorder } = fixture();
  await recorder.recordPrepared(
    prepared({
      tools: {
        finalSurface: 'unknown',
        declaredServerNames: [
          'cat-cafe-collab',
          'cat-cafe-memory',
          'node_repl',
          'plugin__dev.clowder.video-analysis__video-analysis-toolset',
        ],
      },
    }),
    { attempt: 1 },
  );

  const declared = telemetryEvents(appended)[0].event.telemetry;
  assert.equal(declared.coverage, 'declared_servers_only');
  assert.equal(declared.toolCount, 0, 'nothing was measured — 0 is not a fake empty surface');
  assert.equal(declared.totalSchemaBytes, 0);
  assert.deepEqual(
    declared.bySource.map(({ serverName, source, measured }) => ({ serverName, source, measured })),
    [
      { serverName: 'cat-cafe-collab', source: 'cat-cafe', measured: false },
      { serverName: 'cat-cafe-memory', source: 'cat-cafe', measured: false },
      { serverName: 'node_repl', source: 'external', measured: false },
      {
        serverName: 'plugin__dev.clowder.video-analysis__video-analysis-toolset',
        source: 'plugin',
        measured: false,
      },
    ].sort((left, right) => (left.serverName < right.serverName ? -1 : 1)),
  );
  assert.match(declared.surfaceDigest, /^sha256:[a-f0-9]{64}$/);
});

test('partial coverage when some servers are measured and others only declared', async () => {
  const { appended, recorder } = fixture();
  await recorder.recordPrepared(
    prepared({
      tools: {
        finalSurface: 'unknown',
        declaredServerNames: ['cat-cafe', 'node_repl'],
        catCafeSchemas: [{ name: 'read_file', input_schema: { type: 'object' } }],
      },
    }),
    { attempt: 1 },
  );

  const declared = telemetryEvents(appended)[0].event.telemetry;
  assert.equal(declared.coverage, 'partial');
  assert.equal(declared.toolCount, 1);
  assert.equal(declared.bySource.find((entry) => entry.serverName === 'node_repl')?.measured, false);
});

test('telemetry carries the schema-delivery client host version without raw schema content', async () => {
  const { appended, recorder } = fixture();
  await recorder.recordPrepared(
    prepared({
      tools: {
        finalSurface: 'unknown',
        catCafeSchemas: [{ name: 'read_file', description: 'raw-schema-body', input_schema: {} }],
        schemaDelivery: {
          profileClass: 'full',
          profileId: 'full',
          requestedMode: 'unknown',
          hostVersion: '2.1.247',
          fallbackReason: 'attestation_unavailable',
        },
      },
    }),
    { attempt: 1 },
  );

  const telemetry = telemetryEvents(appended)[0].event.telemetry;
  assert.equal(telemetry.client.hostVersion, '2.1.247');
  const serialized = JSON.stringify(telemetryEvents(appended));
  assert.equal(serialized.includes('raw-schema-body'), false, 'raw schema text must never persist');
  assert.equal(serialized.includes('message'), false, 'prompt bodies must never persist');
});

test('routeKind keeps normal continuation ordinary and only relaunches as recovery', async () => {
  const { appended, recorder } = fixture({
    createId: (() => {
      let n = 0;
      return () => `00000000-0000-4000-8000-00000000000${++n}`;
    })(),
  });
  await recorder.recordPrepared(prepared(), { attempt: 1 });
  await recorder.recordPrepared(prepared(), { attempt: 2, reason: 'context_window_overflow' });
  await recorder.recordPrepared(prepared(), { attempt: 3, reason: 'malformed_toolcall' });
  await recorder.recordPrepared(prepared(), { attempt: 4, reason: 'provider_continuation' });

  const stages = telemetryEvents(appended).map(({ event }) => ({
    stage: event.telemetry.surfaceStage,
    routeKind: event.telemetry.routeKind,
  }));
  assert.deepEqual(
    stages.filter(({ stage }) => stage === 'declared').map(({ routeKind }) => routeKind),
    // A normal multi-step tool continuation is not a recovery relaunch. Host-side
    // launches can never be upstream DSH `compact` summarization requests.
    ['ordinary', 'recovery', 'recovery', 'ordinary'],
  );
});

test('provider evidence excludes locally synthesized messages', () => {
  assert.equal(isProviderEvidenceMessage({ type: 'text' }), true);
  assert.equal(isProviderEvidenceMessage({ type: 'tool_use' }), true);
  // Synthetic local end/error/status/session-init messages are not provider evidence.
  assert.equal(isProviderEvidenceMessage({ type: 'session_init' }), false);
  assert.equal(isProviderEvidenceMessage({ type: 'done' }), false);
  assert.equal(isProviderEvidenceMessage({ type: 'error' }), false);
  assert.equal(isProviderEvidenceMessage({ type: 'text', metadata: { error: 'prompt_failure' } }), false);
});

test('recordObserved persists an honest provider_sent unknown for unobservable carriers', async () => {
  const { appended, recorder } = fixture();
  const commit = await recorder.recordPrepared(prepared(), { attempt: 1 });
  await recorder.recordObserved(commit, { evidenceRef: 'provider_event:inv-1:1:text:1' });

  const providerSent = telemetryEvents(appended).filter(
    ({ event }) => event.telemetry.surfaceStage === 'provider_sent',
  );
  assert.equal(providerSent.length, 1);
  const telemetry = toolSurfaceTelemetryV1Schema.parse(providerSent[0].event.telemetry);
  assert.equal(telemetry.surfaceStage, 'provider_sent');
  assert.equal(telemetry.observed, false, 'unobservable carriers must not invent provider_sent');
  assert.equal(telemetry.coverage, 'unknown');
  assert.equal(telemetry.toolCount, 0);
  assert.equal(telemetry.totalSchemaBytes, 0);
  assert.deepEqual(telemetry.bySource, []);
  assert.match(telemetry.surfaceDigest, /^sha256:[a-f0-9]{64}$/);
});

test('recordObserved keeps an exact empty provider list measured without copying the declared surface', async () => {
  for (const tools of [
    { finalSurface: 'exact', catCafeSchemas: [] },
    {
      finalSurface: 'exact',
      catCafeSchemas: [{ name: 'read_file', input_schema: {} }],
      declaredServerNames: ['cat-cafe', 'node_repl'],
      providerObservedSchemas: [],
    },
  ]) {
    const { appended, recorder } = fixture();
    const commit = await recorder.recordPrepared(prepared({ tools }), { attempt: 1 });
    await recorder.recordObserved(commit, { evidenceRef: 'provider_event:inv-1:1:text:1' });
    const record = telemetryEvents(appended).find(({ event }) => event.telemetry.surfaceStage === 'provider_sent');
    const telemetry = toolSurfaceTelemetryV1Schema.parse(record.event.telemetry);
    assert.equal(telemetry.observed, true);
    assert.equal(telemetry.coverage, 'measured');
    assert.equal(telemetry.toolCount, 0);
    assert.equal(telemetry.totalSchemaBytes, 0);
    assert.deepEqual(telemetry.bySource, []);
    assert.equal(telemetry.surfaceDigest, createToolSurfaceDigest([]));
  }
});

test('recordObserved persists exact provider_sent measurements when the final surface is exact', async () => {
  const { appended, recorder } = fixture();
  const exact = prepared({
    tools: {
      finalSurface: 'exact',
      catCafeSchemas: [
        { name: 'read_file', input_schema: { type: 'object' } },
        { name: 'list_files', input_schema: { type: 'object' } },
      ],
      providerObservedSchemas: [
        { name: 'read_file', input_schema: { type: 'object' } },
        { name: 'list_files', input_schema: { type: 'object' } },
      ],
    },
  });
  const commit = await recorder.recordPrepared(exact, { attempt: 1 });
  await recorder.recordObserved(commit, { evidenceRef: 'provider_event:inv-1:1:text:1' });

  const providerSent = telemetryEvents(appended).filter(
    ({ event }) => event.telemetry.surfaceStage === 'provider_sent',
  );
  assert.equal(providerSent.length, 1);
  const telemetry = toolSurfaceTelemetryV1Schema.parse(providerSent[0].event.telemetry);
  assert.equal(telemetry.observed, true);
  assert.equal(telemetry.coverage, 'measured');
  assert.equal(telemetry.toolCount, 2);
  assert.equal(telemetry.totalSchemaBytes > 0, true);
  assert.equal(telemetry.bySource.length > 0, true);
});

test('recordTerminal persists invoked usage from the freshest provider evidence', async () => {
  const { appended, recorder } = fixture();
  const commit = await recorder.recordPrepared(prepared(), { attempt: 1 });
  await recorder.recordObserved(commit, { evidenceRef: 'provider_event:inv-1:1:text:1' });
  // Streaming providers report usage on a later event than the first observation.
  await recorder.recordObserved(commit, {
    evidenceRef: 'provider_event:inv-1:1:done:9',
    usage: toToolSurfaceUsage({ inputTokens: 4096, cacheReadTokens: 1024 }),
  });
  await recorder.recordTerminal(commit, 'accepted');

  const invoked = telemetryEvents(appended).filter(({ event }) => event.telemetry.surfaceStage === 'invoked');
  assert.equal(invoked.length, 1);
  const telemetry = toolSurfaceTelemetryV1Schema.parse(invoked[0].event.telemetry);
  assert.equal(telemetry.surfaceStage, 'invoked');
  assert.equal(telemetry.usage?.inputTokens, 4096);
  assert.equal(telemetry.usage?.cachedReadTokens, 1024);
  assert.equal(telemetry.usage?.cacheHit, true);
});

test('terminal without provider-reported usage emits no usage field rather than inventing tokens', async () => {
  const { appended, recorder } = fixture();
  const commit = await recorder.recordPrepared(prepared(), { attempt: 1 });
  await recorder.recordObserved(commit, { evidenceRef: 'provider_event:inv-1:1:text:1' });
  await recorder.recordTerminal(commit, 'accepted');

  const invoked = telemetryEvents(appended).filter(({ event }) => event.telemetry.surfaceStage === 'invoked');
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0].event.telemetry.usage, undefined);
});

test('a generation that never reached the provider records no invoked stage', async () => {
  const { appended, recorder } = fixture();
  const commit = await recorder.recordPrepared(prepared(), { attempt: 1 });
  await recorder.recordTerminal(commit, 'rejected', 'provider_busy');

  const stages = telemetryEvents(appended).map(({ event }) => event.telemetry.surfaceStage);
  assert.deepEqual(stages, ['declared'], 'no provider evidence means no provider_sent/invoked claim');
});

test('telemetry persistence failure never breaks the request-generation lifecycle', async () => {
  const appended = [];
  const { recorder } = fixture({
    transcriptWriter: {
      keyedContentDigest: async () => `hmac-sha256:${'a'.repeat(64)}`,
      appendDurableEvent: async (session, event, invocationId) => {
        if (event.type === 'tool_surface_telemetry') throw new Error('telemetry disk-full');
        appended.push({ session, event, invocationId });
      },
    },
  });
  const commit = await recorder.recordPrepared(prepared(), { attempt: 1 });
  await recorder.recordObserved(commit, { evidenceRef: 'provider_event:inv-1:1:text:1' });
  await recorder.recordTerminal(commit, 'accepted');

  assert.deepEqual(
    appended.map(({ event }) => event.type),
    ['request_generation_assembled', 'request_generation_observed', 'request_generation_terminal'],
  );
});

test('usage normalization keeps reported integers and never invents tokens', () => {
  assert.deepEqual(toToolSurfaceUsage({ inputTokens: 12, cacheReadTokens: 0 }), {
    inputTokens: 12,
    cachedReadTokens: 0,
    cacheHit: false,
  });
  assert.deepEqual(toToolSurfaceUsage({ cacheCreationTokens: 3.9 }), { cacheWriteTokens: 3 });
  assert.equal(toToolSurfaceUsage(undefined), undefined, 'absent usage stays absent');
  assert.equal(toToolSurfaceUsage({}), undefined, 'empty usage is not zero usage');
  assert.equal(toToolSurfaceUsage({ inputTokens: Number.POSITIVE_INFINITY }), undefined);
  assert.deepEqual(toToolSurfaceUsage({ inputTokens: -5, cacheCreationTokens: 3 }), { cacheWriteTokens: 3 });
});

test('usage reported on a non-evidence message still reaches the invoked stage', async () => {
  const { appended, recorder } = fixture();
  const commit = await recorder.recordPrepared(prepared(), { attempt: 1 });
  await recorder.recordObserved(commit, { evidenceRef: 'provider_event:inv-1:1:text:1' });
  // e.g. a synthetic end event carrying provider-reported usage.
  recorder.recordUsage(commit, { inputTokens: 2048, cachedReadTokens: 512 });
  await recorder.recordTerminal(commit, 'accepted');

  const invoked = telemetryEvents(appended).filter(({ event }) => event.telemetry.surfaceStage === 'invoked');
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0].event.telemetry.usage?.inputTokens, 2048);
});

test('telemetry events never persist the raw provider session id', async () => {
  const { appended, recorder } = fixture();
  const commit = await recorder.recordPrepared(prepared(), { attempt: 1 });
  await recorder.recordObserved(commit, { evidenceRef: 'provider_event:inv-1:1:text:1' });
  await recorder.recordTerminal(commit, 'accepted');

  const telemetry = appended.filter(({ event }) => event.type === 'tool_surface_telemetry');
  assert.ok(telemetry.length >= 3);
  for (const { session } of telemetry) {
    assert.equal(session.cliSessionId, undefined, 'raw provider session ids stay out of telemetry envelopes');
  }
  // Lifecycle evidence keeps its existing identity contract.
  const observed = appended.find(({ event }) => event.type === 'request_generation_observed');
  assert.equal(observed.session.cliSessionId, 'raw-provider-session-id');
});
