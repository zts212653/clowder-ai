import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { libraryRoutes } from '../../../.tmp/integration-tests/routes/library.mjs';

test('Library archive HTTP requests enforce the owner and only call the selected plugin writer', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const owner = 'private-owner';
  let enabled = true;
  let archived = false;
  const calls = [];
  const legacy = new Proxy({}, { get: () => assert.fail('legacy catalog or store was touched') });
  await app.register(libraryRoutes, {
    privateOwnerUserId: owner,
    catalog: legacy,
    stores: legacy,
    libraryWriteProvider: {
      async attempt(input, caller, signal) {
        await caller.assertCurrent();
        assert.equal(caller.userId, owner);
        assert.equal(caller.ownerAuthProvenance, 'strict');
        assert.equal(caller.signal, signal);
        calls.push(input);
        if (!enabled) return { status: 'failed', effect: 'not_started', error: new Error('memory_unavailable') };
        const { collectionId } = input.input;
        if (collectionId !== 'research:age')
          return { status: 'returned', value: { status: 404, error: 'Collection unavailable' } };
        archived = input.operation === 'library.archive';
        return {
          status: 'returned',
          value: {
            manifest: {
              id: collectionId,
              kind: 'research',
              displayName: 'Age',
              sensitivity: 'internal',
              status: archived ? 'archived' : 'registered',
            },
          },
        };
      },
    },
  });
  const archive = '/api/plugins/official.memory/library/research:age/archive';
  const unarchive = '/api/plugins/official.memory/library/research:age/unarchive';
  const headers = { 'x-cat-cafe-user': owner };
  assert.equal((await app.inject({ method: 'POST', url: archive })).statusCode, 401);
  assert.equal(
    (await app.inject({ method: 'POST', url: archive, headers: { 'x-cat-cafe-user': 'other' } })).statusCode,
    403,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url: archive, headers, remoteAddress: '10.0.0.2' })).statusCode,
    403,
  );
  assert.equal(calls.length, 0);

  const hidden = await app.inject({ method: 'POST', url: archive, headers });
  assert.equal(hidden.statusCode, 200);
  assert.equal(hidden.json().manifest.status, 'archived');
  const restored = await app.inject({ method: 'POST', url: unarchive, headers });
  assert.equal(restored.statusCode, 200);
  assert.equal(restored.json().manifest.status, 'registered');
  assert.deepEqual(calls, [
    { operation: 'library.archive', input: { collectionId: 'research:age' } },
    { operation: 'library.unarchive', input: { collectionId: 'research:age' } },
  ]);
  const missing = await app.inject({
    method: 'POST',
    url: archive.replace('research:age', 'research:missing'),
    headers,
  });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error, 'Collection unavailable');
  enabled = false;
  const unavailable = await app.inject({ method: 'POST', url: archive, headers });
  assert.equal(unavailable.statusCode, 503);
  assert.equal(archived, false);
});

test('Library register, rebuild, sensitivity and bind preview use only the private provider', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const owner = 'private-owner';
  const legacy = new Proxy({}, { get: () => assert.fail('legacy Library storage was accessed') });
  const register = {
    id: 'research:source',
    name: 'source',
    kind: 'research',
    displayName: 'A source',
    root: '/fixture/source',
  };
  const manifest = { ...register, sensitivity: 'private', ownerUserId: owner, status: 'registered' };
  const report = {
    root: register.root,
    totalFiles: 1,
    markdownFiles: 1,
    excludedDirs: 0,
    excludedFiles: 0,
    authorityHits: { validated: 1 },
    secretFindings: 0,
    secretDetails: [],
    safe: true,
  };
  const widening = {
    direction: 'widening',
    from: 'private',
    to: 'public',
    requiresConfirmation: true,
    message: 'Confirm visibility',
  };
  const rebuild = { indexed: 1, skipped: 0, blocked: false, secretFindings: [] };
  const responses = {
    'library.register': { manifest },
    'library.rebuild': rebuild,
    'library.sensitivity': { ...widening, status: 409 },
    'library.bind_dry_run': report,
  };
  let enabled = true;
  const calls = [];
  await app.register(libraryRoutes, {
    privateOwnerUserId: owner,
    catalog: legacy,
    stores: legacy,
    libraryWriteProvider: {
      async attempt(action, caller) {
        await caller.assertCurrent();
        assert.equal(caller.userId, owner);
        assert.equal(caller.ownerAuthProvenance, 'strict');
        calls.push(action);
        return enabled
          ? { status: 'returned', value: responses[action.operation] }
          : { status: 'failed', effect: 'not_started', error: new Error('unavailable') };
      },
    },
  });
  const headers = { 'x-cat-cafe-user': owner };
  const actions = [
    { method: 'POST', path: 'register', payload: register, status: 200, body: { manifest } },
    { method: 'POST', path: 'research:source/rebuild', payload: { force: true }, status: 200, body: rebuild },
    {
      method: 'PUT',
      path: 'research:source/sensitivity',
      payload: { sensitivity: 'public' },
      status: 409,
      body: widening,
    },
    { method: 'POST', path: 'bind-dry-run', payload: { root: register.root }, status: 200, body: report },
  ];
  for (const { method, path, payload, status, body } of actions) {
    const response = await app.inject({
      method,
      url: '/api/plugins/official.memory/library/' + path,
      headers,
      payload,
    });
    assert.equal(response.statusCode, status, response.body);
    assert.deepEqual(response.json(), body);
  }
  assert.deepEqual(
    calls.map(({ operation }) => operation),
    Object.keys(responses),
  );
  assert.equal(calls[1].input.force, true);
  const invalid = await app.inject({
    method: 'POST',
    url: '/api/plugins/official.memory/library/register',
    headers,
    payload: { ...register, id: '../bad' },
  });
  assert.equal(invalid.statusCode, 400);
  enabled = false;
  for (const { method, path, payload } of actions) {
    assert.equal(
      (await app.inject({ method, url: '/api/plugins/official.memory/library/' + path, headers, payload })).statusCode,
      503,
    );
  }
});

test('Library tool usage combines generic event counts with private Owner-only history', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const owner = 'private-owner';
  const legacy = new Proxy({}, { get: () => assert.fail('legacy Library storage was accessed') });
  const recallEventStats = { total: 6, consumed: 2, reformulated: 1, abandoned: 1, fellBackToGrep: 0 };
  const requests = [];
  let enabled = true;
  await app.register(libraryRoutes, {
    privateOwnerUserId: owner,
    catalog: legacy,
    stores: legacy,
    redis: {
      async scan() {
        return ['0', ['tool-event-log:fixture-thread']];
      },
      async zrange() {
        return [
          JSON.stringify({
            invocationId: 'fixture',
            sessionId: 'fixture',
            threadId: 'fixture-thread',
            catId: 'codex',
            toolName: 'search_evidence',
            timestamp: 10,
            turnIndex: 0,
            status: 'success',
            summary: {},
          }),
        ];
      },
    },
    recallUsageProvider: {
      async attempt(request, caller) {
        assert.equal(caller.userId, owner);
        assert.equal(caller.ownerAuthProvenance, 'strict');
        await caller.assertCurrent();
        requests.push(request);
        return enabled
          ? {
              status: 'returned',
              value: { recallEventStats, expansionCounts: { followedEvents: 5, presentedEvents: 10 } },
            }
          : { status: 'failed', effect: 'not_started', error: new Error('unavailable') };
      },
    },
  });
  const url = '/api/plugins/official.memory/library/tool-usage-metrics';
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await app.inject({ url, headers: { 'x-cat-cafe-user': 'foreign' } })).statusCode, 403);
  assert.deepEqual(requests, []);
  const headers = { 'x-cat-cafe-user': owner };
  const response = await app.inject({ url, headers });
  assert.equal(response.statusCode, 200, response.body);
  const value = response.json();
  assert.deepEqual(value.recallEventStats, recallEventStats);
  assert.equal(value.expansionFollowupRate.value, 50);
  assert.equal(value.expansionFollowupRate.sampleN, 10);
  assert.equal(value.distribution.searchEvidence.sampleN, 1);
  assert.equal(value.threadCount, 1);
  assert.deepEqual(requests, [{ operation: 'recall.tool_usage', input: {} }]);
  enabled = false;
  assert.equal((await app.inject({ url, headers })).statusCode, 503);
});
