import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalJson, computeToolSurfaceStats, toolSurfaceTelemetryV1Schema } from '@cat-cafe/shared';
import { createToolSurfaceDigest } from '@cat-cafe/shared/tool-surface-digest';

const baseClient = { provider: 'openai', carrier: 'app_server', hostVersion: '1.2.3' };
const digest = `sha256:${'a'.repeat(64)}`;

function measuredTelemetry(overrides = {}) {
  return {
    surfaceStage: 'declared',
    client: baseClient,
    routeKind: 'ordinary',
    coverage: 'measured',
    toolCount: 2,
    totalSchemaBytes: 120,
    surfaceDigest: digest,
    bySource: [
      {
        source: 'cat-cafe',
        serverName: 'cat-cafe',
        measured: true,
        toolNames: ['read_file', 'list_files'],
        schemaBytes: 120,
      },
    ],
    ...overrides,
  };
}

test('schema accepts a complete declared telemetry record', () => {
  const parsed = toolSurfaceTelemetryV1Schema.parse(measuredTelemetry());
  assert.equal(parsed.surfaceStage, 'declared');
  assert.equal(parsed.toolCount, 2);
});

test('schema accepts usage metadata when tokens were actually observed', () => {
  const parsed = toolSurfaceTelemetryV1Schema.parse(
    measuredTelemetry({
      surfaceStage: 'invoked',
      usage: { inputTokens: 4200, cachedReadTokens: 512, cacheWriteTokens: 128, cacheHit: true },
    }),
  );
  assert.equal(parsed.usage?.cacheHit, true);
});

test('schema rejects declared telemetry missing required numeric measurements', () => {
  for (const missing of ['toolCount', 'totalSchemaBytes', 'surfaceDigest', 'bySource']) {
    const candidate = measuredTelemetry();
    delete candidate[missing];
    assert.equal(toolSurfaceTelemetryV1Schema.safeParse(candidate).success, false, `${missing} must be required`);
  }
});

test('schema rejects declared telemetry carrying the unknown-only observed flag', () => {
  assert.equal(
    toolSurfaceTelemetryV1Schema.safeParse(measuredTelemetry({ observed: false })).success,
    false,
    'only provider_sent may declare the honest unknown shape',
  );
});

test('schema accepts the honest provider_sent unknown shape with zeroed measurements', () => {
  const parsed = toolSurfaceTelemetryV1Schema.parse({
    surfaceStage: 'provider_sent',
    client: baseClient,
    routeKind: 'ordinary',
    observed: false,
    coverage: 'unknown',
    toolCount: 0,
    totalSchemaBytes: 0,
    surfaceDigest: digest,
    bySource: [],
  });
  assert.equal(parsed.surfaceStage, 'provider_sent');
  if (parsed.surfaceStage === 'provider_sent') {
    assert.equal(parsed.observed, false);
    assert.equal(parsed.coverage, 'unknown');
  }
});

test('schema rejects forged provider_sent measurements when the surface was not observed', () => {
  const forged = {
    surfaceStage: 'provider_sent',
    client: baseClient,
    routeKind: 'ordinary',
    observed: false,
    coverage: 'unknown',
    toolCount: 2,
    totalSchemaBytes: 120,
    surfaceDigest: digest,
    bySource: [
      { source: 'cat-cafe', serverName: 'cat-cafe', measured: true, toolNames: ['read_file'], schemaBytes: 120 },
    ],
  };
  assert.equal(toolSurfaceTelemetryV1Schema.safeParse(forged).success, false);
});

test('schema accepts declared_servers_only coverage with unmeasured server entries', () => {
  const parsed = toolSurfaceTelemetryV1Schema.parse(
    measuredTelemetry({
      coverage: 'declared_servers_only',
      toolCount: 0,
      totalSchemaBytes: 0,
      bySource: [
        {
          source: 'cat-cafe',
          serverName: 'cat-cafe-collab',
          measured: false,
          toolNames: [],
          schemaBytes: 0,
        },
      ],
    }),
  );
  assert.equal(parsed.coverage, 'declared_servers_only');
  assert.equal(parsed.bySource[0]?.measured, false);
});

test('schema rejects a measured provider_sent record without the observed marker', () => {
  const missingMarker = measuredTelemetry({ surfaceStage: 'provider_sent' });
  assert.equal(toolSurfaceTelemetryV1Schema.safeParse(missingMarker).success, false);
  const measured = toolSurfaceTelemetryV1Schema.safeParse(
    measuredTelemetry({ surfaceStage: 'provider_sent', observed: true }),
  );
  assert.equal(measured.success, true, 'provider_sent with evidence carries observed:true');
});

test('schema rejects prompt content and credentials smuggled into telemetry', () => {
  const smuggled = measuredTelemetry({ promptBody: 'secret-prompt' });
  assert.equal(toolSurfaceTelemetryV1Schema.safeParse(smuggled).success, false);
});

test('computeToolSurfaceStats counts canonical UTF-8 schema bytes and schema names', () => {
  const schemas = [
    {
      name: 'read_file',
      description: 'r',
      input_schema: { type: 'object', properties: { path: { type: 'string' } } },
    },
    { name: '写文件', input_schema: { type: 'object' } },
  ];
  const stats = computeToolSurfaceStats(schemas);
  const expectedBytes = schemas.reduce((sum, schema) => sum + Buffer.byteLength(canonicalJson(schema), 'utf8'), 0);
  assert.equal(stats.totalSchemaBytes, expectedBytes);
  assert.deepEqual(stats.toolNames, ['read_file', '写文件']);
});

test('computeToolSurfaceStats dedupes and sorts names while counting every schema byte once', () => {
  const schema = { name: 'same_tool', input_schema: {} };
  const stats = computeToolSurfaceStats([schema, schema]);
  assert.deepEqual(stats.toolNames, ['same_tool']);
  assert.equal(stats.totalSchemaBytes, Buffer.byteLength(canonicalJson(schema), 'utf8') * 2);
});

test('computeToolSurfaceStats tolerates schemas without a name field', () => {
  const stats = computeToolSurfaceStats([{ input_schema: {} }, 'not-an-object']);
  assert.deepEqual(stats.toolNames, []);
  assert.equal(stats.totalSchemaBytes > 0, true);
});

test('createToolSurfaceDigest is stable for identical content', () => {
  const bySource = [
    { source: 'cat-cafe', serverName: 'cat-cafe', toolNames: ['read_file'], schemaBytes: 100 },
    { source: 'plugin', serverName: 'plugin-x', toolNames: ['search'], schemaBytes: 50 },
  ];
  assert.equal(createToolSurfaceDigest(bySource), createToolSurfaceDigest(bySource));
});

test('createToolSurfaceDigest changes when content changes', () => {
  const before = [{ source: 'cat-cafe', toolNames: ['read_file'], schemaBytes: 100 }];
  const after = [{ source: 'cat-cafe', toolNames: ['read_file'], schemaBytes: 101 }];
  assert.notEqual(createToolSurfaceDigest(before), createToolSurfaceDigest(after));
});

test('createToolSurfaceDigest ignores object key ordering', () => {
  const first = [{ schemaBytes: 100, toolNames: ['read_file'], serverName: 'cat-cafe', source: 'cat-cafe' }];
  const second = [{ source: 'cat-cafe', serverName: 'cat-cafe', toolNames: ['read_file'], schemaBytes: 100 }];
  assert.equal(createToolSurfaceDigest(first), createToolSurfaceDigest(second));
});

test('canonicalJson sorts object keys recursively', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
});
