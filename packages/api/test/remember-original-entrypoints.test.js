import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { registerCallbackAuthHook, requireCallbackAuth } from '../dist/routes/callback-auth-prehandler.js';
import { registerCallbackRememberRoutes } from '../../../../integrations/test/api/routes/callback-remember-routes.mjs';

test('remember forwards all original targets with a stable authenticated receipt key', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const owner = 'remember-owner',
    thread = 'remember-thread',
    cat = 'codex';
  const registry = new InvocationRegistry();
  const messages = new MessageStore();
  const auth = await registry.create(owner, cat, thread);
  const sockets = { broadcastToRoom() {}, emitToUser() {} };
  registerCallbackAuthHook(app, registry);
  registerCallbackRememberRoutes(app, { registry, messageStore: messages, socketManager: sockets });
  const paths = {
    profile: 'propose-profile-update',
    taste: 'propose-taste',
    entity: 'propose-entity',
    matter: 'memory-matters/write',
    person: 'propose-person-memory',
    event_correction: 'propose-event-memory-correction',
    person_abstain: 'record-proactive-memory-abstention',
    person_defer: 'defer-person-memory',
    person_revision: 'person-memory/correct-claim',
  };
  const seen = [];
  for (const [target, path] of Object.entries(paths)) {
    app.post('/api/callbacks/' + path, (request, reply) => {
      const actor = requireCallbackAuth(request, reply);
      if (!actor) return;
      const key = request.body.clientRequestId ?? request.body.requestId;
      seen.push({ target, owner: actor.userId, cat: actor.catId, thread: actor.threadId, key, body: request.body });
      if (target === 'matter') return reply.code(201).send({ outcome: 'applied', matter: { matterId: key } });
      if (target === 'person_defer') return { status: 'recorded', receiptId: key };
      if (target === 'person_abstain') return { status: 'recorded' };
      if (target === 'person_revision')
        return { outcome: 'applied', claim: { claimId: key, personId: 'person_fixture' } };
      return { status: 'pending', proposalId: key };
    });
  }
  const headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
  const submit = (clientRequestId, targets) =>
    app.inject({
      method: 'POST',
      url: '/api/callbacks/remember',
      headers,
      payload: {
        clientRequestId,
        items: targets.map((target) => ({
          itemId: target,
          target,
          payload: target === 'person_revision' ? { action: 'correct_claim' } : {},
        })),
      },
    });
  const firstTargets = ['profile', 'taste', 'entity', 'matter'];
  const first = (await submit('primary', firstTargets)).json();
  assert.deepEqual(
    first.results.map((row) => row.statusCode),
    [200, 200, 200, 201],
  );
  assert.deepEqual(
    seen.map((row) => row.target),
    firstTargets,
  );
  assert.deepEqual(
    seen.map((row) => row.key),
    firstTargets.map((target) => first.groupId + ':' + target),
  );
  const firstCard = (await messages.getById(first.messageId)).extra.rich.blocks[0].meta.memoryGroup;
  assert.equal(firstCard.rows[3].resultRef, first.results[3].result.matter.matterId);
  const replay = (await submit('primary', firstTargets)).json();
  assert.equal(replay.groupId, first.groupId);
  assert.equal(replay.messageId, first.messageId);
  assert.deepEqual(replay.results, first.results);

  const second = (await submit('secondary', ['person', 'event_correction', 'person_abstain', 'person_defer'])).json();
  assert.deepEqual(
    second.results.map((row) => row.statusCode),
    [200, 200, 200, 200],
  );
  const secondCard = (await messages.getById(second.messageId)).extra.rich.blocks[0].meta.memoryGroup;
  assert.deepEqual(
    secondCard.rows.map((row) => row.target),
    ['person', 'event_correction'],
  );
  const abstain = seen.find((row) => row.target === 'person_abstain');
  assert.equal(abstain.key, undefined);
  const revision = (await submit('revision', ['person_revision'])).json();
  assert.equal(revision.results[0].statusCode, 200);
  assert.equal(seen.at(-1).body.action, undefined);
  assert.ok(seen.every((row) => row.owner === owner && row.cat === cat && row.thread === thread));
});
