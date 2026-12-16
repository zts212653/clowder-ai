import assert from 'node:assert/strict';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { sessionAuthPlugin, sessionRoute } from '../../../dist/infrastructure/session-auth.js';
import { recallMetricsRoutes } from '../../../../../../integrations/test/api/routes/recall-metrics.mjs';

test('Recall lifecycle and trajectory diagnostics forward the authenticated owner without falling back to Host storage', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  const ownerUserId = 'default-user';
  await app.register(sessionRoute, { ownerUserId });

  const noHostRead = () => assert.fail('unexpected embedded Recall read');
  const calls = [];
  let disabled = false;
  const axis = { value: 0, maturity: 'no-data', reason: 'fixture' };
  const provider = {
    async attempt(command, caller, signal) {
      assert.equal(caller.userId, ownerUserId);
      assert.equal(caller.catId, 'user');
      assert.ok(signal instanceof AbortSignal);
      await caller.assertCurrent();
      calls.push([command, caller.browserAuthority, caller.ownerAuthProvenance]);
      if (disabled) return { status: 'failed', effect: 'not_started' };

      const window = { days: command.input.days, from: 10, to: 20 };
      switch (command.operation) {
        case 'recall.ledger':
          return { status: 'returned', value: { ...window, rows: [] } };
        case 'recall.lifecycle.three_axis':
          return {
            status: 'returned',
            value: { ...window, harmfulConsumption: axis, unmetDemandLowerBound: axis, attentionCost: axis },
          };
        case 'recall.lifecycle.verification_events':
          return { status: 'returned', value: { ...window, events: [] } };
        case 'recall.lifecycle.traces':
          return { status: 'returned', value: { ...window, traces: [] } };
        case 'recall.trajectories.list':
          return { status: 'returned', value: { trajectories: [] } };
        case 'recall.trajectories.verify_pending':
          return { status: 'returned', value: { checked: 2, verified: 1 } };
        case 'recall.trajectories.signals': {
          const { trajectoryId, signals } = command.input;
          return {
            status: 'returned',
            value: trajectoryId === 'owned' ? { status: 'ok', trajectoryId, signals } : { status: 'missing' },
          };
        }
        default:
          return assert.fail('unexpected plugin operation');
      }
    },
  };
  await app.register(recallMetricsRoutes, {
    evidenceDb: { prepare: noHostRead },
    metricsProvider: provider,
    lifecycleProvider: { ownerUserId, provider },
    trajectoryProvider: { ownerUserId, provider },
    threadStore: { get: noHostRead, list: noHostRead },
  });

  const origin = 'http://localhost:3003';
  const signed = async (remoteAddress) => {
    const response = await app.inject({ url: '/api/session', headers: { origin }, remoteAddress });
    assert.equal(response.statusCode, 200);
    return { origin, cookie: response.cookies.map(({ name, value }) => `${name}=${value}`).join('; ') };
  };
  const browser = await signed();
  const foreign = await signed('192.0.2.3');
  const cli = { 'x-cat-cafe-user': ownerUserId };
  const request = (path, headers, remoteAddress) => app.inject({ url: `/api/plugins/official.memory/recall/${path}`, headers, remoteAddress });
  assert.equal((await request('ledger', { origin, ...cli })).statusCode, 401);
  assert.equal((await request('ledger', cli, '192.0.2.3')).statusCode, 401);
  assert.equal((await request('ledger', { ...foreign, ...cli })).statusCode, 403);
  assert.deepEqual(calls, []);

  const ledger = await request('ledger?days=999', cli);
  assert.equal(ledger.statusCode, 200);
  assert.deepEqual(ledger.json(), { days: 90, from: 10, to: 20, rows: [] });
  const axes = await request('lifecycle/three-axis', browser);
  assert.equal(axes.statusCode, 200);
  assert.equal(axes.json().harmfulConsumption.maturity, 'no-data');
  const events = await request('lifecycle/verification-events?limit=999&target=docs%2Fsource.md', browser);
  assert.equal(events.statusCode, 200);
  assert.deepEqual(events.json().events, []);
  const traces = await request(
    'lifecycle/traces?kind=verification&sourceFamily=search_evidence&category=stale',
    browser,
  );
  assert.equal(traces.statusCode, 200);
  assert.deepEqual(traces.json().traces, []);
  assert.deepEqual(calls, [
    [{ operation: 'recall.ledger', input: { days: 90 } }, undefined, 'strict'],
    [{ operation: 'recall.lifecycle.three_axis', input: { days: 7 } }, 'session', undefined],
    [
      {
        operation: 'recall.lifecycle.verification_events',
        input: { days: 30, limit: 500, targetAnchor: 'docs/source.md' },
      },
      'session',
      undefined,
    ],
    [
      {
        operation: 'recall.lifecycle.traces',
        input: { days: 30, limit: 50, kind: 'verification', category: 'stale', sourceFamily: 'search_evidence' },
      },
      'session',
      undefined,
    ],
  ]);

  const count = calls.length;
  const result = await request('trajectories?verified=false&limit=999&catId=codex&invocationId=turn', browser);
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.json(), { trajectories: [] });
  const post = (id, signals, headers = browser) =>
    app.inject({
      method: 'POST',
      url: `/api/plugins/official.memory/recall/trajectories/${id}/signals`,
      headers,
      payload: { signals },
    });
  const pending = await app.inject({
    method: 'POST',
    url: '/api/plugins/official.memory/recall/trajectories/verify-pending?days=1',
    headers: cli,
  });
  assert.equal(pending.statusCode, 200);
  assert.deepEqual(pending.json(), { checked: 2, verified: 1 });
  const signals = ['ci_passed', 'pr_merged', 'ci_passed'];
  assert.equal((await post('owned', ['invocation_succeeded'])).statusCode, 400);
  assert.equal((await post('owned', signals, foreign)).statusCode, 403);
  const accepted = await post('owned', signals);
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(accepted.json(), { status: 'ok', trajectoryId: 'owned', signals });
  assert.equal((await post('hidden', signals)).statusCode, 404);
  assert.deepEqual(
    calls.slice(count).map(([command]) => command),
    [
      {
        operation: 'recall.trajectories.list',
        input: { days: 30, limit: 100, catId: 'codex', invocationId: 'turn', verified: false },
      },
      { operation: 'recall.trajectories.verify_pending', input: { days: 1 } },
      { operation: 'recall.trajectories.signals', input: { trajectoryId: 'owned', signals } },
      { operation: 'recall.trajectories.signals', input: { trajectoryId: 'hidden', signals } },
    ],
  );
  disabled = true;
  const unavailable = await request('ledger', browser);
  assert.equal(unavailable.statusCode, 503);
  assert.deepEqual(unavailable.json(), { error: 'Recall lifecycle unavailable' });
  const disabledWrite = await post('owned', signals);
  assert.equal(disabledWrite.statusCode, 503);
  assert.deepEqual(disabledWrite.json(), { error: 'Recall trajectories unavailable' });
});
