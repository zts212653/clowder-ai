import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { RuntimeInteractionCardRef, RuntimeInteractionRequest } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { requireLegacyNodeReplConsent } from '../src/domains/plugin/declared/agent-adapter-native/codex/codex-v2-legacy-node-repl-consent.js';
import { RuntimeInteractionService } from '../src/domains/runtime-interaction/RuntimeInteractionService.js';
import { InMemoryRuntimeInteractionStore } from '../src/domains/runtime-interaction/stores/InMemoryRuntimeInteractionStore.js';
import { runtimeInteractionRoutes } from '../src/routes/runtime-interaction-routes.js';
import { makePrivateAgentTestDirectory } from './helpers/private-agent-test-directory.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

test('the exact owner card gates legacy Node REPL and rejects a changed frozen value', async (t) => {
  const root = makePrivateAgentTestDirectory('codex-repl-consent-');
  const originalData = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = root;
  const app = Fastify();
  const signal = new AbortController();
  t.after(async () => {
    signal.abort();
    if (originalData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = originalData;
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  let published: { request: RuntimeInteractionRequest; cardRef: RuntimeInteractionCardRef } | undefined;
  let count = 0;
  const service = new RuntimeInteractionService({
    store: new InMemoryRuntimeInteractionStore(),
    hostEpoch: 'host-fixture',
    cardPublisher: {
      prepare: async (request) => ({
        threadId: request.owner.threadId,
        messageId: 'message-' + request.interactionId,
        blockId: 'runtime-interaction:' + request.interactionId,
      }),
      publish: async (request, cardRef) => {
        published = { request, cardRef };
        count++;
      },
      isLive: async () => true,
    },
  });
  await app.register(runtimeInteractionRoutes, { service });
  let current = sha('NODE_REPL_NODE_PATH=owned-original');
  const initial = {
    owner: { userId: 'owner-a', catId: 'codex-fixture', invocationId: 'turn-first', threadId: 'thread-a' },
    projectRoot: root,
    cwd: join(root, 'worktree-a'),
    profileRevision: sha('native-profile'),
    fingerprint: current,
    binaryDigest: sha('native-exe'),
    port: service,
    signal: signal.signal,
    async assertCurrent() {
      assert.equal(current, initial.fingerprint, 'saved legacy description changed');
    },
  };
  const decide = async (choice: 'retain' | 'decline', expectedFingerprint = current) => {
    for (let attempt = 0; attempt < 100 && !published; attempt++) await setTimeout(10);
    assert.ok(published);
    const { request, cardRef } = published;
    published = undefined;
    const path = '/api/runtime-interactions/' + request.interactionId;
    assert.equal(request.kind, 'approval');
    assert.equal(request.provider.method, 'node_repl/migration');
    assert.equal(request.provider.requestId, expectedFingerprint);
    assert.ok(request.description?.includes(initial.binaryDigest));
    assert.ok(request.description?.includes('NODE_REPL_NODE_PATH'));
    assert.ok(!JSON.stringify(request).includes('owned-original'));
    const payload = { cardRef, response: { kind: 'decision', decisionId: choice } };
    assert.equal(
      (await app.inject({ method: 'POST', url: path + '/respond', headers: { 'x-cat-cafe-user': 'owner-b' }, payload }))
        .statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: path + '/respond',
          headers: { 'x-cat-cafe-user': request.owner.userId },
          payload,
        })
      ).statusCode,
      200,
    );
  };
  let authorized = false;
  const allowing = requireLegacyNodeReplConsent(initial).then(() => (authorized = true));
  void allowing.catch(() => {});
  assert.equal(authorized, false);
  assert.deepEqual(await readdir(root), []);
  await decide('retain');
  await allowing;
  await requireLegacyNodeReplConsent({ ...initial, owner: { ...initial.owner, invocationId: 'turn-next' } });
  assert.equal(count, 1);

  current = sha('NODE_REPL_NODE_PATH=changed-after-approval');
  await assert.rejects(requireLegacyNodeReplConsent({ ...initial, fingerprint: current }), /changed or rejected/);
  await assert.rejects(requireLegacyNodeReplConsent(initial), /saved legacy description changed/);
  assert.equal(count, 1);

  current = initial.fingerprint;
  const denial = { ...initial, owner: { ...initial.owner, catId: 'second-role', invocationId: 'deny-turn' } };
  const denied = assert.rejects(requireLegacyNodeReplConsent(denial), /owner rejected/);
  await decide('decline');
  await denied;
  await assert.rejects(requireLegacyNodeReplConsent(denial), /changed or rejected/);
  assert.equal(count, 2);

  const worktreeFingerprint = sha('owned-config-at-worktree-b');
  const differentWorktree = {
    ...initial,
    owner: { ...initial.owner, invocationId: 'turn-worktree-b', threadId: 'thread-b' },
    cwd: join(root, 'worktree-b'),
    fingerprint: worktreeFingerprint,
    async assertCurrent() {},
  };
  let otherAuthorized = false;
  const reviewOtherWorktree = requireLegacyNodeReplConsent(differentWorktree).then(() => (otherAuthorized = true));
  void reviewOtherWorktree.catch(() => {});
  assert.equal(otherAuthorized, false);
  await decide('retain', worktreeFingerprint);
  await reviewOtherWorktree;
  await requireLegacyNodeReplConsent(initial);
  await requireLegacyNodeReplConsent(differentWorktree);
  assert.equal(count, 3);
});
