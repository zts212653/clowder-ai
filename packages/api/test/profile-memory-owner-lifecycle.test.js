import assert from 'node:assert/strict';
import { test } from 'node:test';
import { profileRevisionOf } from '@cat-cafe/shared/profile-revision';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { sessionAuthPlugin, sessionRoute } from '../dist/infrastructure/session-auth.js';
import { profileMemoryOwnerRoutes } from '../../../../integrations/test/api/routes/profile-memory-owner.mjs';

const ownerUserId = 'profile-owner';
const origin = 'http://localhost:3003';
const api = '/api/plugins/official.memory/profile';
const corpus = {
  id: 'corpus',
  type: 'profile',
  layer: 'corpus',
  status: 'active',
  relationshipKey: null,
  uri: 'cat-cafe-profile://corpus/current',
  title: 'Corpus',
  content: 'Private corpus fixture',
  revision: profileRevisionOf('Private corpus fixture'),
};
const primer = {
  ...corpus,
  id: 'primer:maine-coon',
  layer: 'primer',
  relationshipKey: 'maine-coon',
  uri: 'cat-cafe-profile://relationship/current',
  title: 'Primer',
  content: 'Private primer fixture',
  revision: profileRevisionOf('Private primer fixture'),
};

async function setup(t) {
  const app = Fastify();
  t.after(() => app.close());
  const calls = [];
  const entries = new Map([
    ['corpus', corpus],
    [primer.id, primer],
  ]);
  let sourceOwner = ownerUserId;
  let mutation;
  await app.register(cookie);
  await app.register(sessionAuthPlugin);
  await app.register(sessionRoute, { ownerUserId });
  await app.register(profileMemoryOwnerRoutes, {
    ownerUserId,
    store: {
      async list(user) {
        assert.equal(user, ownerUserId);
        return [...entries.values()];
      },
      async get(user, id) {
        assert.equal(user, ownerUserId);
        return entries.get(id) ?? null;
      },
      async provenance(user, id, revision) {
        assert.equal(user, ownerUserId);
        assert.equal(revision, entries.get(id)?.revision);
        return {
          outcome: 'found',
          coordinates: [{ threadId: 'source-thread', messageId: 'source-message', occurredAt: 12 }],
        };
      },
      async usage() {
        return { outcome: 'not_available' };
      },
    },
    readProposals: async (user, targetPath, assertCurrent) => {
      assert.equal(user, ownerUserId);
      assertCurrent();
      return [{ fixture: targetPath }];
    },
    ownerActionProvider: {
      async attempt(command, actor) {
        await actor.assertCurrent();
        calls.push([command, actor]);
        return mutation === undefined
          ? { status: 'failed', effect: 'not_started', error: new Error('disabled') }
          : { status: 'returned', value: mutation };
      },
    },
    sourceReaders: {
      threadStore: {
        get: async (id) => (id === 'source-thread' ? { id, title: 'Approved source', createdBy: sourceOwner } : null),
        list: async () => [],
      },
      messageStore: {
        getById: async (id) =>
          id === 'source-message'
            ? {
                id,
                threadId: 'source-thread',
                userId: ownerUserId,
                catId: null,
                timestamp: 12,
                content: 'Private conversation only',
                deliveryStatus: 'delivered',
              }
            : null,
      },
    },
  });
  const login = await app.inject({ url: '/api/session', headers: { origin } });
  const headers = { cookie: login.headers['set-cookie'].split(';', 1)[0] };
  const auth = { ...headers, origin, 'x-csrf-token': login.json().csrfToken };
  return {
    app,
    headers,
    auth,
    calls,
    entries,
    setMutation(value) {
      mutation = value;
    },
    shareSourceWith(user) {
      sourceOwner = user;
    },
  };
}

test('Profile owner lists plugin targets and opens only retained, canonically visible source coordinates', async (t) => {
  const f = await setup(t);
  assert.equal((await f.app.inject(api)).statusCode, 401);
  const all = await f.app.inject({ url: api, headers: f.headers });
  assert.equal(all.statusCode, 200, all.body);
  assert.deepEqual(
    all.json().entries.map(({ id, proposals }) => [id, proposals[0].fixture]),
    [
      ['corpus', 'corpus/shared-facts.md'],
      ['primer:maine-coon', 'relationship/maine-coon-primer.md'],
    ],
  );
  assert.equal(all.json().capsuleSetup.revision, profileRevisionOf(''));
  const base = api + '/primer:maine-coon/source';
  assert.equal((await f.app.inject({ url: base, headers: f.headers })).statusCode, 400);
  assert.equal(
    (await f.app.inject({ url: base + '?revision=' + corpus.revision, headers: f.headers })).statusCode,
    409,
  );
  const url = base + '?revision=' + primer.revision;
  const found = await f.app.inject({ url, headers: f.headers });
  assert.deepEqual(found.json(), {
    status: 'ready',
    sources: [
      {
        label: 'Approved source',
        occurredAt: 12,
        canOpen: true,
        threadId: 'source-thread',
        messageId: 'source-message',
      },
    ],
  });
  assert.doesNotMatch(found.body, /Private conversation only/);
  f.shareSourceWith('other-owner');
  assert.deepEqual((await f.app.inject({ url, headers: f.headers })).json(), { status: 'unavailable', sources: [] });
});

test('confirmed Profile Owner mutation forwards exact requests and replay/forget/error results', async (t) => {
  const f = await setup(t);
  const url = api + '/corpus/actions';
  const command = {
    action: 'replace_content',
    requestId: 'profile-owner-replacement-request-123',
    expectedRevision: corpus.revision,
    content: 'Corrected',
  };
  const action = (payload, headers = f.auth) => f.app.inject({ method: 'POST', url, headers, payload });
  assert.equal((await action(command, f.headers)).statusCode, 403);
  assert.equal((await action(command, { ...f.auth, 'x-cat-cafe-user': ownerUserId })).statusCode, 403);
  assert.deepEqual(f.calls, []);
  assert.equal((await action(command)).statusCode, 503);
  const revised = profileRevisionOf(command.content);
  const written = {
    memoryId: 'corpus',
    action: 'replace_content',
    outcome: 'applied',
    revision: revised,
    status: 'active',
  };
  f.setMutation(written);
  assert.deepEqual((await action(command)).json(), written);
  assert.deepEqual(f.calls.at(-1)[0], { operation: 'profile.owner_action', input: { memoryId: 'corpus', command } });
  assert.equal(f.calls.at(-1)[1].browserAuthority, 'confirmed');
  assert.equal(f.calls.at(-1)[1].memoryPrivateOwnerAccess, true);
  f.setMutation({ ...written, outcome: 'replayed' });
  assert.equal((await action(command)).json().outcome, 'replayed');
  f.setMutation({ error: 'stale_revision' });
  assert.equal((await action(command)).statusCode, 409);
  const forget = {
    action: 'hard_forget',
    requestId: 'profile-owner-forget-request-12345',
    expectedRevision: revised,
    confirmed: true,
  };
  f.setMutation({
    action: 'hard_forget',
    outcome: 'applied',
    memoryId: 'corpus',
    forgetScope: {
      canonicalMemory: 'deleted',
      derivedProjections: 'invalidated',
      originalSource: 'preserved',
      immutableAudit: 'retained',
    },
  });
  const result = await action(forget);
  assert.equal(result.statusCode, 200, result.body);
  assert.equal(result.json().forgetScope.immutableAudit, 'retained');
});
