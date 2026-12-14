import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { entityProposalPluginRoutes } from '../../dist/routes/memory/entity-proposal-plugin-routes.js';
import { entityMemoryOwnerRoutes } from '../../dist/routes/entity-memory-owner.js';

const OWNER = 'entity-approval-owner';
const proposalId = 'ep-1780000000000-fixture';

function installSession(app: Fastify.FastifyInstance) {
  app.addHook('onRequest', (request, _reply, done) => {
    const owner = request.headers['x-fixture-owner'];
    if (typeof owner === 'string' && owner) {
      request.sessionUserId = owner;
      request.sessionCsrfToken = 'fixture-proof';
      request.sessionBindingId = 'fixture-browser';
    }
    done();
  });
}

function providerFor(options: { entity: unknown; decision?: unknown; calls: string[] }) {
  return {
    async attempt(request: { operation: string }) {
      options.calls.push(request.operation);
      if (request.operation === 'entity.proposal.decide') {
        if (options.decision !== undefined) return { status: 'returned', value: options.decision };
        return { status: 'returned', value: { proposalId, status: 'approved', entityId: 'concept:approved' } };
      }
      if (request.operation === 'entity.get') return { status: 'returned', value: options.entity };
      return { status: 'failed', effect: 'not_started' };
    },
  };
}

async function approvalApp(t: test.TestContext, options: { entity: unknown; decision?: unknown }) {
  const calls: string[] = [];
  const app = Fastify();
  t.after(() => app.close());
  installSession(app);
  await app.register(entityProposalPluginRoutes, {
    provider: providerFor({ ...options, calls }),
    registry: { verify: async () => ({ ok: false }) },
  });
  await app.ready();
  return { app, calls };
}

const approvalEntity = {
  entityId: 'concept:approved',
  type: 'concept',
  canonicalName: 'Approved Entity',
  aliases: ['approved alias'],
  provenance: [],
  stance: 'endorsed',
  visibilityScope: 'workspace',
  status: 'active',
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
  revision: 'sha256:' + 'c'.repeat(64),
};

test('an approved entity proposal answers 200 only after entity.get proves the write landed', async (t) => {
  const { app, calls } = await approvalApp(t, { entity: approvalEntity });
  const response = await app.inject({
    method: 'POST',
    url: `/api/entity-proposals/${proposalId}/approve`,
    headers: { 'x-fixture-owner': OWNER },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { proposalId, status: 'approved', entityId: 'concept:approved' });
  assert.deepEqual(calls, ['entity.proposal.decide', 'entity.get']);
});

test('an approval whose entity never reached the directory fails instead of reporting success', async (t) => {
  const { app, calls } = await approvalApp(t, { entity: null });
  const response = await app.inject({
    method: 'POST',
    url: `/api/entity-proposals/${proposalId}/approve`,
    headers: { 'x-fixture-owner': OWNER },
  });
  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.json(), { error: 'entity_approval_not_persisted' });
  assert.deepEqual(calls, ['entity.proposal.decide', 'entity.get']);
});

test('rejection keeps its 200 path without a follow-up entity read', async (t) => {
  const { app, calls } = await approvalApp(t, {
    entity: approvalEntity,
    decision: { proposalId, status: 'rejected' },
  });
  const response = await app.inject({
    method: 'POST',
    url: `/api/entity-proposals/${proposalId}/reject`,
    headers: { 'x-fixture-owner': OWNER },
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { proposalId, status: 'rejected' });
  assert.deepEqual(calls, ['entity.proposal.decide']);
});

test('the entity directory answers 401 only for contexts without the browser session and 200 for the page session', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  installSession(app);
  await app.register(entityMemoryOwnerRoutes, {
    ownerUserId: OWNER,
    provider: {
      async attempt(request: { operation: string }) {
        if (request.operation === 'entity.list') {
          return { status: 'returned', value: [approvalEntity] };
        }
        return { status: 'returned', value: approvalEntity };
      },
    },
    proposalStore: { listByTarget: async () => [] },
    sourceReaders: { threadStore: {}, messageStore: {} },
  });
  await app.ready();

  // The page-context probe that reported 401 ran without this cookie session
  // (srcdoc/opaque frame or a separate request context); the authenticated page
  // read is the one that decides whether the approved entity is visible.
  const anonymous = await app.inject({ url: '/api/memory/entities' });
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.json().error, 'Session required');

  const page = await app.inject({ url: '/api/memory/entities', headers: { 'x-fixture-owner': OWNER } });
  assert.equal(page.statusCode, 200);
  assert.equal(page.json().readStatus, 'ready');
  assert.deepEqual(
    page.json().entries.map((entry: { canonicalName: string }) => entry.canonicalName),
    ['Approved Entity'],
  );
});
