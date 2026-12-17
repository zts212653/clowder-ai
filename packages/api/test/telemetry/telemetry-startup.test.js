import assert from 'node:assert/strict';
import { test } from 'node:test';
import { logger } from '../../dist/infrastructure/logger.js';

test('unconfigured local telemetry stays off while explicit exporter failures remain errors', async (t) => {
  const original = process.env;
  process.env = { ...original, NODE_ENV: 'production' };
  t.after(() => {
    process.env = original;
  });
  for (const key of [
    'TELEMETRY_HMAC_SALT',
    'OTEL_SDK_DISABLED',
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'PROMETHEUS_PORT',
    'TELEMETRY_DEBUG',
  ]) {
    delete process.env[key];
  }
  const log = logger.child({ module: 'telemetry' });
  const warn = t.mock.method(log, 'warn', () => {});
  const error = t.mock.method(log, 'error', () => {});
  t.mock.method(logger, 'child', () => log);
  const { initTelemetry } = await import('../../dist/infrastructure/telemetry/init.js');
  const { validateSalt } = await import('../../dist/infrastructure/telemetry/hmac.js');
  assert.throws(validateSalt, /TELEMETRY_HMAC_SALT/);

  const local = initTelemetry();
  assert.equal(local.traceStore, null);
  assert.equal(local.getMetricsText, null);
  assert.equal(local.metricsSnapshotStore, null);
  await local.shutdown();
  assert.equal(error.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments.at(-1), /TELEMETRY_HMAC_SALT/);

  for (const config of [{ otlpEnabled: true }, { prometheusPort: 0 }]) {
    const requested = initTelemetry(config);
    assert.equal(requested.traceStore, null);
    assert.equal(requested.getMetricsText, null);
    await requested.shutdown();
  }
  assert.equal(error.mock.callCount(), 2);
  process.env.OTEL_SDK_DISABLED = 'true';
  await initTelemetry({ otlpEnabled: true }).shutdown();
  assert.equal(error.mock.callCount(), 2);
  assert.equal(warn.mock.callCount(), 1);
});
