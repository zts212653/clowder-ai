import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { distillationPluginRoutes } from '../../../dist/routes/memory/distillation-plugin-routes.js';
import { f163GovernanceRoutes } from '../../../dist/routes/memory/f163-governance-routes.js';
import { reflectRoutes } from '../../../dist/routes/reflect.js';

test('memory route proxies preserve paths, verified scope and response status', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const ownerUserId = process.env.DEFAULT_OWNER_USER_ID || 'default-user';
  const checked = [];
  const callback = {
    invocationId: 'fixture-invocation',
    callbackToken: 'fixture',
    userId: ownerUserId,
    catId: 'codex',
    threadId: 'fixture-thread',
  };
  app.addHook('onRequest', async (request) => {
    if (request.headers['x-fixture-owner'] === 'true') request.sessionUserId = ownerUserId;
    if (request.headers['x-fixture-callback'] === 'true') request.callbackAuth = callback;
  });
  await app.register(f163GovernanceRoutes, {
    ownerUserId,
    registry: {
      verify: async (id, token) => ({ ok: id === callback.invocationId && token === callback.callbackToken }),
    },
    async dispatch(request, caller) {
      await caller.assertCurrent();
      checked.push({ operation: request.operation, userId: caller.userId, catId: caller.catId });
      if (request.operation === 'f163.verification.action')
        return { status: 422, error: 'Verification target unavailable' };
      return { totalDocs: 2 };
    },
  });
  await app.register(distillationPluginRoutes, {
    ownerUserId,
    async run(request, userId) {
      checked.push({ operation: request.operation, userId });
      return { ok: true, id: request.input.id, decision: request.input.decision };
    },
  });
  await app.register(reflectRoutes, {
    reflectMemory: async (query, caller) => {
      checked.push({ operation: 'memory.reflect', userId: caller.userId });
      return { reflection: query, degraded: false, dispositionMode: 'off' };
    },
  });
  assert.equal((await app.inject({ url: '/api/f163/health-report' })).statusCode, 401);
  const owner = { 'x-fixture-owner': 'true' };
  const report = await app.inject({ url: '/api/f163/health-report', headers: owner });
  assert.equal(report.statusCode, 200, report.body);
  assert.deepEqual(report.json(), { totalDocs: 2 });
  const verification = await app.inject({
    method: 'POST',
    url: '/api/f163/verification/action',
    headers: { 'x-fixture-callback': 'true' },
    payload: { anchor: 'F163', action: 'confirm', actor: 'untrusted' },
  });
  assert.equal(verification.statusCode, 422, verification.body);
  assert.deepEqual(verification.json(), { error: 'Verification target unavailable' });
  const review = await app.inject({
    method: 'POST',
    url: '/api/distillation/af76e195-def3-450b-97e5-f3727b305305/review',
    headers: owner,
    payload: { decision: 'approve' },
  });
  assert.equal(review.statusCode, 200, review.body);
  const reflect = await app.inject({
    method: 'POST',
    url: '/api/reflect',
    headers: owner,
    payload: { query: 'retained reflection' },
  });
  assert.equal(reflect.statusCode, 200, reflect.body);
  assert.equal(reflect.json().reflection, 'retained reflection');
  assert.deepEqual(checked, [
    { operation: 'f163.health_report', userId: ownerUserId, catId: 'user' },
    { operation: 'f163.verification.action', userId: ownerUserId, catId: 'codex' },
    { operation: 'distillation.review', userId: ownerUserId },
    { operation: 'memory.reflect', userId: ownerUserId },
  ]);
});
