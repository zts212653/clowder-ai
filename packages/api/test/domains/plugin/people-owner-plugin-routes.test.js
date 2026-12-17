import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { peopleOwnerPluginRoutes } from '../../../.tmp/integration-tests/routes/memory/people-owner-plugin-routes.mjs';
import { sessionAuthPlugin, sessionRoute } from '../../../dist/infrastructure/session-auth.js';

const owner = 'fixture-owner';
const origin = 'http://localhost:3003';
const revision = 'sha256:' + 'a'.repeat(64);
const personId = 'person_fixture';
const proposalId = 'person_candidate_fixture';
const deferredId = 'deferred_person_' + 'c'.repeat(32);
const requestId = 'person_forget_' + 'd'.repeat(40);
const personPath = '/api/plugins/official.memory/people/' + personId;
const proposalPath = `/api/person-memory-proposals/${proposalId}/forget`;
const deferredPath = `/api/plugins/official.memory/people/deferred/${deferredId}/actions`;
const correct = {
  action: 'correct_claim',
  claimId: 'person_claim_fixture',
  requestId,
  expectedRevision: revision,
  payload: { kind: 'reported_fact', predicate: 'team', value: 'Reliability', assertedBy: 'owner' },
};
const redact = {
  action: 'redact_item',
  item: { kind: 'claim', id: correct.claimId },
  requestId,
  expectedRevision: revision,
  confirmed: true,
};
const personForget = { action: 'hard_forget_person', requestId, expectedPersonRevision: revision, confirmed: true };
const proposalForget = { requestId, expectedRevision: revision, confirmed: true };
const deferredForget = { action: 'forget', ...proposalForget };
const receipt = {
  requestId,
  ownerUserId: owner,
  completedAt: 100,
  purgedSurfaceCounts: {},
  verdict: 'purged',
};
const digest = (domain, value) =>
  'sha256:' + createHash('sha256').update(domain).update('\0').update(JSON.stringify(value)).digest('hex');

async function fixture(t, sessionOwner = owner) {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId: sessionOwner });
  let bindingId;
  app.addHook('preHandler', async (request) => {
    if (request.sessionUserId) bindingId = request.sessionBindingId;
  });
  const calls = [];
  let disabled = false;
  let value = () => ({ error: 'not_available' });
  await app.register(peopleOwnerPluginRoutes, {
    ownerUserId: owner,
    provider: {
      async attempt(command, caller, signal) {
        await caller.assertCurrent();
        calls.push({ command, caller, signal });
        return disabled
          ? { status: 'failed', effect: 'not_started', error: new Error('disabled') }
          : { status: 'returned', value: value(command) };
      },
    },
  });
  const login = await app.inject({ url: '/api/session', headers: { origin } });
  assert.equal(login.statusCode, 200);
  const sessionCookie = login.cookies.map(({ name, value: token }) => `${name}=${token}`).join('; ');
  const { csrfToken } = login.json();
  const headers = { cookie: sessionCookie, 'x-csrf-token': csrfToken, origin };
  return {
    calls,
    headers,
    csrfToken,
    sessionBindingId: () => bindingId,
    disable() {
      disabled = true;
    },
    use(read) {
      value = read;
    },
    get: (url, credentials = headers) => app.inject({ url, headers: credentials }),
    post: (url, payload, credentials = headers) => app.inject({ method: 'POST', url, headers: credentials, payload }),
  };
}

test('owner People actions derive provenance only from a signed session and verified browser request', async (t) => {
  const f = await fixture(t);
  const route = personPath + '/actions';
  const success = { action: 'correct_claim', outcome: 'applied', itemId: correct.claimId, revision };
  f.use(() => success);
  for (const headers of [
    { ...f.headers, 'x-csrf-token': 'wrong' },
    { ...f.headers, 'x-invocation-id': 'untrusted' },
    { ...f.headers, origin: 'https://untrusted.invalid' },
  ])
    assert.equal((await f.post(route, correct, headers)).statusCode, 403);
  assert.equal((await f.post(route, correct, {})).statusCode, 401);
  assert.equal((await f.post(route, { ...correct, personId: 'person_other' })).statusCode, 400);
  assert.equal((await f.post(route, { ...correct, expectedRevision: 'invalid' })).statusCode, 400);
  assert.equal(f.calls.length, 0);

  const response = await f.post(route, correct);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), success);
  const { command, caller, signal } = f.calls[0];
  assert.deepEqual(command, { operation: 'people.owner.action', input: { ...correct, personId } });
  assert.equal(caller.memoryPrivateOwnerAccess, true);
  assert.equal(caller.browserAuthority, 'confirmed');
  assert.equal(caller.signal, signal);
  assert.ok(f.sessionBindingId());
  assert.deepEqual(caller.browserActionBinding, {
    sessionBindingDigest: digest('f276-owner-session-binding-v1', f.sessionBindingId()),
    csrfVerificationDigest: digest('f276-owner-csrf-verification-v1', f.csrfToken),
  });
  assert.equal(JSON.stringify({ command, caller }).includes(f.csrfToken), false);
  assert.equal(JSON.stringify({ command, caller }).includes(f.sessionBindingId()), false);

  f.use(() => ({ error: 'stale_revision' }));
  assert.equal((await f.post(route, correct)).statusCode, 409);
  f.use(() => ({ error: 'source_unavailable' }));
  assert.deepEqual((await f.post(route, correct)).json(), { error: 'source_unavailable' });
  f.use(() => ({ action: 'redact_item', outcome: 'replayed', item: redact.item }));
  assert.equal((await f.post(route, redact)).statusCode, 200);
  f.use(() => ({ outcome: 'replayed', receipt }));
  const forgotten = await f.post(route, personForget);
  assert.equal(forgotten.statusCode, 200);
  assert.deepEqual(forgotten.json(), { action: 'hard_forget_person', outcome: 'replayed', receipt });
  assert.deepEqual(f.calls.at(-1).command, {
    operation: 'people.forget',
    input: { kind: 'browser_person', personId, requestId, expectedPersonRevision: revision, confirmed: true },
  });
});

test('owner People reads, proposal forget and deferred actions use one provider and remain routable while disabled', async (t) => {
  const f = await fixture(t);
  const emptyList = { readStatus: 'ready', entries: [], meta: { count: 0, limit: 20, offset: 0, hasMore: false } };
  f.use(({ operation, input }) => {
    switch (operation) {
      case 'people.owner.list':
        return emptyList;
      case 'people.owner.usage':
        return { error: 'Revision changed' };
      case 'people.owner.source':
        return { status: 'unavailable', sources: [] };
      case 'people.deferred.list':
        return { entries: [], nextCursor: null };
      case 'people.deferred.action':
        return { action: 'forget', outcome: 'applied' };
      case 'people.forget':
        return input.inspect
          ? { outcome: 'eligible', count: 1, revision, proposalIds: [proposalId] }
          : { outcome: 'purged', receipt };
      default:
        return { error: 'not_available' };
    }
  });
  const list = await f.get('/api/plugins/official.memory/people');
  assert.deepEqual(list.json(), emptyList);
  assert.equal(f.calls[0].caller.browserAuthority, 'session');
  assert.equal(f.calls[0].caller.browserActionBinding, undefined);
  assert.equal((await f.get(personPath)).statusCode, 404);
  assert.equal((await f.get(personPath + '/usage?revision=' + revision)).statusCode, 409);
  assert.deepEqual((await f.get(personPath + '/source?kind=person')).json(), { status: 'unavailable', sources: [] });
  assert.deepEqual((await f.get('/api/plugins/official.memory/people/deferred')).json(), {
    entries: [],
    nextCursor: null,
  });
  assert.deepEqual((await f.post(deferredPath, deferredForget)).json(), { action: 'forget', outcome: 'applied' });
  assert.equal(f.calls.at(-1).caller.browserAuthority, 'confirmed');
  const preview = await f.get(proposalPath);
  assert.deepEqual(preview.json(), { outcome: 'eligible', count: 1, revision, proposalIds: [proposalId] });
  assert.equal(f.calls.at(-1).caller.browserAuthority, 'session');
  const proposalResult = await f.post(proposalPath, proposalForget);
  assert.deepEqual(proposalResult.json(), { outcome: 'purged', receipt });
  assert.deepEqual(f.calls.at(-1).command, {
    operation: 'people.forget',
    input: { kind: 'browser_proposal', proposalId, ...proposalForget },
  });
  f.use(() => ({ outcome: 'person_bound' }));
  assert.equal((await f.post(proposalPath, proposalForget)).statusCode, 409);
  f.disable();
  for (const path of [
    '/api/plugins/official.memory/people',
    personPath,
    personPath + '/source?kind=person',
    personPath + '/usage?revision=' + revision,
    '/api/plugins/official.memory/people/deferred',
    proposalPath,
  ]) {
    assert.equal((await f.get(path)).statusCode, 503, path);
  }
  for (const [path, payload] of [
    [personPath + '/actions', correct],
    [personPath + '/actions', personForget],
    [deferredPath, deferredForget],
    [proposalPath, proposalForget],
  ]) {
    assert.equal((await f.post(path, payload)).statusCode, 503, path);
  }
});

test('a different signed browser owner cannot read or mutate configured-owner People', async (t) => {
  const f = await fixture(t, 'foreign-owner');
  assert.equal((await f.get('/api/plugins/official.memory/people')).statusCode, 403);
  assert.equal((await f.post(personPath + '/actions', correct)).statusCode, 403);
  assert.equal(f.calls.length, 0);
});
