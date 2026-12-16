import assert from 'node:assert/strict';
import { test } from 'node:test';
import { profileRevisionOf } from '@cat-cafe/shared/profile-revision';
import Fastify from 'fastify';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';
import { registerCallbackReadProfileRoutes } from '../../../../integrations/test/api/routes/callback-read-profile-routes.mjs';

const layers = [
  ['primer', 'primer:maine-coon', 'cat-cafe-profile://relationship/current'],
  ['corpus', 'corpus', 'cat-cafe-profile://corpus/current'],
  ['capsule', 'capsule', 'cat-cafe-profile://capsule/current'],
];
async function fixture(t) {
  const app = Fastify();
  const registry = new InvocationRegistry();
  const entries = new Map();
  const reads = [];
  const receipts = [];
  let stopped = false;
  let receiptOutcome;
  t.after(() => app.close());
  registerCallbackAuthHook(app, registry);
  registerCallbackReadProfileRoutes(app, {
    relationshipKey: (_owner, catId) => {
      if (catId === 'opus') return 'ragdoll';
      if (catId === 'codex' || catId === 'codex-sol') return 'maine-coon';
      throw new Error('unknown relationship');
    },
    profileMemory: {
      async get(owner, memoryId) {
        reads.push([owner, memoryId]);
        if (stopped) throw new Error('plugin stopped');
        return entries.get(JSON.stringify([owner, memoryId])) ?? null;
      },
    },
    readUsageProvider: {
      async attempt(command, actor) {
        await actor.assertCurrent();
        receipts.push([command, actor]);
        return receiptOutcome === undefined
          ? { status: 'failed', effect: 'not_started', error: new Error('recording unavailable') }
          : { status: 'returned', value: receiptOutcome };
      },
    },
  });
  return {
    app,
    reads,
    receipts,
    seed(owner, id, content) {
      const revision = profileRevisionOf(content);
      entries.set(JSON.stringify([owner, id]), { id, content, revision });
      return revision;
    },
    setStopped(value) {
      stopped = value;
    },
    setReceipt(value) {
      receiptOutcome = value;
    },
    async open(userId, catId, query) {
      const auth = await registry.create(userId, catId, 'thread_1');
      const headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
      return app.inject({ url: '/api/callbacks/profile?' + new URLSearchParams(query), headers });
    },
  };
}

test('Profile callbacks require an actual invocation and reject invalid layers and unbound members', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.app.inject('/api/callbacks/profile?layer=unknown')).statusCode, 401);
  assert.equal((await f.open('alice', 'opus', { layer: 'unknown' })).statusCode, 400);
  assert.equal((await f.open('alice', 'opus', { expectedRevision: 'bad-revision' })).statusCode, 400);
  const missing = await f.open('alice', 'unknown', {});
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error, 'no_primer');
  assert.deepEqual(f.reads, []);
  f.seed('alice', 'primer:ragdoll', 'Current Ragdoll');
  const response = await f.open('alice', 'opus', {});
  assert.equal(response.json().relationshipKey, 'ragdoll');
  assert.equal(response.json().content, 'Current Ragdoll');
});

for (const [layer, memoryId, uri] of layers) {
  test(layer + ' callback preserves owner, exact revision, missing and stopped results', async (t) => {
    const f = await fixture(t);
    const missing = await f.open('alice', 'codex-sol', { layer });
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(missing.json(), { error: 'no_' + layer, uri, emptyRevision: profileRevisionOf('') });
    const original = f.seed('alice', memoryId, 'private original ' + layer);
    const initial = await f.open('alice', 'codex-sol', { layer, expectedRevision: original });
    assert.equal(initial.statusCode, 200, initial.body);
    assert.equal(initial.headers['cache-control'], 'private, no-store');
    assert.deepEqual(initial.json(), {
      layer,
      uri,
      content: 'private original ' + layer,
      revision: original,
      usageRecorded: false,
      ...(layer === 'primer' && { relationshipKey: 'maine-coon' }),
    });
    const foreign = await f.open('bob', 'codex-sol', { layer });
    assert.equal(foreign.statusCode, 404);
    assert.equal(foreign.json().content, undefined);
    assert.deepEqual(f.reads.slice(0, 3), [
      ['alice', memoryId],
      ['alice', memoryId],
      ['bob', memoryId],
    ]);

    const corrected = f.seed('alice', memoryId, 'private corrected');
    const stale = await f.open('alice', 'codex-sol', { layer, expectedRevision: original });
    assert.equal(stale.statusCode, 409);
    assert.deepEqual(stale.json(), { error: 'profile_revision_changed' });
    f.setStopped(true);
    const stopped = await f.open('alice', 'codex-sol', { layer });
    assert.equal(stopped.statusCode, 503);
    assert.deepEqual(stopped.json(), { error: layer + '_target_unavailable', uri });
    f.setStopped(false);
    const restarted = await f.open('alice', 'codex-sol', { layer, expectedRevision: corrected });
    assert.equal(restarted.json().content, 'private corrected');
  });

  test(layer + ' callback returns no bytes if requested read evidence cannot be recorded', async (t) => {
    const f = await fixture(t);
    const revision = f.seed('alice', memoryId, 'receipt required');
    const denied = await f.open('alice', 'codex-sol', { layer, requestId: 'record-me' });
    assert.equal(denied.statusCode, 503);
    assert.deepEqual(denied.json(), { error: 'profile_read_recording_unavailable', readRequestId: 'record-me' });
    const [command, actor] = f.receipts[0];
    assert.equal(command.operation, 'profile.read_usage');
    assert.equal(command.input.principalKind, 'invocation');
    assert.equal(command.input.memoryId, memoryId);
    assert.equal(command.input.revision, revision);
    assert.equal(actor.userId, 'alice');
    assert.equal(actor.catId, 'codex-sol');
    const legacy = await f.open('alice', 'codex-sol', { layer });
    assert.equal(legacy.json().usageRecorded, false);
    assert.equal(legacy.json().content, 'receipt required');
    f.setReceipt('conflict');
    const conflict = await f.open('alice', 'codex-sol', { layer, requestId: 'record-me' });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().content, undefined);
  });
}
