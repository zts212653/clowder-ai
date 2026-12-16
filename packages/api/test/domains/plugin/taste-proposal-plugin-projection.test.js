import assert from 'node:assert/strict';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { sessionAuthPlugin, sessionRoute } from '../../../dist/infrastructure/session-auth.js';
import { tasteProposalPluginRoutes } from '../../../../../../integrations/test/api/routes/memory/taste-proposal-plugin-routes.mjs';

test('Taste approval forwards the plugin projection to the confirmed owner and keeps the route when disabled', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: 'owner' });
  const indexProjection = {
    state: 'up_to_date',
    publicationRef: 'origin/main',
    observedVersion: 'private-version',
    indexedVersion: 'private-version',
    pendingPaths: 0,
    lastSuccessAt: '2026-12-10T00:00:00.000Z',
  };
  const approval = {
    proposalId: 'taste-proposal-id',
    status: 'approved',
    recovered: false,
    vignettePath: 'docs/taste/vignettes/example.md',
  };
  let disabled = false;
  let publicIndexProjection = true;
  await app.register(tasteProposalPluginRoutes, {
    registry: {},
    provider: {
      async attempt(command, caller) {
        assert.equal(command.operation, 'taste.proposal.decide');
        assert.equal(caller.userId, 'owner');
        assert.equal(caller.browserAuthority, 'confirmed');
        await caller.assertCurrent();
        return disabled
          ? { status: 'failed', effect: 'not_started' }
          : { status: 'returned', value: { ...approval, publicIndexProjection, indexProjection } };
      },
    },
  });
  const origin = 'http://localhost:3003';
  const login = await app.inject({ url: '/api/session', headers: { origin } });
  assert.equal(login.statusCode, 200);
  const headers = {
    origin,
    cookie: login.cookies.map(({ name, value }) => `${name}=${value}`).join('; '),
    'x-csrf-token': login.json().csrfToken,
  };
  const approve = () =>
    app.inject({
      method: 'POST',
      url: '/api/taste-proposals/taste-proposal-id/approve',
      headers,
      payload: { decisionDigest: 'a'.repeat(64) },
    });
  const published = await approve();
  assert.equal(published.statusCode, 200);
  assert.deepEqual(published.json(), { ...approval, indexProjection });
  publicIndexProjection = false;
  const privateDecision = await approve();
  assert.equal(privateDecision.statusCode, 200);
  assert.deepEqual(privateDecision.json(), approval);
  disabled = true;
  assert.equal((await approve()).statusCode, 503);
});
