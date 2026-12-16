import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AgentKeyRegistry } from '../../../dist/domains/cats/services/agents/agent-key/AgentKeyRegistry.js';
import { InvocationRegistry } from '../../../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { registerCallbackAuthHook } from '../../../dist/routes/callback-auth-prehandler.js';
import { registerPeopleCallbackMutationRoutes } from '../../../../../../integrations/test/api/routes/memory/people-callback-mutation-routes.mjs';

const prefix = '/api/callbacks/person-memory';
const personId = 'person_fixture';
const proposalId = 'person_candidate_fixture';
const requestId = 'person_forget_' + 'a'.repeat(40);
const claimId = 'person_claim_original';
const eventId = 'person_event_original';
const payload = { kind: 'reported_fact', predicate: 'team', value: 'Reliability', assertedBy: 'owner' };
const eventChange = {
  eventKind: 'meeting',
  headline: 'Current headline',
  importanceOrTopic: 'Reliability',
  uncertaintyNotes: [],
};
const sourceMessageRef = { kind: 'message', threadId: 'thread', messageId: 'origin' };
const receipt = {
  ownerUserId: 'owner',
  requestId,
  verdict: 'purged',
  completedAt: 100,
  purgedSurfaceCounts: { candidates: 1 },
};
const status = { proposalId, status: 'rejected', remainingDraftIds: [], publicationState: 'anchored' };
const appliedClaim = {
  ownerUserId: 'owner',
  personId,
  claimId: 'person_claim_successor',
  payload,
  status: 'current',
  recordedAt: 100,
  sourceRefs: [sourceMessageRef],
  materializedBy: { kind: 'anchored_correction', sourceMessageRef, existingTruthRef: claimId, authorizedAt: 100 },
};
const appliedEvent = {
  ownerUserId: 'owner',
  relationshipId: 'relationship_fixture',
  eventId: 'person_event_successor',
  ...eventChange,
  status: 'active',
  recordedAt: 100,
  sourceRefs: [sourceMessageRef],
  materializedBy: { kind: 'anchored_correction', sourceMessageRef, existingTruthRef: eventId, authorizedAt: 100 },
};
const sanitized = {
  'correct-claim': { personId, expectedCurrentClaimId: claimId, payload, requestId, sourceMessageId: 'origin' },
  'retire-claim': { personId, expectedCurrentClaimId: claimId, requestId },
  'amend-event': { personId, expectedEventId: eventId, payload: eventChange, requestId },
  redact: { personId, item: { kind: 'claim', id: claimId }, requestId },
  forget: { personId, requestId },
  'forget-proposal': { proposalId, requestId },
};

async function fixture(t) {
  const app = Fastify();
  t.after(() => app.close());
  const registry = new InvocationRegistry();
  const agentKeys = new AgentKeyRegistry();
  const key = await agentKeys.issue('codex', 'owner');
  const auth = await registry.create(
    'owner',
    'codex',
    'thread',
    undefined,
    'a2a-origin',
    undefined,
    'origin',
    'strict',
  );
  const headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
  const calls = [];
  let disabled = false;
  let pause;
  let result = (command) => ({ outcome: 'not_available' });
  registerCallbackAuthHook(app, registry, { agentKeyRegistry: agentKeys });
  registerPeopleCallbackMutationRoutes(
    app,
    {
      async attempt(command, caller, signal) {
        calls.push({ command, caller, signal });
        if (disabled) return { status: 'failed', effect: 'not_started', error: new Error('disabled') };
        await pause?.();
        try {
          await caller.assertCurrent();
        } catch (error) {
          return { status: 'failed', effect: 'not_started', error };
        }
        return { status: 'returned', value: result(command) };
      },
    },
    registry,
    agentKeys,
  );
  return {
    app,
    auth,
    calls,
    headers,
    key,
    registry,
    disable() {
      disabled = true;
    },
    use(next) {
      result = next;
    },
    block(wait) {
      pause = wait;
    },
    post: (method, body = sanitized[method], credentials = headers) =>
      app.inject({ method: 'POST', url: `${prefix}/${method}`, headers: credentials, payload: body }),
    get: (credentials = headers) =>
      app.inject({ url: `${prefix}/proposals/${proposalId}/status`, headers: credentials }),
  };
}

test('People mutation proxies retain exact invocation origin and typed legacy outcomes', async (t) => {
  const f = await fixture(t);
  f.use(({ operation, input }) => {
    switch (operation) {
      case 'people.claim.correct':
        return { outcome: 'applied', claim: appliedClaim };
      case 'people.claim.retire':
        return { outcome: 'replayed', claim: { ...appliedClaim, status: 'retired' } };
      case 'people.event.amend':
        return { outcome: 'applied', event: appliedEvent };
      case 'people.redact':
        return { outcome: 'replayed', item: input.item };
      case 'people.forget':
        return { outcome: 'purged', receipt };
      default:
        throw new Error('Unexpected operation');
    }
  });
  assert.equal(
    (await f.post('correct-claim', { ...sanitized['correct-claim'], sourceMessageId: 'a2a-origin' })).statusCode,
    400,
  );
  assert.equal((await f.post('amend-event', { ...sanitized['amend-event'], ownerUserId: 'foreign' })).statusCode, 400);
  assert.equal((await f.post('redact', undefined, { 'x-agent-key-secret': f.key.secret })).statusCode, 401);
  const missing = await f.registry.create('owner', 'codex', 'missing-thread');
  const noOrigin = await f.post('retire-claim', undefined, {
    'x-invocation-id': missing.invocationId,
    'x-callback-token': missing.callbackToken,
  });
  assert.equal(noOrigin.statusCode, 400);
  assert.deepEqual(noOrigin.json(), { error: 'exact_source_required' });
  assert.equal(f.calls.length, 0);

  const results = {
    'correct-claim': { outcome: 'applied', claim: appliedClaim },
    'retire-claim': { outcome: 'replayed', claim: { ...appliedClaim, status: 'retired' } },
    'amend-event': { outcome: 'applied', event: appliedEvent },
    redact: { outcome: 'replayed', item: sanitized.redact.item },
    forget: receipt,
    'forget-proposal': { result: receipt },
  };
  for (const [method, expected] of Object.entries(results)) {
    const value = await f.post(method);
    assert.equal(value.statusCode, 200, method + ': ' + value.body);
    assert.deepEqual(value.json(), expected, method);
  }
  assert.equal(f.calls.length, 6);
  for (const { command, caller, signal } of f.calls) {
    assert.equal(caller.userId, 'owner');
    assert.equal(caller.threadId, 'thread');
    assert.equal(caller.invocationId, f.auth.invocationId);
    assert.equal(caller.originTriggerMessageId, 'origin');
    assert.equal(caller.ownerAuthProvenance, 'strict');
    assert.equal(signal, caller.signal);
    assert.equal(JSON.stringify(command).includes(f.auth.callbackToken), false);
  }
  f.use(() => ({ outcome: 'person_bound' }));
  const bound = await f.post('forget-proposal');
  assert.equal(bound.statusCode, 409);
  assert.deepEqual(bound.json(), { error: 'person_bound_use_forget_person' });
  f.use(() => ({ outcome: 'conflict' }));
  assert.deepEqual((await f.post('forget-proposal')).json(), { error: 'proposal_forget_conflict' });
});

test('People status admits agent key and invocation, and disabled routes return 503 without a fallback', async (t) => {
  const f = await fixture(t);
  f.use(() => status);
  assert.equal((await f.get({})).statusCode, 401);
  assert.deepEqual((await f.get()).json(), status);
  const keyStatus = await f.get({ 'x-agent-key-secret': f.key.secret });
  assert.equal(keyStatus.statusCode, 200);
  assert.deepEqual(keyStatus.json(), status);
  assert.equal(f.calls.at(-1).caller.explicitPostProducer.kind, 'agent-key');
  assert.equal(f.calls.at(-1).caller.invocationId, f.key.agentKeyId);
  f.use(() => ({ error: 'not_available' }));
  assert.equal((await f.get()).statusCode, 404);
  f.disable();
  for (const method of Object.keys(sanitized)) {
    const response = await f.post(method);
    assert.equal(response.statusCode, 503, method + ': ' + response.body);
    assert.deepEqual(response.json(), { error: 'person_memory_unavailable' });
  }
  assert.equal((await f.get()).statusCode, 503);
});

test('People mutation is fenced if its invocation is revoked after admission', async (t) => {
  const f = await fixture(t);
  let admitted;
  const entered = new Promise((resolve) => {
    admitted = resolve;
  });
  let release;
  const paused = new Promise((resolve) => {
    release = resolve;
  });
  f.block(async () => {
    admitted();
    await paused;
  });
  const attempt = f.post('forget').then((result) => result);
  await entered;
  await f.registry.commitTerminal({
    invocationId: f.auth.invocationId,
    disposition: 'revoked',
    endedAt: Date.now(),
    endReason: 'fixture',
  });
  release();
  assert.equal((await attempt).statusCode, 503);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.post('forget')).statusCode, 401);
});

test('People mutation deadline returns 503 and aborts in-flight plugin work', async (t) => {
  const f = await fixture(t);
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (milliseconds) => {
    assert.equal(milliseconds, 5_000);
    return deadline.signal;
  });
  let admitted;
  const entered = new Promise((resolve) => {
    admitted = resolve;
  });
  let release;
  const paused = new Promise((resolve) => {
    release = resolve;
  });
  f.block(async () => {
    admitted();
    await paused;
  });
  const attempt = f.post('forget').then((result) => result);
  await entered;
  deadline.abort();
  try {
    const response = await attempt;
    assert.equal(response.statusCode, 503);
    assert.ok(f.calls[0].signal.aborted);
    assert.equal(f.calls.length, 1);
  } finally {
    release();
  }
});
