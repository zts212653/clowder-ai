import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { memoryCueSourceSummaryRoutes } from '../../../../integrations/test/api/routes/memory-cue-source-summary.mjs';

test('source summary remains direct-local, owner-scoped and content-free', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const calls = [];
  const anchor = 'taste:example';
  const summary = {
    resolverFamily: 'taste',
    sourceAnchor: anchor,
    counts: { presented: 1, drilled: 0, applied: 0, dismissed: 0 },
    latest: { invocationId: 'invocation-1', threadId: 'thread-1', outcome: 'invalidated', presentedAt: 1000 },
  };
  let outcome = { status: 'returned', value: summary };
  await app.register(memoryCueSourceSummaryRoutes, {
    provider: {
      async attempt(command, caller) {
        await caller.assertCurrent();
        assert.equal(caller.memoryPrivateOwnerAccess, true);
        calls.push([command, caller.userId]);
        return outcome;
      },
    },
  });
  const url = '/api/plugins/official.memory/cues/source-summary?resolverFamily=taste&sourceAnchor=taste%3Aexample';
  const owner = { 'x-cat-cafe-user': 'owner' };
  assert.equal((await app.inject(url)).statusCode, 401);
  assert.equal((await app.inject({ url, headers: { ...owner, 'x-forwarded-for': '203.0.113.1' } })).statusCode, 401);
  assert.equal((await app.inject({ url: url.replace('taste&', 'unknown&'), headers: owner })).statusCode, 400);
  assert.deepEqual(calls, []);
  const response = await app.inject({ url, headers: owner });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), summary);
  assert.deepEqual(calls, [
    [{ operation: 'cue.source_summary', input: { resolverFamily: 'taste', sourceAnchor: anchor } }, 'owner'],
  ]);
  outcome = { status: 'returned', value: { ...summary, body: 'private body must never be returned' } };
  const invalid = await app.inject({ url, headers: owner });
  assert.equal(invalid.statusCode, 503);
  assert.doesNotMatch(invalid.body, /private body/);
  outcome = { status: 'failed', effect: 'not_started', error: new Error('plugin inactive') };
  assert.equal((await app.inject({ url, headers: owner })).statusCode, 503);
});
