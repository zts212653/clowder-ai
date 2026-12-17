import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { libraryRoutes } from '../../../.tmp/integration-tests/routes/library.mjs';
import { f163GovernanceRoutes } from '../../../.tmp/integration-tests/routes/memory/f163-governance-routes.mjs';
import { knowledgePluginRoutes } from '../../../.tmp/integration-tests/routes/memory/knowledge-plugin-routes.mjs';
import { libraryReadProvider } from '../../../.tmp/integration-tests/routes/memory/library-read-provider.mjs';
import { perspectivesPluginRoutes } from '../../../.tmp/integration-tests/routes/memory/perspectives-plugin-routes.mjs';
import {
  registerProfileProposalPluginCapture,
  registerProfileProposalPluginDecisions,
} from '../../../.tmp/integration-tests/routes/memory/profile-proposal-plugin-routes.mjs';

test('Library graph and recent use the plugin projection and retain local read authority', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const calls = [];
  let enabled = true;
  const readLibrary = libraryReadProvider(
    {
      async attempt(command, caller) {
        await caller.assertCurrent();
        calls.push(command);
        if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('disabled') };
        const value =
          command.operation === 'library.graph'
            ? { nodes: [], edges: [], depth: 0 }
            : command.operation === 'library.graph.resolve'
              ? { status: 'candidates', queryKind: 'search', query: 'foo', candidates: [] }
              : { items: [] };
        return { status: 'returned', value };
      },
    },
    'owner',
  );
  await app.register(libraryRoutes, { readLibrary });
  const graph = '/api/plugins/official.memory/library/graph?anchor=F163&depth=0&collections=private%3Aother';
  assert.equal((await app.inject({ url: graph, headers: { 'x-forwarded-for': '192.0.2.12' } })).statusCode, 403);
  assert.equal((await app.inject({ url: graph, headers: { host: 'untrusted.example' } })).statusCode, 403);
  assert.equal((await app.inject({ url: graph, remoteAddress: '192.0.2.12' })).statusCode, 403);
  assert.deepEqual((await app.inject(graph)).json(), { nodes: [], edges: [], depth: 0 });
  assert.equal(
    (await app.inject('/api/plugins/official.memory/library/graph/resolve?query=foo&relations=bad')).statusCode,
    400,
  );
  assert.equal(
    (await app.inject('/api/plugins/official.memory/library/graph/resolve?query=foo&relations=wikilink')).statusCode,
    200,
  );
  assert.deepEqual(
    (await app.inject('/api/plugins/official.memory/library/recent?scope=docs&since=1d&limit=2')).json(),
    { items: [] },
  );
  assert.deepEqual(
    calls.map(({ operation }) => operation),
    ['library.graph', 'library.graph.resolve', 'library.recent'],
  );
  assert.equal('collections' in calls[0].input, false);
  assert.deepEqual(calls[1].input.relations, ['wikilink']);
  enabled = false;
  assert.equal((await app.inject('/api/plugins/official.memory/library/recent')).statusCode, 503);
});

test('governance routes forward an authenticated owner or invocation and preserve Worker status', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const ownerUserId = process.env.DEFAULT_OWNER_USER_ID || 'default-user';
  const verified = {
    invocationId: 'governance-invocation',
    callbackToken: 'governance-token',
    userId: ownerUserId,
    catId: 'codex',
    threadId: 'governance-thread',
  };
  app.addHook('onRequest', (request, _reply, done) => {
    if (request.headers['x-fixture-owner'] === 'yes') request.sessionUserId = ownerUserId;
    if (request.headers['x-fixture-callback'] === 'yes') request.callbackAuth = verified;
    done();
  });
  const forwarded = [];
  let enabled = true;
  await app.register(f163GovernanceRoutes, {
    ownerUserId,
    registry: {
      verify: async (id, token) => ({ ok: id === verified.invocationId && token === verified.callbackToken }),
    },
    async dispatch(request, caller) {
      await caller.assertCurrent();
      forwarded.push([request.operation, caller.userId, caller.catId, caller.threadId]);
      if (!enabled) return { status: 503, error: 'Governance unavailable' };
      if (request.operation === 'f163.verification.action') {
        return { status: 422, error: 'Verification target unavailable' };
      }
      return { totalDocs: 2 };
    },
  });
  const url = '/api/plugins/official.memory/f163/health-report';
  assert.equal((await app.inject({ url })).statusCode, 401);
  const headers = { 'x-fixture-owner': 'yes' };
  assert.equal((await app.inject({ url, headers, remoteAddress: '192.0.2.12' })).statusCode, 403);
  const report = await app.inject({ url, headers });
  assert.equal(report.statusCode, 200);
  assert.deepEqual(report.json(), { totalDocs: 2 });
  const verification = await app.inject({
    method: 'POST',
    url: '/api/plugins/official.memory/f163/verification/action',
    headers: { 'x-fixture-callback': 'yes' },
    payload: { anchor: 'F163', action: 'confirm', actor: 'body-is-not-authority' },
  });
  assert.equal(verification.statusCode, 422);
  assert.deepEqual(verification.json(), { error: 'Verification target unavailable' });
  enabled = false;
  assert.equal((await app.inject({ url, headers })).statusCode, 503);
  assert.deepEqual(forwarded, [
    ['f163.health_report', ownerUserId, 'user', 'default'],
    ['f163.verification.action', ownerUserId, 'codex', 'governance-thread'],
    ['f163.health_report', ownerUserId, 'user', 'default'],
  ]);
});

test('Knowledge Feed routes dispatch owner reads and writes and survive plugin disable', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const ownerUserId = 'knowledge-owner';
  const calls = [];
  let enabled = true;
  app.addHook('onRequest', (request, _reply, done) => {
    request.sessionUserId = request.headers['x-fixture-owner'];
    done();
  });
  const run = libraryReadProvider(
    {
      async attempt(command, caller) {
        await caller.assertCurrent();
        calls.push([command.operation, caller.userId, caller.ownerAuthProvenance]);
        if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('memory unavailable') };
        return command.operation === 'knowledge.approve'
          ? { status: 'returned', value: { status: 409, error: 'Target collection is archived' } }
          : { status: 'returned', value: { pending: 1, settled: 2, total: 3 } };
      },
    },
    ownerUserId,
  );
  await app.register(knowledgePluginRoutes, { ownerUserId, run });

  const headers = { 'x-fixture-owner': ownerUserId };
  const payload = { markerId: 'marker-1' };
  const approve = { method: 'POST', url: '/api/plugins/official.memory/knowledge/approve', payload };
  assert.equal((await app.inject(approve)).statusCode, 401);
  assert.equal((await app.inject({ ...approve, headers: { 'x-fixture-owner': 'other-user' } })).statusCode, 403);
  assert.equal(
    (
      await app.inject({
        url: '/api/plugins/official.memory/knowledge/stats',
        headers: { 'x-forwarded-for': '192.0.2.12' },
      })
    ).statusCode,
    401,
  );
  assert.equal(calls.length, 0);
  const stats = await app.inject({ url: '/api/plugins/official.memory/knowledge/stats', headers });
  assert.equal(stats.statusCode, 200);
  assert.deepEqual(stats.json(), { pending: 1, settled: 2, total: 3 });
  const approval = await app.inject({ ...approve, headers, remoteAddress: '192.0.2.12' });
  assert.equal(approval.statusCode, 409);
  assert.deepEqual(approval.json(), { error: 'Target collection is archived' });
  assert.deepEqual(calls, [
    ['knowledge.stats', ownerUserId, 'strict'],
    ['knowledge.approve', ownerUserId, 'compatibility_fallback'],
  ]);
  enabled = false;
  assert.equal((await app.inject({ url: '/api/plugins/official.memory/knowledge/feed', headers })).statusCode, 503);
  assert.equal((await app.inject({ ...approve, headers })).statusCode, 503);
});

test('Profile proposal paths forward verified scope and keep the private index result', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const ownerUserId = 'profile-owner';
  const revision = `sha256:${'f'.repeat(64)}`;
  const decisionUrl = '/api/profile-updates/proposal_private';
  const calls = [];
  const updates = [];
  let current = true;
  let enabled = true;
  app.addHook('onRequest', (request, _reply, done) => {
    if (request.headers['x-fixture-owner'] === 'yes') request.sessionUserId = ownerUserId;
    if (request.headers['x-fixture-callback'] === 'yes') {
      request.callbackAuth = {
        userId: ownerUserId,
        catId: 'codex',
        threadId: 'thread-profile',
        invocationId: 'invocation-profile',
        callbackToken: 'fixture-token',
        originTriggerMessageId: 'request-source',
      };
    }
    done();
  });
  const provider = {
    async attempt(command, caller) {
      await caller.assertCurrent();
      calls.push([command, caller]);
      if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('unavailable') };
      if (command.operation === 'profile.propose') {
        return {
          status: 'returned',
          value: {
            statusCode: 503,
            error: 'reservation_busy',
            retryAfter: 1,
          },
        };
      }
      return {
        status: 'returned',
        value: {
          proposalId: 'proposal_private',
          status: 'approved',
          targetLayer: 'capsule',
          revision,
          recovered: false,
          indexRefreshStatus: 'refreshed',
        },
      };
    },
  };
  const notify = (owner, proposal) => updates.push([owner, proposal.proposalId]);
  registerProfileProposalPluginCapture(
    app,
    provider,
    {
      isLatest: async () => current,
      verify: async (invocation, token) => ({ ok: invocation === 'invocation-profile' && token === 'fixture-token' }),
    },
    notify,
  );
  registerProfileProposalPluginDecisions(app, provider, notify);

  const callback = {
    method: 'POST',
    url: '/api/callbacks/propose-profile-update',
    headers: { 'x-fixture-callback': 'yes' },
    payload: {
      afterContent: 'Owner profile',
      rationale: 'Fixture',
      signalKind: 'cvo-instructed',
      targetLayer: 'capsule',
    },
  };
  current = false;
  assert.deepEqual((await app.inject(callback)).json(), { status: 'stale_ignored' });
  assert.equal(calls.length, 0);
  current = true;
  const retry = await app.inject(callback);
  assert.equal(retry.statusCode, 503);
  assert.equal(retry.headers['retry-after'], '1');
  assert.equal(calls[0][1].invocationLatest, true);
  assert.equal(calls[0][1].originTriggerMessageId, 'request-source');

  const approve = { method: 'POST', url: `${decisionUrl}/approve` };
  assert.equal(
    (
      await app.inject({
        ...approve,
        remoteAddress: '192.0.2.15',
        headers: { 'x-cat-cafe-user': ownerUserId },
      })
    ).statusCode,
    401,
  );
  assert.equal(calls.length, 1);
  const headers = { 'x-fixture-owner': 'yes' };
  const approved = await app.inject({ ...approve, headers });
  assert.equal(approved.statusCode, 200);
  assert.equal(approved.json().indexRefreshStatus, 'refreshed');
  assert.equal(calls[1][1].userId, ownerUserId);
  assert.deepEqual(updates, [[ownerUserId, 'proposal_private']]);
  enabled = false;
  assert.equal((await app.inject({ url: decisionUrl, headers })).statusCode, 503);
});

test('Perspectives uses the installed owner projection and keeps disabled routes available', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const ownerUserId = 'perspective-owner';
  const calls = [];
  let enabled = true;
  app.addHook('onRequest', (request, _reply, done) => {
    request.sessionUserId = request.headers['x-fixture-owner'];
    done();
  });
  await app.register(perspectivesPluginRoutes, {
    ownerUserId,
    provider: {
      async attempt(command, caller) {
        await caller.assertCurrent();
        calls.push([command, caller.userId]);
        if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('disabled') };
        return { status: 'returned', value: { planId: 'F209/orientation', steps: [] } };
      },
    },
  });
  const url = '/api/plugins/official.memory/perspectives/F209/orientation/run?actorCatId=codex';
  assert.equal((await app.inject({ url, remoteAddress: '192.0.2.17' })).statusCode, 401);
  assert.equal((await app.inject({ url, headers: { host: 'untrusted.example' } })).statusCode, 401);
  assert.equal((await app.inject({ url, headers: { 'x-fixture-owner': 'other-owner' } })).statusCode, 403);
  assert.equal(calls.length, 0);
  const run = await app.inject({ url, headers: { 'x-fixture-owner': ownerUserId } });
  assert.equal(run.statusCode, 200);
  assert.equal(run.json().planId, 'F209/orientation');
  assert.deepEqual(calls, [
    [
      { operation: 'perspectives.run', input: { featureId: 'F209', slug: 'orientation', actorCatId: 'codex' } },
      ownerUserId,
    ],
  ]);
  enabled = false;
  assert.equal((await app.inject({ url })).statusCode, 503);
});

test('F163 query replay is owner-scoped and preserves its historical HTTP errors', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const ownerUserId = process.env.DEFAULT_OWNER_USER_ID || 'default-user';
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = request.headers['x-test-session'];
  });
  const calls = [];
  const success = {
    captureId: 1,
    capturedAt: '2026-12-04',
    query: 'recorded query',
    params: {},
    resolverVersions: { captured: 'old', replayed: 'current', comparable: false },
    perCollection: [],
    aggregated: { capturedAnchors: [], replayedAnchors: [], jaccardSimilarity: 1 },
  };
  await app.register(f163GovernanceRoutes, {
    ownerUserId,
    registry: { verify: async () => ({ ok: false }) },
    async dispatch(input, caller) {
      assert.equal(input.operation, 'f163.query_replay');
      assert.equal(caller.userId, ownerUserId);
      assert.equal(caller.ownerAuthProvenance, 'strict');
      await caller.assertCurrent();
      calls.push(input.input.captureId);
      if (input.input.captureId === 2) return { status: 404, error: 'Capture 2 not found' };
      if (input.input.captureId === 3) return { status: 422, error: 'Unsupported capture format' };
      if (input.input.captureId === 4) return { status: 503, error: 'KnowledgeResolver not available' };
      return success;
    },
  });
  const url = '/api/plugins/official.memory/f163/query-replay';
  const post = (payload, headers, remoteAddress) =>
    app.inject({ method: 'POST', url, headers, payload, remoteAddress });
  const headers = { 'x-test-session': ownerUserId };
  assert.equal((await post({ captureId: 1 })).statusCode, 401);
  assert.equal((await post({ captureId: 1 }, { 'x-test-session': 'foreign' })).statusCode, 403);
  assert.equal((await post({ captureId: 1 }, headers, '192.0.2.4')).statusCode, 403);
  const invalid = await post({ captureId: '1' }, headers);
  assert.equal(invalid.statusCode, 400);
  assert.deepEqual(invalid.json(), { error: 'captureId (number) is required' });
  assert.deepEqual(calls, []);
  const response = await post({ captureId: 1 }, headers);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), success);
  for (const [captureId, statusCode, error] of [
    [2, 404, 'Capture 2 not found'],
    [3, 422, 'Unsupported capture format'],
    [4, 503, 'KnowledgeResolver not available'],
  ]) {
    const failed = await post({ captureId }, headers);
    assert.equal(failed.statusCode, statusCode);
    assert.deepEqual(failed.json(), { error });
  }
  assert.deepEqual(calls, [1, 2, 3, 4]);
});
