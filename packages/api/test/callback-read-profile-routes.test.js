import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { createProfileReadTargetResolver } from '../dist/domains/plugin/host-surface/memory/profile-memory-provider.js';

describe('callback read-profile route', () => {
  let app;
  let dataDir;
  let registry;
  let repository;
  let readProfileMemory;

  async function getProfile(userId, catId, layer = 'primer', expectedRevision) {
    const { invocationId, callbackToken } = await registry.create(userId, catId, 'thread_1');
    return app.inject({
      method: 'GET',
      url: `/api/callbacks/profile?${new URLSearchParams({ layer, ...(expectedRevision ? { expectedRevision } : {}) })}`,
      headers: { 'x-invocation-id': invocationId, 'x-callback-token': callbackToken },
    });
  }

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'f231-read-profile-'));
    const { FileProfileRepository } = await import('../dist/domains/cats/services/profile/ProfileRepository.js');
    const { InvocationRegistry } = await import(
      '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js'
    );
    const { registerCallbackAuthHook } = await import('../dist/routes/callback-auth-prehandler.js');
    const { registerCallbackReadProfileRoutes } = await import('../dist/routes/callback-read-profile-routes.js');

    repository = new FileProfileRepository({
      dataDir,
      relationshipKeyForCat: (catId) => ({ codex: 'maine-coon', 'codex-sol': 'maine-coon', opus: 'ragdoll' })[catId],
    });
    registry = new InvocationRegistry();
    app = Fastify();
    registerCallbackAuthHook(app, registry);
    readProfileMemory = async (owner, memoryId) => {
      const snapshot =
        memoryId === 'capsule'
          ? repository.readCapsule(owner)
          : memoryId === 'corpus'
            ? repository.readCorpus(owner)
            : repository.readPrimer({ userId: owner, catId: 'fixture', relationshipKey: memoryId.slice(7) });
      return snapshot ? { ...snapshot, id: memoryId } : null;
    };
    registerCallbackReadProfileRoutes(app, {
      resolveTarget: createProfileReadTargetResolver(repository),
      profileMemory: { get: (...args) => readProfileMemory(...args) },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('reads the current authenticated user/persona without target identity input', async () => {
    const scope = repository.scope('alice', 'codex-sol');
    const path = repository.primerPath(scope);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'MAINE COON RELATIONSHIP', 'utf8');

    const response = await getProfile('alice', 'codex-sol');
    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.equal(body.layer, 'primer');
    assert.equal(body.uri, 'cat-cafe-profile://relationship/current');
    assert.equal(body.relationshipKey, 'maine-coon');
    assert.equal(body.content, 'MAINE COON RELATIONSHIP');
    assert.ok(body.revision?.startsWith('sha256:'), 'revision included in primer read');
  });

  it('reads the authenticated Primer from the plugin and fails closed while it is unavailable', async () => {
    const revision = 'sha256:' + 'a'.repeat(64);
    const calls = [];
    readProfileMemory = async (owner, memoryId) => {
      calls.push([owner, memoryId]);
      return { id: memoryId, content: 'PLUGIN_PRIMER_FIXTURE', revision };
    };
    const read = await getProfile('alice', 'codex-sol');
    assert.equal(read.statusCode, 200, read.body);
    assert.deepEqual(calls, [['alice', 'primer:maine-coon']]);
    assert.equal(read.json().content, 'PLUGIN_PRIMER_FIXTURE');
    assert.equal(read.json().revision, revision);
    const stale = await getProfile('alice', 'codex-sol', 'primer', 'sha256:' + 'b'.repeat(64));
    assert.equal(stale.statusCode, 409);
    assert.doesNotMatch(stale.body, /PLUGIN_PRIMER_FIXTURE/);

    readProfileMemory = async () => ({ id: 'primer:ragdoll', content: 'WRONG_PERSONA_FIXTURE', revision });
    const mismatch = await getProfile('alice', 'codex-sol');
    assert.equal(mismatch.statusCode, 404);
    assert.doesNotMatch(mismatch.body, /WRONG_PERSONA_FIXTURE/);

    readProfileMemory = async () => {
      throw new Error('memory_unavailable');
    };
    const stopped = await getProfile('alice', 'codex-sol');
    assert.equal(stopped.statusCode, 503);
    assert.equal(stopped.json().error, 'primer_target_unavailable');
  });

  for (const layer of ['capsule', 'corpus']) {
    it(`${layer}: reads through the plugin and withholds the old file when the plugin stops`, async () => {
      const path = layer === 'capsule' ? repository.capsulePath('alice') : repository.corpusPath('alice');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'HOST_ONLY_FIXTURE', 'utf8');
      const revision = 'sha256:' + 'a'.repeat(64);
      const calls = [];
      const readPlugin = async (owner, id) => {
        calls.push([owner, id]);
        return owner === 'alice' ? { id, content: 'PLUGIN_PROFILE_FIXTURE', revision } : null;
      };
      readProfileMemory = readPlugin;
      const delivered = await getProfile('alice', 'codex-sol', layer, revision);
      assert.equal(delivered.statusCode, 200, delivered.body);
      assert.equal(delivered.json().content, 'PLUGIN_PROFILE_FIXTURE');
      assert.deepEqual(calls, [['alice', layer]]);

      const foreign = await getProfile('bob', 'codex-sol', layer);
      assert.equal(foreign.statusCode, 404);
      assert.equal(foreign.json().content, undefined);
      assert.deepEqual(calls.at(-1), ['bob', layer]);
      const stale = await getProfile('alice', 'codex-sol', layer, 'sha256:' + 'b'.repeat(64));
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().content, undefined);

      readProfileMemory = async () => {
        throw new Error('memory_unavailable');
      };
      const stopped = await getProfile('alice', 'codex-sol', layer);
      assert.equal(stopped.statusCode, 503);
      assert.equal(stopped.json().error, `${layer}_target_unavailable`);
      assert.equal(stopped.json().content, undefined);

      readProfileMemory = readPlugin;
      const restored = await getProfile('alice', 'codex-sol', layer, revision);
      assert.equal(restored.statusCode, 200);
      assert.deepEqual(restored.json(), delivered.json());
    });
  }

  for (const layer of ['capsule', 'corpus', 'primer']) {
    it(`${layer}: exposes the absent-layer revision for an optimistic first proposal`, async () => {
      const response = await getProfile('alice', 'codex-sol', layer);
      assert.equal(response.statusCode, 404);
      assert.equal(
        response.json().emptyRevision,
        'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      );
      assert.equal(response.json().content, undefined);
    });

    it(`${layer}: a requested receipt fails without the configured recorder, while an old client still reads`, async () => {
      const path =
        layer === 'capsule'
          ? repository.capsulePath('alice')
          : layer === 'corpus'
            ? repository.corpusPath('alice')
            : repository.primerPath(repository.scope('alice', 'codex-sol'));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'PRIVATE RECEIPT REQUIRED');
      const auth = await registry.create('alice', 'codex-sol', 'thread_1');
      const headers = { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken };
      const recorded = await app.inject({
        method: 'GET',
        url: `/api/callbacks/profile?layer=${layer}&requestId=record-me`,
        headers,
      });
      assert.equal(recorded.statusCode, 503);
      assert.equal(recorded.json().error, 'profile_read_recording_unavailable');
      assert.equal(recorded.json().readRequestId, 'record-me');
      assert.doesNotMatch(recorded.body, /PRIVATE RECEIPT REQUIRED/);
      const legacy = await app.inject({ method: 'GET', url: `/api/callbacks/profile?layer=${layer}`, headers });
      assert.equal(legacy.statusCode, 200);
      assert.equal(legacy.json().usageRecorded, false);
      assert.equal(legacy.json().content, 'PRIVATE RECEIPT REQUIRED');
    });
  }

  it('F321 rejects a stale relationship handle after correction without returning either body', async () => {
    const path = repository.primerPath(repository.scope('alice', 'codex-sol'));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'OLD PRIVATE NAME', 'utf8');
    const first = await getProfile('alice', 'codex-sol');
    const { revision } = first.json();
    writeFileSync(path, 'NEW PRIVATE NAME', 'utf8');
    const { invocationId, callbackToken } = await registry.create('alice', 'codex-sol', 'thread_1');
    const response = await app.inject({
      method: 'GET',
      url: `/api/callbacks/profile?expectedRevision=${encodeURIComponent(revision)}`,
      headers: { 'x-invocation-id': invocationId, 'x-callback-token': callbackToken },
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error, 'profile_revision_changed');
    assert.doesNotMatch(response.body, /OLD PRIVATE NAME|NEW PRIVATE NAME/);
  });

  it('does not cross user roots for the same cat', async () => {
    const alice = repository.scope('alice', 'codex');
    const path = repository.primerPath(alice);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'ALICE ONLY', 'utf8');

    const response = await getProfile('bob', 'codex');
    assert.equal(response.statusCode, 404);
    assert.doesNotMatch(response.body, /ALICE ONLY/);
  });

  it('fails closed without callback principal', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/callbacks/profile' });
    assert.equal(response.statusCode, 401);
  });

  // --- T7: Phase E read-side layer + revision + no leakage ---

  it('primer response includes revision (sha256)', async () => {
    const scope = repository.scope('alice', 'opus');
    const path = repository.primerPath(scope);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'RAGDOLL PRIMER', 'utf8');

    const response = await getProfile('alice', 'opus');
    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.equal(body.layer, 'primer');
    assert.equal(body.content, 'RAGDOLL PRIMER');
    assert.ok(body.revision?.startsWith('sha256:'), 'must include sha256 revision');
  });

  it('layer=corpus → reads corpus content with revision', async () => {
    const corpusDir = join(repository.profileDir('alice'), 'corpus');
    mkdirSync(corpusDir, { recursive: true });
    writeFileSync(join(corpusDir, 'shared-facts.md'), 'SHARED FACT', 'utf8');

    const { invocationId, callbackToken } = await registry.create('alice', 'opus', 'thread_1');
    const response = await app.inject({
      method: 'GET',
      url: '/api/callbacks/profile?layer=corpus',
      headers: { 'x-invocation-id': invocationId, 'x-callback-token': callbackToken },
    });
    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.equal(body.layer, 'corpus');
    assert.equal(body.uri, 'cat-cafe-profile://corpus/current');
    assert.equal(body.content, 'SHARED FACT');
    assert.ok(body.revision?.startsWith('sha256:'));
  });

  it('layer=corpus → 404 when no corpus exists (no scope leakage)', async () => {
    const { invocationId, callbackToken } = await registry.create('alice', 'opus', 'thread_1');
    const response = await app.inject({
      method: 'GET',
      url: '/api/callbacks/profile?layer=corpus',
      headers: { 'x-invocation-id': invocationId, 'x-callback-token': callbackToken },
    });
    assert.equal(response.statusCode, 404);
    const body = JSON.parse(response.body);
    assert.equal(body.error, 'no_corpus', 'typed error for missing corpus');
    assert.equal(body.uri, 'cat-cafe-profile://corpus/current', 'uri included even on 404');
    // INV-6: error body must not reveal whether *primer* exists for this user
    assert.doesNotMatch(response.body, /relationship/);
    assert.doesNotMatch(response.body, /primer/);
  });

  it('capsule reads are owner-bound and reject an old revision without returning content', async () => {
    mkdirSync(repository.profileDir('alice'), { recursive: true });
    writeFileSync(repository.capsulePath('alice'), 'PRIVATE_CAPSULE_FIRST');
    const getCapsule = async (owner, revision) => {
      const auth = await registry.create(owner, 'opus', 'thread_1');
      return app.inject({
        method: 'GET',
        url: `/api/callbacks/profile?layer=capsule${revision ? `&expectedRevision=${encodeURIComponent(revision)}` : ''}`,
        headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
      });
    };
    const initial = await getCapsule('alice');
    assert.equal(initial.statusCode, 200, initial.body);
    assert.equal(initial.json().uri, 'cat-cafe-profile://capsule/current');
    assert.equal(initial.json().content, 'PRIVATE_CAPSULE_FIRST');
    const other = await getCapsule('bob');
    assert.equal(other.statusCode, 404);
    assert.doesNotMatch(other.body, /PRIVATE_CAPSULE/);
    writeFileSync(repository.capsulePath('alice'), 'PRIVATE_CAPSULE_REPLACEMENT');
    const stale = await getCapsule('alice', initial.json().revision);
    assert.equal(stale.statusCode, 409);
    assert.doesNotMatch(stale.body, /PRIVATE_CAPSULE/);
  });

  it('primer 404 returns typed no_primer error with uri', async () => {
    // No primer written for alice/opus → 404 with typed error
    const response = await getProfile('alice', 'opus');
    assert.equal(response.statusCode, 404);
    const body = JSON.parse(response.body);
    assert.equal(body.error, 'no_primer', 'typed error code for missing primer');
    assert.equal(body.uri, 'cat-cafe-profile://relationship/current', 'uri included on primer 404');
  });

  it('unknown layer → 400', async () => {
    const { invocationId, callbackToken } = await registry.create('alice', 'opus', 'thread_1');
    const response = await app.inject({
      method: 'GET',
      url: '/api/callbacks/profile?layer=unknown',
      headers: { 'x-invocation-id': invocationId, 'x-callback-token': callbackToken },
    });
    assert.equal(response.statusCode, 400);
    const body = JSON.parse(response.body);
    assert.equal(body.error, 'invalid_target_layer', 'typed error for unknown layer');
    assert.ok(body.detail, 'detail explains valid layers');
  });

  it('corpus repository error returns corpus_target_unavailable', async () => {
    // Simulate repository throwing on readCorpus
    const origReadCorpus = repository.readCorpus;
    repository.readCorpus = () => {
      throw new Error('disk I/O');
    };
    try {
      const { invocationId, callbackToken } = await registry.create('alice', 'opus', 'thread_1');
      const response = await app.inject({
        method: 'GET',
        url: '/api/callbacks/profile?layer=corpus',
        headers: { 'x-invocation-id': invocationId, 'x-callback-token': callbackToken },
      });
      assert.equal(response.statusCode, 503, 'returns 503 on repository error');
      const body = JSON.parse(response.body);
      assert.equal(body.error, 'corpus_target_unavailable', 'typed error for unavailable corpus');
      assert.equal(body.uri, 'cat-cafe-profile://corpus/current', 'uri still included on error');
    } finally {
      repository.readCorpus = origReadCorpus;
    }
  });
});
