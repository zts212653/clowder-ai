import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerChatChanges } from '../src/routes/workspace-chat-changes.js';
import { comparison, metadata, targetKey } from './helpers/workspace-pull-request-changes-fixture.js';

test('explicit remote PR uses the existing diff reader only after owner/thread admission, with no local repository substitution', async () => {
  const app = Fastify(),
    calls: string[][] = [];
  registerChatChanges(
    app,
    (request) => (typeof request.headers['x-cat-cafe-user'] === 'string' ? request.headers['x-cat-cafe-user'] : null),
    {
      get: (id) => (id === 'thread-host' ? ({ createdBy: 'owner' } as never) : null),
    },
    {
      resolveRoot: async (id) => {
        assert.equal(id, 'registered-root');
        return '/controlled-registered-root';
      },
      execute: async (command, args) => {
        assert.equal(command, 'gh', 'No parent repository or local diff fallback');
        calls.push(args);
        return { stdout: JSON.stringify(args[1].includes('/pulls/') ? metadata() : comparison()) };
      },
    },
  );
  try {
    const url = `/api/workspace/chat-pull-request-changes?${new URLSearchParams({ target: targetKey })}`;
    for (const headers of [
      {},
      { 'x-cat-cafe-user': 'other' },
      { 'x-cat-cafe-user': 'owner', 'x-invocation-id': 'agent' },
    ]) {
      assert.equal((await app.inject({ method: 'GET', url, headers })).statusCode, 403);
      assert.equal(calls.length, 0);
    }
    const response = await app.inject({ method: 'GET', url, headers: { 'x-cat-cafe-user': 'owner' } });
    assert.equal(response.statusCode, 200, response.body);
    assert.match(response.json().diff, /pull-request/);
    assert.equal(response.json().target.repoFullName, 'owner/repo');
    assert.equal(calls.length, 2);

    const query = new URLSearchParams({
      target: JSON.stringify({
        kind: 'github-pr',
        v: 1,
        repoFullName: 'owner/repo',
        prNumber: 7,
        worktreeId: 'registered-root',
        threadId: 'thread-host',
      }),
    });
    const result = await app.inject({
      method: 'GET',
      url: `/api/workspace/chat-pull-request-changes?${query}`,
      headers: { 'x-cat-cafe-user': 'owner' },
    });
    assert.equal(result.statusCode, 400, result.body);
    assert.deepEqual(result.json(), { error: { code: 'invalid_target' } });
    assert.equal(calls.length, 2);
  } finally {
    await app.close();
  }
});

test('a null worktree coordinate resolves a registered worktree instead of rejecting a remote PR', async () => {
  const app = Fastify(),
    calls: string[][] = [];
  registerChatChanges(
    app,
    (request) => (typeof request.headers['x-cat-cafe-user'] === 'string' ? request.headers['x-cat-cafe-user'] : null),
    { get: (id) => (id === 'thread-host' ? ({ createdBy: 'owner' } as never) : null) },
    {
      resolveWorktreeForRepository: async (repository) => {
        assert.equal(repository, 'owner/repo');
        return { root: '/controlled-resolved-root', worktreeId: 'resolved-root' };
      },
      execute: async (command, args) => {
        assert.equal(command, 'gh');
        calls.push(args);
        return { stdout: JSON.stringify(args[1].includes('/pulls/') ? metadata() : comparison()) };
      },
    },
  );
  try {
    const key = JSON.stringify(['github-pr', 1, 'owner/repo', 7, null, 'thread-host']);
    const response = await app.inject({
      method: 'GET',
      url: `/api/workspace/chat-pull-request-changes?${new URLSearchParams({ target: key })}`,
      headers: { 'x-cat-cafe-user': 'owner' },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().target.worktreeId, 'resolved-root');
    assert.equal(calls.length, 2);
  } finally {
    await app.close();
  }
});

test('a remote-only PR without any registered worktree remains readable through the authenticated chat path', async () => {
  const app = Fastify();
  registerChatChanges(
    app,
    (request) => (typeof request.headers['x-cat-cafe-user'] === 'string' ? request.headers['x-cat-cafe-user'] : null),
    { get: (id) => (id === 'thread-host' ? ({ createdBy: 'owner' } as never) : null) },
    {
      resolveWorktreeForRepository: async () => null,
      execute: async (command, args) => {
        assert.equal(command, 'gh');
        return { stdout: JSON.stringify(args[1].includes('/pulls/') ? metadata() : comparison()) };
      },
    },
  );
  try {
    const key = JSON.stringify(['github-pr', 1, 'owner/repo', 7, '', 'thread-host']);
    const response = await app.inject({
      method: 'GET',
      url: `/api/workspace/chat-pull-request-changes?${new URLSearchParams({ target: key })}`,
      headers: { 'x-cat-cafe-user': 'owner' },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().target.worktreeId, '');
  } finally {
    await app.close();
  }
});
