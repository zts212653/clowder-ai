import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withInvocationCredentials } from '../src/tools/invocation-auth.js';
import { handleRetireWorktree, worktreeRetirementTools } from '../src/tools/worktree-retirement-tools.js';

const input = {
  path: '/fixture/checkout',
  sourceRef: 'task:original',
  expectedHead: 'a'.repeat(40),
  reason: 'No remaining consumer of this canceled version.',
  confirmUnused: true,
  cancellation: { kind: 'pr-closed-unmerged', prSource: 'pr:fixture/repo#1' },
};
test('the destructive owner tool forwards one authenticated intent without automatic retries or caller identity labels', async (t) => {
  const fetcher = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetcher;
  });
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    calls++;
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('x-invocation-id'), 'fixture-owner');
    assert.equal(headers.get('x-callback-token'), 'fixture-token');
    assert.deepEqual(JSON.parse(String(options?.body)), input);
    return new Response(JSON.stringify({ error: 'receipt_unconfirmed' }), { status: 503 });
  };
  const result = await withInvocationCredentials(
    { apiUrl: 'http://127.0.0.1:1', invocationId: 'fixture-owner', callbackToken: 'fixture-token' },
    () => handleRetireWorktree(input),
  );
  assert.equal(result.isError, true);
  assert.equal(calls, 1);
  assert.throws(() => handleRetireWorktree({ ...input, owner: 'other' }));
  assert.throws(() => handleRetireWorktree({ ...input, confirmUnused: false }));
  const definition = worktreeRetirementTools[0];
  assert.equal(definition.name, 'cat_cafe_retire_worktree');
  assert.match(definition.description, /original owner/);
});
