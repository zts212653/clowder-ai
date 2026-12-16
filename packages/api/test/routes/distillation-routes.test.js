import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { distillationPluginRoutes } from '../../.tmp/integration-tests/routes/memory/distillation-plugin-routes.mjs';

test('Distillation keeps its four authenticated plugin routes and disabled status', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const owner = process.env.DEFAULT_OWNER_USER_ID || 'default-user';
  const candidateId = 'a05cf83a-d988-4eee-83ae-f3e52952084b';
  const headers = { 'x-fixture-session': owner };
  const calls = [];
  let enabled = true;
  app.addHook('onRequest', async (request) => {
    request.sessionUserId = request.headers['x-fixture-session'];
  });
  await app.register(distillationPluginRoutes, {
    ownerUserId: owner,
    async run(command, userId) {
      assert.equal(userId, owner);
      calls.push(command);
      if (!enabled) return { status: 503, error: 'Distillation unavailable' };
      switch (command.operation) {
        case 'distillation.mark_generalizable':
          return command.input.anchor === 'missing'
            ? { status: 404, error: 'Anchor "missing" not found' }
            : { ok: true, ...command.input };
        case 'distillation.nominate':
          return { id: candidateId, status: 'pending', anchor: command.input.anchor };
        case 'distillation.review':
          return { ok: true, id: command.input.id, decision: command.input.decision };
        case 'distillation.candidates':
          return { candidates: [{ id: candidateId, anchor: 'lesson-1', status: 'pending' }] };
      }
    },
  });
  const patch = {
    method: 'PATCH',
    url: '/api/plugins/official.memory/evidence/lesson-1/generalizable',
    payload: { generalizable: true },
  };
  assert.equal((await app.inject(patch)).statusCode, 401);
  assert.equal((await app.inject({ ...patch, headers: { 'x-fixture-session': 'someone-else' } })).statusCode, 403);
  assert.equal((await app.inject({ ...patch, headers, payload: { generalizable: 'true' } })).statusCode, 400);
  assert.deepEqual(calls, []);
  for (const generalizable of [true, false]) {
    const response = await app.inject({ ...patch, headers, payload: { generalizable } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { ok: true, anchor: 'lesson-1', generalizable });
  }
  assert.equal(
    (await app.inject({ ...patch, headers, url: '/api/plugins/official.memory/evidence/missing/generalizable' }))
      .statusCode,
    404,
  );
  const nomination = { anchor: 'lesson-1', projectPath: '/fixture/project' };
  const submitted = await app.inject({
    method: 'POST',
    url: '/api/plugins/official.memory/distillation/nominate',
    headers,
    payload: nomination,
  });
  assert.equal(submitted.statusCode, 200, submitted.body);
  assert.equal(submitted.json().status, 'pending');
  assert.equal(
    (await app.inject({ url: '/api/plugins/official.memory/distillation/candidates', headers })).json().candidates[0]
      .id,
    candidateId,
  );
  const review = await app.inject({
    method: 'POST',
    url: '/api/plugins/official.memory/distillation/' + candidateId + '/review',
    headers,
    payload: { decision: 'approve', reviewerId: owner },
  });
  assert.equal(review.statusCode, 200, review.body);
  assert.equal(review.json().decision, 'approve');
  assert.deepEqual(
    calls.map(({ operation }) => operation),
    [
      'distillation.mark_generalizable',
      'distillation.mark_generalizable',
      'distillation.mark_generalizable',
      'distillation.nominate',
      'distillation.candidates',
      'distillation.review',
    ],
  );
  enabled = false;
  assert.equal(
    (await app.inject({ url: '/api/plugins/official.memory/distillation/candidates', headers })).statusCode,
    503,
  );
});
